// One Claude Code session driven by the main process.
//
// Each user message is one run: `claude -p --input-format stream-json --output-format
// stream-json`, resumed with `--resume <id>` after the first, started without a shell under
// superviseChild. Its stdout (stream-json) and the hook events delivered by the bridge pipe go
// through the live normalizers of @control-center/event-schema and leave as AgentEvents. The
// session owns its pipe, its token and its temporary files, and removes them when it closes.
import { randomUUID } from 'node:crypto';
import type { ChildProcess } from 'node:child_process';
import type { ErrorInput } from '@control-center/app-log';
import {
  LiveClaudeSession,
  makeTextCleaner,
  type AgentEvent,
  type AppEventDraft,
  type ErrorDraft,
} from '@control-center/event-schema';
import type { AgentAccessNotice, AgentConfig } from '@control-center/ipc-contract';
import {
  MAX_CLAUDE_PARTIAL_CHARS,
  type ClaudePermission,
  type ClaudeEditable,
  type ClaudePermissionChoice,
  type ClaudeRespondResult,
} from '@control-center/ipc-contract/claude';
import {
  createBridgeServer,
  newPipeName,
  newToken,
  type BridgeServer,
  type HookPayload,
  type RejectSummary,
} from '@control-center/hooks-bridge';
import { z } from 'zod';
import { superviseChild } from '../errors/children';
import { TESTED_CLAUDE_VERSIONS, type Program } from './cli';
import { killTree, type Teardown } from './kill-tree';
import { closePipesAfterExit } from '../agents/child-pipes';
import { createProcessGroup, DRAIN_MS } from '../agents/process-group';
import { ClaudeNativeSessionId } from './history';
import { parseClaudeInitLine } from './catalog';
import {
  CLAUDE_PERMISSION_MODES,
  claudeConfigArgs,
  isKnownPermissionMode,
  permissionModeRank,
  samePermissionMode,
} from './models';
import type { EditableFs } from '../workspace/paths';
import { createClaudePermissions, type ConfirmEdit } from './permissions';
import {
  createSessionDir,
  hookCommand,
  hookSettings,
  type HookRunner,
  type SessionFiles,
} from './session-files';

export type ClaudeSessionStatus = 'idle' | 'running' | 'closed';
export type SendResult = 'started' | 'busy' | 'closed';

export interface ClaudeSessionOptions {
  /** The app's id of the session (a UUID). Claude's own id is learnt from the first run. */
  sessionId?: string;
  /** Workspace root, already verified by the workspace service. */
  cwd: string;
  /** The app's data folder: the session's temporary files go under it. */
  dataDir: string;
  claude: Program;
  /** How to run the hook script; undefined runs the session on the stream alone. */
  hooks?: HookRunner;
  /** Claude's session id to resume from the first run on. */
  resume?: string;
  /**
   * A branch (phase 5i.3): the first run forks `resume` (`--fork-session`), cut after the assistant
   * message `at` (`--resume-session-at`), until Claude reports the branch's own session id.
   */
  fork?: { at: string };
  /** Model and effort the resumed session's last runs used (phase 5f). */
  resumeConfig?: AgentConfig;
  env?: NodeJS.ProcessEnv;
  /** Test seam for the path checks of edited arguments (phase 5i.2). */
  editableFs?: EditableFs;
  report: (input: ErrorInput) => unknown;
  onEvents: (events: AgentEvent[]) => void;
  onPermissions?: (requests: ClaudePermission[]) => void;
  onPartial?: (text: string) => void;
  onSessionId?: (id: string) => void;
  /** The run's last assistant message of the main agent, as the run ends (phase 5i.3). */
  onTurnPoint?: (at: string) => void;
  onStatus?: (status: ClaudeSessionStatus) => void;
  /**
   * The tools, MCP servers, plugins and skills of the session's first `system/init` line (phase
   * 5h.2), for the capability inventory as an additive read.
   */
  onCapabilities?: (read: NonNullable<ReturnType<typeof parseClaudeInitLine>>) => void;
  /**
   * Claude Code applies another permission mode than the access level asked for (phase 5j.1):
   * the session falls back to `manual`. A wider, unknown or unconfirmed mode also stops the run.
   */
  onAccessRefused?: (notice: AgentAccessNotice) => void;
  /** How long a run waits for Claude Code to confirm its permission mode (default 30 s). */
  modeTimeoutMs?: number;
  testedVersions?: readonly string[];
  now?: () => Date;
}

export interface ClaudeSession {
  readonly id: string;
  readonly status: ClaudeSessionStatus;
  /** True when hook events reach the session through the bridge. */
  readonly hooks: boolean;
  /** Claude's own session id, once the first run reported it. */
  readonly claudeSessionId: string | undefined;
  /**
   * Sends a user message: starts a run, unless one is running or the session is closed. `config`:
   * model and effort of this run (already checked against the catalog); absent, the CLI decides.
   */
  send(text: string, config?: AgentConfig): SendResult;
  /**
   * A permission decision; `edit`: arguments the user changed (phase 5i.2), approve only, sent
   * only after `confirm` (the main's native dialog) says yes.
   */
  respond(
    requestId: string,
    choice: ClaudePermissionChoice,
    edit?: ClaudeEditable,
    confirm?: ConfirmEdit,
  ): Promise<ClaudeRespondResult>;
  /** Adds errors the app found in the workspace's output (phase 5e) to the session's events. */
  reportErrors(errors: readonly ErrorDraft[], at: Date): void;
  /** Adds events the app produced itself (test runs, diffs: phase 5i.1) to the session's events. */
  reportAppEvents(drafts: readonly AppEventDraft[], at: Date): void;
  /** Stops the running run. */
  interrupt(): boolean;
  /** Synchronous end of the running run, for app quit: no event is emitted after it. */
  terminate(): void;
  close(): Promise<void>;
}

/** A user message: Claude Code's stream-json input format. */
const userMessage = (text: string) => ({
  type: 'user',
  message: { role: 'user', content: [{ type: 'text', text }] },
});

/** A message id of Claude Code's transcript: a UUID, never an option-like value. */
const messageUuid = z.uuid();
/** An assistant message of the session's own agent (not a subagent's), with its id (5i.3). */
const mainAssistant = z.looseObject({
  type: z.literal('assistant'),
  uuid: messageUuid,
  parent_tool_use_id: z.null().optional(),
});
/** What every stream-json line must at least be; the normalizers check the rest field by field. */
const streamLineSchema = z.looseObject({ type: z.string().min(1).max(64) });
/** The answer to a run's `initialize`: only the permission mode is read from it here. */
const initializeAnswer = z.looseObject({
  type: z.literal('control_response'),
  response: z.looseObject({
    subtype: z.string().max(64),
    request_id: z.string().max(128).optional(),
    response: z
      .looseObject({ current_permission_mode: z.string().max(64).optional() })
      .nullable()
      .optional(),
  }),
});
type InitializeResponse = Pick<
  z.infer<typeof initializeAnswer>['response'],
  'subtype' | 'response'
>;
/** Claude Code reads its settings, plugins and MCP servers before it answers `initialize`. */
const MODE_TIMEOUT_MS = 30_000;
const textDelta = z.looseObject({
  parent_tool_use_id: z.null().optional(),
  event: z.looseObject({
    type: z.literal('content_block_delta'),
    delta: z.looseObject({ type: z.literal('text_delta'), text: z.string() }),
  }),
});

export const MAX_LINE_CHARS = 16 * 1024 * 1024;
export const MAX_MESSAGE_CHARS = 100_000;
/** How long close() waits for the run to end before it abandons the teardown. */
const CLOSE_WAIT_MS = 3000;

const warnedVersions = new Set<string>();

const DEFAULT_CONFIG: AgentConfig = { model: null, effort: null, access: 'manual' };
const runConfig = (config: AgentConfig) => ({
  model: config.model ?? undefined,
  effort: config.effort ?? undefined,
  access: config.access,
});

/** One Console line for a batch of refused hook messages: codes and counts, nothing else. */
export function describeRejects(summary: RejectSummary): string {
  const parts = Object.entries(summary.counts).map(([code, n]) =>
    n === 1 ? code : `${code} ×${n}`,
  );
  const more = summary.final
    ? ''
    : summary.capped
      ? '; further refusals counted until the session closes'
      : '';
  return `Refused ${summary.total} hook message(s) (${parts.join(', ')})${more}`;
}

/** The user's environment minus Electron's own switches. */
function childEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) if (!/^ELECTRON_/i.test(k)) out[k] = v;
  return out;
}

export async function openClaudeSession(options: ClaudeSessionOptions): Promise<ClaudeSession> {
  const id = options.sessionId ?? randomUUID();
  const now = () => (options.now?.() ?? new Date()).toISOString();
  const tested = options.testedVersions ?? TESTED_CLAUDE_VERSIONS;
  const live = new LiveClaudeSession({ sessionId: id, cwd: options.cwd });
  if (options.resumeConfig) live.restoreConfig(runConfig(options.resumeConfig));
  const report = (input: Omit<ErrorInput, 'origin' | 'source'> & { source?: string }) =>
    options.report({ origin: 'child', source: 'child:claude', ...input });

  let status: ClaudeSessionStatus = 'idle';
  /** Set when close() starts: it awaits before the status is 'closed', no run may start meanwhile. */
  let closing: Promise<void> | undefined;
  let claudeSessionId = ClaudeNativeSessionId.safeParse(options.resume).data;
  /** The message a branch's session is cut after, until the fork has its own id (5i.3). */
  let forkAt =
    claudeSessionId && options.fork ? messageUuid.safeParse(options.fork.at).data : undefined;
  /** The last assistant message of the main agent in the running run (5i.3). */
  let lastAssistant: string | undefined;
  let run:
    | {
        child: ChildProcess;
        buffer: string;
        discardingLine: boolean;
        stopping: boolean;
        /** The permission mode the run was started with; checked against its `init` line. */
        mode: string;
        modeChecked: boolean;
        /**
         * The user message, held until the answer to `initialize` confirms the permission mode:
         * Claude Code reads no prompt, so runs no tool, before the app knows what it may do.
         */
        prompt?: string;
        initializeId: string;
        modeTimer?: NodeJS.Timeout;
        /** The run's one teardown, shared by interrupt, close and a failed stdin write. */
        teardown?: Teardown;
        done: Promise<void>;
      }
    | undefined;

  const clean = makeTextCleaner(options.cwd);
  const permissions = createClaudePermissions({
    root: options.cwd,
    clean,
    write: (line) => {
      const current = run;
      const input = current?.child.stdin;
      if (!current || current.stopping || !input?.writable) return false;
      input.write(`${line}\n`, (error) => {
        if (error && run === current && !current.stopping) stopRun(current);
      });
      return true;
    },
    publish: (requests) => options.onPermissions?.(requests),
    ...(options.editableFs && { editableFs: options.editableFs }),
  });
  let partial = '';
  let previewTimer: NodeJS.Timeout | undefined;
  const clearPreview = () => {
    clearTimeout(previewTimer);
    previewTimer = undefined;
    if (!partial) return;
    partial = '';
    options.onPartial?.('');
  };
  const preview = (line: unknown) => {
    const delta = textDelta.safeParse(line);
    if (!delta.success || !options.onPartial || partial.length >= MAX_CLAUDE_PARTIAL_CHARS) return;
    partial += delta.data.event.delta.text.slice(0, MAX_CLAUDE_PARTIAL_CHARS - partial.length);
    if (!previewTimer) {
      previewTimer = setTimeout(() => {
        previewTimer = undefined;
        // Keep the current word buffered until it can be redacted as a whole.
        const completeWords = partial.replace(/\S+$/, '');
        options.onPartial?.(clean(completeWords).slice(0, MAX_CLAUDE_PARTIAL_CHARS));
      }, 40);
    }
  };

  const setStatus = (next: ClaudeSessionStatus) => {
    if (status === next) return;
    status = next;
    options.onStatus?.(next);
  };
  const emit = (events: AgentEvent[]) => {
    // a run that outlives close() (slow kill) must not speak for a session already closed
    if (events.length > 0 && status !== 'closed') options.onEvents(events);
  };

  // ── the bridge: pipe server and session files ──
  let server: BridgeServer | undefined;
  /** The hooks, as inline JSON for `--settings`: no settings file on disk. */
  let settingsArg: string | undefined;
  const onHook = (payload: HookPayload, receivedAt: string) => {
    if (!run) return; // a late hook of a finished run
    emit(live.hook({ capturedAt: receivedAt, payload }));
  };
  const files: SessionFiles = await createSessionDir(options.dataDir, id);
  const command = options.hooks && hookCommand(options.hooks, files.bridgeFile);
  if (command) {
    const config = { v: 1 as const, pipe: newPipeName(), token: newToken() };
    const bridge = createBridgeServer({
      pipe: config.pipe,
      token: config.token,
      onEvent: onHook,
      onReject: (summary) =>
        options.report({
          origin: 'main',
          source: 'hooks-bridge',
          kind: 'bridge-rejected',
          name: 'BridgeRejected',
          message: describeRejects(summary),
        }),
    });
    try {
      await bridge.listen();
      // the pipe exists before anyone can learn its name from the bridge file
      await files.writeBridge(config);
    } catch (error) {
      await bridge.close();
      await files.remove();
      throw error;
    }
    server = bridge;
    settingsArg = JSON.stringify(hookSettings(command));
  } else if (options.hooks) {
    report({
      kind: 'claude-setup',
      name: 'HooksUnavailable',
      message: 'The data folder path cannot be passed to a hook command: hooks are off',
    });
  }
  const killFailed = () =>
    report({
      kind: 'child-exit',
      name: 'ProcessTreeNotEnded',
      message:
        'Could not end every process of a Claude run (taskkill failed or did not finish): commands it started may still be running',
    });
  // one Job Object per run: stopping a run ends what it started, closing the session ends what
  // earlier runs left behind (ADR 0022)
  const processes = createProcessGroup({
    onUncontained: () =>
      report({
        kind: 'claude-setup',
        name: 'ProcessJobUnavailable',
        message:
          'Claude runs are not in a Job Object: stopping a run may leave processes it started running',
      }),
  });
  const endRun = (child: ChildProcess) => () => processes.end(child);
  /** Starts the run's teardown, once: a second stop joins the first instead of racing it. */
  const stopRun = (current: NonNullable<typeof run>): Teardown => {
    current.stopping = true;
    current.teardown ??= killTree(current.child, killFailed, { endJob: endRun(current.child) });
    return current.teardown;
  };

  // ── stream-json from stdout ──
  let droppedLines = 0;
  let initRead = false;
  const onLine = (text: string) => {
    if (text.length > MAX_LINE_CHARS) {
      droppedLines++;
      return;
    }
    if (!text.trim()) return;
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      droppedLines++;
      return;
    }
    const line = streamLineSchema.safeParse(value);
    if (!line.success) {
      droppedLines++;
      return;
    }
    const l = line.data;
    if (run?.stopping && l.type.startsWith('control_')) return;
    if (run?.prompt !== undefined && l.type === 'control_response') {
      const answer = initializeAnswer.safeParse(l);
      if (answer.success && answer.data.response.request_id === run.initializeId)
        confirmMode(run, answer.data.response);
      return;
    }
    if (permissions.receive(l)) return;
    if (l.type === 'stream_event') {
      if (!run?.stopping) preview(l);
      return;
    }
    if (l.type === 'system' && l.subtype === 'init') {
      const sid = ClaudeNativeSessionId.safeParse(l.session_id);
      if (sid.success && sid.data !== claudeSessionId) {
        claudeSessionId = sid.data;
        // the branch has its own session now: the next runs resume it as it is
        forkAt = undefined;
        options.onSessionId?.(sid.data);
      }
      if (!initRead && options.onCapabilities) {
        initRead = true;
        const read = parseClaudeInitLine(l);
        if (read) options.onCapabilities(read);
      }
      // a second check: the mode was confirmed before the prompt, the line must not contradict it
      if (run && !run.modeChecked) {
        run.modeChecked = true;
        if (typeof l.permissionMode === 'string') checkPermissionMode(run, l.permissionMode);
      }
      const version = typeof l.claude_code_version === 'string' ? l.claude_code_version : '';
      if (version && !tested.includes(version) && !warnedVersions.has(version)) {
        warnedVersions.add(version);
        report({
          kind: 'claude-setup',
          name: 'UntestedClaudeVersion',
          message: `Claude Code ${version.slice(0, 40)} is not among the tested versions (${tested.join(', ')})`,
        });
      }
    }
    if (l.type === 'assistant' && run && !run.stopping) {
      const message = mainAssistant.safeParse(l);
      if (message.success) lastAssistant = message.data.uuid;
    }
    const events = live.stream(l, now());
    if (events.some((event) => event.type === 'message.assistant' && event.agentId === 'main'))
      clearPreview();
    emit(events);
    if (l.type === 'result') {
      clearPreview();
      permissions.clear();
      run?.child.stdin?.end(); // the turn is over: let the process exit
    }
  };

  /**
   * The answer to the run's `initialize`: the prompt goes to Claude Code only when the mode it
   * reports is the one asked for or narrower. An error, a missing or unknown mode, a wider one or
   * no answer in time stops the run before it has read the prompt.
   */
  const confirmMode = (current: NonNullable<typeof run>, answer: InitializeResponse) => {
    clearTimeout(current.modeTimer);
    const reported =
      answer.subtype === 'success' ? answer.response?.current_permission_mode : undefined;
    const text = current.prompt;
    current.prompt = undefined;
    if (!checkPermissionMode(current, reported)) return;
    // narrower than asked (Full access disabled): the `init` line is checked against this one
    if (reported) current.mode = reported;
    if (text !== undefined && !current.stopping)
      current.child.stdin?.write(`${JSON.stringify(userMessage(text))}\n`);
  };

  /**
   * The mode Claude Code reports is the one asked for. Claude falls back to `default` without an
   * error when its settings forbid `bypassPermissions`: the session then drops to `manual`, says
   * why and the run goes on. A wider mode, or one the app cannot read (a setting or a CLI change
   * it does not know), stops the run. False when the run was stopped.
   */
  const checkPermissionMode = (current: NonNullable<typeof run>, reported: unknown): boolean => {
    if (typeof reported === 'string' && samePermissionMode(reported, current.mode)) return true;
    const known = typeof reported === 'string' && isKnownPermissionMode(reported);
    const wider = !known || permissionModeRank(reported) > permissionModeRank(current.mode);
    const shown = known ? reported : typeof reported === 'string' ? 'an unknown mode' : 'no mode';
    if (wider) stopRun(current);
    const notice: AgentAccessNotice =
      !wider && current.mode === CLAUDE_PERMISSION_MODES.full
        ? 'full-disabled'
        : 'access-not-applied';
    report({
      kind: 'claude-setup',
      name: notice === 'full-disabled' ? 'FullAccessDisabled' : 'AccessNotApplied',
      message:
        notice === 'full-disabled'
          ? 'Full access is disabled by your Claude settings: the session is back to Manual'
          : `Claude Code reported ${known ? 'permission mode ' : ''}${shown} instead of ${current.mode}: ${wider ? 'the turn was stopped and ' : ''}the session is back to Manual`,
    });
    options.onAccessRefused?.(notice);
    return !wider;
  };

  const onStdout = (chunk: string) => {
    if (!run) return;
    if (run.discardingLine) {
      const end = chunk.indexOf('\n');
      if (end < 0) return;
      run.discardingLine = false;
      chunk = chunk.slice(end + 1);
    }
    run.buffer += chunk;
    let nl: number;
    while ((nl = run.buffer.indexOf('\n')) >= 0) {
      const text = run.buffer.slice(0, nl).replace(/\r$/, '');
      run.buffer = run.buffer.slice(nl + 1);
      onLine(text);
    }
    if (run.buffer.length > MAX_LINE_CHARS) {
      run.buffer = '';
      run.discardingLine = true;
      droppedLines++;
    }
  };

  const start = (text: string, config: AgentConfig) => {
    const args = [
      ...options.claude.args,
      '-p',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--verbose',
      ...(options.onPartial ? ['--include-partial-messages'] : []),
      ...(options.onPermissions ? ['--permission-prompt-tool', 'stdio'] : []),
      ...(settingsArg ? ['--settings', settingsArg] : []),
      ...(claudeSessionId ? ['--resume', claudeSessionId] : []),
      ...(claudeSessionId && forkAt
        ? ['--resume-session-at', messageUuid.parse(forkAt), '--fork-session']
        : []),
      ...claudeConfigArgs(config),
    ];
    lastAssistant = undefined;
    emit(live.startRun(now(), runConfig(config)));
    const state = {
      buffer: '',
      discardingLine: false,
      stopping: false,
      mode: CLAUDE_PERMISSION_MODES[config.access ?? 'manual'],
      modeChecked: false,
      prompt: text,
      initializeId: `initialize-${randomUUID()}`,
    } as NonNullable<typeof run>;
    state.done = new Promise<void>((resolve) => {
      state.child = superviseChild({
        name: 'claude',
        command: options.claude.command,
        args,
        cwd: options.cwd,
        env: childEnv(options.env ?? process.env),
        stdin: true,
        onStdout,
        expectedExit: () => state.stopping,
        report: options.report,
      });
      processes.contain(state.child);
      // a process the run started may hold its pipes: the run still ends (it stays in the job)
      closePipesAfterExit(state.child);
      state.child.on('close', (code) => {
        clearTimeout(state.modeTimer);
        state.prompt = undefined;
        if (state.buffer) onLine(state.buffer);
        clearPreview();
        permissions.clear();
        if (droppedLines > 0) {
          report({
            kind: 'child-stderr',
            name: 'InvalidStreamLine',
            message: `Ignored ${droppedLines} stdout line(s) that were not stream-json`,
          });
          droppedLines = 0;
        }
        const reason = state.stopping
          ? 'interrupted'
          : code === 0
            ? 'process-exited'
            : 'process-failed';
        emit(live.endRun(now(), reason));
        if (run === state) run = undefined;
        if (lastAssistant && status === 'running') options.onTurnPoint?.(lastAssistant);
        lastAssistant = undefined;
        if (status === 'running') setStatus('idle');
        resolve();
      });
    });
    run = state;
    setStatus('running');
    const initialize = { subtype: 'initialize' };
    state.child.stdin?.write(
      `${JSON.stringify({ type: 'control_request', request_id: state.initializeId, request: initialize })}\n`,
    );
    state.modeTimer = setTimeout(() => {
      if (run === state && state.prompt !== undefined) confirmMode(state, { subtype: 'timeout' });
    }, options.modeTimeoutMs ?? MODE_TIMEOUT_MS);
  };

  return {
    id,
    get status() {
      return status;
    },
    hooks: server !== undefined,
    get claudeSessionId() {
      return claudeSessionId;
    },
    send(text, config = DEFAULT_CONFIG) {
      if (status === 'closed' || closing) return 'closed';
      if (run) return 'busy';
      start(text.length > MAX_MESSAGE_CHARS ? text.slice(0, MAX_MESSAGE_CHARS) : text, config);
      return 'started';
    },
    respond: permissions.respond,
    reportErrors(errors, at) {
      if (errors.length) emit(live.appErrors(errors, at.toISOString()));
    },
    reportAppEvents(drafts, at) {
      if (drafts.length) emit(live.appEvents(drafts, at.toISOString()));
    },
    interrupt() {
      if (!run) return false;
      clearPreview();
      permissions.clear();
      stopRun(run);
      return true;
    },
    terminate() {
      const current = run;
      if (current) {
        current.stopping = true;
        current.teardown?.cancel();
        current.teardown = killTree(current.child, killFailed, {
          wait: true,
          endJob: endRun(current.child),
        });
      }
      processes.close();
    },
    close() {
      // a second close() waits for the first, also once the status is 'closed' and the bridge and
      // the files are still being removed, instead of running the teardown again
      closing ??= (async () => {
        const current = run;
        if (current) {
          const teardown = stopRun(current);
          let timer: NodeJS.Timeout | undefined;
          await Promise.race([
            Promise.all([current.done, teardown.done]),
            new Promise((r) => (timer = setTimeout(r, CLOSE_WAIT_MS))),
          ]);
          clearTimeout(timer);
          // nothing of the teardown outlives close(): a late taskkill could name a reused PID
          teardown.abandon();
        }
        await processes.drain(DRAIN_MS);
        processes.close();
        setStatus('closed');
        await server?.close();
        await files.remove();
      })();
      return closing;
    },
  };
}
