// Test runs of agent sessions (phase 5i.1, ADR 0025).
//
// - A suite is looked up again in the session's folder at every list, confirmation and start: what
//   runs is what the project says now, and it runs only if the user confirmed that exact command
//   for the workspace (native dialog of the main, see ipc.ts).
// - At most one run per Git worktree, whoever started it: two suites in one folder would share its
//   build outputs and ports.
// - The run goes in the session's own folder (its worktree), in a Job Object; its start and end are
//   events of that session (`test.started`, `test.finished`), so the result shows on its lane.
// - The output goes to the same error scanner as the terminal (origin `test`): the errors join
//   the session's events too. Nothing of the output is stored.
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
  timeoutMs?: number;
}

interface Run {
  runId: string;
  suite: TestSuiteId;
  owner: number;
  sessionId: string;
  stop(reason: 'cancelled' | 'timeout'): void;
}

export function createTestService(deps: TestServiceDeps) {
  const detect = deps.detect ?? detectSuites;
  const command =
    deps.command ?? ((suite, file) => testCommand(suite, file, deps.env ?? process.env));
  /** worktree key → the run going on in it. */
  const runs = new Map<string, Run>();

  /** The session, still open and still in its folder. */
  const session = async (owner: number, id: string) => {
    const target = deps.find(owner, id);
    if (!target) return 'closed' as const;
    if (!(await target.verify())) return 'workspace-unavailable' as const;
    return target;
  };

  const confirmed = async (target: AgentSessionTarget, suite: DetectedSuite) =>
    (await deps.store.get(target.workspaceId))[suite.id] === suiteSignature(suite);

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
    const scanner = createTerminalErrorScanner(target.root, (errors) => {
      const drafts: AppEventDraft[] = errors.map((error) => ({
        ...error,
        type: 'error.detected',
        origin: 'test',
      }));
      target.emit(drafts);
    });
    let stopped: 'cancelled' | 'timeout' | undefined;
    let running: ReturnType<typeof startTest> | undefined;
    const kill = () => {
      const child = running?.child;
      if (!child || child.exitCode !== null || child.signalCode !== null) return;
      killTree(
        child,
        () =>
          deps.report({
            origin: 'main',
            source: 'child:tests',
            kind: 'child-exit',
            name: 'TestRunNotEnded',
            message: 'Could not end a test run',
          }),
        { endJob: () => group.end(child) },
      );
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
      running = startTest(program, target.root, testEnv(deps.env ?? process.env), deps.spawn);
    } catch {
      finish('error', '');
      return runId;
    }
    group.contain(running.child);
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
        suites: suites.map((suite) => ({
          id: suite.id,
          label: suite.label,
          command: target.clean(suite.command).slice(0, 1000),
          confirmed: saved[suite.id] === suiteSignature(suite),
        })),
        running: run ? { runId: run.runId, suite: run.suite } : null,
      };
    },

    /** The user's yes for one suite of the session's folder, asked in a native dialog. */
    async confirm(owner: number, id: string, suiteId: TestSuiteId): Promise<TestsConfirmResult> {
      const target = await session(owner, id);
      if (typeof target === 'string') return target;
      const suite = (await detect(target.root)).find((entry) => entry.id === suiteId);
      if (!suite) return 'not-found';
      if (await confirmed(target, suite)) return 'confirmed';
      const yes = await Promise.resolve()
        .then(() => deps.confirm(owner, { suite, worktree: target.worktreeName }))
        .catch(() => false);
      if (!yes) return 'cancelled';
      // the script may have changed while the dialog was open: what was shown is what is saved
      const again = (await detect(target.root)).find((entry) => entry.id === suiteId);
      if (!again || suiteSignature(again) !== suiteSignature(suite)) return 'cancelled';
      if (deps.find(owner, id) === undefined) return 'closed';
      return (await deps.store.confirm(target.workspaceId, suite.id, suiteSignature(suite)))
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
      if (!(await confirmed(target, suite))) return { ok: false, error: 'unconfirmed' };
      if (file && !(await resolveWorkspaceFile(target.root as WorkspaceRoot, file)))
        return { ok: false, error: 'invalid-file' };
      const program = command(suite, file);
      if (!program) return { ok: false, error: 'runner-unavailable' };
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
