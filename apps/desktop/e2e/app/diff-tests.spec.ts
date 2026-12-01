// Phase 5i.1: the diff of a file and the test suite of a session, from the map node, on two Git
// worktrees where Claude and Codex change the same relative path. The suite fails only where the
// file says "Codex", so its outcome also shows which worktree it ran in.
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { launchApp } from '../launch';

const initial = 'export const writer = "initial";\n';
const claudePrompt = '[worktree-write] Write from Claude';
const codexPrompt = '[worktree-write] Write from Codex';
const claudeLabel = 'Claude · ClaudeTree · claude-fixture';
const codexLabel = 'Codex · CodexTree · codex-fixture';
const codexInClaudeTree = 'Codex · ClaudeTree · claude-fixture';
const testScript = [
  "const { readFileSync } = require('node:fs');",
  "const ok = !readFileSync('src/index.ts', 'utf8').includes('Codex');",
  "console.log(ok ? ' Tests  1 passed (1)' : ' Tests  1 failed | 0 passed (1)');",
  'process.exit(ok ? 0 : 1);',
  '',
].join('\n');

async function setup(root: string) {
  const claude = join(root, 'ClaudeTree');
  const codex = join(root, 'CodexTree');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: claude, windowsHide: true });
  await mkdir(join(claude, 'src'), { recursive: true });
  await writeFile(join(claude, 'src', 'index.ts'), initial);
  await writeFile(join(claude, 'test.js'), testScript);
  await writeFile(
    join(claude, 'package.json'),
    JSON.stringify({ name: 'fixture', private: true, scripts: { test: 'node test.js' } }),
  );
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
    // answers the native dialog that allows a test suite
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
const inspector = (page: Page) => page.getByRole('region', { name: 'Event inspector' });

async function write(page: Page, agent: 'Claude' | 'Codex', label: string) {
  const dock = sessionDock(page);
  await dock
    .getByRole('textbox', { name: `Message ${agent}` })
    .fill(agent === 'Claude' ? claudePrompt : codexPrompt);
  await dock.getByRole('button', { name: 'Send', exact: true }).click();
  const approval = dock.getByRole('region', {
    name: agent === 'Claude' ? 'Allow Write?' : 'Allow Patch?',
  });
  await approval.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(lane(page, label).getByRole('button', { name: 'Turn completed' })).not.toHaveCount(
    0,
  );
}

/** Opens the menu of the file's map node: the inspector, with the session's diff and tests. */
async function inspectFile(page: Page) {
  const node = page.locator('[data-node="src/index.ts"]');
  await expect(node).toBeVisible();
  await node.click({ button: 'right' });
  await expect(inspector(page).getByRole('button', { name: 'Show diff' })).toBeVisible();
}

async function showDiff(page: Page) {
  await inspector(page).getByRole('button', { name: 'Show diff' }).click();
  const diff = inspector(page).getByTestId('session-diff');
  await expect(diff).toContainText('-export const writer = "initial";');
  return diff;
}

async function runTests(page: Page) {
  await inspector(page).getByRole('button', { name: 'Run tests' }).click();
  const suites = inspector(page).getByRole('list', { name: 'Test suites' });
  await expect(suites).toContainText('npm run test');
  await suites.getByRole('button', { name: /^(Allow and run|Run)$/ }).click();
  await expect(inspector(page).getByRole('status')).toContainText('npm run test started');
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

test('opens the diff and runs the tests of each session in its own worktree', async () => {
  test.setTimeout(180_000);
  root = await realpath(await mkdtemp(join(tmpdir(), 'cc-diff-tests-')));
  const { claude, codex } = await setup(root);
  let page: Page;
  ({ app, page } = await launchApp({
    userDataDir: join(root, 'user-data'),
    env: await fakeEnv(root),
  }));

  // Claude changes src/index.ts in its worktree
  await openFolder(app, page, claude, 'ClaudeTree');
  await write(page, 'Claude', claudeLabel);
  await inspectFile(page);
  const claudeDiff = await showDiff(page);
  await expect(claudeDiff).toContainText('+export const writer = "Claude";');
  await expect(inspector(page).getByTestId('diff-mixed')).toHaveCount(0);
  await runTests(page);
  await expect(
    lane(page, claudeLabel).getByRole('button', { name: /^Tests passed · test · ClaudeTree/ }),
  ).toHaveCount(1);

  // Codex changes the same relative path in the other worktree
  await openFolder(app, page, codex, 'CodexTree');
  await sessionDock(page).getByRole('combobox', { name: 'Agent' }).selectOption('codex');
  await write(page, 'Codex', codexLabel);
  await inspectFile(page);
  const codexDiff = await showDiff(page);
  await expect(codexDiff).toContainText('+export const writer = "Codex";');
  await expect(codexDiff).not.toContainText('Claude');
  await runTests(page);
  // the suite ran in CodexTree: it fails there, and only Codex's lane shows it
  await expect(
    lane(page, codexLabel).getByRole('button', {
      name: /^Tests failed · test · CodexTree · 0 passed, 1 failed/,
    }),
  ).toHaveCount(1);
  await expect(lane(page, claudeLabel).getByRole('button', { name: /^Tests failed/ })).toHaveCount(
    0,
  );
  await expect(lane(page, claudeLabel).getByRole('button', { name: /^Tests passed/ })).toHaveCount(
    1,
  );

  // Codex now writes the same file in Claude's worktree: Claude's diff is not Claude's alone
  await selectFolder(page, 'ClaudeTree');
  await sessionDock(page).getByRole('combobox', { name: 'Agent' }).selectOption('codex');
  await write(page, 'Codex', codexInClaudeTree);
  await timeline(page)
    .getByRole('button', { name: new RegExp(claudeLabel) })
    .click();
  await expect(sessionDock(page).getByRole('textbox', { name: 'Message Claude' })).toBeVisible();
  await inspectFile(page);
  await expect(inspector(page).getByTestId('diff-mixed')).toHaveText(
    'Changed by more than one session in this turn.',
  );
  const mixed = await showDiff(page);
  await expect(mixed).toContainText('+export const writer = "Codex";');
  await expect(inspector(page).getByTestId('diff-mixed')).toBeVisible();
});
