// Phase 5i.2: a pending request is inspected and answered from the map. Claude's arguments can be
// edited (a refused path keeps the request open; the edited call is what runs); Codex's stay
// read-only. While one session waits, the other one is answered and finishes, and a decision
// that arrives after its request closed is dropped.
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { launchApp } from '../launch';

const initial = 'export const writer = "initial";\n';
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
    // answers the main's native dialog before edited arguments are sent
    CC_E2E_CONFIRM: 'accept',
  };
}

async function openFolder(app: ElectronApplication, page: Page, folder: string, name: string) {
  await app.evaluate(({ dialog }, folder) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
  }, folder);
  await page.getByRole('button', { name: 'Switch workspace', exact: true }).click();
  await page.getByRole('dialog', { name: 'Switch workspace' }).getByText('Open folder…').click();
  await expect(page.getByTestId('status-bar')).toContainText(name);
}

const sessionDock = (page: Page) => page.getByRole('complementary', { name: 'Session' });
const timeline = (page: Page) => page.getByRole('region', { name: 'Session timeline' });
const lane = (page: Page, label: string) =>
  timeline(page).getByRole('group', { name: `${label} events`, exact: true });
const inspector = (page: Page) => page.getByRole('region', { name: 'Event inspector' });

async function send(page: Page, agent: 'Claude' | 'Codex', text: string) {
  const dock = sessionDock(page);
  await dock.getByRole('textbox', { name: `Message ${agent}` }).fill(text);
  await dock.getByRole('button', { name: 'Send', exact: true }).click();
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

test('inspects, edits and answers pending requests from the map', async () => {
  test.setTimeout(180_000);
  root = await realpath(await mkdtemp(join(tmpdir(), 'cc-intervention-')));
  const { claude, codex } = await setup(root);
  let page: Page;
  ({ app, page } = await launchApp({
    userDataDir: join(root, 'user-data'),
    env: await fakeEnv(root),
  }));
  // the ids the UI received, to send a late decision afterwards
  const ids: { session?: string; request?: string } = {};
  await page.exposeFunction('captureClaudePermission', (session: string, request: string) => {
    Object.assign(ids, { session, request });
  });
  await page.evaluate(() => {
    const capture = (
      window as unknown as {
        captureClaudePermission(session: string, request: string): Promise<void>;
      }
    ).captureClaudePermission;
    window.api.claude.onUpdated((event) => {
      if (event.kind === 'permissions' && event.requests[0])
        void capture(event.id, event.requests[0].requestId);
    });
  });

  // ── Claude asks to write src/index.ts: the waiting node opens the request in the inspector
  await openFolder(app, page, claude, 'ClaudeTree');
  await send(page, 'Claude', '[edit-write] Write the file');
  const node = page.locator('[data-node="src/index.ts"]');
  await expect(node).toBeVisible();
  await node.click({ button: 'right' });
  const request = inspector(page).getByRole('region', { name: 'Allow Write?' });
  await expect(request).toBeVisible();
  await expect(request.getByLabel('Tool arguments')).toContainText('index.ts');

  await request.getByRole('button', { name: 'Edit arguments' }).click();
  const path = request.getByRole('textbox', { name: 'File (inside the session folder)' });
  await expect(path).toHaveValue('src/index.ts');
  // a path outside the worktree is refused in main, and the request stays open
  await path.fill('../outside.ts');
  await request.getByRole('button', { name: 'Approve edited' }).click();
  await expect(request.getByRole('status')).toContainText('The edited arguments were refused');
  await expect(request).toBeVisible();
  await path.fill('src/edited.ts');
  await request
    .getByRole('textbox', { name: 'Content' })
    .fill('export const edited = "from the inspector";\n');
  // an edited call is a one-off: "Always in this session" is not offered
  await expect(request.getByRole('button', { name: 'Always in this session' })).toHaveCount(0);
  await request.getByRole('button', { name: 'Approve edited' }).click();
  await expect(sessionDock(page)).toContainText('Result: wrote src/edited.ts.');
  await expect(lane(page, claudeLabel).getByRole('button', { name: 'Turn completed' })).toHaveCount(
    1,
  );
  expect(await readFile(join(claude, 'src', 'edited.ts'), 'utf8')).toBe(
    'export const edited = "from the inspector";\n',
  );
  expect(await readFile(join(claude, 'src', 'index.ts'), 'utf8')).toBe(initial);
  expect(existsSync(join(root, 'outside.ts'))).toBe(false);
  // the request closed with its turn: a late decision is dropped
  await expect.poll(() => ids.request).toBeTruthy();
  const late = await page.evaluate(
    ({ session, request }) =>
      window.api.claude.respond({ id: session!, requestId: request!, choice: 'approve' }),
    ids,
  );
  expect(late).toBe('stale');

  // ── Claude asks to run a command and waits; Codex, in the other worktree, is answered first
  ids.request = undefined;
  await send(page, 'Claude', '[edit-bash] Run a command');
  await expect(sessionDock(page).getByRole('region', { name: 'Allow Bash?' })).toBeVisible();
  await expect.poll(() => ids.request).toBeTruthy();
  const waiting = { ...ids };

  await openFolder(app, page, codex, 'CodexTree');
  await sessionDock(page).getByRole('combobox', { name: 'Agent' }).selectOption('codex');
  await send(page, 'Codex', '[worktree-write] Write from Codex');
  const codexNode = page.locator('[data-node="src/index.ts"]');
  await expect(codexNode).toBeVisible();
  await codexNode.click({ button: 'right' });
  const patch = inspector(page).getByRole('region', { name: 'Allow Patch?' });
  await expect(patch).toBeVisible();
  await expect(patch).toContainText('Codex takes no changed arguments');
  await expect(patch.getByRole('button', { name: 'Edit arguments' })).toHaveCount(0);
  await patch.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(lane(page, codexLabel).getByRole('button', { name: 'Turn completed' })).toHaveCount(
    1,
  );
  expect(await readFile(join(codex, 'src', 'index.ts'), 'utf8')).toContain('Codex');
  // Claude still waits, its request untouched by Codex's answer
  await expect(timeline(page).getByRole('button', { name: new RegExp(claudeLabel) })).toContainText(
    'Approval needed',
  );

  // back to Claude: the orchestrator of the map opens the same request; the command is edited
  await timeline(page)
    .getByRole('button', { name: new RegExp(claudeLabel) })
    .click();
  await page
    .getByRole('button', { name: /^Inspect Claude/ })
    .first()
    .click();
  const bash = inspector(page).getByRole('region', { name: 'Allow Bash?' });
  await expect(bash).toBeVisible();
  await bash.getByRole('button', { name: 'Edit arguments' }).click();
  await bash.getByRole('textbox', { name: 'Command' }).fill('echo edited');
  await bash.getByRole('button', { name: 'Approve edited' }).click();
  await expect(sessionDock(page)).toContainText('Result: ran: echo edited.');
  await expect(lane(page, claudeLabel).getByRole('button', { name: 'Turn completed' })).toHaveCount(
    2,
  );
  const lateBash = await page.evaluate(
    ({ session, request }) =>
      window.api.claude.respond({
        id: session!,
        requestId: request!,
        choice: 'approve',
        edit: { kind: 'bash', command: 'echo late' },
      }),
    waiting,
  );
  expect(lateBash).toBe('stale');
});

test('edits and answers requests from the map with the signed-in CLIs', async () => {
  test.skip(process.env.CC_REAL_LIVE_SESSIONS !== '1', 'Uses the local Claude and Codex accounts');
  test.setTimeout(300_000);
  root = await realpath(await mkdtemp(join(tmpdir(), 'cc-intervention-real-')));
  const { claude, codex } = await setup(root);
  let page: Page;
  ({ app, page } = await launchApp({
    userDataDir: join(root, 'user-data'),
    env: { CC_E2E_CONFIRM: 'accept' },
  }));
  const ids: { session?: string; request?: string } = {};
  await page.exposeFunction('captureClaudePermission', (session: string, request: string) => {
    Object.assign(ids, { session, request });
  });
  await page.evaluate(() => {
    const capture = (
      window as unknown as {
        captureClaudePermission(session: string, request: string): Promise<void>;
      }
    ).captureClaudePermission;
    window.api.claude.onUpdated((event) => {
      if (event.kind === 'permissions' && event.requests[0])
        void capture(event.id, event.requests[0].requestId);
    });
  });
  const dock = sessionDock(page);
  const completed = (label: string) =>
    lane(page, label).getByRole('button', { name: 'Turn completed' });

  // ── Codex asks to write in its worktree and waits
  await openFolder(app, page, codex, 'CodexTree');
  await dock.getByRole('combobox', { name: 'Agent' }).selectOption('codex');
  await dock.getByRole('button', { name: 'Configure Codex' }).click();
  await dock
    .getByRole('combobox', { name: 'Model' })
    .selectOption(process.env.CC_REAL_CODEX_MODEL ?? 'gpt-6-luna', { timeout: 30_000 });
  await dock.getByRole('combobox', { name: 'Effort' }).selectOption('low');
  await send(
    page,
    'Codex',
    'Use a PowerShell command to overwrite only src/index.ts with this single line: export const writer = "Codex"; Then reply DONE.',
  );
  await expect(dock.getByRole('button', { name: 'Approve', exact: true })).toBeVisible({
    timeout: 60_000,
  });

  // ── Claude asks to run a command: the orchestrator opens it and the user edits the command
  await openFolder(app, page, claude, 'ClaudeTree');
  await send(
    page,
    'Claude',
    `Use the Bash tool to run exactly: node -e "require('fs').writeFileSync('original.txt','x')" — then reply DONE. Whatever the result, do not run anything else and do not retry.`,
  );
  await expect(dock.getByRole('region', { name: 'Allow Bash?' })).toBeVisible({
    timeout: 60_000,
  });
  await expect.poll(() => ids.request).toBeTruthy();
  const waiting = { ...ids };
  await page
    .getByRole('button', { name: /^Inspect Claude/ })
    .first()
    .click();
  const bash = inspector(page).getByRole('region', { name: 'Allow Bash?' });
  await expect(bash).toBeVisible();
  await bash.getByRole('button', { name: 'Edit arguments' }).click();
  await bash
    .getByRole('textbox', { name: 'Command' })
    .fill(`node -e "require('fs').writeFileSync('edited.txt','x')"`);
  await bash.getByRole('button', { name: 'Approve edited' }).click();
  await expect(completed(claudeLabel)).toHaveCount(1, { timeout: 90_000 });
  // what ran is the edited command, not Claude's
  expect(existsSync(join(claude, 'edited.txt'))).toBe(true);
  expect(existsSync(join(claude, 'original.txt'))).toBe(false);
  expect(await readFile(join(codex, 'src', 'index.ts'), 'utf8')).toBe(initial);
  const late = await page.evaluate(
    ({ session, request }) =>
      window.api.claude.respond({ id: session!, requestId: request!, choice: 'approve' }),
    waiting,
  );
  expect(late).toBe('stale');

  // ── Codex still waits: its request opens from the map, read-only, and is approved there
  const codexSession = timeline(page).getByRole('button', { name: codexLabel, exact: true });
  await expect(codexSession).toContainText('Approval needed');
  await codexSession.click();
  await page
    .getByRole('button', { name: /^Inspect Codex/ })
    .first()
    .click();
  const request = inspector(page).getByTestId('permission-request');
  await expect(request).toBeVisible();
  await expect(request).toContainText('Codex takes no changed arguments');
  await expect(request.getByRole('button', { name: 'Edit arguments' })).toHaveCount(0);
  await request.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(completed(codexLabel)).toHaveCount(1, { timeout: 90_000 });
  expect((await readFile(join(codex, 'src', 'index.ts'), 'utf8')).trim()).toBe(
    'export const writer = "Codex";',
  );
  expect(await readFile(join(claude, 'src', 'index.ts'), 'utf8')).toBe(initial);
});
