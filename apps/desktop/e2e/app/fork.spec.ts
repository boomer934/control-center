// Phase 5i.3a (ADR 0027): after a restart a saved session is read back without running a provider,
// and a branch is opened from the end of its first turn. The branch's folder has the files as that
// turn left them (uncommitted changes included), the source folder, branch and history stay as
// they are, and the branch's Claude session forks the source session at that turn.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { launchApp } from '../launch';

const base = 'export const value = "base";\n';

async function setup(root: string) {
  const source = join(root, 'SourceTree');
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: source, windowsHide: true, encoding: 'utf8' });
  await mkdir(join(source, 'src'), { recursive: true });
  await writeFile(join(source, 'src', 'index.ts'), base);
  git('init', '-b', 'source-fixture');
  git('config', 'core.autocrlf', 'false');
  git('add', '.');
  git(
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    '-c',
    'commit.gpgsign=false',
    '-c',
    'core.hooksPath=.git/no-fixture-hooks',
    'commit',
    '-m',
    'Fixture base',
  );
  return { source, git };
}

async function fakeEnv(root: string) {
  const bin = join(root, 'bin');
  const stub = join(bin, 'node_modules', '@anthropic-ai/claude-code/cli.js');
  await mkdir(resolve(stub, '..'), { recursive: true });
  await writeFile(join(bin, 'claude.cmd'), '@rem npm shim stand-in\r\n');
  const url = pathToFileURL(
    resolve(__dirname, '../../../../packages/fixtures/bin/fake-claude.mjs'),
  );
  await writeFile(stub, `import(${JSON.stringify(url.href)});\n`);
  const home = join(root, 'home');
  await mkdir(home, { recursive: true });
  return {
    Path: `${bin};${process.env.Path ?? process.env.PATH ?? ''}`,
    USERPROFILE: home,
    FAKE_CLAUDE_FIXTURE: 'sessione-02',
    FAKE_CLAUDE_MODE: 'configuration',
    FAKE_CLAUDE_ARGV_LOG: join(root, 'argv.jsonl'),
    // answers the main's native dialog before a branch is created
    CC_E2E_CONFIRM: 'accept',
  };
}

async function runs(root: string): Promise<string[][]> {
  const log = join(root, 'argv.jsonl');
  if (!existsSync(log)) return [];
  return (await readFile(log, 'utf8'))
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as string[]);
}

/** Counts the `turn-end` updates of session `id` the renderer receives. */
async function watchTurnEnds(page: Page) {
  await page.evaluate(() => {
    const ends: string[] = [];
    (window as unknown as { turnEnds: string[] }).turnEnds = ends;
    window.api.claude.onUpdated((update) => {
      if (update.kind === 'turn-end') ends.push(update.id);
    });
  });
}
const turnEnds = (page: Page, id: string) =>
  page.evaluate(
    (id) => (window as unknown as { turnEnds: string[] }).turnEnds.filter((e) => e === id).length,
    id,
  );

async function turn(page: Page, id: string, text: string, ends: number) {
  expect(await page.evaluate((r) => window.api.claude.send(r), { id, text })).toBe('started');
  await expect.poll(() => turnEnds(page, id), { timeout: 30_000 }).toBe(ends);
}

let root: string | undefined;
let app: ElectronApplication | undefined;

test.skip(process.platform !== 'win32', 'These sessions target Windows');
test.afterEach(async () => {
  try {
    await app?.close();
  } finally {
    app = undefined;
    if (root) await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    root = undefined;
  }
});

test('reads a saved session after a restart and opens a branch from a turn', async () => {
  test.setTimeout(180_000);
  root = await realpath(await mkdtemp(join(tmpdir(), 'cc-fork-')));
  const { source, git } = await setup(root);
  const env = await fakeEnv(root);
  const userDataDir = join(root, 'user-data');
  let page: Page;
  ({ app, page } = await launchApp({ userDataDir, env }));

  // ── two turns; the files change between them, without a commit
  await app.evaluate(({ dialog }, folder) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
  }, source);
  const opened = await page.evaluate(() => window.api.workspace.chooseFolder());
  const workspaceId = opened!.active!.id;
  await watchTurnEnds(page);
  const id = randomUUID();
  expect(await page.evaluate((r) => window.api.claude.start(r), { id, workspaceId })).toBe(
    'started',
  );
  await writeFile(join(source, 'src', 'index.ts'), 'export const value = "turn 1";\n');
  await turn(page, id, 'first turn', 1);
  await writeFile(join(source, 'src', 'index.ts'), 'export const value = "turn 2";\n');
  await turn(page, id, 'second turn', 2);
  await page.evaluate((id) => window.api.claude.close({ id }), id);
  const sourceStatus = git('status', '--porcelain');
  const sourceRefs = git('for-each-ref', '--format=%(refname)', 'refs/heads');

  // ── after a restart the history is read back, turn ends included, and nothing runs
  await app.close();
  ({ app, page } = await launchApp({ userDataDir, env }));
  const before = (await runs(root)).filter((args) => args.includes('--resume')).length;
  const [summary] = await page.evaluate(
    (workspaceId) => window.api.claude.listHistory({ workspaceId }),
    workspaceId,
  );
  expect(summary).toBeTruthy();
  const history = await page.evaluate((r) => window.api.claude.readHistory(r), {
    workspaceId,
    historyId: summary!.id,
  });
  const ends = history!.records.filter((r) => r.kind === 'turn-end');
  expect(ends).toHaveLength(2);
  expect(ends.every((r) => r.kind === 'turn-end' && r.checkpoint)).toBe(true);
  // the provider's own points stay in the main
  expect(JSON.stringify(history)).not.toContain('fake-config-session');
  const first = ends[0]!.kind === 'turn-end' ? ends[0]!.turnId : '';
  const turnRequest = {
    workspaceId,
    provider: 'claude' as const,
    historyId: summary!.id,
    turnId: first,
  };

  // ── the exported context for another provider: up to that turn only
  const context = await page.evaluate((r) => window.api.fork.context(r), turnRequest);
  expect(context).toMatchObject({ ok: true, truncated: false });
  expect(context.ok && context.text).toContain('first turn');
  expect(context.ok && context.text).not.toContain('second turn');

  // ── a branch from the first turn
  const created = await page.evaluate((r) => window.api.fork.create(r), {
    ...turnRequest,
    target: 'claude' as const,
  });
  expect(created).toMatchObject({ ok: true, provider: 'claude', context: 'native' });
  if (!created.ok) throw new Error(created.error);
  expect(created.worktree.branch).toMatch(/^vernier\/[0-9a-f]{8}$/);
  const branchRoot = join(root, `SourceTree-vernier-${created.worktree.branch!.slice(8)}`);
  expect(await readFile(join(branchRoot, 'src', 'index.ts'), 'utf8')).toBe(
    'export const value = "turn 1";\n',
  );
  // the source is untouched: its files, its index, its branches but the new one
  expect(await readFile(join(source, 'src', 'index.ts'), 'utf8')).toBe(
    'export const value = "turn 2";\n',
  );
  expect(git('status', '--porcelain')).toBe(sourceStatus);
  expect(git('branch', '--show-current').trim()).toBe('source-fixture');
  expect(git('for-each-ref', '--format=%(refname)', 'refs/heads')).toBe(
    `${sourceRefs}refs/heads/${created.worktree.branch}\n`,
  );
  // reading and branching ran no provider
  expect((await runs(root)).filter((args) => args.includes('--resume')).length).toBe(before);

  // ── the branch is a recent workspace whose saved session links back to its origin
  const selected = await page.evaluate(
    (id) => window.api.workspace.selectRecent({ id }),
    created.workspaceId,
  );
  expect(selected?.active?.root).toBe(branchRoot);
  const [branchSummary] = await page.evaluate(
    (workspaceId) => window.api.claude.listHistory({ workspaceId }),
    created.workspaceId,
  );
  expect(branchSummary).toMatchObject({
    id: created.historyId,
    origin: { provider: 'claude', historyId: summary!.id, turnId: first, context: 'native' },
  });
  const branchHistory = await page.evaluate((r) => window.api.claude.readHistory(r), {
    workspaceId: created.workspaceId,
    historyId: created.historyId,
  });
  expect(branchHistory!.records.filter((r) => r.kind === 'prompt')).toEqual([
    { kind: 'prompt', text: 'first turn' },
  ]);

  // ── its session forks the source session at that turn, then resumes its own
  await watchTurnEnds(page);
  const branchSession = randomUUID();
  expect(
    await page.evaluate((r) => window.api.claude.start(r), {
      id: branchSession,
      workspaceId: created.workspaceId,
      historyId: created.historyId,
    }),
  ).toBe('started');
  await turn(page, branchSession, 'go on in the branch', 1);
  await turn(page, branchSession, 'and again', 2);
  const all = await runs(root);
  const [fork, next] = all.filter((args) => args.includes('--resume')).slice(-2);
  const at = fork!.indexOf('--resume');
  expect(fork!.slice(at, at + 5)).toEqual([
    '--resume',
    'fake-config-session',
    '--resume-session-at',
    expect.stringMatching(/^[0-9a-f-]{36}$/),
    '--fork-session',
  ]);
  expect(next).not.toContain('--fork-session');
  expect(next![next!.indexOf('--resume') + 1]).toMatch(/^fake-fork-/);
  // the source's history is as it was (histories are read in the active workspace)
  await page.evaluate((id) => window.api.claude.close({ id }), branchSession);
  await page.evaluate((id) => window.api.workspace.selectRecent({ id }), workspaceId);
  const after = await page.evaluate((r) => window.api.claude.readHistory(r), {
    workspaceId,
    historyId: summary!.id,
  });
  expect(after).toEqual(history);
});
