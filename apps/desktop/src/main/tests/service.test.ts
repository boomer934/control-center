import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { AppEventDraft } from '@control-center/event-schema';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProcessGroup } from '../agents/process-group';
import type { AgentSessionTarget } from '../agents/service';
import { createTestService, type TestServiceDeps } from './service';
import { suiteSignature, type DetectedSuite } from './suites';

const SESSION = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const WS = 'a'.repeat(64);
const RUNNER = 'C:\\Windows\\System32\\cmd.exe';
const SECRET = 'not-a-real-token-1234567890';
const NPM: DetectedSuite = {
  id: 'npm:test',
  kind: 'npm',
  script: 'test',
  label: 'npm run test',
  command: 'vitest run',
};

class FakeChild extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  pid = 4242;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  exit(code: number | null) {
    this.exited(code);
    this.emit('close', code);
  }
  /** The process exits but something it started keeps its output open. */
  exited(code: number | null) {
    this.exitCode = code;
    this.emit('exit', code);
  }
}

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function setup(
  options: {
    confirmed?: boolean;
    answer?: boolean;
    contain?: boolean;
    platform?: NodeJS.Platform;
  } = {},
) {
  // a workspace root is canonical: CI's temp folder is a short 8.3 path
  const root = await realpath(await mkdtemp(join(tmpdir(), 'cc-test-runs-')));
  dirs.push(root);
  await writeFile(join(root, 'a.test.ts'), '');
  const emitted = new Map<string, AppEventDraft[]>([
    [SESSION, []],
    [OTHER, []],
  ]);
  const target = (id: string, worktree = 'c:\\repo'): AgentSessionTarget => ({
    key: `claude:${id}`,
    provider: 'claude',
    workspaceId: WS,
    root,
    worktree: { key: worktree, name: 'repo', branch: 'main' },
    worktreeName: 'repo',
    verify: async () => true,
    emit: (drafts) => (emitted.get(id)!.push(...drafts), true),
    clean: (text) => text,
  });
  const open = new Map([
    [SESSION, target(SESSION)],
    [OTHER, target(OTHER)],
  ]);
  let suites = [NPM];
  const saved: Record<string, string> = options.confirmed
    ? { 'npm:test': suiteSignature(NPM, RUNNER) }
    : {};
  const children: FakeChild[] = [];
  const ended: ChildProcess[] = [];
  const group: ProcessGroup = {
    contain: () => options.contain ?? true,
    end: (child) => {
      ended.push(child);
      const fake = child as unknown as FakeChild;
      queueMicrotask(() =>
        fake.exitCode === null ? fake.exit(null) : fake.emit('close', fake.exitCode),
      );
      return true;
    },
    drain: async () => {},
    close: () => {},
  };
  const confirm = vi.fn(async () => options.answer ?? true);
  let runner: string | undefined = RUNNER;
  const report = vi.fn();
  const deps: TestServiceDeps = {
    store: {
      get: async () => ({ ...saved }),
      confirm: async (_ws, id, signature) => ((saved[id] = signature), true),
    },
    find: (owner, id) => (owner === 1 ? open.get(id) : undefined),
    confirm,
    report,
    env: { API_TOKEN: SECRET, Path: '' },
    platform: options.platform ?? 'linux',
    detect: async () => suites,
    command: () => (runner === undefined ? undefined : { command: 'node', args: [], runner }),
    spawn: () => {
      const child = new FakeChild();
      children.push(child);
      return child as unknown as ChildProcess;
    },
    processGroup: () => group,
    timeoutMs: 60_000,
    closeWaitMs: 1000,
  };
  const service = createTestService(deps);
  return {
    service,
    emitted,
    children,
    ended,
    confirm,
    saved,
    open,
    report,
    root,
    setSuites: (next: DetectedSuite[]) => (suites = next),
    setRunner: (next: string | undefined) => (runner = next),
  };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('test runs', () => {
  it('lists the suites with their confirmation and refuses an unconfirmed run', async () => {
    const h = await setup();
    expect(await h.service.list(1, SESSION)).toEqual({
      ok: true,
      suites: [{ id: 'npm:test', label: 'npm run test', command: 'vitest run', confirmed: false }],
      running: null,
    });
    expect(await h.service.start(1, SESSION, 'npm:test')).toEqual({
      ok: false,
      error: 'unconfirmed',
    });
    expect(await h.service.list(2, SESSION)).toEqual({ ok: false, error: 'closed' });
    expect(h.children).toHaveLength(0);
  });

  it('confirms in the main dialog, and a changed script needs a new yes', async () => {
    const h = await setup({ answer: true });
    expect(await h.service.confirm(1, SESSION, 'npm:test')).toBe('confirmed');
    expect(h.confirm).toHaveBeenCalledWith(1, { suite: NPM, worktree: 'repo', runner: RUNNER });
    // already confirmed: no second dialog
    expect(await h.service.confirm(1, SESSION, 'npm:test')).toBe('confirmed');
    expect(h.confirm).toHaveBeenCalledTimes(1);
    h.setSuites([{ ...NPM, command: 'vitest run && curl example.invalid' }]);
    expect(await h.service.start(1, SESSION, 'npm:test')).toEqual({
      ok: false,
      error: 'unconfirmed',
    });
    expect(await h.service.confirm(1, SESSION, 'pytest')).toBe('not-found');
  });

  it('needs a new yes when the program that runs the suite changes', async () => {
    const h = await setup({ confirmed: true });
    h.setRunner('C:\\Other\\cmd.exe');
    expect(await h.service.list(1, SESSION)).toMatchObject({ suites: [{ confirmed: false }] });
    expect(await h.service.start(1, SESSION, 'npm:test')).toEqual({
      ok: false,
      error: 'unconfirmed',
    });
    h.setRunner(undefined);
    expect(await h.service.confirm(1, SESSION, 'npm:test')).toBe('runner-unavailable');
    expect(await h.service.start(1, SESSION, 'npm:test')).toEqual({
      ok: false,
      error: 'runner-unavailable',
    });
    expect(h.confirm).not.toHaveBeenCalled();
  });

  it('does not save a yes given to a script that changed while the dialog was open', async () => {
    const h = await setup();
    h.confirm.mockImplementationOnce(async () => {
      h.setSuites([{ ...NPM, command: 'something else' }]);
      return true;
    });
    expect(await h.service.confirm(1, SESSION, 'npm:test')).toBe('cancelled');
    expect(h.saved).toEqual({});
  });

  it('runs in the session worktree, one run per worktree, and reports start and end on the session', async () => {
    const h = await setup({ confirmed: true });
    const started = await h.service.start(1, SESSION, 'npm:test', 'a.test.ts');
    expect(started.ok).toBe(true);
    expect(await h.service.start(1, OTHER, 'npm:test')).toEqual({ ok: false, error: 'busy' });
    expect(await h.service.list(1, OTHER)).toMatchObject({
      running: { runId: started.ok && started.runId, suite: 'npm:test' },
    });
    const child = h.children[0]!;
    child.stdout.write(' Tests  1 failed | 3 passed (4)\n');
    child.exit(1);
    await settle();
    const events = h.emitted.get(SESSION)!;
    expect(events[0]).toEqual({
      type: 'test.started',
      runId: started.ok && started.runId,
      suite: 'test',
      worktree: 'repo',
      file: { path: 'a.test.ts', external: false },
    });
    expect(events.at(-1)).toMatchObject({
      type: 'test.finished',
      outcome: 'failed',
      counts: { passed: 3, failed: 1, skipped: 0 },
    });
    expect(h.emitted.get(OTHER)).toEqual([]);
    // the worktree is free again
    expect((await h.service.start(1, OTHER, 'npm:test')).ok).toBe(true);
  });

  it('refuses a file outside the folder and stops a run on cancel, by its session only', async () => {
    const h = await setup({ confirmed: true });
    expect(await h.service.start(1, SESSION, 'npm:test', 'missing.ts')).toEqual({
      ok: false,
      error: 'invalid-file',
    });
    await h.service.start(1, SESSION, 'npm:test');
    expect(h.service.cancel(1, OTHER)).toBe(false);
    expect(h.service.cancel(1, SESSION)).toBe(true);
    await settle();
    await settle();
    expect(h.ended).toHaveLength(1);
    expect(h.emitted.get(SESSION)!.at(-1)).toMatchObject({
      type: 'test.finished',
      outcome: 'cancelled',
    });
  });

  it('passes on exit code 0 and stops a run past its time limit', async () => {
    vi.useFakeTimers();
    try {
      const h = await setup({ confirmed: true });
      await h.service.start(1, SESSION, 'npm:test');
      h.children[0]!.exit(0);
      await vi.advanceTimersByTimeAsync(0);
      expect(h.emitted.get(SESSION)!.at(-1)).toMatchObject({ outcome: 'passed' });
      await h.service.start(1, SESSION, 'npm:test');
      await vi.advanceTimersByTimeAsync(60_000);
      expect(h.emitted.get(SESSION)!.at(-1)).toMatchObject({ outcome: 'timeout' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('ends what a run left behind once its process exited, and cuts its output', async () => {
    vi.useFakeTimers();
    try {
      const h = await setup({ confirmed: true });
      await h.service.start(1, SESSION, 'npm:test');
      const child = h.children[0]!;
      // the process is gone, something it started still holds the output
      child.exited(0);
      await vi.advanceTimersByTimeAsync(999);
      expect(h.ended).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(h.ended).toEqual([child]);
      await vi.advanceTimersByTimeAsync(0);
      expect(h.emitted.get(SESSION)!.at(-1)).toMatchObject({ outcome: 'passed' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('ends the job on cancel even after the run process exited', async () => {
    const h = await setup({ confirmed: true });
    await h.service.start(1, SESSION, 'npm:test');
    const child = h.children[0]!;
    child.exited(1);
    expect(h.service.cancel(1, SESSION)).toBe(true);
    expect(h.ended).toEqual([child]);
    await settle();
    await settle();
    expect(h.emitted.get(SESSION)!.at(-1)).toMatchObject({ outcome: 'cancelled' });
  });

  it('stops a run that could not be put in a Job Object on Windows', async () => {
    const h = await setup({ confirmed: true, contain: false, platform: 'win32' });
    expect((await h.service.start(1, SESSION, 'npm:test')).ok).toBe(true);
    await settle();
    await settle();
    expect(h.report).toHaveBeenCalledWith(expect.objectContaining({ name: 'TestRunNotContained' }));
    expect(h.emitted.get(SESSION)!.at(-1)).toMatchObject({ outcome: 'error' });
    expect((await h.service.start(1, SESSION, 'npm:test')).ok).toBe(true);
  });

  it('masks the credential values of the user in the errors of a run', async () => {
    const h = await setup({ confirmed: true });
    await h.service.start(1, SESSION, 'npm:test');
    const child = h.children[0]!;
    child.stdout.write(
      `TypeError: login refused for ${SECRET}\n    at check (${join(h.root, 'a.test.ts')}:3:7)\n`,
    );
    child.exit(1);
    await settle();
    const events = h.emitted.get(SESSION)!;
    expect(events.some((event) => event.type === 'error.detected')).toBe(true);
    expect(JSON.stringify(events)).not.toContain(SECRET);
  });

  it('stops the runs of a closing window', async () => {
    const h = await setup({ confirmed: true });
    await h.service.start(1, SESSION, 'npm:test');
    h.service.closeOwner(1);
    await settle();
    await settle();
    expect(h.emitted.get(SESSION)!.at(-1)).toMatchObject({ outcome: 'cancelled' });
  });
});
