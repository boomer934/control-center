// Integration tests of the Codex session: the fake `codex app-server` speaks the real JSON-RPC
// over stdio and plays scripted turns; the session turns its notifications into AgentEvents and
// its approval requests into permission prompts.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ErrorInput } from '@control-center/app-log';
import { agentEventSchema, type AgentEvent } from '@control-center/event-schema';
import type { AgentConfig } from '@control-center/ipc-contract';
import type { ClaudePermission } from '@control-center/ipc-contract/claude';
import { FAKE_CODEX } from '@control-center/fixtures';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CODEX_THREAD_POLICY,
  openCodexSession,
  type CodexSession,
  type CodexSessionOptions,
} from './session';

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() =>
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }),
  );
  return dir;
}

interface Harness {
  session: CodexSession;
  events: AgentEvent[];
  reports: ErrorInput[];
  permissions: ClaudePermission[][];
  threadIds: string[];
  cwd: string;
  /** Requests the app sent to the server, in order. */
  sent(): { method?: string; params?: Record<string, unknown> }[];
  /** Resolves when the current turn is over. */
  idle(): Promise<void>;
  /** Resolves at the next permission prompt. */
  prompt(): Promise<ClaudePermission>;
}

async function open(
  extra: Partial<CodexSessionOptions> & { fakeEnv?: Record<string, string> } = {},
): Promise<Harness> {
  const { fakeEnv, ...rest } = extra;
  // canonical, as the workspace service gives it (a runner's temp folder may be an 8.3 alias)
  const cwd = realpathSync.native(tempDir('cc-codex-ws-'));
  const log = join(tempDir('cc-codex-log-'), 'sent.jsonl');
  const events: AgentEvent[] = [];
  const reports: ErrorInput[] = [];
  const permissions: ClaudePermission[][] = [];
  const threadIds: string[] = [];
  let wake: (() => void) | undefined;
  let onPrompt: ((p: ClaudePermission) => void) | undefined;
  const session = await openCodexSession({
    sessionId: '0f8fad5b-d9cb-469f-a165-70867728950e',
    cwd,
    dataDir: cwd,
    codex: { command: process.execPath, args: [FAKE_CODEX] },
    env: { ...process.env, FAKE_CODEX_LOG: log, ...fakeEnv },
    report: (r) => reports.push(r),
    onEvents: (e) => events.push(...e),
    onStatus: (s) => {
      if (s !== 'running') wake?.();
    },
    onPermissions: (requests) => {
      permissions.push(requests);
      if (requests[0]) onPrompt?.(requests[0]);
    },
    onPartial: () => {},
    onSessionId: (id) => threadIds.push(id),
    ...rest,
  });
  cleanups.push(() => session.close());
  return {
    session,
    events,
    reports,
    permissions,
    threadIds,
    cwd,
    sent: () =>
      existsSync(log)
        ? readFileSync(log, 'utf8')
            .split('\n')
            .filter(Boolean)
            .map((l) => JSON.parse(l) as { method?: string; params?: Record<string, unknown> })
        : [],
    idle: () =>
      session.status === 'running' ? new Promise<void>((r) => (wake = r)) : Promise.resolve(),
    prompt: () => new Promise((r) => (onPrompt = r)),
  };
}

const types = (events: AgentEvent[]) => events.map((e) => e.type);
const turnStarts = (h: Harness) => h.sent().filter((m) => m.method === 'turn/start');
const NONE: AgentConfig = { model: null, effort: null };

describe('openCodexSession', () => {
  it('opens a thread with the workspace and the approval policy, and runs a turn', async () => {
    const h = await open();
    const thread = h.sent().find((m) => m.method === 'thread/start');
    expect(thread?.params).toMatchObject({ cwd: h.cwd, ...CODEX_THREAD_POLICY });
    expect(h.session.catalog?.(undefined)).toEqual({
      models: [
        expect.objectContaining({ id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol', defaultEffort: 'low' }),
        expect.objectContaining({
          id: 'gpt-6-luna',
          efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
        }),
      ],
      defaults: { model: 'gpt-6.2-sol', effort: 'high' },
      current: NONE,
    });
    expect(h.threadIds).toEqual([]);

    expect(h.session.send('Read the notes', NONE)).toBe('started');
    expect(h.session.send('again', NONE)).toBe('busy');
    await h.idle();
    for (const e of h.events) expect(agentEventSchema.safeParse(e).success).toBe(true);
    expect(types(h.events)).toEqual([
      'session.started',
      'message.user',
      'tool.called',
      'file.read',
      'tool.completed',
      'tool.called',
      'file.written',
      'tool.completed',
      'message.assistant',
      'usage.updated',
      'session.ended',
    ]);
    expect(h.events[0]).toMatchObject({
      provider: 'codex',
      model: 'gpt-6.2-sol',
      effort: 'high',
      cliVersion: '0.171.0-alpha.13.2',
    });
    expect(h.events[3]).toMatchObject({ file: { path: 'notes.txt', external: false } });
    expect(h.events[6]).toMatchObject({
      file: { path: 'src/app.ts' },
      op: 'edit',
      diff: { add: 2, del: 1 },
    });
    // no path of the workspace leaves in a message
    expect(h.events[8]).toMatchObject({ text: 'Working on it. Done in ..' });
    expect(h.session.status).toBe('idle');
    // the thread is saved for resuming once a turn ran
    expect(h.threadIds).toHaveLength(1);
    // with nothing chosen, the configured model and effort are sent explicitly
    expect(turnStarts(h)[0]?.params).toMatchObject({
      model: 'gpt-6.2-sol',
      effort: 'high',
      approvalPolicy: 'untrusted',
      approvalsReviewer: 'user',
    });
    expect(h.reports).toEqual([]);
  });

  it('asks for approval and answers the server with the user choice', async () => {
    const h = await open();
    const prompt = h.prompt();
    h.session.send('[approve] read notes', NONE);
    const request = await prompt;
    expect(request).toMatchObject({ tool: 'Shell', canRemember: true, truncated: false });
    expect(request.details).toContain("Get-Content -LiteralPath 'notes.txt'");
    // the scope: where it runs (the workspace, redacted) and what "always" covers
    expect(request.details).toContain('in: .');
    expect(request.details).toContain('"always" applies to similar requests');
    // phase 5i.2: the arguments are read-only, an edit never reaches the server
    expect(request.locked).toBe('provider');
    expect(request.editable).toBeUndefined();
    expect(h.session.respond(request.requestId, 'approve', { kind: 'bash', command: 'x' })).toBe(
      'invalid-edit',
    );
    expect(h.session.respond('not-a-request', 'approve')).toBe('stale');
    expect(h.session.respond(request.requestId, 'approve')).toBe('resolved');
    expect(h.session.respond(request.requestId, 'approve')).toBe('stale');
    await h.idle();
    const answer = h.sent().find((m) => (m as { result?: unknown }).result !== undefined) as
      { result?: { decision?: string } } | undefined;
    expect(answer?.result).toEqual({ decision: 'accept' });
    expect(types(h.events)).toContain('permission.requested');
    expect(h.events.find((e) => e.type === 'permission.resolved')).toMatchObject({
      decision: 'allowed',
      by: 'user',
    });
    expect(h.events.find((e) => e.type === 'tool.completed')).toBeDefined();
    expect(h.permissions.at(-1)).toEqual([]);
  });

  it('shows the network host and the input kind an approval covers', async () => {
    const h = await open();
    const prompt = h.prompt();
    h.session.send('[approve] [network] [kind:writeStdin] install', NONE);
    const request = await prompt;
    expect(request.details).toContain('input to a running command');
    expect(request.details).toContain('network: https registry.example.org');
    h.session.respond(request.requestId, 'deny');
    await h.idle();
  });

  it('declines an approval of a kind it cannot describe', async () => {
    const h = await open();
    h.session.send('[approve] [kind:humanCommand] run', NONE);
    await h.idle();
    expect(h.permissions.flat()).toEqual([]);
    const answers = h.sent().filter((m) => (m as { result?: unknown }).result !== undefined);
    expect(answers).toEqual([expect.objectContaining({ result: { decision: 'decline' } })]);
  });

  it('a denied command is reported as denied', async () => {
    const h = await open();
    const prompt = h.prompt();
    h.session.send('[approve] read notes', NONE);
    expect(h.session.respond((await prompt).requestId, 'deny')).toBe('resolved');
    await h.idle();
    expect(h.events.find((e) => e.type === 'tool.failed')).toMatchObject({ reason: 'denied' });
    expect(h.events.find((e) => e.type === 'permission.resolved')).toMatchObject({
      decision: 'denied',
    });
  });

  it('a patch approval names the files of the patch', async () => {
    const h = await open();
    const prompt = h.prompt();
    h.session.send('[patch] edit', NONE);
    const request = await prompt;
    expect(request).toMatchObject({ tool: 'Patch' });
    expect(request.details).toContain('src/app.ts');
    expect(request.details).toContain('Edit the app');
    // the inspector of the map finds the request from the file node by these (phase 5i.2)
    expect(request.files).toEqual(['src/app.ts']);
    expect(h.session.respond(request.requestId, 'session')).toBe('resolved');
    await h.idle();
    expect(h.events.filter((e) => e.type === 'file.written')).toHaveLength(1);
  });

  it('a patch approval names every file of the patch, beyond the ones the details show', async () => {
    const h = await open();
    const prompt = h.prompt();
    h.session.send('[patch][patch-extra:30] edit', NONE);
    const request = await prompt;
    expect(request.details).not.toContain('src/extra-30.ts');
    expect(request.files).toHaveLength(31);
    expect(request.files).toContain('src/extra-30.ts');
    expect(h.session.respond(request.requestId, 'deny')).toBe('resolved');
    await h.idle();
  });

  it('interrupts a running turn', async () => {
    const h = await open();
    h.session.send('[hang] count', NONE);
    await new Promise((r) => setTimeout(r, 200));
    expect(h.session.status).toBe('running');
    expect(h.session.interrupt()).toBe(true);
    await h.idle();
    expect(h.sent().some((m) => m.method === 'turn/interrupt')).toBe(true);
    expect(h.events.at(-1)).toMatchObject({
      type: 'session.ended',
      ok: false,
      reason: 'interrupted',
    });
    expect(h.session.interrupt()).toBe(false);
    // the session takes the next turn
    expect(h.session.send('next', NONE)).toBe('started');
    await h.idle();
    expect(h.events.at(-1)).toMatchObject({ type: 'session.ended', ok: true });
  });

  it('sends the chosen model and effort, and goes back to the configured ones on null', async () => {
    const h = await open();
    h.session.send('one', { model: 'gpt-6-luna', effort: 'low' });
    await h.idle();
    h.session.send('two', { model: 'gpt-6-luna', effort: null });
    await h.idle();
    h.session.send('three', NONE);
    await h.idle();
    expect(turnStarts(h).map((m) => [m.params?.model, m.params?.effort])).toEqual([
      ['gpt-6-luna', 'low'],
      ['gpt-6-luna', 'medium'],
      ['gpt-6.2-sol', 'high'],
    ]);
    const changes = h.events.filter((e) => e.type === 'session.configChanged');
    expect(changes).toEqual([
      expect.objectContaining({ by: 'user', model: 'gpt-6-luna', effort: 'low' }),
      expect.objectContaining({ by: 'user', model: 'gpt-6-luna', previousEffort: 'low' }),
      expect.objectContaining({ by: 'user', previousModel: 'gpt-6-luna' }),
    ]);
  });

  it('reports a provider reroute', async () => {
    const h = await open();
    h.session.send('[reroute] hi', NONE);
    await h.idle();
    expect(h.events.find((e) => e.type === 'session.configChanged')).toMatchObject({
      by: 'provider',
      model: 'gpt-6-luna',
      previousModel: 'gpt-6.2-sol',
    });
  });

  it('a failed turn ends with the error, and the session stays usable', async () => {
    const h = await open();
    h.session.send('[fail] hi', NONE);
    await h.idle();
    expect(h.events.find((e) => e.type === 'notification')).toMatchObject({
      message: 'The model is unavailable',
    });
    expect(h.events.at(-1)).toMatchObject({
      type: 'session.ended',
      ok: false,
      reason: 'The model is unavailable',
    });
    expect(h.session.status).toBe('idle');
  });

  it('resumes a saved thread', async () => {
    const id = '01a21e97-6223-7a62-857e-ebdd926bb3d2';
    const h = await open({ resume: id, resumeConfig: { model: 'gpt-6-luna', effort: 'low' } });
    expect(h.sent().find((m) => m.method === 'thread/resume')?.params).toMatchObject({
      threadId: id,
      cwd: h.cwd,
      ...CODEX_THREAD_POLICY,
    });
    expect(h.session.threadId).toBe(id);
    h.session.send('more', { model: 'gpt-6-luna', effort: 'low' });
    await h.idle();
    // same choice as the restored one: no change recorded; the thread id is already saved
    expect(types(h.events)).not.toContain('session.configChanged');
    expect(h.threadIds).toEqual([]);
  });

  it('forks a saved thread at a turn, keeps its new id and reports each turn end (phase 5i.3)', async () => {
    const id = '01a21e97-6223-7a62-857e-ebdd926bb3d2';
    const at = '01a21e97-6223-7a62-857e-ebdd926bb3d3';
    const points: string[] = [];
    const h = await open({ resume: id, fork: { at }, onTurnPoint: (p) => points.push(p) });
    expect(h.sent().some((m) => m.method === 'thread/resume')).toBe(false);
    expect(h.sent().find((m) => m.method === 'thread/fork')?.params).toMatchObject({
      threadId: id,
      lastTurnId: at,
      cwd: h.cwd,
      ...CODEX_THREAD_POLICY,
    });
    const branch = h.session.threadId;
    expect(branch).not.toBe(id);
    // reported once a turn ran, as a new thread: from then on the branch resumes its own
    expect(h.threadIds).toEqual([]);
    h.session.send('go on');
    await h.idle();
    expect(h.threadIds).toEqual([branch]);
    const turn = h.sent().find((m) => m.method === 'turn/start');
    expect(turn?.params).toMatchObject({ threadId: branch });
    expect(points).toHaveLength(1);
    expect(points[0]).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('refuses to open when Codex is not signed in', async () => {
    await expect(open({ fakeEnv: { FAKE_CODEX_SIGNED_OUT: '1' } })).rejects.toMatchObject({
      name: 'CodexNotSignedIn',
    });
  });

  it('refuses to open when the account answer does not say who is signed in', async () => {
    await expect(open({ fakeEnv: { FAKE_CODEX_ACCOUNT_REPLY: 'empty' } })).rejects.toMatchObject({
      name: 'CodexUnexpectedResponse',
      message: expect.stringContaining('account/read') as string,
    });
  });

  it('refuses to open when the thread does not route approvals to the user', async () => {
    await expect(open({ fakeEnv: { FAKE_CODEX_REVIEWER: 'auto_review' } })).rejects.toMatchObject({
      name: 'CodexPolicyRejected',
      message: expect.stringContaining('approvalsReviewer') as string,
    });
  });

  it('declines an approval for a turn the server has not confirmed', async () => {
    const h = await open();
    h.session.send('[early] read notes', NONE);
    await h.idle();
    const answers = h.sent().filter((m) => (m as { result?: unknown }).result !== undefined) as {
      id?: unknown;
      result?: { decision?: string };
    }[];
    expect(answers).toEqual([expect.objectContaining({ result: { decision: 'decline' } })]);
    expect(h.permissions.flat()).toEqual([]);
    expect(types(h.events)).not.toContain('permission.requested');
    expect(h.events.at(-1)).toMatchObject({ type: 'session.ended', ok: true });
  });

  it('keeps the turn running until the process is gone when an interrupt is not confirmed', async () => {
    const h = await open({ timeouts: { interrupt: 300 } });
    h.session.send('[deaf] count', NONE);
    await new Promise((r) => setTimeout(r, 200));
    expect(h.session.interrupt()).toBe(true);
    await new Promise((r) => setTimeout(r, 150));
    // no confirmation yet: the workspace is still busy
    expect(h.session.status).toBe('running');
    expect(h.session.send('next', NONE)).toBe('busy');
    await h.idle();
    expect(h.session.status).toBe('closed');
    expect(h.reports).toEqual([
      expect.objectContaining({ kind: 'codex-setup', name: 'InterruptNotConfirmed' }),
    ]);
    expect(h.events.at(-1)).toMatchObject({
      type: 'session.ended',
      ok: false,
      reason: 'interrupted',
    });
    expect(h.session.send('next', NONE)).toBe('closed');
  });

  it('warns once about an untested version', async () => {
    const h = await open({ fakeEnv: { FAKE_CODEX_VERSION: '9.9.9' } });
    expect(h.reports).toEqual([
      expect.objectContaining({ kind: 'codex-setup', name: 'UntestedCodexVersion' }),
    ]);
  });

  it('closes the server and refuses later turns', async () => {
    const h = await open();
    h.session.send('[hang] count', NONE);
    await new Promise((r) => setTimeout(r, 100));
    await h.session.close();
    expect(h.session.status).toBe('closed');
    expect(h.session.send('more', NONE)).toBe('closed');
    expect(h.reports.filter((r) => r.name === 'CodexServerExited')).toEqual([]);
  });

  describe.skipIf(process.platform !== 'win32')('Job Object (ADR 0022)', () => {
    const alive = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    const until = async (check: () => boolean, ms = 8000) => {
      const end = Date.now() + ms;
      while (Date.now() < end && !check()) await new Promise((r) => setTimeout(r, 50));
      return check();
    };
    const orphanOf = async (file: string) => {
      expect(await until(() => existsSync(file) && readFileSync(file, 'utf8') !== '')).toBe(true);
      const pid = Number(readFileSync(file, 'utf8'));
      orphans.push(pid);
      return pid;
    };
    // only PIDs whose end was not seen: a PID that ended may already name another process
    const orphans: number[] = [];
    const ended = (pid: number) => {
      const gone = !alive(pid);
      // splice(-1, 1) would drop another PID from the list
      if (gone && orphans.includes(pid)) orphans.splice(orphans.indexOf(pid), 1);
      return gone;
    };
    afterEach(() => {
      for (const pid of orphans.splice(0)) {
        try {
          process.kill(pid);
        } catch {
          // already gone
        }
      }
    });

    it('ends a detached process the server started when the session closes', async () => {
      const file = join(tempDir('cc-codex-orphan-'), 'pid');
      const h = await open({ fakeEnv: { FAKE_CODEX_ORPHAN: file } });
      h.session.send('[orphan] start a server', NONE);
      const orphan = await orphanOf(file);
      expect(alive(orphan)).toBe(true);
      await h.session.close();
      expect(ended(orphan)).toBe(true);
      expect(h.reports.filter((r) => r.name === 'ProcessJobUnavailable')).toEqual([]);
    });

    it('ends what the server left behind when the server exits by itself', async () => {
      const file = join(tempDir('cc-codex-orphan-'), 'pid');
      const h = await open({ fakeEnv: { FAKE_CODEX_ORPHAN: file } });
      h.session.send('[orphan-exit] crash', NONE);
      const orphan = await orphanOf(file);
      await h.idle();
      expect(h.session.status).toBe('closed');
      expect(await until(() => ended(orphan))).toBe(true);
    });

    it('closes even when what the server left holds its stdout open', async () => {
      // `close` waits for every copy of the pipes: only ending the job on `exit` lets it come
      const file = join(tempDir('cc-codex-orphan-'), 'pid');
      const h = await open({ fakeEnv: { FAKE_CODEX_ORPHAN: file } });
      h.session.send('[orphan-pipe] crash', NONE);
      const orphan = await orphanOf(file);
      expect(await until(() => h.session.status === 'closed')).toBe(true);
      expect(await until(() => ended(orphan))).toBe(true);
      await h.session.close();
    });
  });

  describe('access levels (phase 5j.1)', () => {
    const at = (access: 'manual' | 'auto-edit' | 'full'): AgentConfig => ({
      model: null,
      effort: null,
      access,
    });
    const answers = (h: Harness) =>
      h.sent().flatMap((m) => {
        const result = (m as { result?: { decision?: string } }).result;
        return result?.decision ? [result.decision] : [];
      });

    it('a patch past 1000 changes still names its first files, and is never auto-approved', async () => {
      const h = await open();
      const prompt = h.prompt();
      // Accept edits would approve a smaller patch inside the root by itself
      h.session.send('[patch][patch-extra:1005] edit', at('auto-edit'));
      const request = await prompt;
      expect(request.files).toHaveLength(1000);
      expect(request.files).toContain('src/app.ts');
      expect(h.session.respond(request.requestId, 'deny')).toBe('resolved');
      await h.idle();
    });

    it('runs full turns without approvals or sandbox, then restates the thread policy', async () => {
      const h = await open();
      h.session.send('[approve] full', at('full'));
      await h.idle();
      expect(h.permissions.flat()).toEqual([]);
      const prompt = h.prompt();
      h.session.send('[approve] manual', at('manual'));
      h.session.respond((await prompt).requestId, 'deny');
      await h.idle();
      const [full, manual] = turnStarts(h);
      expect(full?.params).toMatchObject({
        approvalPolicy: 'never',
        approvalsReviewer: 'user',
        sandboxPolicy: { type: 'dangerFullAccess' },
      });
      // the sandbox the thread reported, not a default one: the user's writable roots stay
      expect(manual?.params).toMatchObject({
        approvalPolicy: 'untrusted',
        approvalsReviewer: 'user',
        sandboxPolicy: { type: 'workspaceWrite', networkAccess: false },
      });
      expect(h.events.filter((e) => e.type === 'session.configChanged')).toMatchObject([
        { access: 'full', by: 'user' },
        { access: 'manual', previousAccess: 'full', by: 'user' },
      ]);
    });

    it('applies a patch inside the root by itself under Accept edits', async () => {
      const h = await open();
      mkdirSync(join(h.cwd, 'src'));
      writeFileSync(join(h.cwd, 'src', 'old.ts'), 'old');
      h.session.send('[patch-path:src/old.ts][patch-move:src/new/moved.ts] edit', at('auto-edit'));
      await h.idle();
      expect(h.permissions.flat()).toEqual([]);
      expect(answers(h)).toEqual(['accept']);
      expect(readFileSync(join(h.cwd, 'src', 'old.ts'), 'utf8')).toContain('Codex');
      expect(h.events.find((e) => e.type === 'permission.resolved')).toMatchObject({
        decision: 'allowed',
        by: 'policy',
        detail: 'Accept edits',
      });
    });

    it.each([
      ['a path outside the root', () => '[patch-path:../outside-5j1.ts]'],
      ['a move outside the root', () => '[patch-path:src/a.ts][patch-move:../moved-5j1.ts]'],
      ['an absolute path elsewhere', (other: string) => `[patch-path:${join(other, 'x.ts')}]`],
      ['a path through a junction', () => '[patch-path:linked/x.ts]'],
      ['a Git hook', () => '[patch-path:.git/hooks/pre-commit]'],
      ['a change kind it does not know', () => '[patch-path:src/a.ts][patch-kind:replace]'],
      ['a change without a kind', () => '[patch-path:src/a.ts][patch-kind:none]'],
      [
        'a move of an added file',
        () => '[patch-path:src/a.ts][patch-kind:add][patch-move:src/b.ts]',
      ],
      ['a command', () => '[approve]'],
    ])('asks the user for %s under Accept edits', async (_name, marker) => {
      const h = await open();
      const other = realpathSync.native(tempDir('cc-codex-other-'));
      mkdirSync(join(h.cwd, 'src'));
      symlinkSync(other, join(h.cwd, 'linked'), 'junction');
      const prompt = h.prompt();
      h.session.send(`${marker(other)} edit`, at('auto-edit'));
      const request = await prompt;
      expect(h.session.respond(request.requestId, 'deny')).toBe('resolved');
      await h.idle();
      expect(answers(h)).toEqual(['decline']);
      expect(h.events.some((e) => e.type === 'permission.resolved' && e.by === 'policy')).toBe(
        false,
      );
      expect(existsSync(join(other, 'x.ts'))).toBe(false);
    });

    it('shows where a rename goes when it asks', async () => {
      const h = await open();
      mkdirSync(join(h.cwd, 'src'));
      const prompt = h.prompt();
      h.session.send('[patch-path:src/a.ts][patch-move:../moved-5j1.ts] edit', at('auto-edit'));
      const request = await prompt;
      expect(request.details).toMatch(/src\/a\.ts → .*moved-5j1\.ts/);
      expect(h.session.respond(request.requestId, 'deny')).toBe('resolved');
      await h.idle();
    });
  });
});
