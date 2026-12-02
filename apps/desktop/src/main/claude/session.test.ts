// Integration tests of the Claude session: the fake `claude` replays a recording, runs the hook
// commands of the session's settings, the real hook script delivers them over the named pipe,
// and the session turns stream and hooks into AgentEvents.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ErrorInput } from '@control-center/app-log';
import {
  agentEventSchema,
  normalizeClaudeSession,
  type AgentEvent,
} from '@control-center/event-schema';
import { FAKE_CLAUDE, loadClaudeSession } from '@control-center/fixtures';
import { BRIDGE_FILE } from '@control-center/hooks-bridge';
import { afterEach, describe, expect, it } from 'vitest';
import { openClaudeSession, type ClaudeSession, type ClaudeSessionOptions } from './session';
import { SESSIONS_DIR } from './session-files';

const HOOK_SCRIPT = join(__dirname, '../../../../../packages/hooks-bridge/src/bin.ts');
const RECORDED_CWD = 'C:\\fixtures\\workspace';

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  // Windows frees the folder of a killed process tree a moment after the kill returns
  cleanups.push(() =>
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }),
  );
  return dir;
}

interface Harness {
  session: ClaudeSession;
  events: AgentEvent[];
  reports: ErrorInput[];
  dataDir: string;
  /** Resolves when the current run is over. */
  idle(): Promise<void>;
}

async function open(
  fixture: string,
  extra: Partial<ClaudeSessionOptions> & { fakeEnv?: Record<string, string> } = {},
): Promise<Harness> {
  const { fakeEnv, ...rest } = extra;
  const dataDir = tempDir('cc-data-');
  const events: AgentEvent[] = [];
  const reports: ErrorInput[] = [];
  let wake: (() => void) | undefined;
  const session = await openClaudeSession({
    cwd: tempDir('cc-ws-'),
    dataDir,
    claude: { command: process.execPath, args: [FAKE_CLAUDE] },
    hooks: { node: process.execPath, script: HOOK_SCRIPT },
    env: { ...process.env, FAKE_CLAUDE_FIXTURE: fixture, ...fakeEnv },
    report: (r) => reports.push(r),
    onEvents: (e) => events.push(...e),
    onStatus: (s) => {
      if (s !== 'running') wake?.();
    },
    ...rest,
  });
  cleanups.push(() => session.close());
  const idle = () =>
    session.status === 'running' ? new Promise<void>((r) => (wake = r)) : Promise.resolve();
  return { session, events, reports, dataDir, idle };
}

const fact = (e: AgentEvent) =>
  [e.type, e.agentId, 'toolUseId' in e ? (e.toolUseId ?? '') : ''].join(' ');

function checkTimeline(events: AgentEvent[]): void {
  for (const e of events) expect(agentEventSchema.safeParse(e).success, e.type).toBe(true);
  expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i));
  const times = events.map((e) => e.timestamp);
  expect(times).toEqual([...times].sort());
}

describe('Claude session with the fake claude', () => {
  it.each(['sessione-01', 'sessione-03', 'sessione-04', 'sessione-07'])(
    'turns %s into the same facts as the batch normalizers, hooks included',
    async (fixture) => {
      const h = await open(fixture);
      expect(h.session.hooks).toBe(true);
      expect(h.session.send('go')).toBe('started');
      expect(h.session.send('again')).toBe('busy');
      await h.idle();

      const { stream, hooks } = loadClaudeSession(fixture);
      const batch = normalizeClaudeSession(stream, hooks, { sessionId: 'x', cwd: RECORDED_CWD });
      expect(h.events.map(fact).sort()).toEqual(batch.map(fact).sort());
      checkTimeline(h.events);
      // the hooks really travelled through the pipe
      expect(h.events.some((e) => e.source === 'hooks')).toBe(true);
      expect(h.events[0]?.type).toBe('session.started');
      expect(h.events.at(-1)?.type).toBe('session.ended');
      expect(h.reports.filter((r) => r.kind !== 'claude-setup')).toEqual([]);
    },
    60_000,
  );

  it('resumes Claude’s session on the next message and keeps numbering', async () => {
    const log = join(tempDir('cc-argv-'), 'argv.jsonl');
    const h = await open('sessione-02', { fakeEnv: { FAKE_CLAUDE_ARGV_LOG: log } });
    h.session.send('first');
    await h.idle();
    const claudeId = h.session.claudeSessionId;
    expect(claudeId).toMatch(/^[0-9a-f-]{36}$/);
    const firstRun = h.events.length;
    h.session.send('second');
    await h.idle();
    // phase 5f: a model and an effort chosen in the chat reach the next run only
    const thirdRun = h.events.length;
    h.session.send('third', { model: 'opus', effort: 'high' });
    await h.idle();

    const runs = readFileSync(log, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as string[]);
    expect(runs).toHaveLength(3);
    expect(runs[1]).not.toContain('--model');
    expect(runs[2]?.slice(-8)).toEqual([
      '--resume',
      claudeId,
      '--model',
      'opus',
      '--effort',
      'high',
      '--permission-mode',
      'manual',
    ]);
    expect(h.events.slice(thirdRun, thirdRun + 2)).toMatchObject([
      { type: 'session.configChanged', model: 'opus', effort: 'high', by: 'user' },
      { type: 'session.started', effort: 'high' },
    ]);
    for (const args of runs)
      expect(args.slice(0, 7)).toEqual([
        '-p',
        '--input-format',
        'stream-json',
        '--output-format',
        'stream-json',
        '--verbose',
        '--settings',
      ]);
    // inline JSON with the hook command, never a file path
    expect(JSON.parse(runs[0]?.[7] ?? '')).toHaveProperty('hooks.PreToolUse');
    expect(runs[0]).not.toContain('--resume');
    expect(runs[1]?.slice(-4)).toEqual(['--resume', claudeId, '--permission-mode', 'manual']);
    expect(h.events[firstRun]).toMatchObject({ type: 'session.started', seq: firstRun });
    checkTimeline(h.events);
  }, 60_000);

  it('forks a saved session at a point on its first run, then resumes its own (phase 5i.3)', async () => {
    const log = join(tempDir('cc-argv-'), 'argv.jsonl');
    const at = '86ef821f-cd0f-4d45-8d4e-741443bee15c';
    const points: string[] = [];
    const h = await open('sessione-02', {
      resume: 'source-session',
      fork: { at },
      onTurnPoint: (point) => points.push(point),
      fakeEnv: { FAKE_CLAUDE_MODE: 'configuration', FAKE_CLAUDE_ARGV_LOG: log },
    });
    h.session.send('first');
    await h.idle();
    const branchId = h.session.claudeSessionId;
    expect(branchId).toMatch(/^fake-fork-/);
    h.session.send('second');
    await h.idle();
    const runs = readFileSync(log, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as string[]);
    expect(runs).toHaveLength(2);
    const first = runs[0]!;
    const resume = first.indexOf('--resume');
    expect(first.slice(resume, resume + 5)).toEqual([
      '--resume',
      'source-session',
      '--resume-session-at',
      at,
      '--fork-session',
    ]);
    expect(runs[1]).not.toContain('--fork-session');
    expect(runs[1]).not.toContain('--resume-session-at');
    expect(runs[1]?.slice(-4)).toEqual(['--resume', branchId, '--permission-mode', 'manual']);
    // each run ends with the uuid of its last main assistant message
    expect(points).toHaveLength(2);
    for (const point of points) expect(point).toMatch(/^[0-9a-f-]{36}$/);
  }, 60_000);

  it('interrupts a run and closes the call it left open', async () => {
    const h = await open('sessione-02', { fakeEnv: { FAKE_CLAUDE_MODE: 'hang' } });
    h.session.send('go');
    await expect
      .poll(() => h.events.some((e) => e.type === 'tool.called'), { timeout: 20_000 })
      .toBe(true);
    expect(h.session.interrupt()).toBe(true);
    await h.idle();
    const end = h.events.at(-1);
    expect(end).toMatchObject({ type: 'session.ended', ok: false, reason: 'interrupted' });
    expect(h.events.find((e) => e.type === 'tool.failed')).toMatchObject({ reason: 'interrupted' });
    // an exit the app asked for is not an error
    expect(h.reports.filter((r) => r.kind === 'child-exit')).toEqual([]);
  }, 60_000);

  it('reports a run that crashes and ends it as failed', async () => {
    const h = await open('sessione-02', { fakeEnv: { FAKE_CLAUDE_MODE: 'crash' } });
    h.session.send('go');
    await h.idle();
    expect(h.events.at(-1)).toMatchObject({
      type: 'session.ended',
      ok: false,
      reason: 'process-failed',
    });
    expect(h.reports.map((r) => r.kind)).toContain('child-exit');
    checkTimeline(h.events);
  }, 60_000);

  it('warns once about a Claude Code version that was not tested', async () => {
    const h = await open('sessione-05', { fakeEnv: { FAKE_CLAUDE_VERSION: '9.8.7' } });
    h.session.send('go');
    await h.idle();
    h.session.send('again');
    await h.idle();
    const warnings = h.reports.filter((r) => r.kind === 'claude-setup');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.message).toContain('9.8.7');
  }, 60_000);

  it('refuses forged hook messages, reports them and keeps them out of the timeline', async () => {
    const h = await open('sessione-02', { fakeEnv: { FAKE_CLAUDE_MODE: 'hang' } });
    h.session.send('go');
    await expect.poll(() => h.events.length, { timeout: 20_000 }).toBeGreaterThan(0);
    const file = join(h.dataDir, SESSIONS_DIR, h.session.id, BRIDGE_FILE);
    const { pipe, token } = JSON.parse(readFileSync(file, 'utf8')) as {
      pipe: string;
      token: string;
    };
    const forged = {
      hook_event_name: 'PreToolUse',
      session_id: 'x',
      tool_name: 'Bash',
      tool_use_id: 'forged',
      tool_input: { command: 'rm -rf /' },
    };
    const send = (message: unknown) =>
      new Promise<void>((resolve) => {
        const socket = connect(pipe, () => socket.write(`${JSON.stringify(message)}\n`));
        socket.on('data', () => socket.destroy());
        socket.on('close', () => resolve());
        socket.on('error', () => resolve());
      });
    await send({ v: 1, payload: forged });
    await send({ v: 1, token: 'f'.repeat(64), payload: forged });
    await send({ v: 1, token, payload: { ...forged, hook_event_name: 'Nope' } });

    // refusals reach the Console grouped, after the server's report interval
    await expect
      .poll(() => h.reports.filter((r) => r.kind === 'bridge-rejected').map((r) => r.message), {
        timeout: 10_000,
      })
      .toEqual(['Refused 3 hook message(s) (no-token, bad-token, invalid-event)']);
    expect(JSON.stringify(h.reports)).not.toContain(token);
    expect(h.events.some((e) => 'toolUseId' in e && e.toolUseId === 'forged')).toBe(false);
    h.session.interrupt();
    await h.idle();
  }, 60_000);

  it('closing during a run kills it and reports nothing afterwards', async () => {
    const h = await open('sessione-02', { fakeEnv: { FAKE_CLAUDE_MODE: 'hang' } });
    h.session.send('go');
    await expect.poll(() => h.events.length, { timeout: 20_000 }).toBeGreaterThan(0);
    await h.session.close();
    const after = h.events.length;
    await new Promise((r) => setTimeout(r, 500));
    expect(h.events.length).toBe(after);
    expect(h.session.status).toBe('closed');
  }, 60_000);

  it('terminates a run synchronously when the app quits', async () => {
    const h = await open('sessione-02', { fakeEnv: { FAKE_CLAUDE_MODE: 'hang' } });
    h.session.send('go');
    // wait for the hang point, so no hook command is starting while the tree is killed
    await expect
      .poll(() => h.events.some((e) => e.type === 'tool.called'), { timeout: 20_000 })
      .toBe(true);
    h.session.terminate();
    await h.idle();
    expect(h.events.at(-1)).toMatchObject({ type: 'session.ended', reason: 'interrupted' });
  }, 60_000);

  it('removes its files, token included, when it closes', async () => {
    const h = await open('sessione-05');
    const dir = join(h.dataDir, SESSIONS_DIR, h.session.id);
    expect(existsSync(join(dir, BRIDGE_FILE))).toBe(true);
    // the hooks travel on the command line: no settings file on disk
    expect(readdirSync(dir)).toEqual([BRIDGE_FILE]);
    await h.session.close();
    expect(existsSync(dir)).toBe(false);
    expect(h.session.send('late')).toBe('closed');
  });

  it('starts no run while it is closing', async () => {
    const h = await open('sessione-05');
    // close() awaits before the status is 'closed' (the drain of the Job Objects)
    const closing = h.session.close();
    expect(h.session.send('late')).toBe('closed');
    expect(h.session.close()).toBe(closing);
    await closing;
    expect(h.session.status).toBe('closed');
    expect(h.events).toEqual([]);
  });

  it('a close() after the status is closed still waits for the files to be removed', async () => {
    const ref: { session?: ClaudeSession } = {};
    let second: Promise<void> | undefined;
    const h = await open('sessione-05', {
      // runs while close() publishes 'closed', before the bridge and the files are removed
      onStatus: (s) => {
        if (s === 'closed') second = ref.session?.close();
      },
    });
    ref.session = h.session;
    const dir = join(h.dataDir, SESSIONS_DIR, h.session.id);
    const first = h.session.close();
    await first;
    expect(second).toBe(first);
    expect(existsSync(dir)).toBe(false);
  });

  it('ends a run whose pipes a process it started still holds', async () => {
    const file = join(tempDir('cc-orphan-'), 'pid');
    const h = await open('sessione-01', {
      hooks: undefined,
      fakeEnv: { FAKE_CLAUDE_ORPHAN_PIPE: file },
    });
    const alive = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    let orphan = 0;
    let seenEnded = false;
    cleanups.push(() => {
      // only a PID whose end was not seen: once ended it may name another process
      const pid = orphan || (existsSync(file) ? Number(readFileSync(file, 'utf8')) : 0);
      if (pid && !seenEnded && alive(pid)) process.kill(pid);
    });
    h.session.send('go');
    // `close` of the run waits for the orphan's copy of the pipes: the app closes them
    await h.idle();
    expect(h.session.status).toBe('idle');
    expect(h.events.at(-1)).toMatchObject({ type: 'session.ended', ok: true });
    orphan = Number(readFileSync(file, 'utf8'));
    // a server the run left keeps running between messages
    expect(alive(orphan)).toBe(true);
    if (process.platform === 'win32') {
      await h.session.close(); // and ends with the session, in its Job Object
      const end = Date.now() + 5000;
      while (alive(orphan) && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
      seenEnded = !alive(orphan);
      expect(seenEnded).toBe(true);
    }
  }, 20_000);

  it('runs on the stream alone when hooks are off', async () => {
    const h = await open('sessione-01', { hooks: undefined });
    expect(h.session.hooks).toBe(false);
    h.session.send('go');
    await h.idle();
    expect(h.events.every((e) => e.source !== 'hooks')).toBe(true);
    expect(h.events.at(-1)).toMatchObject({ type: 'session.ended', ok: true });
    checkTimeline(h.events);
  }, 60_000);
});

describe('access levels (phase 5j.1)', () => {
  const runArgs = (log: string) =>
    readFileSync(log, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as string[]);
  const modeOf = (args: string[] | undefined) => args?.[args.indexOf('--permission-mode') + 1];

  it('passes the permission mode of each level, from the next run', async () => {
    const log = join(tempDir('cc-argv-'), 'argv.jsonl');
    const h = await open('sessione-01', {
      fakeEnv: { FAKE_CLAUDE_MODE: 'configuration', FAKE_CLAUDE_ARGV_LOG: log },
    });
    for (const access of ['manual', 'auto-edit', 'full'] as const) {
      expect(h.session.send(access, { model: null, effort: null, access })).toBe('started');
      await h.idle();
    }
    expect(runArgs(log).map(modeOf)).toEqual(['manual', 'acceptEdits', 'bypassPermissions']);
    // the timeline records each change of level, with the one before
    const changes = h.events.filter((e) => e.type === 'session.configChanged');
    expect(changes).toMatchObject([
      { access: 'auto-edit', by: 'user' },
      { access: 'full', previousAccess: 'auto-edit', by: 'user' },
    ]);
    expect(h.events.filter((e) => e.type === 'session.started')).toMatchObject([
      { permissionMode: 'default' },
      { permissionMode: 'acceptEdits' },
      { permissionMode: 'bypassPermissions' },
    ]);
  });

  it('applies an edit inside the folder without asking under Accept edits', async () => {
    const asked: unknown[] = [];
    const cwd = tempDir('cc-ws-');
    mkdirSync(join(cwd, 'src'));
    const h = await open('sessione-01', {
      cwd,
      fakeEnv: { FAKE_CLAUDE_MODE: 'permissions' },
      onPartial: () => {},
      onPermissions: (requests) => asked.push(...requests),
    });
    const access = { model: null, effort: null, access: 'auto-edit' } as const;
    expect(h.session.send('[worktree-write]', access)).toBe('started');
    await h.idle();
    expect(asked).toEqual([]);
    expect(readFileSync(join(cwd, 'src', 'index.ts'), 'utf8')).toContain('Claude');
  });

  it('falls back to Manual when Claude settings forbid Full access', async () => {
    const refused: string[] = [];
    const h = await open('sessione-01', {
      fakeEnv: { FAKE_CLAUDE_MODE: 'configuration', FAKE_CLAUDE_NO_BYPASS: '1' },
      onAccessRefused: (notice) => refused.push(notice),
    });
    h.session.send('go', { model: null, effort: null, access: 'full' });
    await h.idle();
    expect(refused).toEqual(['full-disabled']);
    expect(h.reports).toContainEqual(
      expect.objectContaining({ kind: 'claude-setup', name: 'FullAccessDisabled' }),
    );
    // the run itself went on: Claude runs it at `default`, which asks
    expect(h.events.at(-1)).toMatchObject({ type: 'session.ended', ok: true });
  });

  // A run that would wait for ever: only the app's stop ends it. The prompt never reaches Claude
  // Code, so the recording does not start: no turn, no tool.
  it.each([
    ['wider than the level asked for', { FAKE_CLAUDE_REPORTED_MODE: 'bypassPermissions' }, {}],
    ['missing', { FAKE_CLAUDE_REPORTED_MODE: 'none' }, {}],
    ['unknown', { FAKE_CLAUDE_REPORTED_MODE: 'yolo' }, {}],
    ['never confirmed', { FAKE_CLAUDE_INIT: 'silent' }, { modeTimeoutMs: 500 }],
  ])(
    'stops a run before its prompt when the mode is %s',
    async (_, fakeEnv, extra) => {
      const refused: string[] = [];
      const h = await open('sessione-02', {
        fakeEnv: { FAKE_CLAUDE_MODE: 'hang', ...fakeEnv },
        onAccessRefused: (notice) => refused.push(notice),
        ...extra,
      });
      expect(h.session.send('go', { model: null, effort: null, access: 'manual' })).toBe('started');
      await h.idle();
      expect(refused).toEqual(['access-not-applied']);
      expect(h.reports).toContainEqual(
        expect.objectContaining({ kind: 'claude-setup', name: 'AccessNotApplied' }),
      );
      expect(
        h.events.filter((e) => e.type.startsWith('tool.') || e.type === 'session.started'),
      ).toEqual([]);
    },
    30_000,
  );
});
