import { randomUUID } from 'node:crypto';
import { lstat, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, win32 } from 'node:path';
import {
  GitPathSchema,
  type GitCheckpoint,
  type GitDiffTarget,
  type GitError,
  type GitPatch,
} from '@control-center/ipc-contract';
import {
  applyRestore,
  branch,
  compareTrees,
  head,
  listRecovery,
  readCheckpoint,
  readForkPoint,
  restorePlan,
  saveCheckpoint,
  validateRestorePaths,
  withSnapshot,
  type RestorePlan,
  type Snapshot,
  type Trees,
} from './checkpoints';
import {
  checkFilters,
  checkPath,
  checkWritable,
  DIFF_FLAGS,
  fail,
  GitFailure,
  nulList,
  oid,
  openRepository,
  patch,
  pathInput,
  untrackedDiff,
  type RunGit,
} from './repository';
import { worktreeKey } from '../agents/worktree';

interface Context {
  root: string;
  workspaceId: string;
  owner: number;
  active(): boolean;
  busy(): boolean;
}

const PREVIEW_TTL = 5 * 60_000;

/**
 * The snapshot a turn started from (phase 5i.1, ADR 0025): the session's first turn uses its
 * checkpoint, the next ones a turn baseline (`refs/control-center/turns/…`).
 */
export interface TurnBaseline {
  kind: 'checkpoint' | 'turn';
  id: string;
}

/** What is saved before a turn: the checkpoint (first turn only) and the turn's baseline. */
export interface TurnStart {
  checkpoint: GitCheckpoint | null;
  baseline: TurnBaseline | null;
}

interface Preview {
  token: string;
  expires: number;
  root: string;
  workspaceId: string;
  current: Snapshot;
  target: Trees;
  plan: RestorePlan;
}

/** A branch created from a fork point (phase 5i.3): its worktree folder and its Git branch. */
export interface ForkBranch {
  /** The new worktree's root, canonical. */
  root: string;
  /** The folder's name, `<repo>-vernier-<slug>`. */
  name: string;
  /** `vernier/<slug>`. */
  branch: string;
}

/** The names a branch will get, decided before anything is created: the dialog shows them. */
export interface ForkPlan {
  root: string;
  name: string;
  branch: string;
}

/** `<repo>-vernier-<slug>` beside the repository, `vernier/<slug>`; `slug` is the main's own. */
export function planFork(root: string, slug: string): ForkPlan {
  if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(slug)) fail('unsupported');
  const parent = dirname(root);
  const base = win32.basename(root);
  if (!base || parent === root) fail('unsupported');
  const name = `${base}-vernier-${slug}`;
  return { root: join(parent, name), name, branch: `vernier/${slug}` };
}

async function removeBranch(git: RunGit, plan: ForkPlan) {
  await git(['worktree', 'remove', '--force', '--', plan.root]).catch(() => undefined);
  await git(['branch', '-D', '--', plan.branch]).catch(() => undefined);
}

function missingPath(error: unknown): null {
  if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
  throw error;
}

export async function statusFiles(git: RunGit, path?: string) {
  const output = await git([
    'status',
    '--porcelain=v1',
    '-z',
    '--no-renames',
    '--untracked-files=all',
    '--ignore-submodules=all',
    '--',
    ...(path ? [path] : []),
  ]);
  const entries = nulList(output);
  const files = [];
  for (const entry of entries) {
    const name = entry.slice(3);
    if (!GitPathSchema.safeParse(name).success) continue;
    files.push({ index: entry[0]!, worktree: entry[1]!, path: name });
    if (files.length === 5000) break;
  }
  return { files, omitted: entries.length - files.length };
}

async function commits(git: RunGit, currentHead: string) {
  if (!currentHead) return [];
  const parts = nulList(
    await git([
      'log',
      '-z',
      '-n',
      '30',
      '--no-notes',
      '--format=%H%x00%cI%x00%s',
      currentHead,
      '--',
    ]),
  );
  const rows = [];
  for (let i = 0; i < parts.length; i += 3) {
    const [hash, at, subject] = parts.slice(i, i + 3);
    if (!hash || !at || subject === undefined) fail('failed');
    rows.push({ oid: oid(hash), at, subject: subject.slice(0, 1000) });
  }
  return rows;
}

function sameSnapshot(a: Snapshot, b: Snapshot) {
  return (
    a.head === b.head && a.branch === b.branch && a.index === b.index && a.worktree === b.worktree
  );
}

function code(error: unknown): GitError {
  return error instanceof GitFailure ? error.reason : 'failed';
}

export function createGitService() {
  /**
   * Worktree keys (`worktreeKey`) with a panel write or a checkpoint in progress. One key per
   * worktree, whatever folder of it a session opened (5g.1): agent turns check the same set.
   */
  const locks = new Set<string>();
  const previews = new Map<number, Preview>();

  async function access<T>(ctx: Context, exclusive: boolean, run: (git: RunGit) => Promise<T>) {
    const reason = (error: GitError) => ({ ok: false as const, error });
    if (!ctx.active()) return reason('workspace-unavailable');
    // The panel only writes when the workspace is the worktree's root (`openRepository`).
    const key = worktreeKey(ctx.root);
    if (locks.has(key) || (exclusive && ctx.busy())) return reason('busy');
    if (exclusive) locks.add(key);
    try {
      const git = await openRepository(ctx.root);
      if (!git) return reason('not-repository');
      if (!ctx.active()) return reason('workspace-unavailable');
      if (exclusive) await checkWritable(git);
      return { ok: true as const, value: await run(git) };
    } catch (error) {
      return reason(code(error));
    } finally {
      if (exclusive) locks.delete(key);
    }
  }

  function checkActive(ctx: Context) {
    if (!ctx.active()) fail('workspace-unavailable');
    if (ctx.busy()) fail('busy');
  }

  return {
    clearOwner(owner: number) {
      previews.delete(owner);
    },
    /** Whether a panel write or a checkpoint holds the worktree `key`. */
    isLocked: (key: string) => locks.has(key),
    /**
     * Before a turn: the checkpoint of the session's first turn (`create`), or the baseline of a
     * later one (phase 5i.1). A baseline that cannot be saved only leaves that turn without diffs.
     */
    async checkpoint(
      root: string,
      workspaceId: string,
      active: () => boolean,
      create: boolean,
      key = worktreeKey(root),
    ): Promise<TurnStart> {
      const none: TurnStart = { checkpoint: null, baseline: null };
      if (locks.has(key)) fail('busy');
      locks.add(key);
      try {
        if (!active()) fail('workspace-unavailable');
        if (create) {
          const git = await openRepository(root);
          if (!git) return none;
          await checkWritable(git);
          const checkpoint = await withSnapshot(git, (state) => {
            if (!active()) fail('workspace-unavailable');
            return saveCheckpoint(git, workspaceId, state);
          });
          return { checkpoint, baseline: { kind: 'checkpoint', id: checkpoint.id } };
        }
        try {
          const git = await openRepository(root);
          if (!git) return none;
          await checkWritable(git);
          const turn = await withSnapshot(git, (state) => {
            if (!active()) fail('workspace-unavailable');
            return saveCheckpoint(git, workspaceId, state, 'turn');
          });
          return { checkpoint: null, baseline: { kind: 'turn', id: turn.id } };
        } catch {
          if (!active()) fail('workspace-unavailable');
          return none;
        }
      } finally {
        locks.delete(key);
      }
    },
    /**
     * After a turn (phase 5i.3): the worktree as the turn left it, as a fork point a branch can
     * start from. Only for a session opened at its worktree's root; null when the worktree is
     * locked (a panel write: the point is skipped rather than waited for) or Git fails.
     */
    async endTurn(
      root: string,
      workspaceId: string,
      active: () => boolean,
      key = worktreeKey(root),
    ): Promise<GitCheckpoint | null> {
      if (locks.has(key)) return null;
      locks.add(key);
      try {
        if (!active()) return null;
        const git = await openRepository(root);
        if (!git) return null;
        await checkWritable(git);
        return await withSnapshot(git, async (state) => {
          if (!active() || !state.head) return null;
          return saveCheckpoint(git, workspaceId, state, 'fork');
        });
      } catch {
        return null;
      } finally {
        locks.delete(key);
      }
    },
    /**
     * A branch from fork point `id` of `workspaceId` (phase 5i.3, ADR 0027): `git worktree add` of
     * a new branch at the point's HEAD, in the folder of `plan` (beside the repository, never
     * existing before), then the point's files and staging written into it. The source worktree's
     * files, index and branch are not touched. If a step fails, what was created is removed.
     */
    async createBranch(
      root: string,
      workspaceId: string,
      id: string,
      plan: ForkPlan,
      active: () => boolean,
    ): Promise<ForkBranch> {
      if (!active()) fail('workspace-unavailable');
      const git = await openRepository(root);
      if (!git) fail('unsupported');
      await checkWritable(git);
      const point = await readForkPoint(git, workspaceId, id);
      // the trees are written out of Git: no file may need a filter (as for a restore)
      for (const tree of [point.worktree, point.index]) {
        const names = await git(['ls-tree', '-r', '-z', '--name-only', tree]);
        await checkFilters(git, names, tree);
      }
      if (planFork(root, plan.branch.slice('vernier/'.length)).root !== plan.root)
        fail('unsupported');
      await git(['check-ref-format', '--branch', plan.branch]);
      if (await lstat(plan.root).catch(missingPath)) fail('stale');
      if (!active()) fail('workspace-unavailable');
      let created = false;
      try {
        await git([
          'worktree',
          'add',
          '--no-checkout',
          '-b',
          plan.branch,
          '--',
          plan.root,
          point.head,
        ]);
        created = true;
        if ((await realpath(plan.root)) !== plan.root) fail('unsupported');
        const branchGit = await openRepository(plan.root);
        if (!branchGit) fail('failed');
        // files as the turn left them (tracked and untracked), then the staging of that moment
        await branchGit(['read-tree', '--reset', '-u', point.worktree]);
        await branchGit(['read-tree', point.index]);
        await branchGit(['update-index', '-q', '--refresh'], { allowOne: true });
        return { root: plan.root, name: plan.name, branch: plan.branch };
      } catch (error) {
        if (created) await removeBranch(git, plan);
        throw error;
      }
    },
    /**
     * Removes a branch `createBranch` made (phase 5i.3), when a later step of the fork failed:
     * the worktree folder it created and its branch, nothing else.
     */
    async removeBranch(root: string, plan: ForkPlan): Promise<void> {
      const git = await openRepository(root);
      if (git) await removeBranch(git, plan);
    },
    /**
     * The diff of one file of a session (phase 5i.1): from the baseline of the turn that wrote it to
     * the file on disk now, in the session's worktree (`root`, the worktree's own root). Read-only:
     * the current contents go through a private index built from the baseline.
     */
    async turnDiff(
      root: string,
      workspaceId: string,
      baseline: TurnBaseline,
      name: string,
      active: () => boolean,
    ): Promise<GitPatch> {
      if (!active()) fail('workspace-unavailable');
      const git = await openRepository(root);
      if (!git) fail('not-repository');
      const exists = await checkPath(root, name);
      const trees = await readCheckpoint(git, workspaceId, baseline.id, [baseline.kind]);
      const directory = await mkdtemp(join(tmpdir(), 'vernier-git-'));
      const index = join(directory, 'index');
      try {
        await git(['read-tree', trees.worktree], { index });
        if (exists) {
          await checkFilters(git, pathInput([name]));
          await git(['add', '--all', '--', name], { index });
        } else {
          await git(['rm', '--cached', '--quiet', '--ignore-unmatch', '--', name], { index });
        }
        const now = oid(await git(['write-tree'], { index }));
        if (!active()) fail('workspace-unavailable');
        return await compareTrees(git, trees.worktree, now, name);
      } finally {
        await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      }
    },
    status: (ctx: Context) =>
      access(ctx, false, async (git) => {
        const currentHead = await head(git);
        const [name, changes, recent, recovery] = await Promise.all([
          branch(git),
          statusFiles(git),
          commits(git, currentHead),
          listRecovery(git, ctx.workspaceId),
        ]);
        return {
          branch: name || null,
          head: currentHead || null,
          ...changes,
          commits: recent,
          recovery,
        };
      }),
    diff: (ctx: Context, target: GitDiffTarget) =>
      access(ctx, false, async (git) => {
        if (target.kind === 'commit') {
          const currentHead = await head(git);
          if (!(await commits(git, currentHead)).some((entry) => entry.oid === target.oid))
            fail('stale');
          return patch(
            await git([
              'show',
              ...DIFF_FLAGS,
              '--format=',
              '--no-notes',
              '--diff-merges=first-parent',
              target.oid,
              '--',
            ]),
          );
        }
        await checkPath(ctx.root, target.path);
        const { files } = await statusFiles(git, target.path);
        const row = files.find((file) => file.path === target.path);
        if (!row) fail('stale');
        if (row.index === '?' && !target.staged) {
          return patch(await untrackedDiff(ctx.root, git, target.path));
        }
        return patch(
          await git([
            'diff',
            ...DIFF_FLAGS,
            ...(target.staged ? ['--cached'] : []),
            '--',
            target.path,
          ]),
        );
      }),
    stage: (ctx: Context, path: string, staged: boolean) =>
      access(ctx, true, async (git) => {
        await checkPath(ctx.root, path);
        const { files } = await statusFiles(git, path);
        if (!files.some((file) => file.path === path)) fail('stale');
        if (staged) {
          await checkFilters(git, pathInput([path]));
          checkActive(ctx);
          await git(['add', '--', path]);
        } else {
          const source = (await head(git)) || oid(await git(['mktree'], { input: '' }));
          checkActive(ctx);
          await git(['restore', '--staged', `--source=${source}`, '--', path]);
        }
        return null;
      }),
    commit: (ctx: Context, message: string) =>
      access(ctx, true, async (git) => {
        if (!(await git(['diff', ...DIFF_FLAGS, '--cached', '--name-only', '-z', '--']))) {
          fail('nothing-staged');
        }
        // A commit from the panel is always a normal commit of the existing index.
        const interrupted = await git(['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'], {
          allowOne: true,
        });
        if (interrupted) fail('unsupported');
        const signing = await git(['config', '--type=bool', '--get', 'commit.gpgsign'], {
          allowOne: true,
        });
        if (signing.trim() === 'true') fail('signing-required');
        checkActive(ctx);
        await git(['commit', '--cleanup=verbatim', '--file=-'], {
          input: message,
          commitHooks: true,
        });
        return null;
      }),
    preview: (ctx: Context, id: string, path?: string) =>
      access(ctx, true, async (git) => {
        previews.delete(ctx.owner);
        const target = await readCheckpoint(git, ctx.workspaceId, id);
        return withSnapshot(git, async (current) => {
          const plan = await restorePlan(git, ctx.root, current, target, path);
          const [worktree, index] = await Promise.all([
            compareTrees(git, current.worktree, target.worktree, path),
            compareTrees(git, current.index, target.index, path),
          ]);
          checkActive(ctx);
          const token = randomUUID();
          previews.set(ctx.owner, {
            token,
            expires: Date.now() + PREVIEW_TTL,
            root: ctx.root,
            workspaceId: ctx.workspaceId,
            current,
            target,
            plan,
          });
          return { token, files: plan.files, worktree, index };
        });
      }),
    restore: (ctx: Context, token: string) =>
      access(ctx, true, async (git) => {
        const preview = previews.get(ctx.owner);
        if (
          !preview ||
          preview.token !== token ||
          preview.expires <= Date.now() ||
          preview.root !== ctx.root ||
          preview.workspaceId !== ctx.workspaceId
        )
          fail('stale');
        previews.delete(ctx.owner);
        return withSnapshot(git, async (current, scratch) => {
          if (!sameSnapshot(current, preview.current)) fail('stale');
          const { plan } = preview;
          if (!plan.files.length) return null;
          // Ignored files and attributes can change without changing either snapshot tree.
          await validateRestorePaths(git, ctx.root, preview.target, plan);
          checkActive(ctx);
          const recovery = await saveCheckpoint(git, ctx.workspaceId, current, 'recovery');
          checkActive(ctx);
          try {
            await applyRestore(git, preview.target, plan, scratch);
          } catch {
            fail('restore-incomplete');
          }
          return recovery;
        });
      }),
  };
}
