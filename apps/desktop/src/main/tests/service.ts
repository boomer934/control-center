// Test runs of agent sessions (phase 5i.1, ADR 0025).
//
// - A suite is looked up again in the session's folder at every list, confirmation and start: what
//   runs is what the project says now, and it runs only if the user confirmed that exact command,
//   with that runner, for the workspace (native dialog of the main, see ipc.ts). The command that
//   starts is the one just checked: nothing reads the project's files again (runner.ts).
// - At most one run per Git worktree, whoever started it: two suites in one folder would share its
//   build outputs and ports.
// - The run goes in the session's own folder (its worktree), in a Job Object, or not at all on
//   Windows; its start and end are events of that session (`test.started`, `test.finished`), so the
//   result shows on its lane. Stopping a run ends its job, even after the run's own process exited.
// - The output goes to the same error scanner as the terminal (origin `test`): the errors join
//   the session's events too, with the user's credential values masked. Nothing of the output is
//   stored.
import { randomUUID } from 'node:crypto';
import type { ErrorInput } from '@control-center/app-log';
import type { AppEventDraft, TestOutcome } from '@control-center/event-schema';
import type {
  TestsConfirmResult,
  TestsList,
  TestsRunResult,
  TestSuiteId,
} from '@control-center/ipc-contract';
import { createProcessGroup, type ProcessGroup } from '../agents/process-group';
import type { AgentSessionTarget } from '../agents/service';
import { killTree } from '../claude/kill-tree';
import { createTerminalErrorScanner } from '../terminal/errors';
import { resolveWorkspaceFile, type WorkspaceRoot } from '../workspace/paths';
import {
  readCounts,
  secretValues,
  startTest,
  TEST_TIMEOUT_MS,
  testCommand,
  testEnv,
  type SpawnTest,
  type TestCommand,
} from './runner';
import type { TestSuiteStore } from './store';
import { detectSuites, suiteSignature, type DetectedSuite } from './suites';

/** What the native confirmation names. */
export interface TestConfirmRequest {
  suite: DetectedSuite;
  /** The session's worktree, as the chat names it. */
  worktree: string;
  /** The program that runs the suite, by its real path. */
  runner: string;
}

export interface TestServiceDeps {
  store: Pick<TestSuiteStore, 'get' | 'confirm'>;
  /** The open session `id` of window `owner`, whichever provider runs it. */
  find: (owner: number, id: string) => AgentSessionTarget | undefined;
  /** Asks the user, in the main process, to allow a suite for the workspace. */
  confirm: (owner: number, request: TestConfirmRequest) => Promise<boolean>;
  report: (input: ErrorInput) => unknown;
  env?: NodeJS.ProcessEnv;
  /** Test seams. */
  detect?: (root: string) => Promise<DetectedSuite[]>;
  command?: (suite: DetectedSuite, file: string | undefined) => TestCommand | undefined;
  spawn?: SpawnTest;
  processGroup?: () => ProcessGroup;
  platform?: NodeJS.Platform;
  timeoutMs?: number;
  closeWaitMs?: number;
}

interface Run {
  runId: string;
  suite: TestSuiteId;
  owner: number;
  sessionId: string;
  stop(reason: 'cancelled' | 'timeout'): void;
}

/** Replaces each of `values` in the strings of `value`, at any depth. */
function mask<T>(value: T, values: readonly string[]): T {
  if (!values.length) return value;
  if (typeof value === 'string') {
    let out: string = value;
    for (const secret of values) out = out.split(secret).join('<redacted>');
    return out as T;
  }
  if (Array.isArray(value)) return value.map((item: unknown) => mask(item, values)) as T;
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, mask(item, values)]),
    ) as T;
  return value;
}

export function createTestService(deps: TestServiceDeps) {
  const env = deps.env ?? process.env;
  const platform = deps.platform ?? process.platform;
  const detect = deps.detect ?? detectSuites;
  const command = deps.command ?? ((suite, file) => testCommand(suite, file, env));
  /** worktree key → the run going on in it. */
  const runs = new Map<string, Run>();

  /** The session, still open, still in its folder and in the same worktree. */
  const session = async (owner: number, id: string) => {
    const target = deps.find(owner, id);
    if (!target) return 'closed' as const;
    if (!(await target.verify())) return 'workspace-unavailable' as const;
    return target;
  };

  /** The signature of `suite` with the runner that would run it now; undefined: no runner. */
  const signature = (suite: DetectedSuite) => {
    const runner = command(suite, undefined)?.runner;
    return runner === undefined ? undefined : suiteSignature(suite, runner);
  };

  function begin(
    target: AgentSessionTarget,
    owner: number,
    sessionId: string,
    suite: DetectedSuite,
    program: TestCommand,
    file: string | undefined,
  ): string {
    const runId = randomUUID();
    const key = target.worktree.key;
    const startedAt = Date.now();
    const base = {
      runId,
      suite: suite.script ?? suite.id,
      worktree: target.worktreeName,
      ...(file ? { file: { path: file, external: false as const } } : {}),
    };
    target.emit([{ type: 'test.started', ...base }]);
    const group = (deps.processGroup ?? createProcessGroup)();
    const secrets = secretValues(env);
    const scanner = createTerminalErrorScanner(target.root, (errors) => {
      const drafts: AppEventDraft[] = errors.map((error) => ({
        ...mask(error, secrets),
        type: 'error.detected',
        origin: 'test',
      }));
      target.emit(drafts);
    });
    const notEnded = () =>
      deps.report({
        origin: 'main',
        source: 'child:tests',
        kind: 'child-exit',
        name: 'TestRunNotEnded',
        message: 'Could not end a test run',
      });
    let stopped: 'cancelled' | 'timeout' | undefined;
    let running: ReturnType<typeof startTest> | undefined;
    /** Ends the run's job: its process and all it started, even once that process is gone. */
    const endJob = () => {
      const child = running?.child;
      return child !== undefined && group.end(child);
    };
    const kill = () => {
      const child = running?.child;
      if (!child || endJob()) return;
      // no job: taskkill names the process by PID, only while it is alive (kill-tree.ts)
      if (child.exitCode !== null || child.signalCode !== null) return;
      killTree(child, notEnded);
    };
    const timer = setTimeout(() => run.stop('timeout'), deps.timeoutMs ?? TEST_TIMEOUT_MS);
    timer.unref?.();
    const run: Run = {
      runId,
      suite: suite.id,
      owner,
      sessionId,
      stop(reason) {
        stopped ??= reason;
        kill();
      },
    };
    runs.set(key, run);
    const finish = (outcome: TestOutcome, tail: string) => {
      clearTimeout(timer);
      scanner.flush();
      scanner.dispose();
      group.close();
      if (runs.get(key) === run) runs.delete(key);
      const counts = readCounts(tail);
      target.emit([
        {
          type: 'test.finished',
          ...base,
          outcome,
          durationMs: Date.now() - startedAt,
          ...(counts ? { counts } : {}),
        },
      ]);
    };
    try {
      running = startTest(program, target.root, testEnv(env, target.root, suite.kind), {
        ...(deps.spawn ? { spawn: deps.spawn } : {}),
        ...(deps.closeWaitMs !== undefined ? { closeWaitMs: deps.closeWaitMs } : {}),
        onLinger: () => {
          if (!endJob()) notEnded();
        },
      });
    } catch {
      finish('error', '');
      return runId;
    }
    const child = running.child;
    if (!group.contain(child) && platform === 'win32' && child.pid !== undefined) {
      // not in a job, its processes could outlive a stop: the run does not go on
      deps.report({
        origin: 'main',
        source: 'child:tests',
        kind: 'child-exit',
        name: 'TestRunNotContained',
        message: 'A test run could not be put in a Job Object and was stopped',
      });
      kill();
      void running.done.then(({ tail }) => finish('error', tail));
      return runId;
    }
    running.onOutput((text) => scanner.push(text));
    void running.done.then(({ code, tail, error }) => {
      const outcome: TestOutcome =
        stopped ?? (error && code === null ? 'error' : code === 0 ? 'passed' : 'failed');
      finish(outcome, tail);
    });
    return runId;
  }

  return {
    async list(owner: number, id: string): Promise<TestsList> {
      const target = await session(owner, id);
      if (typeof target === 'string') return { ok: false, error: target };
      const [suites, saved] = await Promise.all([
        detect(target.root),
        deps.store.get(target.workspaceId),
      ]);
      const run = runs.get(target.worktree.key);
      return {
        ok: true,
        suites: suites.map((suite) => {
          const signed = signature(suite);
          return {
            id: suite.id,
            label: suite.label,
            command: target.clean(suite.command).slice(0, 1000),
            confirmed: signed !== undefined && saved[suite.id] === signed,
          };
        }),
        running: run ? { runId: run.runId, suite: run.suite } : null,
      };
    },

    /** The user's yes for one suite of the session's folder, asked in a native dialog. */
    async confirm(owner: number, id: string, suiteId: TestSuiteId): Promise<TestsConfirmResult> {
      const target = await session(owner, id);
      if (typeof target === 'string') return target;
      const suite = (await detect(target.root)).find((entry) => entry.id === suiteId);
      if (!suite) return 'not-found';
      const runner = command(suite, undefined)?.runner;
      if (runner === undefined) return 'runner-unavailable';
      const signed = suiteSignature(suite, runner);
      if ((await deps.store.get(target.workspaceId))[suite.id] === signed) return 'confirmed';
      const yes = await Promise.resolve()
        .then(() => deps.confirm(owner, { suite, worktree: target.worktreeName, runner }))
        .catch(() => false);
      if (!yes) return 'cancelled';
      // the script or the runner may have changed while the dialog was open: what was shown is
      // what is saved, or nothing
      const again = (await detect(target.root)).find((entry) => entry.id === suiteId);
      if (!again || signature(again) !== signed) return 'cancelled';
      if (deps.find(owner, id) === undefined) return 'closed';
      return (await deps.store.confirm(target.workspaceId, suite.id, signed))
        ? 'confirmed'
        : 'cancelled';
    },

    async start(
      owner: number,
      id: string,
      suiteId: TestSuiteId,
      file?: string,
    ): Promise<TestsRunResult> {
      const target = await session(owner, id);
      if (typeof target === 'string') return { ok: false, error: target };
      if (runs.has(target.worktree.key)) return { ok: false, error: 'busy' };
      const suite = (await detect(target.root)).find((entry) => entry.id === suiteId);
      if (!suite) return { ok: false, error: 'not-found' };
      if (file && !(await resolveWorkspaceFile(target.root as WorkspaceRoot, file)))
        return { ok: false, error: 'invalid-file' };
      // the command checked against the confirmation is the one that starts
      const program = command(suite, file);
      if (!program) return { ok: false, error: 'runner-unavailable' };
      const saved = await deps.store.get(target.workspaceId);
      if (saved[suite.id] !== suiteSignature(suite, program.runner))
        return { ok: false, error: 'unconfirmed' };
      // checked again after the waits: the session may have closed, another run may have started
      if (deps.find(owner, id) === undefined) return { ok: false, error: 'closed' };
      if (runs.has(target.worktree.key)) return { ok: false, error: 'busy' };
      return { ok: true, runId: begin(target, owner, id, suite, program, file) };
    },

    /** Stops the run of the session's worktree, if this session started it. */
    cancel(owner: number, id: string): boolean {
      const target = deps.find(owner, id);
      const run = target && runs.get(target.worktree.key);
      if (!run || run.owner !== owner || run.sessionId !== id) return false;
      run.stop('cancelled');
      return true;
    },

    /** A window closed or navigated away: its runs stop. */
    closeOwner(owner: number): void {
      for (const run of runs.values()) if (run.owner === owner) run.stop('cancelled');
    },

    closeAll(): void {
      for (const run of runs.values()) run.stop('cancelled');
    },
  };
}

export type TestService = ReturnType<typeof createTestService>;
