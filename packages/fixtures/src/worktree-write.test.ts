import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import {
  LiveCodexSession,
  normalizeClaudeSession,
  type AgentEvent,
} from '@control-center/event-schema';
import { afterEach, expect, it } from 'vitest';
import { FAKE_CLAUDE, FAKE_CODEX } from './index';

type Message = {
  id?: number;
  method?: string;
  type?: string;
  request_id?: string;
  request?: { input: { file_path: string; content: string } };
  result?: { turn?: { id: string } };
  params?: { turn?: { id: string; status: string } };
};

const initial = 'export const writer = "initial";\n';
const isFileWrite = (event: AgentEvent) => event.type === 'file.written';

function startCli(cwd: string, cli: string, args: string[], env: Record<string, string> = {}) {
  const child = spawn(process.execPath, [cli, ...args], {
    cwd,
    env: { ...process.env, FAKE_CLAUDE_ARGV_LOG: '', FAKE_CODEX_LOG: '', ...env },
    stdio: ['pipe', 'pipe', 'inherit'],
    windowsHide: true,
  });
  const stopped = once(child, 'close');
  // Observe startup failures even if the test exits before cleanup begins.
  void stopped.catch(() => {});
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const messages: Message[] = [];
  return {
    messages,
    send: (message: object) => child.stdin.write(`${JSON.stringify(message)}\n`),
    async until(matches: (message: Message) => boolean) {
      for (let line = await lines.next(); !line.done; line = await lines.next()) {
        const message = JSON.parse(line.value) as Message;
        messages.push(message);
        if (matches(message)) return message;
      }
      throw new Error(`Fake CLI stopped before emitting the expected message: ${cli}`);
    },
    async close() {
      child.stdin.destroy();
      child.kill();
      await stopped;
    },
  };
}

let directory: string | undefined;
const clis: ReturnType<typeof startCli>[] = [];

afterEach(async () => {
  try {
    await Promise.all(clis.splice(0).map((cli) => cli.close()));
  } finally {
    if (directory) await rm(directory, { recursive: true, force: true, maxRetries: 5 });
    directory = undefined;
  }
});

it('keeps simultaneous fake CLI approvals and writes in separate Git worktrees', async () => {
  directory = await realpath(await mkdtemp(join(tmpdir(), 'cc-worktree-write-')));
  const claudeRoot = join(directory, 'Claude');
  const codexRoot = join(directory, 'Codex');
  const claudeFile = join(claudeRoot, 'src', 'index.ts');
  const codexFile = join(codexRoot, 'src', 'index.ts');
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: claudeRoot, stdio: ['ignore', 'pipe', 'pipe'] });
  await mkdir(join(claudeRoot, 'src'), { recursive: true });
  await writeFile(claudeFile, initial);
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
  git('worktree', 'add', '-b', 'codex-fixture', codexRoot, 'HEAD');

  const claude = startCli(
    claudeRoot,
    FAKE_CLAUDE,
    ['--permission-prompt-tool', 'stdio', '--include-partial-messages'],
    {
      FAKE_CLAUDE_FIXTURE: 'sessione-01',
      FAKE_CLAUDE_MODE: 'permissions',
    },
  );
  clis.push(claude);
  const codex = startCli(codexRoot, FAKE_CODEX, ['app-server']);
  clis.push(codex);
  const prompt = '[worktree-write] Update the test file';
  const turn = { input: [{ type: 'text', text: prompt }] };
  claude.send({ type: 'user', message: { content: [{ type: 'text', text: prompt }] } });
  codex.send({ id: 100, method: 'thread/start', params: { sandbox: 'workspace-write' } });
  await codex.until((message) => message.id === 100);
  codex.send({ id: 101, method: 'turn/start', params: turn });
  const firstTurn = await codex.until((message) => message.id === 101);
  const [claudeApproval, codexApproval] = await Promise.all([
    claude.until((message) => message.type === 'control_request'),
    codex.until((message) => message.method === 'item/fileChange/requestApproval'),
  ]);
  expect(await readFile(claudeFile, 'utf8')).toBe(initial);
  expect(await readFile(codexFile, 'utf8')).toBe(initial);
  expect(claudeApproval.request?.input.file_path).toBe(claudeFile);

  codex.send({ id: 102, method: 'turn/interrupt', params: { turnId: firstTurn.result?.turn?.id } });
  const interrupted = await codex.until((message) => message.method === 'turn/completed');
  expect(interrupted.params?.turn?.status).toBe('interrupted');
  codex.send({ id: codexApproval.id, result: { decision: 'accept' } });
  await codex.until((message) => message.method === 'serverRequest/resolved');

  claude.send({
    type: 'control_response',
    response: {
      subtype: 'success',
      request_id: claudeApproval.request_id,
      response: { behavior: 'allow', updatedInput: claudeApproval.request?.input },
    },
  });
  await claude.until((message) => message.type === 'result');
  expect(await readFile(claudeFile, 'utf8')).toBe('export const writer = "Claude";\n');
  expect(await readFile(codexFile, 'utf8')).toBe(initial);

  codex.send({ id: 103, method: 'turn/start', params: turn });
  const secondTurn = await codex.until((message) => message.id === 103);
  const approval = await codex.until(
    (message) => message.method === 'item/fileChange/requestApproval',
  );
  codex.send({ id: approval.id, result: { decision: 'accept' } });
  const completed = await codex.until((message) => message.method === 'turn/completed');
  expect(completed.params?.turn?.id).toBe(secondTurn.result?.turn?.id);
  expect(await readFile(codexFile, 'utf8')).toBe('export const writer = "Codex";\n');
  expect(await readFile(claudeFile, 'utf8')).toBe('export const writer = "Claude";\n');

  const claudeEvents = normalizeClaudeSession(claude.messages, [], {
    sessionId: 'claude-fixture',
    cwd: claudeRoot,
  });
  const live = new LiveCodexSession({ sessionId: 'codex-fixture', cwd: codexRoot });
  const codexEvents = codex.messages.flatMap((message, index) => {
    const at = new Date(Date.UTC(2026, 0, 1) + index * 1000).toISOString();
    const turnId = message.result?.turn?.id;
    if (turnId) return [...live.startTurn(at, {}), ...live.bindTurn(turnId, at)];
    return message.method ? live.notification(message.method, message.params, at) : [];
  });
  expect([...claudeEvents, ...codexEvents].filter(isFileWrite)).toEqual([
    expect.objectContaining({
      provider: 'claude',
      sessionId: 'claude-fixture',
      agentId: 'main',
      file: { path: 'src/index.ts', external: false },
    }),
    expect.objectContaining({
      provider: 'codex',
      sessionId: 'codex-fixture',
      agentId: 'main',
      file: { path: 'src/index.ts', external: false },
    }),
  ]);
}, 15_000);
