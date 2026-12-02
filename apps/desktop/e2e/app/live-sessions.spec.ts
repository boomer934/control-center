import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { launchApp } from '../launch';

const initial = 'export const writer = "initial";\n';
const claudePrompt = '[worktree-write] Write from Claude';
const codexPrompt = '[worktree-write] Write from Codex';
const claudeLabel = 'Claude · ClaudeTree · claude-fixture';
const codexLabel = 'Codex · CodexTree · codex-fixture';

async function setup(root: string) {
  const claude = join(root, 'ClaudeTree');
  const codex = join(root, 'CodexTree');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: claude, windowsHide: true });
  await mkdir(join(claude, 'src'), { recursive: true });
  await writeFile(join(claude, 'src', 'index.ts'), initial);
  git('init', '-b', 'claude-fixture');
  git('config', 'core.autocrlf', 'false');
  git('add', 'src/index.ts');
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
  git('worktree', 'add', '-b', 'codex-fixture', codex, 'HEAD');
  return { claude, codex };
}

async function fakeEnv(root: string) {
  const bin = join(root, 'bin');
  for (const [provider, entry] of [
    ['claude', '@anthropic-ai/claude-code/cli.js'],
    ['codex', '@openai/codex/bin/codex.js'],
  ] as const) {
    const stub = join(bin, 'node_modules', entry);
    await mkdir(resolve(stub, '..'), { recursive: true });
    await writeFile(join(bin, `${provider}.cmd`), '@rem npm shim stand-in\r\n');
    const url = pathToFileURL(
      resolve(__dirname, `../../../../packages/fixtures/bin/fake-${provider}.mjs`),
    );
    await writeFile(stub, `import(${JSON.stringify(url.href)});\n`);
  }
  const home = join(root, 'home');
  await mkdir(home);
  return {
    Path: `${bin};${process.env.Path ?? process.env.PATH ?? ''}`,
    USERPROFILE: home,
    FAKE_CLAUDE_FIXTURE: 'sessione-01',
    FAKE_CLAUDE_MODE: 'permissions',
  };
}

async function openFolder(app: ElectronApplication, page: Page, folder: string) {
  await app.evaluate(({ dialog }, folder) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
  }, folder);
  await page.getByRole('button', { name: 'Switch workspace', exact: true }).click();
  await page.getByRole('dialog', { name: 'Switch workspace' }).getByText('Open folder…').click();
  await expect(page.getByTestId('status-bar')).toContainText(basename(folder));
}

async function selectFolder(page: Page, name: string) {
  await page.getByRole('button', { name: 'Switch workspace', exact: true }).click();
  await page
    .getByRole('dialog', { name: 'Switch workspace' })
    .getByText(name, { exact: true })
    .click();
  await expect(page.getByTestId('status-bar')).toContainText(name);
}

const sessionDock = (page: Page) => page.getByRole('complementary', { name: 'Session' });
const timeline = (page: Page) => page.getByRole('region', { name: 'Session timeline' });
const lane = (page: Page, label: string) =>
  timeline(page).getByRole('group', { name: `${label} events`, exact: true });

async function send(page: Page, agent: string, text: string) {
  const dock = sessionDock(page);
  await dock.getByRole('textbox', { name: `Message ${agent}` }).fill(text);
  await dock.getByRole('button', { name: 'Send', exact: true }).click();
}

async function loadHistory(page: Page, title: string) {
  const dock = sessionDock(page);
  await dock.getByRole('button', { name: 'History', exact: true }).click();
  await dock.getByRole('button', { name: title }).click();
  await expect(timeline(page)).toContainText('Replay · read-only');
}

async function savedWrites(page: Page, provider: 'claude' | 'codex') {
  return page.evaluate(async (provider) => {
    const { active } = await window.api.workspace.getState();
    const workspaceId = active!.id;
    const api = window.api[provider];
    const [saved] = await api.listHistory({ workspaceId });
    const history = await api.readHistory({ workspaceId, historyId: saved!.id });
    return history?.records.flatMap((record) =>
      record.kind === 'events'
        ? record.events.filter((event) => event.type === 'file.written')
        : [],
    );
  }, provider);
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

test('isolates overlapping approvals, Stop and saved replay on two Git worktrees', async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'cc-live-sessions-')));
  const { claude, codex } = await setup(root);
  const options = { userDataDir: join(root, 'user-data'), env: await fakeEnv(root) };
  let page: Page;
  ({ app, page } = await launchApp(options));
  // Capture the same UUIDs the UI received to exercise a permission response after Stop.
  const codexIds: { session?: string; request?: string } = {};
  await page.exposeFunction('captureCodexPermission', (session: string, request: string) => {
    Object.assign(codexIds, { session, request });
  });
  await page.evaluate(() => {
    const capture = (
      window as unknown as {
        captureCodexPermission(session: string, request: string): Promise<void>;
      }
    ).captureCodexPermission;
    window.api.codex.onUpdated((event) => {
      if (event.kind === 'permissions' && event.requests[0])
        void capture(event.id, event.requests[0].requestId);
    });
  });

  await openFolder(app, page, claude);
  await send(page, 'Claude', claudePrompt);
  const dock = sessionDock(page);
  const claudeApproval = dock.getByRole('region', { name: 'Allow Write?' });
  await expect(claudeApproval.getByLabel('Tool arguments')).toContainText('index.ts');
  await dock.getByRole('textbox', { name: 'Message Claude' }).fill('Claude draft');
  await openFolder(app, page, codex);
  await dock.getByRole('combobox', { name: 'Agent' }).selectOption('codex');
  await send(page, 'Codex', codexPrompt);
  const codexApproval = dock.getByRole('region', { name: 'Allow Patch?' });
  await expect(codexApproval.getByLabel('Tool arguments')).toContainText('index.ts');
  await expect(
    timeline(page).getByRole('button', {
      name: claudeLabel,
    }),
  ).toContainText('Approval needed');
  await expect(
    timeline(page).getByRole('button', {
      name: codexLabel,
    }),
  ).toContainText('Approval needed');
  await expect.poll(() => codexIds.request).toBeTruthy();
  const files = [join(claude, 'src/index.ts'), join(codex, 'src/index.ts')];
  const contents = () => Promise.all(files.map((file) => readFile(file, 'utf8')));
  expect(await contents()).toEqual([initial, initial]);

  await dock.getByRole('button', { name: 'Stop', exact: true }).click();
  await expect(codexApproval).toHaveCount(0);
  await expect(
    lane(page, codexLabel).getByRole('button', { name: 'Turn ended', exact: true }),
  ).toHaveCount(1);
  const late = await page.evaluate(
    ({ session, request }) =>
      window.api.codex.respond({ id: session!, requestId: request!, choice: 'approve' }),
    codexIds,
  );
  expect(late).toBe('stale');
  expect(await contents()).toEqual([initial, initial]);

  await timeline(page)
    .getByRole('button', { name: new RegExp(claudeLabel) })
    .press('Enter');
  await expect(claudeApproval).toBeVisible();
  await expect(timeline(page).getByRole('button', { name: new RegExp(claudeLabel) })).toBeFocused();
  await expect(dock.getByRole('textbox', { name: 'Message Claude' })).toHaveValue('Claude draft');
  await claudeApproval.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(lane(page, claudeLabel).getByRole('button', { name: 'Turn completed' })).toHaveCount(
    1,
  );
  expect(await contents()).toEqual(['export const writer = "Claude";\n', initial]);
  const scrubber = timeline(page).getByRole('slider', { name: 'Replay position' });
  const claudeEnd = await scrubber.evaluate((input: HTMLInputElement) => Number(input.max));

  await timeline(page)
    .getByRole('button', { name: new RegExp(codexLabel) })
    .click();
  await send(page, 'Codex', codexPrompt);
  await codexApproval.getByRole('button', { name: 'Approve', exact: true }).click();
  const claudeWrite = lane(page, claudeLabel).getByRole('button', { name: 'Write · src/index.ts' });
  await expect(lane(page, codexLabel).getByRole('button', { name: 'Turn completed' })).toHaveCount(
    1,
  );
  expect(await contents()).toEqual([
    'export const writer = "Claude";\n',
    'export const writer = "Codex";\n',
  ]);
  await timeline(page).getByRole('button', { name: claudeLabel, exact: true }).click();
  const sharedDuration = await scrubber.evaluate(
    (input: HTMLInputElement) => Number(input.max) - Number(input.min),
  );
  expect(Number(await scrubber.getAttribute('max'))).toBeGreaterThan(claudeEnd);
  await page.clock.install();
  await timeline(page).getByRole('button', { name: 'Play', exact: true }).click();
  await page.clock.fastForward(sharedDuration + 100);
  await expect(timeline(page).getByRole('button', { name: 'Play', exact: true })).toBeVisible();
  await expect(scrubber).toHaveValue(String(claudeEnd));

  await claudeWrite.click();
  await expect(claudeWrite).toBeFocused();
  await expect(page.getByRole('region', { name: 'Event inspector' })).toContainText('src/index.ts');

  await timeline(page).getByRole('button', { name: codexLabel, exact: true }).click();
  expect(await page.evaluate((id) => window.api.codex.close({ id: id! }), codexIds.session)).toBe(
    true,
  );
  await expect(timeline(page)).toContainText('Replay · read-only');
  await expect(timeline(page).getByRole('button', { name: codexLabel, exact: true })).toContainText(
    'Closed',
  );
  await timeline(page).getByRole('button', { name: claudeLabel, exact: true }).click();
  await expect(scrubber).toHaveAttribute('max', String(claudeEnd));

  await app.close();
  ({ app, page } = await launchApp(options));
  await selectFolder(page, 'ClaudeTree');
  await loadHistory(page, claudePrompt);
  const claudeWrites = await savedWrites(page, 'claude');
  await selectFolder(page, 'CodexTree');
  await sessionDock(page).getByRole('combobox', { name: 'Agent' }).selectOption('codex');
  await loadHistory(page, codexPrompt);
  await expect(
    lane(page, claudeLabel).getByRole('button', { name: 'Write · src/index.ts' }),
  ).toHaveCount(1);
  await expect(
    lane(page, codexLabel).getByRole('button', { name: 'apply_patch · src/index.ts' }),
  ).toHaveCount(2);
  const codexWrites = await savedWrites(page, 'codex');
  expect([claudeWrites, codexWrites]).toEqual(
    ['claude', 'codex'].map((provider) => [
      expect.objectContaining({ provider, file: { path: 'src/index.ts', external: false } }),
    ]),
  );
  expect(claudeWrites![0]!.sessionId).not.toBe(codexWrites![0]!.sessionId);
  await sessionDock(page).getByRole('button', { name: 'Resume session' }).click();
  await expect(sessionDock(page).getByRole('textbox', { name: 'Message Codex' })).toBeEnabled();
  await expect(lane(page, claudeLabel).getByRole('button', { name: 'Turn completed' })).toHaveCount(
    1,
  );
});

test('disables Git for a turn in another workspace of the same worktree only', async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'cc-worktree-busy-')));
  const { claude, codex } = await setup(root);
  await writeFile(join(claude, 'root-change.txt'), 'unstaged');
  await writeFile(join(codex, 'linked-change.txt'), 'unstaged');
  let page: Page;
  ({ app, page } = await launchApp({
    userDataDir: join(root, 'user-data'),
    env: await fakeEnv(root),
  }));
  const dock = sessionDock(page);
  const git = page.getByTestId('view-git');
  const stage = (file: string) => git.getByRole('button', { name: `Stage ${file}`, exact: true });

  await openFolder(app, page, join(claude, 'src'));
  await send(page, 'Claude', claudePrompt);
  await expect(dock.getByRole('region', { name: 'Allow Write?' })).toBeVisible();
  await openFolder(app, page, claude);
  await page.getByRole('link', { name: 'Git', exact: true }).click();
  await expect(stage('root-change.txt')).toBeDisabled();

  await openFolder(app, page, codex);
  await page.getByRole('link', { name: 'Git', exact: true }).click();
  await expect(stage('linked-change.txt')).toBeEnabled();

  await selectFolder(page, 'src');
  const stop = dock.getByRole('button', { name: 'Stop', exact: true });
  await stop.click();
  await expect(stop).toHaveCount(0);
  await selectFolder(page, 'ClaudeTree');
  await expect(stage('root-change.txt')).toBeEnabled();

  await send(page, 'Claude', claudePrompt);
  await expect(dock.getByRole('region', { name: 'Allow Write?' })).toBeVisible();
  await selectFolder(page, 'src');
  // The Git panel requires a repository root for writes, so assert the read-only status directly.
  const busy = () =>
    page.evaluate(async () => {
      const { active } = await window.api.workspace.getState();
      return window.api.git.worktreeBusy({ workspaceId: active!.id });
    });
  await expect.poll(busy).toBe(true);
  await selectFolder(page, 'ClaudeTree');
  await stop.click();
  await expect(stop).toHaveCount(0);
  await selectFolder(page, 'src');
  await expect.poll(busy).toBe(false);
});

test('refreshes Git when a turn starts and ends in another window', async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'cc-worktree-windows-')));
  const { claude } = await setup(root);
  await writeFile(join(claude, 'root-change.txt'), 'unstaged');
  let page: Page;
  ({ app, page } = await launchApp({
    userDataDir: join(root, 'user-data'),
    env: await fakeEnv(root),
  }));
  await openFolder(app, page, claude);
  await page.getByRole('link', { name: 'Git', exact: true }).click();
  const stage = page.getByRole('button', { name: 'Stage root-change.txt', exact: true });
  await expect(stage).toBeEnabled();

  const nextWindow = app.waitForEvent('window');
  await app.evaluate(() => {
    (
      globalThis as typeof globalThis & { __ccFaults: { openWindow(): void } }
    ).__ccFaults.openWindow();
  });
  const second = await nextWindow;
  await expect(second.getByTestId('status-bar')).toContainText('ClaudeTree');
  await second.getByRole('link', { name: 'Live', exact: true }).click();
  await send(second, 'Claude', claudePrompt);
  await expect(sessionDock(second).getByRole('region', { name: 'Allow Write?' })).toBeVisible();
  await expect(stage).toBeDisabled();

  await sessionDock(second).getByRole('button', { name: 'Stop', exact: true }).click();
  await expect(stage).toBeEnabled();
});

test('writes and replays two worktrees with the signed-in CLIs', async () => {
  test.skip(process.env.CC_REAL_LIVE_SESSIONS !== '1', 'Uses the local Claude and Codex accounts');
  test.setTimeout(240_000);
  root = await realpath(await mkdtemp(join(tmpdir(), 'cc-live-real-')));
  const { claude, codex } = await setup(root);
  const claudeTask =
    'Use Edit to change only src/index.ts so its entire content is: export const writer = "Claude"; Then reply DONE.';
  const codexTask =
    'Use a PowerShell command to overwrite only src/index.ts with this single line: export const writer = "Codex"; Then reply DONE.';
  const options = { userDataDir: join(root, 'user-data') };
  let page: Page;
  ({ app, page } = await launchApp(options));
  const dock = sessionDock(page);
  const approve = dock.getByRole('button', { name: 'Approve', exact: true });
  const completed = (label: string) =>
    lane(page, label).getByRole('button', { name: 'Turn completed' });

  await openFolder(app, page, codex);
  await dock.getByRole('combobox', { name: 'Agent' }).selectOption('codex');
  await dock.getByRole('button', { name: 'Configure Codex' }).click();
  await dock
    .getByRole('combobox', { name: 'Model' })
    .selectOption(process.env.CC_REAL_CODEX_MODEL ?? 'gpt-6-luna', { timeout: 30_000 });
  await dock.getByRole('combobox', { name: 'Effort' }).selectOption('low');
  await send(page, 'Codex', codexTask);
  await expect(approve).toBeVisible({ timeout: 50_000 });

  await openFolder(app, page, claude);
  await send(page, 'Claude', claudeTask);
  await expect(approve.or(completed(claudeLabel)).first()).toBeVisible({ timeout: 60_000 });
  if (await approve.isVisible()) await approve.click();
  await expect(completed(claudeLabel)).toHaveCount(1, { timeout: 50_000 });
  expect((await readFile(join(claude, 'src/index.ts'), 'utf8')).trim()).toBe(
    'export const writer = "Claude";',
  );
  expect(await readFile(join(codex, 'src/index.ts'), 'utf8')).toBe(initial);

  const codexSession = timeline(page).getByRole('button', { name: codexLabel, exact: true });
  await expect(codexSession).toContainText('Approval needed');
  await codexSession.click();
  await expect(approve).toBeVisible();
  await dock.getByRole('button', { name: 'Stop', exact: true }).click();
  await expect(dock.getByRole('button', { name: 'Send', exact: true })).toBeVisible();
  expect(await readFile(join(codex, 'src/index.ts'), 'utf8')).toBe(initial);
  await send(page, 'Codex', codexTask);
  await expect(approve).toBeVisible({ timeout: 50_000 });
  await approve.click();
  await expect(completed(codexLabel)).toHaveCount(1, { timeout: 50_000 });
  expect((await readFile(join(codex, 'src/index.ts'), 'utf8')).trim()).toBe(
    'export const writer = "Codex";',
  );
  expect((await readFile(join(claude, 'src/index.ts'), 'utf8')).trim()).toBe(
    'export const writer = "Claude";',
  );

  await app.close();
  ({ app, page } = await launchApp(options));
  await selectFolder(page, 'ClaudeTree');
  await loadHistory(page, 'Use Edit to change only src/index.ts');
  await selectFolder(page, 'CodexTree');
  await sessionDock(page).getByRole('combobox', { name: 'Agent' }).selectOption('codex');
  await loadHistory(page, 'Use a PowerShell command to overwrite only src/index.ts');
  for (const label of [claudeLabel, codexLabel]) {
    await expect(lane(page, label).getByRole('button', { name: 'Turn completed' })).toHaveCount(1);
    await expect(
      lane(page, label)
        .getByRole('button', { name: /src\/index\.ts/i })
        .first(),
    ).toBeVisible();
  }
});
