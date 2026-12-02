// A Codex session end to end, without the real service: the app finds a `codex` npm shim on PATH
// whose bin/codex.js is the fake `codex app-server`, which speaks the real JSON-RPC and plays
// scripted turns. The renderer drives it through window.api.codex, as the chat will (phase 5f.2).
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, test as base, type ElectronApplication, type Page } from '@playwright/test';
import { launchApp } from '../launch';

// Playwright loads specs as CommonJS: the fixtures package (ESM) is located by path instead.
const FAKE_CODEX = resolve(__dirname, '../../../../packages/fixtures/bin/fake-codex.mjs');

const test = base.extend<{ realCli: boolean }>({
  realCli: [false, { option: true }],
});

let app: ElectronApplication;
let page: Page;
let fixture: string;
let log: string;

test.skip(process.platform !== 'win32', 'The Codex session targets Windows');

test.beforeEach(async ({ realCli }) => {
  fixture = await mkdtemp(join(tmpdir(), 'cc-codex-e2e-'));
  const bin = join(fixture, 'bin');
  if (!realCli) {
    const cli = join(bin, 'node_modules', '@openai', 'codex', 'bin');
    await mkdir(cli, { recursive: true });
    await writeFile(
      join(bin, 'codex.cmd'),
      '@rem npm shim stand-in: the app runs codex.js with node\r\n',
    );
    await writeFile(
      join(cli, 'codex.js'),
      `import(${JSON.stringify(pathToFileURL(FAKE_CODEX).href)});\n`,
    );
  }
  await mkdir(join(fixture, 'Project'));
  const workspace = await realpath(join(fixture, 'Project'));
  log = join(fixture, 'sent.jsonl');
  ({ app, page } = await launchApp({
    userDataDir: join(fixture, 'user-data'),
    env: realCli
      ? undefined
      : {
          Path: `${bin};${process.env.Path ?? process.env.PATH ?? ''}`,
          FAKE_CODEX_LOG: log,
          // the E2E build answers the main's Full access dialog (phase 5j.1)
          CC_E2E_CONFIRM: 'accept',
        },
  }));
  await app.evaluate(({ dialog }, folder) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
  }, workspace);
  await page.getByRole('button', { name: 'Switch workspace', exact: true }).click();
  await page.getByRole('dialog', { name: 'Switch workspace' }).getByText('Open folder…').click();
  await expect(page.getByTestId('status-bar')).toContainText('Project');
});

test.afterEach(async () => {
  await app?.close();
  await rm(fixture, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

const sentRequests = async () =>
  (await readFile(log, 'utf8'))
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as { method?: string; params?: Record<string, unknown> });

test('writes the fixture file only after approving the Codex patch', async () => {
  const source = join(fixture, 'Project', 'src');
  const file = join(source, 'index.ts');
  const initial = 'export const writer = "initial";\n';
  await mkdir(source);
  await writeFile(file, initial);

  const dock = page.getByRole('complementary', { name: 'Session' });
  await dock.getByRole('combobox', { name: 'Agent' }).selectOption('codex');
  await dock.getByRole('textbox', { name: 'Message Codex' }).fill('[worktree-write] Test Codex');
  await dock.getByRole('button', { name: 'Send', exact: true }).click();
  const request = dock.getByRole('region', { name: 'Allow Patch?' });
  await expect(request.getByLabel('Tool arguments')).toContainText('index.ts');
  expect(await readFile(file, 'utf8')).toBe(initial);

  await request.getByRole('button', { name: 'Approve', exact: true }).click();
  const timeline = page.getByRole('region', { name: 'Session timeline' });
  await expect(timeline.getByRole('button', { name: 'apply_patch · src/index.ts' })).toBeVisible();
  await expect(timeline).toContainText('Turn completed');
  expect(await readFile(file, 'utf8')).toBe('export const writer = "Codex";\n');
});

test('applies Accept edits and Full access from the next turn', async () => {
  const source = join(fixture, 'Project', 'src');
  const file = join(source, 'index.ts');
  await mkdir(source);
  await writeFile(file, 'export const writer = "initial";\n');
  const dock = page.getByRole('complementary', { name: 'Session' });
  const access = dock.getByRole('combobox', { name: 'Access' });
  const completed = page
    .getByRole('region', { name: 'Session timeline' })
    .getByRole('button', { name: 'Turn completed', exact: true });
  const send = async (text: string, count: number) => {
    await dock.getByRole('textbox', { name: 'Message Codex' }).fill(text);
    await dock.getByRole('button', { name: 'Send', exact: true }).click();
    await expect(completed).toHaveCount(count);
  };

  await dock.getByRole('combobox', { name: 'Agent' }).selectOption('codex');
  await dock.getByRole('button', { name: 'Configure Codex' }).click();
  await expect(access).toHaveValue('manual');
  await access.selectOption('auto-edit');
  // a patch inside the workspace applies without a prompt
  await send('[worktree-write] Accept edits', 1);
  await expect(dock.getByRole('region', { name: 'Allow Patch?' })).toHaveCount(0);
  expect(await readFile(file, 'utf8')).toBe('export const writer = "Codex";\n');
  // a command still asks under Accept edits
  await dock.getByRole('textbox', { name: 'Message Codex' }).fill('[approve] command');
  await dock.getByRole('button', { name: 'Send', exact: true }).click();
  const command = dock.getByRole('region', { name: 'Allow Shell?' });
  await command.getByRole('button', { name: 'Deny', exact: true }).click();
  await expect(completed).toHaveCount(2);

  await access.selectOption('full');
  await expect(access).toHaveValue('full');
  await send('[approve] Full access', 3);
  await expect(dock.getByRole('region', { name: 'Allow Shell?' })).toHaveCount(0);

  const turns = (await sentRequests()).filter((m) => m.method === 'turn/start');
  expect(
    turns.map((t) => [
      t.params?.approvalPolicy,
      (t.params?.sandboxPolicy as { type?: string })?.type,
    ]),
  ).toEqual([
    ['untrusted', 'workspaceWrite'],
    ['untrusted', 'workspaceWrite'],
    ['never', 'dangerFullAccess'],
  ]);
});

test('uses the Codex chat, approval, live configuration and saved replay', async () => {
  const dock = page.getByRole('complementary', { name: 'Session' });
  const provider = dock.getByRole('combobox', { name: 'Agent' });
  const model = dock.getByRole('combobox', { name: 'Model' });
  const effort = dock.getByRole('combobox', { name: 'Effort' });
  const timeline = page.getByRole('region', { name: 'Session timeline' });
  const agents = page.getByRole('region', { name: 'Agents', exact: true });
  const inspector = page.getByRole('region', { name: 'Event inspector' });
  const mapConfig = page.getByRole('group', { name: 'Codex turn configuration' });
  const completed = timeline.getByRole('button', { name: 'Turn completed', exact: true });
  const send = async (text: string) => {
    await dock.getByRole('textbox', { name: 'Message Codex' }).fill(text);
    await dock.getByRole('button', { name: 'Send', exact: true }).click();
  };

  await dock.getByRole('textbox', { name: 'Message Claude' }).fill('Claude draft');
  await provider.selectOption('codex');
  await expect(dock.getByRole('textbox', { name: 'Message Codex' })).toBeEmpty();
  await dock.getByRole('button', { name: 'Configure Codex' }).click();
  await model.selectOption('gpt-6.2-sol');
  await effort.selectOption('low');
  await send('[approve] Read the project notes');
  const approval = dock.getByRole('region', { name: /^Allow / });
  await expect(approval.getByLabel('Tool arguments')).toContainText('notes.txt');
  await expect(provider).toBeEnabled();
  await approval.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(completed).toHaveCount(1);
  await expect(agents).toContainText('gpt-6.2-sol · low');
  await expect(timeline).toContainText('Codex');
  await expect(page.getByTestId('status-bar')).toContainText('Codex session');
  // the app-server runs in a Job Object (ADR 0022): the addon loads inside Electron
  const { groups } = (await page.evaluate(() => globalThis.window.api.errors.list())) as {
    groups: Array<{ name: string }>;
  };
  expect(groups.map((g) => g.name)).not.toContain('ProcessJobUnavailable');

  await effort.selectOption('high');
  const warning = dock.getByText(/will reread the conversation/i);
  await expect(warning).toHaveCount(0);
  await model.selectOption('gpt-6-luna');
  await expect(warning).toContainText('1,200');
  const window = await app.browserWindow(page);
  await window.evaluate((win) => win.setContentSize(960, 600));
  await expect(warning).toBeInViewport();
  await expect(dock.getByRole('heading', { name: 'Session', exact: true })).toBeInViewport({
    ratio: 1,
  });
  await expect(dock.getByRole('button', { name: 'Send', exact: true })).toBeInViewport({
    ratio: 1,
  });
  await expect(mapConfig).toContainText('gpt-6.2-sol · low');
  await send('[activity] Record a Luna turn');
  await expect(completed).toHaveCount(2);
  await expect(mapConfig).toContainText('gpt-6-luna · high');
  await dock.getByText('Plan', { exact: true }).click();
  await expect(dock.getByText(/In progress: Inspect notes/)).toBeVisible();
  await dock.getByText('Reasoning summary', { exact: true }).click();
  await expect(dock.getByText('Compare the notes with the sample output.')).toBeVisible();
  await expect(timeline.getByRole('button', { name: 'Started Codex subagent 1' })).toBeVisible();
  await timeline.getByRole('button', { name: 'Codex update', exact: true }).last().click();
  await expect(inspector).toContainText('Sample API guide');
  await timeline.getByRole('button', { name: /Configuration changed.*gpt-6-luna.*high/i }).click();
  await expect(inspector.getByText('gpt-6-luna', { exact: true })).toBeVisible();

  await send('[hang] Wait for Stop');
  await expect(dock.getByTestId('codex-streaming')).toContainText('Working on it.');
  await dock.getByRole('button', { name: 'Stop', exact: true }).click();
  await expect(dock.getByText('Turn stopped.')).toBeVisible();
  await provider.selectOption('claude');
  await expect(dock.getByRole('textbox', { name: 'Message Claude' })).toHaveValue('Claude draft');
  await expect(mapConfig).toHaveCount(0);
  await provider.selectOption('codex');

  await dock.getByRole('button', { name: 'History', exact: true }).click();
  await dock.getByRole('button', { name: /Read the project notes/ }).click();
  await expect(timeline).toContainText('Replay · read-only');
  await expect(timeline.getByRole('button', { name: 'Started Codex subagent 1' })).toBeVisible();
  await timeline.getByRole('slider', { name: 'Replay position' }).press('Home');
  await expect(agents).toContainText('gpt-6.2-sol · low');
  await dock.getByRole('button', { name: 'Resume session' }).click();
  await expect(model).toHaveValue('gpt-6-luna');
  await expect(effort).toHaveValue('high');
  await send('Continue the saved Codex chat');
  await expect(completed).toHaveCount(3);
  const requests = await sentRequests();
  expect(
    requests
      .filter(({ method }) => method === 'turn/start')
      .map(({ params }) => [params?.model, params?.effort]),
  ).toEqual([
    ['gpt-6.2-sol', 'low'],
    ['gpt-6-luna', 'high'],
    ['gpt-6-luna', 'high'],
    ['gpt-6-luna', 'high'],
  ]);
  expect(requests.filter(({ method }) => method === 'thread/resume')).toHaveLength(1);
});

test('runs, approves, interrupts and resumes a Codex session from the renderer', async () => {
  const result = await page.evaluate(async () => {
    const api = window.api;
    const workspaceId = (await api.workspace.getState()).active?.id ?? '';
    const run = (id: string) => {
      const events: Array<{
        type: string;
        seq: number;
        provider: string;
        by?: string;
        reason?: string;
      }> = [];
      const catalogs: Array<{
        models: { id: string }[];
        current: { model: string | null; effort: string | null };
      }> = [];
      let waitIdle: (() => void) | undefined;
      let waitPrompt: ((requestId: string) => void) | undefined;
      let running = false;
      const stop = api.codex.onUpdated((u) => {
        if (u.id !== id) return;
        if (u.kind === 'events') events.push(...u.events);
        if (u.kind === 'config') catalogs.push(u.catalog);
        if (u.kind === 'permissions' && u.requests[0]) waitPrompt?.(u.requests[0].requestId);
        if (u.kind === 'status') {
          if (u.status === 'running') running = true;
          if (u.status === 'idle' && running) {
            running = false;
            waitIdle?.();
          }
        }
      });
      const timeout = <T>(p: Promise<T>) =>
        Promise.race([
          p,
          new Promise<never>((_, r) => setTimeout(() => r(new Error('timeout')), 20_000)),
        ]);
      return {
        events,
        catalogs,
        stop,
        idle: () => timeout(new Promise<void>((r) => (waitIdle = r))),
        prompt: () => timeout(new Promise<string>((r) => (waitPrompt = r))),
      };
    };

    const id = crypto.randomUUID();
    const first = run(id);
    const started = await api.codex.start({ id, workspaceId });
    const configured = await api.codex.configure({ id, model: 'gpt-6-luna', effort: 'low' });
    const invalid = await api.codex.configure({ id, model: 'gpt-6-luna', effort: 'ultra' });
    let idle = first.idle();
    const prompt = first.prompt();
    const sent = await api.codex.send({ id, text: '[approve] Read the notes' });
    const requestId = await prompt;
    const approved = await api.codex.respond({ id, requestId, choice: 'approve' });
    await idle;
    idle = first.idle();
    await api.codex.send({ id, text: '[hang] Count slowly' });
    await new Promise((r) => setTimeout(r, 300));
    const interrupted = await api.codex.interrupt({ id });
    await idle;
    const closed = await api.codex.close({ id });
    first.stop();

    const [summary] = await api.codex.listHistory({ workspaceId });
    const resumedId = crypto.randomUUID();
    const second = run(resumedId);
    const resumed = await api.codex.start({ id: resumedId, workspaceId, historyId: summary?.id });
    idle = second.idle();
    await api.codex.send({ id: resumedId, text: 'Go on' });
    await idle;
    await api.codex.close({ id: resumedId });
    second.stop();
    return {
      started,
      configured,
      invalid,
      sent,
      approved,
      interrupted,
      closed,
      resumed,
      first: { events: first.events, catalogs: first.catalogs },
      second: { events: second.events, catalogs: second.catalogs },
    };
  });

  expect(result).toMatchObject({
    started: 'started',
    configured: 'applied',
    invalid: 'invalid',
    sent: 'started',
    approved: 'resolved',
    interrupted: true,
    closed: true,
    resumed: 'started',
  });
  const { events, catalogs } = result.first;
  expect(catalogs[0]?.models.map((m) => m.id)).toEqual(['gpt-6.2-sol', 'gpt-6-luna']);
  expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i));
  expect(events.every((e) => e.provider === 'codex')).toBe(true);
  const types = events.map((e) => e.type);
  expect(types.slice(0, 2)).toEqual(['session.configChanged', 'session.started']);
  expect(types).toContain('permission.requested');
  expect(types).toContain('permission.resolved');
  expect(types).toContain('file.written');
  expect(events.filter((e) => e.type === 'session.ended').map((e) => e.reason)).toEqual([
    undefined,
    'interrupted',
  ]);
  // the resumed session keeps the choice saved in the history and does not report it again
  expect(result.second.catalogs[0]?.current).toEqual({
    model: 'gpt-6-luna',
    effort: 'low',
    access: 'manual',
  });
  expect(result.second.events.map((e) => e.type)).not.toContain('session.configChanged');

  const sent = await sentRequests();
  const thread = sent.find((m) => m.method === 'thread/start');
  const resume = sent.find((m) => m.method === 'thread/resume');
  expect(thread?.params).toMatchObject({ approvalPolicy: 'untrusted', sandbox: 'workspace-write' });
  expect(resume?.params?.threadId).toBeTruthy();
  expect(
    sent.filter((m) => m.method === 'turn/start').map((m) => [m.params?.model, m.params?.effort]),
  ).toEqual([
    ['gpt-6-luna', 'low'],
    ['gpt-6-luna', 'low'],
    ['gpt-6-luna', 'low'],
  ]);
  expect(sent.some((m) => m.method === 'turn/interrupt')).toBe(true);
});

test('an approval reaches only the session that asked for it', async () => {
  const result = await page.evaluate(async () => {
    const api = window.api;
    const workspaceId = (await api.workspace.getState()).active?.id ?? '';
    const prompts = new Map<string, string>();
    const waiters = new Map<string, () => void>();
    const stop = api.codex.onUpdated((u) => {
      if (u.kind === 'permissions' && u.requests[0]) {
        prompts.set(u.id, u.requests[0].requestId);
        waiters.get(u.id)?.();
      }
    });
    const a = crypto.randomUUID();
    const b = crypto.randomUUID();
    await api.codex.start({ id: a, workspaceId });
    await api.codex.start({ id: b, workspaceId });
    const asked = (id: string) => new Promise<void>((r) => waiters.set(id, r));
    const askedA = asked(a);
    await api.codex.send({ id: a, text: '[approve] one' });
    await askedA;
    // a second session on the same workspace waits while the first one has a turn running
    const busy = await api.codex.send({ id: b, text: '[approve] two' });
    const requestA = prompts.get(a) ?? '';
    const crossed = await api.codex.respond({ id: b, requestId: requestA, choice: 'approve' });
    const answered = await api.codex.respond({ id: a, requestId: requestA, choice: 'deny' });
    await api.codex.close({ id: a });
    await api.codex.close({ id: b });
    stop();
    return { busy, crossed, answered };
  });
  expect(result).toEqual({ busy: 'busy', crossed: 'stale', answered: 'resolved' });
});

test.describe('with the signed-in Codex CLI', () => {
  test.skip(process.env.CC_REAL_CODEX_UI !== '1', 'Uses the local Codex account');
  test.use({ realCli: true });

  test('starts, stops and resumes a real Codex thread from the chat', async () => {
    test.setTimeout(180_000);
    const dock = page.getByRole('complementary', { name: 'Session' });
    const timeline = page.getByRole('region', { name: 'Session timeline' });
    const prompt = dock.getByRole('textbox', { name: 'Message Codex' });
    const send = async (text: string) => {
      await prompt.fill(text);
      await dock.getByRole('button', { name: 'Send', exact: true }).click();
    };
    await dock.getByRole('combobox', { name: 'Agent' }).selectOption('codex');
    await dock.getByRole('button', { name: 'Configure Codex' }).click();
    const model = dock.getByRole('combobox', { name: 'Model' });
    const chosenModel = process.env.CC_REAL_CODEX_MODEL ?? 'gpt-6-luna';
    await model.selectOption(chosenModel, { timeout: 25_000 });
    await dock.getByRole('combobox', { name: 'Effort' }).selectOption('low');

    await send(
      'Remember this code word for the next turn: Apricot Lantern. Reply exactly READY. Do not use tools.',
    );
    await expect(dock.getByText(/^READY$/)).toBeVisible({ timeout: 40_000 });
    await expect(timeline.getByRole('button', { name: 'Turn completed', exact: true })).toHaveCount(
      1,
    );
    await expect(page.getByTestId('status-bar')).toContainText('Codex session');

    await send(
      'Write a list of 50 imaginary plant names, with a short description of each. Do not use tools.',
    );
    await expect(timeline.getByRole('button', { name: 'Turn started', exact: true })).toHaveCount(
      2,
    );
    await dock.getByRole('button', { name: 'Stop', exact: true }).click();
    await expect(dock.getByText('Turn stopped.')).toBeVisible();

    await dock.getByRole('button', { name: 'History', exact: true }).click();
    await dock.getByRole('button', { name: /Remember this code word/ }).click();
    await expect(timeline).toContainText('Replay · read-only');
    await dock.getByRole('button', { name: 'Resume session' }).click();
    await expect(model).toHaveValue(chosenModel, { timeout: 25_000 });
    await send(
      'What code word did I ask you to remember? Reply with that code word only. Do not use tools.',
    );
    await expect(dock.getByText(/^Apricot Lantern\.?$/)).toBeVisible({ timeout: 40_000 });
  });
});
