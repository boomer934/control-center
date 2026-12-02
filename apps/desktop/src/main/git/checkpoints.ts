import { randomUUID } from 'node:crypto';
import { copyFile, lstat, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  GitCheckpointSchema,
  GitPathSchema,
  type GitCheckpoint,
} from '@control-center/ipc-contract';
import {
  checkFilters,
  checkPath,
  DIFF_FLAGS,
  fail,
  nulList,
  oid,
  patch,
  pathInput,
  type RunGit,
} from './repository';

const checkpointPrefix = (workspace: string) => `refs/control-center/checkpoints/${workspace}/`;
export const checkpointRef = (workspace: string, id: string) => checkpointPrefix(workspace) + id;
const recoveryPrefix = (workspace: string) => `refs/control-center/recovery/${workspace}/`;
/**
 * The baselines of the turns after a session's first (phase 5i.1, ADR 0025): the tree a turn
 * started from, kept so the diff of a file it wrote can be opened. Not listed in the Git panel.
 */
const turnPrefix = (workspace: string) => `refs/control-center/turns/${workspace}/`;
/**
 * The worktree at the end of a turn (phase 5i.3, ADR 0027): a branch can start from it. Its commit
 * has a second parent, the HEAD of that moment, which the branch's own HEAD starts from.
 */
const forkPrefix = (workspace: string) => `refs/control-center/forks/${workspace}/`;
const CHECKPOINT_LIMIT = 20;
const RECOVERY_LIMIT = 30;
const TURN_LIMIT = 60;
const FORK_LIMIT = 100;
/** Fork points older than this are dropped when a new one is saved (phase 5i.3). */
export const FORK_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

/** Which list a saved snapshot belongs to. */
export type SnapshotKind = 'checkpoint' | 'recovery' | 'turn' | 'fork';
const PREFIX: Record<SnapshotKind, (workspace: string) => string> = {
  checkpoint: checkpointPrefix,
  recovery: recoveryPrefix,
  turn: turnPrefix,
  fork: forkPrefix,
};
const LIMIT: Record<SnapshotKind, number> = {
  checkpoint: CHECKPOINT_LIMIT,
  recovery: RECOVERY_LIMIT,
  turn: TURN_LIMIT,
  fork: FORK_LIMIT,
};

export interface Trees {
  index: string;
  worktree: string;
}

export interface Snapshot extends Trees {
  head: string;
  branch: string;
}

export async function head(git: RunGit) {
  return (
    await git(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], { allowOne: true })
  ).trim();
}

export async function branch(git: RunGit) {
  return (await git(['symbolic-ref', '--quiet', '--short', 'HEAD'], { allowOne: true })).trim();
}

/** A private index captures staging separately from the contents actually on disk. */
export async function withSnapshot<T>(
  git: RunGit,
  use: (snapshot: Snapshot, index: string) => Promise<T>,
): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), 'vernier-git-'));
  const index = join(directory, 'index');
  try {
    const [actual, currentHead, currentBranch] = await Promise.all([
      git(['rev-parse', '--path-format=absolute', '--git-path', 'index']).then((value) =>
        value.trimEnd(),
      ),
      head(git),
      branch(git),
    ]);
    try {
      if (!(await lstat(actual)).isFile()) fail('unsupported');
      await copyFile(actual, index);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      await git(['read-tree', '--empty'], { index });
    }
    if (await git(['ls-files', '--unmerged', '-z'], { index })) fail('unsupported');
    const indexTree = oid(await git(['write-tree'], { index }));
    // Discard stat data, skip-worktree and assume-unchanged flags before reading working files.
    await rm(index);
    await git(['read-tree', indexTree], { index });
    const names = await git(['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
      index,
    });
    await checkFilters(git, names);
    await git(['add', '--all', '--', '.'], { index });
    const worktree = oid(await git(['write-tree'], { index }));
    return await use(
      { index: indexTree, worktree, head: currentHead, branch: currentBranch },
      index,
    );
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
}

export async function saveCheckpoint(
  git: RunGit,
  workspace: string,
  trees: Trees & { head?: string },
  kind: SnapshotKind = 'checkpoint',
  now = Date.now(),
): Promise<GitCheckpoint> {
  const id = randomUUID();
  const identity = [
    '-c',
    'user.name=Control Center',
    '-c',
    'user.email=checkpoint@control-center.invalid',
  ];
  const index = oid(
    await git([...identity, 'commit-tree', trees.index, '--no-gpg-sign', '-m', 'Checkpoint index']),
  );
  const at = new Date(now).toISOString();
  // a fork point records the HEAD it was taken on: the branch's HEAD starts there
  const headParent = kind === 'fork' && trees.head ? ['-p', oid(trees.head)] : [];
  const worktree = oid(
    await git([
      ...identity,
      'commit-tree',
      trees.worktree,
      '--no-gpg-sign',
      '-p',
      index,
      ...headParent,
      '-m',
      `Checkpoint working tree ${at}`,
    ]),
  );
  const prefix = PREFIX[kind](workspace);
  const ref = prefix + id;
  await git(['update-ref', ref, worktree, '0'.repeat(worktree.length)]);
  const limit = LIMIT[kind];
  const older = (await checkpointRefs(git, prefix)).filter((entry) => entry.ref !== ref);
  const expired = (entry: (typeof older)[number]) =>
    kind === 'fork' && now - Date.parse(entry.checkpoint.at) > FORK_MAX_AGE_MS;
  for (const [position, entry] of older.entries()) {
    if (position >= limit - 1 || expired(entry))
      await git(['update-ref', '-d', entry.ref, entry.oid]);
  }
  return { id, at };
}

/**
 * A fork point (phase 5i.3): the trees of the turn's end and the HEAD it was taken on. Fails with
 * `stale` when the point is gone, `unsupported` when it has no HEAD (a repository without commits).
 */
export async function readForkPoint(
  git: RunGit,
  workspace: string,
  id: string,
): Promise<Trees & { head: string; commit: string }> {
  const ref = forkPrefix(workspace) + id;
  const found = (await git(['rev-parse', '--verify', '--quiet', ref], { allowOne: true })).trim();
  if (!found) fail('stale');
  const commit = oid(found);
  const parents = (await git(['rev-list', '--parents', '-n', '1', commit])).trim().split(' ');
  if (parents.length !== 3) fail('unsupported');
  const [worktree, index] = await Promise.all([
    git(['rev-parse', '--verify', `${commit}^{tree}`]).then(oid),
    git(['rev-parse', '--verify', `${commit}^1^{tree}`]).then(oid),
  ]);
  return { worktree, index, head: oid(parents[2]!), commit };
}

async function checkpointRefs(git: RunGit, prefix: string) {
  const rows = await git([
    'for-each-ref',
    // Git's commit date has second precision. The subject breaks ties for new checkpoints.
    '--sort=-subject',
    '--sort=-committerdate',
    '--format=%(refname)%00%(objectname)%00%(committerdate:iso-strict)%00%(subject)',
    prefix,
  ]);
  return rows
    .trimEnd()
    .split('\n')
    .flatMap((row) => {
      const [ref, object, date, subject] = row.split('\0');
      if (!ref?.startsWith(prefix) || !object || !date || !Number.isFinite(Date.parse(date)))
        return [];
      const timestamp = subject?.match(/^Checkpoint working tree (.+)$/)?.[1];
      const parsed = GitCheckpointSchema.safeParse({
        id: ref.slice(prefix.length),
        at: timestamp ?? new Date(date).toISOString(),
      });
      return parsed.success ? [{ ref, oid: oid(object), checkpoint: parsed.data }] : [];
    });
}

export async function listRecovery(git: RunGit, workspace: string): Promise<GitCheckpoint[]> {
  return (await checkpointRefs(git, recoveryPrefix(workspace)))
    .slice(0, RECOVERY_LIMIT)
    .map(({ checkpoint }) => checkpoint);
}

export async function readCheckpoint(
  git: RunGit,
  workspace: string,
  id: string,
  kinds: readonly SnapshotKind[] = ['checkpoint', 'recovery'],
): Promise<Trees> {
  let commit = '';
  for (const kind of kinds) {
    const ref = PREFIX[kind](workspace) + id;
    commit = (await git(['rev-parse', '--verify', '--quiet', ref], { allowOne: true })).trim();
    if (commit) break;
  }
  if (!commit) fail('stale');
  const worktree = oid(await git(['rev-parse', '--verify', `${oid(commit)}^{tree}`]));
  const index = oid(await git(['rev-parse', '--verify', `${commit}^1^{tree}`]));
  return { index, worktree };
}

export async function changedPaths(git: RunGit, from: string, to: string, name?: string) {
  return nulList(
    await git([
      'diff',
      ...DIFF_FLAGS,
      '--ignore-submodules=none',
      '--name-only',
      '-z',
      from,
      to,
      '--',
      ...(name ? [name] : []),
    ]),
  );
}

// Limit each invocation to fit the Windows command line even with quoted pathspecs.
function pathBatches(files: string[]): string[][] {
  const batches: string[][] = [];
  let batch: string[] = [];
  let size = 0;
  for (const file of files) {
    if (!GitPathSchema.safeParse(file).success) fail('unsupported');
    if (size + file.length + 1 > 10_000) {
      batches.push(batch);
      batch = [];
      size = 0;
    }
    batch.push(file);
    size += file.length + 1;
  }
  if (batch.length) batches.push(batch);
  return batches;
}

export interface RestorePlan {
  worktree: string[];
  index: string[];
  files: string[];
  present: Set<string>;
}

export async function restorePlan(
  git: RunGit,
  root: string,
  current: Trees,
  target: Trees,
  name?: string,
): Promise<RestorePlan> {
  if (name) await checkPath(root, name, true);
  const [worktree, index] = await Promise.all([
    changedPaths(git, current.worktree, target.worktree, name),
    changedPaths(git, current.index, target.index, name),
  ]);
  const affected = new Set([...worktree, ...index]);
  const files = Array.from(affected).sort();
  if (files.length > 5000) fail('too-large');
  if (name && files.some((file) => file !== name)) fail('unsupported');
  const batches = pathBatches(files);
  // Inspect the raw modes. A gitlink or symlink cannot be materialized by a restore.
  const checkModes = async (tree: string, present?: Set<string>) => {
    for (const batch of batches) {
      for (const entry of nulList(await git(['ls-tree', '-r', '-z', tree, '--', ...batch]))) {
        const separator = entry.indexOf('\t');
        const name = entry.slice(separator + 1);
        if (!affected.has(name)) continue;
        if (!/^100(?:644|755) blob /.test(entry.slice(0, separator))) fail('unsupported');
        present?.add(name);
      }
    }
  };
  const present = new Set<string>();
  await Promise.all([
    checkModes(current.worktree, present),
    checkModes(target.worktree),
    checkModes(current.index),
    checkModes(target.index),
  ]);
  const plan = { worktree, index, files, present };
  await validateRestorePaths(git, root, target, plan);
  return plan;
}

export async function validateRestorePaths(
  git: RunGit,
  root: string,
  target: Trees,
  plan: RestorePlan,
) {
  const changedOnDisk = new Set(plan.worktree);
  for (const file of plan.files) {
    // An ignored file may occupy a path which the snapshot sees as absent.
    if ((await checkPath(root, file, changedOnDisk.has(file))) && !plan.present.has(file))
      fail('stale');
  }
  const input = pathInput(plan.worktree);
  await checkFilters(git, input);
  await checkFilters(git, input, target.worktree);
}

export async function compareTrees(git: RunGit, from: string, to: string, name?: string) {
  if (from === to) return patch('');
  return patch(
    await git([
      'diff',
      ...DIFF_FLAGS,
      '--src-prefix=a/',
      '--dst-prefix=b/',
      from,
      to,
      '--',
      ...(name ? [name] : []),
    ]),
  );
}

export async function applyRestore(
  git: RunGit,
  target: Trees,
  plan: RestorePlan,
  scratchIndex: string,
): Promise<void> {
  // The scratch index knows about current untracked files as well, so restore can remove
  // files added after the checkpoint without using clean or changing the real index.
  const args = ['--pathspec-from-file=-', '--pathspec-file-nul'];
  if (plan.worktree.length) {
    await git(['restore', `--source=${target.worktree}`, '--worktree', ...args], {
      index: scratchIndex,
      input: pathInput(plan.worktree),
    });
  }
  if (plan.index.length) {
    await git(['restore', `--source=${target.index}`, '--staged', ...args], {
      input: pathInput(plan.index),
    });
  }
}
