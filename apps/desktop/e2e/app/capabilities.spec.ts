import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, test, type ElectronApplication } from '@playwright/test';
import { launchApp } from '../launch';

const FAKE_CODEX = resolve(__dirname, '../../../../packages/fixtures/bin/fake-codex.mjs');
const SNAPSHOT_VERSION = '0.171.0-alpha.13.2';
let root: string;
let app: ElectronApplication | undefined;

test.skip(process.platform !== 'win32', 'Agent CLI discovery targets Windows');

test.beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'cc-capabilities-e2e-'));
});

test.afterEach(async () => {
  await app?.close();
  app = undefined;
  await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

async function start(version = SNAPSHOT_VERSION) {
  const profile = join(root, 'profile');
  const bin = join(root, 'bin');
  const cli = join(bin, 'node_modules', '@openai', 'codex', 'bin');
  await mkdir(profile);
  await mkdir(cli, { recursive: true });
  await writeFile(join(bin, 'codex.cmd'), '@rem Stand-in for the npm shim\r\n');
  await writeFile(
    join(cli, 'codex.js'),
    [
      "if (process.argv[2] === '--version') console.log('codex-cli ' + process.env.FAKE_CODEX_VERSION);",
      'else import(' + JSON.stringify(pathToFileURL(FAKE_CODEX).href) + ');',
    ].join('\n'),
  );
  const at = new Date().toISOString();
  const entry = (kind: string, id: string, label: string, firstRevision: number) => ({
    agent: 'codex',
    kind,
    id,
    label,
    firstSeen: { version: SNAPSHOT_VERSION, at },
    changedAt: at,
    firstRevision,
    changedRevision: firstRevision,
    tags: [],
  });
  await writeFile(
    join(profile, 'capabilities.json'),
    JSON.stringify({
      v: 2,
      revision: 3,
      agents: [
        {
          agent: 'codex',
          state: 'ready',
          version: SNAPSHOT_VERSION,
          readAt: at,
          seenAt: at,
          seenRevision: 1,
        },
      ],
      entries: [
        {
          ...entry('feature', 'preview', 'Artifact preview', 2),
          description: 'Render a local preview.',
        },
        {
          ...entry('model', 'updated-model', 'Updated model', 1),
          changedRevision: 3,
        },
        {
          ...entry('skill', 'deprecated-skill', 'Retired skill', 1),
          changedRevision: 3,
          removedAt: at,
        },
      ],
    }),
  );

  const running = await launchApp({
    userDataDir: profile,
    env: {
      Path: [
        bin,
        dirname(process.execPath),
        join(process.env.SystemRoot ?? 'C:/Windows', 'System32'),
      ].join(delimiter),
      FAKE_CODEX_VERSION: version,
    },
  });
  app = running.app;
  return running.page;
}

test('shows news and empty states, filters inventory, and persists mark as seen', async () => {
  const testInfo = test.info();
  const page = await start();
  const activity = page.getByTestId('activity-bar');
  const link = activity.getByRole('link', { name: /News & capabilities/ });
  await expect(link).toHaveAccessibleName('News & capabilities, 3 unseen');
  await page.keyboard.press('Control+8');
  await expect(page).toHaveURL(/#\/capabilities$/);

  const news = page.getByRole('region', { name: "What's new" });
  const inventory = page.getByRole('region', { name: 'Capability inventory' });
  await expect(news.getByRole('listitem').filter({ hasText: 'Artifact preview' })).toContainText(
    'New',
  );
  await expect(news.getByRole('listitem').filter({ hasText: 'Updated model' })).toContainText(
    'Changed',
  );
  await expect(news.getByRole('listitem').filter({ hasText: 'Retired skill' })).toContainText(
    'Removed',
  );
  await expect(inventory.getByText('CLI unavailable', { exact: true })).toBeVisible();
  await expect(news.getByText(/release notes from the web are unavailable/i)).toBeVisible();

  const window = await app!.browserWindow(page);
  await window.evaluate((win) => win.setContentSize(960, 600));
  for (const theme of ['dark', 'light']) {
    await page.keyboard.press('Control+k');
    await page.getByTestId('cmd-theme-' + theme).click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    expect(
      await page.getByTestId('view-capabilities').evaluate((view) => view.scrollWidth),
    ).toBeLessThanOrEqual(
      await page.getByTestId('view-capabilities').evaluate((view) => view.clientWidth),
    );
    const path = testInfo.outputPath('capabilities-' + theme + '.png');
    await page.screenshot({ path });
    await testInfo.attach('capabilities-' + theme, { path, contentType: 'image/png' });
  }

  await inventory.getByRole('combobox', { name: 'Agent' }).selectOption('codex');
  await inventory.getByRole('combobox', { name: 'Capability type' }).selectOption('feature');
  const search = inventory.getByRole('searchbox', { name: 'Search capabilities' });
  await search.fill('local preview');
  await expect(inventory.getByText('Artifact preview')).toBeVisible();
  await expect(inventory.getByText('Since ' + SNAPSHOT_VERSION)).toBeVisible();
  await search.fill('something missing');
  await expect(inventory.getByText('No capabilities match these filters.')).toBeVisible();

  const markSeen = news.getByRole('button', { name: 'Mark as seen' });
  await markSeen.focus();
  await page.keyboard.press('Enter');
  await expect(news.getByRole('heading', { name: "What's new" })).toBeFocused();
  await expect(news.getByText(/You're up to date/)).toBeVisible();
  await expect(link).toHaveAccessibleName('News & capabilities');
  await page.reload();
  await expect(news.getByText(/You're up to date/)).toBeVisible();
  await expect(link).toHaveAccessibleName('News & capabilities');

  await page.keyboard.press('Control+1');
  await page.keyboard.press('Control+k');
  await page.getByTestId('cmd-go-capabilities').click();
  await expect(page).toHaveURL(/#\/capabilities$/);
});

test('shows a status link when the installed CLI reports a different version', async () => {
  const page = await start('0.172.0');
  const notice = page.getByTestId('status-bar').getByRole('link', { name: /Codex CLI updated/ });
  await expect(notice).toBeVisible();
  await expect(notice).toHaveAttribute('title', /0\.172\.0/);
  await notice.click();
  await expect(page).toHaveURL(/#\/capabilities$/);
  await expect(
    page.getByRole('region', { name: "What's new" }).getByText('0.172.0', { exact: true }),
  ).toBeVisible();
  await expect(notice).toHaveCount(0);
});

test('clears the version notice when opening capabilities with the keyboard', async () => {
  const page = await start('0.172.0');
  const notice = page.getByTestId('status-bar').getByRole('link', { name: /Codex CLI updated/ });
  await expect(notice).toBeVisible();
  await page.keyboard.press('Control+8');
  await expect(page).toHaveURL(/#\/capabilities$/);
  await page.keyboard.press('Control+1');
  await expect(page).toHaveURL(/#\/live$/);
  await expect(notice).toHaveCount(0);
});
