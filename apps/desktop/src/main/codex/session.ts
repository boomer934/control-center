// One Codex session driven by the main process (phase 5f.1, ADR 0018).
//
// The session is one `codex app-server` process (JSON-RPC over stdio, started without a shell
// under superviseChild) holding one thread: `thread/start` for a new session, `thread/resume` for
// a saved one. Each user message is one `turn/start` with an explicit model and effort; the
// server's notifications go through LiveCodexSession and leave as AgentEvents; its approval
// requests become the same permission prompts as Claude's. Login, sandbox and the thread's files
// belong to the CLI: the app passes the workspace root, `untrusted` approvals and the
// `workspace-write` sandbox, and never writes Codex's configuration. The access level of each turn
// (phase 5j.1, ADR 0023) is restated in its `turn/start`: `full` turns run with `never` and no
// sandbox, the others with the thread's own policy; under `auto-edit` the app accepts by itself a
// patch whose every path stays inside the session's root without passing through a link.
import { randomUUID } from 'node:crypto';
import type { ChildProcess } from 'node:child_process';
import type { ErrorInput } from '@control-center/app-log';
import {
  LiveCodexSession,
  makeTextCleaner,
  toFileRef,
  type AgentEvent,
} from '@control-center/event-schema';
import type { AgentAccess, AgentConfig, AgentModel } from '@control-center/ipc-contract';
import {
  MAX_CLAUDE_PARTIAL_CHARS,
  MAX_CLAUDE_PERMISSION_DETAILS,
  MAX_CLAUDE_PERMISSION_FILES,
  MAX_CLAUDE_PERMISSION_REQUESTS,
  type ClaudePermission,
  type ClaudePermissionChoice,
} from '@control-center/ipc-contract/claude';
import { z } from 'zod';
import type { AgentOpenOptions, AgentSession, AgentSessionStatus } from '../agents/service';
import type { Program } from '../claude/cli';
import { ClaudeNativeSessionId } from '../claude/history';
import { killTree, type KillTreeOptions, type Teardown } from '../claude/kill-tree';
import { closePipesAfterExit } from '../agents/child-pipes';
import { createProcessGroup, DRAIN_MS } from '../agents/process-group';
import { superviseChild } from '../errors/children';
import {
  fileOfRoot,
  resolveEditablePath,
  type EditableFs,
  type WorkspaceRoot,
} from '../workspace/paths';
import { codexVersion, TESTED_CODEX_VERSIONS } from './cli';
import { CODEX_SESSION_METHODS } from './methods';
import {
  codexCatalog,
  codexDefaults,
  codexModelListSchema,
  resolveCodexConfig,
  toAgentModel,
} from './models';
import { createRpcClient, RpcError, type RpcClient } from './rpc';

export interface CodexSessionOptions extends AgentOpenOptions {
  codex: Program;
  /** The app's version, for the `initialize` client info. */
  clientVersion?: string;
  testedVersions?: readonly string[];
  /**
   * Codex said its skills changed (`skills/changed`): the capability inventory is due for a new
   * read. `mcpServer/startupStatus/updated` and `app/list/updated` are not news of the inventory
   * (it holds neither the start status of a server nor the apps) and arrive with every thread.
   */
  onCapabilitiesChanged?: () => void;
  now?: () => Date;
  /** Test seams. */
  timeouts?: { open?: number; turn?: number; interrupt?: number; close?: number };
  editableFs?: EditableFs;
}

export interface CodexSession extends AgentSession {
  readonly id: string;
  readonly threadId: string;
}

/**
 * What `codex app-server` is asked to run with: approvals for anything not known safe, answered
 * by the user. Without `approvalsReviewer` the CLI applies the user's own setting, which can be
 * `auto_review` (a model approving its own requests): the app never leaves that to the config.
 */
export const CODEX_THREAD_POLICY = {
  approvalPolicy: 'untrusted',
  approvalsReviewer: 'user',
  sandbox: 'workspace-write',
} as const;
/** What `full` turns run with: no approval, no sandbox (phase 5j.1). */
export const CODEX_FULL_ACCESS_POLICY = {
  approvalPolicy: 'never',
  approvalsReviewer: 'user',
  sandboxPolicy: { type: 'dangerFullAccess' },
} as const;
/**
 * The policy of a turn at `access`, restated on every turn: a turn override lasts for the
 * following turns too, so a turn after a `full` one must put the thread's own policy back.
 * `threadSandbox`: the sandbox the server reported when the thread opened (`workspaceWrite`).
 */
export function codexTurnPolicy(access: AgentAccess | undefined, threadSandbox: unknown) {
  return access === 'full'
    ? CODEX_FULL_ACCESS_POLICY
    : {
        approvalPolicy: CODEX_THREAD_POLICY.approvalPolicy,
        approvalsReviewer: CODEX_THREAD_POLICY.approvalsReviewer,
        sandboxPolicy: threadSandbox,
      };
}
/** How an automatic decision under `auto-edit` is named in the timeline. */
export const AUTO_EDIT_DETAIL = 'Accept edits';
export const MAX_MESSAGE_CHARS = 100_000;
const MAX_MODEL_PAGES = 4;

const threadResponse = z.looseObject({
  thread: z.looseObject({ id: ClaudeNativeSessionId }),
  model: z.string().nullable().optional(),
  reasoningEffort: z.string().nullable().optional(),
  approvalPolicy: z.unknown(),
  approvalsReviewer: z.unknown(),
  sandbox: z.unknown(),
});
const workspaceWriteSandbox = z.looseObject({ type: z.literal('workspaceWrite') });

/** The policy the server reports for the thread is the one asked for, or the session won't open. */
function checkThreadPolicy(opened: z.infer<typeof threadResponse>): void {
  const wrong: string[] = [];
  if (opened.approvalPolicy !== CODEX_THREAD_POLICY.approvalPolicy) wrong.push('approvalPolicy');
  if (opened.approvalsReviewer !== CODEX_THREAD_POLICY.approvalsReviewer)
    wrong.push('approvalsReviewer');
  if (!workspaceWriteSandbox.safeParse(opened.sandbox).success) wrong.push('sandbox');
  if (wrong.length === 0) return;
  const error = new Error(
    `Codex did not apply the session policy (${wrong.join(', ')}): the session was not opened`,
  );
  error.name = 'CodexPolicyRejected';
  throw error;
}
const turnResponse = z.looseObject({ turn: z.looseObject({ id: z.string().min(1).max(128) }) });
const initializeResponse = z.looseObject({ userAgent: z.string().max(1024) });
/** `account` must be there: null when signed out, an account with its type when signed in. */
const accountResponse = z.looseObject({
  account: z.looseObject({ type: z.string().min(1).max(64) }).nullable(),
});
const configResponse = z.looseObject({
  config: z.looseObject({
    model: z.unknown().optional(),
    model_reasoning_effort: z.unknown().optional(),
  }),
});
const approvalParams = z.looseObject({
  threadId: z.string(),
  turnId: z.string(),
  itemId: z.string().min(1).max(256),
  kind: z.string().max(64).nullable().optional(),
  command: z.string().nullable().optional(),
  cwd: z.string().max(4096).nullable().optional(),
  networkApprovalContext: z
    .looseObject({ host: z.string().max(512), protocol: z.string().max(32) })
    .nullable()
    .optional(),
  reason: z.string().nullable().optional(),
  grantRoot: z.string().nullable().optional(),
  availableDecisions: z.array(z.unknown()).nullable().optional(),
});
const threadParams = z.looseObject({ threadId: z.string() });
const deprecationParams = z.looseObject({
  summary: z.string(),
  details: z.string().nullable().optional(),
});
/** Server-wide notifications (no thread) that change what the capability inventory lists. */
const CAPABILITY_NOTIFICATIONS = new Set(['skills/changed']);
const deltaParams = z.looseObject({ delta: z.string() });
const resolvedParams = z.looseObject({ requestId: z.union([z.number(), z.string()]) });
const turnParams = z.looseObject({ turn: z.looseObject({ id: z.string() }) });
const fileItem = z.looseObject({
  item: z.looseObject({
    type: z.literal('fileChange'),
    id: z.string(),
    changes: z.array(
      z.looseObject({
        path: z.string(),
        kind: z
          .looseObject({
            type: z.string().max(32).optional(),
            move_path: z.string().nullable().optional(),
          })
          .optional(),
      }),
    ),
  }),
});
/**
 * Changes of one patch the session reads: a larger patch is still announced (its first changes
 * name files for the inspector) but never approved by Accept edits, which must see every path.
 * The app-server's schema sets no limit, so a larger notification is not dropped whole.
 */
const MAX_PATCH_CHANGES = 1000;

type PatchChange = z.infer<typeof fileItem>['item']['changes'][number];
/** `add`, `delete` or `update`; only an `update` moves a file. */
const knownChange = (change: PatchChange) => {
  const type = change.kind?.type;
  if (type === 'update') return true;
  return (type === 'add' || type === 'delete') && !change.kind?.move_path;
};

const APPROVALS = {
  'item/commandExecution/requestApproval': 'shell',
  'item/fileChange/requestApproval': 'apply_patch',
} as const;

/** Command approval kinds this client can describe; others are declined. */
const APPROVAL_KINDS = {
  command: '',
  writeStdin: 'input to a running command',
} as const;

const warnedVersions = new Set<string>();

/** The user's environment minus Electron's own switches. */
function childEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) if (!/^ELECTRON_/i.test(k)) out[k] = v;
  return out;
}

const runConfig = (config: AgentConfig) => ({
  model: config.model ?? undefined,
  effort: config.effort ?? undefined,
  access: config.access,
});

export async function openCodexSession(options: CodexSessionOptions): Promise<CodexSession> {
  const id = options.sessionId;
  const now = () => (options.now?.() ?? new Date()).toISOString();
  const tested = options.testedVersions ?? TESTED_CODEX_VERSIONS;
  const timeouts = {
    open: 30_000,
    turn: 60_000,
    interrupt: 10_000,
    close: 3000,
    ...options.timeouts,
  };
  const clean = makeTextCleaner(options.cwd);
  const live = new LiveCodexSession({ sessionId: id, cwd: options.cwd });
  if (options.resumeConfig) live.restoreConfig(runConfig(options.resumeConfig));
  const report = (input: Omit<ErrorInput, 'origin' | 'source'>) =>
    options.report({ origin: 'child', source: 'child:codex', ...input });

  let status: AgentSessionStatus = 'idle';
  let stopping = false;
  let invalidLines = 0;
  let cliVersion: string | undefined;
  let threadId = '';
  const models: AgentModel[] = [];
  let defaults: AgentConfig = { model: null, effort: null };
  let reportedThread = false;
  /** The sandbox the server reported for the thread: what non-`full` turns restate. */
  let threadSandbox: unknown;
  let turn:
    | {
        id?: string;
        /** The access level the turn started with: a later choice applies from the next turn. */
        access: AgentAccess;
        interruptRequested: boolean;
        interruptTimer?: NodeJS.Timeout;
      }
    | undefined;

  const setStatus = (next: AgentSessionStatus) => {
    if (status === next) return;
    status = next;
    options.onStatus(next);
  };
  const emit = (events: AgentEvent[]) => {
    if (events.length > 0 && status !== 'closed') options.onEvents(events);
  };

  // ── streaming preview of the assistant's text ──
  let partial = '';
  let previewTimer: NodeJS.Timeout | undefined;
  const clearPreview = () => {
    clearTimeout(previewTimer);
    previewTimer = undefined;
    if (!partial) return;
    partial = '';
    options.onPartial('');
  };
  const preview = (delta: string) => {
    if (partial.length >= MAX_CLAUDE_PARTIAL_CHARS) return;
    partial += delta.slice(0, MAX_CLAUDE_PARTIAL_CHARS - partial.length);
    previewTimer ??= setTimeout(() => {
      previewTimer = undefined;
      // Keep the current word buffered until it can be redacted as a whole.
      const completeWords = partial.replace(/\S+$/, '');
      options.onPartial(clean(completeWords).slice(0, MAX_CLAUDE_PARTIAL_CHARS));
    }, 40);
  };

  // ── approvals ──
  const pending = new Map<
    string,
    {
      rpcId: number | string;
      itemId: string;
      tool: string;
      canRemember: boolean;
      view: ClaudePermission;
    }
  >();
  /** Files of the patches announced by `item/started`: an approval of a patch names none. */
  const patchFiles = new Map<string, { path: string; to?: string }[]>();
  /** Every path a patch writes (targets and moves), whatever its kinds: the inspector's files. */
  const patchWritten = new Map<string, string[]>();
  /** Every path a patch touches (targets and moves), for the `auto-edit` decision. */
  const patchTargets = new Map<string, string[]>();
  /** Approvals being checked for an automatic answer, counted with the pending ones. */
  let checking = 0;
  const publishPermissions = () => options.onPermissions([...pending.values()].map((p) => p.view));
  const clearPermissions = (answer?: 'cancel') => {
    if (pending.size === 0) return;
    if (answer) for (const p of pending.values()) rpc.respond(p.rpcId, { decision: answer });
    pending.clear();
    publishPermissions();
  };
  const details = (lines: (string | null | undefined)[]) => {
    const text = clean(lines.filter(Boolean).join('\n'));
    return {
      details: text.slice(0, MAX_CLAUDE_PERMISSION_DETAILS),
      truncated: text.length > MAX_CLAUDE_PERMISSION_DETAILS,
    };
  };
  const onApproval = (rpcId: number | string, tool: 'shell' | 'apply_patch', raw: unknown) => {
    const params = approvalParams.safeParse(raw);
    if (
      !params.success ||
      params.data.threadId !== threadId ||
      // only the turn the server confirmed (turn/start answer or turn/started) can ask
      turn?.id === undefined ||
      params.data.turnId !== turn.id ||
      pending.size + checking >= MAX_CLAUDE_PERMISSION_REQUESTS
    ) {
      rpc.respond(rpcId, { decision: 'decline' });
      return;
    }
    const p = params.data;
    // Accept edits: a patch inside the session's root applies without asking; anything the app
    // cannot prove inside (no file list, an extra root, a path outside or through a link) asks.
    if (tool === 'apply_patch' && turn.access === 'auto-edit' && !p.grantRoot) {
      const current = turn;
      checking++;
      void editsInsideRoot(patchTargets.get(p.itemId))
        .catch(() => false)
        .then((inside) => {
          checking--;
          // an interrupt or the turn's end in the meantime: nothing more is approved
          if (turn !== current || current.interruptRequested || stopping || status === 'closed') {
            rpc.respond(rpcId, { decision: 'decline' });
            return;
          }
          if (!inside) return askUser(rpcId, tool, p);
          rpc.respond(rpcId, { decision: 'accept' });
          emit(
            live.approvalResolved(
              {
                toolUseId: p.itemId,
                tool,
                decision: 'allowed',
                by: 'policy',
                detail: AUTO_EDIT_DETAIL,
              },
              now(),
            ),
          );
        });
      return;
    }
    askUser(rpcId, tool, p);
  };
  const editsInsideRoot = async (targets: readonly string[] | undefined) => {
    if (!targets?.length) return false;
    const root = options.cwd as WorkspaceRoot;
    for (const target of targets)
      if ((await resolveEditablePath(root, target, options.editableFs)) === null) return false;
    return true;
  };
  const askUser = (
    rpcId: number | string,
    tool: 'shell' | 'apply_patch',
    p: z.infer<typeof approvalParams>,
  ) => {
    if (pending.size >= MAX_CLAUDE_PERMISSION_REQUESTS) {
      rpc.respond(rpcId, { decision: 'decline' });
      return;
    }
    const kind = p.kind ?? 'command';
    // a kind this client does not know could approve something it cannot describe
    if (tool === 'shell' && !Object.hasOwn(APPROVAL_KINDS, kind)) {
      rpc.respond(rpcId, { decision: 'decline' });
      return;
    }
    const offered = p.availableDecisions;
    const canRemember = offered ? offered.includes('acceptForSession') : tool === 'apply_patch';
    const shown = (file: string) => toFileRef(options.cwd, file).path;
    const files = (patchFiles.get(p.itemId) ?? []).map((f) =>
      f.to ? `${shown(f.path)} → ${shown(f.to)}` : shown(f.path),
    );
    // the files of the root the patch writes, as the map names them: the Live inspector shows a
    // file node's own request only (phase 5i.2)
    // (every one, not only the 20 the details show), inside the root with its exact case
    const written = [
      ...new Set(
        (patchWritten.get(p.itemId) ?? [])
          .map((file) => fileOfRoot(options.cwd, file))
          .filter(
            (file): file is string =>
              file !== undefined && file.length <= 1024 && clean(file) === file,
          ),
      ),
    ].slice(0, MAX_CLAUDE_PERMISSION_FILES);
    const net = p.networkApprovalContext;
    const requestId = randomUUID();
    // What an approval actually allows, so the prompt shows its whole scope: what runs (or the
    // input sent to a running command), where, which host, which files, and any extra root.
    const view: ClaudePermission = {
      requestId,
      tool: tool === 'shell' ? 'Shell' : 'Patch',
      ...details([
        tool === 'shell' ? APPROVAL_KINDS[kind as keyof typeof APPROVAL_KINDS] : '',
        p.command,
        p.cwd ? `in: ${p.cwd}` : '',
        net ? `network: ${net.protocol} ${net.host}` : '',
        ...files,
        p.reason,
        p.grantRoot ? `write access: ${p.grantRoot}` : '',
        canRemember
          ? `"always" applies to similar requests until this Codex session ends${p.grantRoot ? ', including writes under the root above' : ''}`
          : '',
      ]),
      canRemember,
      // Approve or deny only: the app-server takes no changed arguments (phase 5i.2).
      locked: 'provider',
      ...(written.length > 0 && { files: written }),
    };
    pending.set(requestId, { rpcId, itemId: p.itemId, tool, canRemember, view });
    emit(live.approvalRequested({ toolUseId: p.itemId, tool, detail: view.details }, now()));
    publishPermissions();
  };

  // ── the server ──
  const deprecations = new Set<string>();
  const onNotification = (method: string, params: unknown) => {
    if (CAPABILITY_NOTIFICATIONS.has(method)) return options.onCapabilitiesChanged?.();
    if (method === 'deprecationNotice') {
      const notice = deprecationParams.safeParse(params);
      if (!notice.success) return;
      const text = clean(
        [notice.data.summary, notice.data.details].filter(Boolean).join(': '),
      ).slice(0, 500);
      // each notice once per session: the server may repeat it at every thread
      if (!text || deprecations.has(text) || deprecations.size >= 20) return;
      deprecations.add(text);
      return report({ kind: 'codex-setup', name: 'CodexDeprecationNotice', message: text });
    }
    const thread = threadParams.safeParse(params);
    if (!thread.success || thread.data.threadId !== threadId) return;
    if (method === 'item/agentMessage/delta') {
      const delta = deltaParams.safeParse(params);
      if (delta.success && turn && !stopping) preview(delta.data.delta);
      return;
    }
    if (method === 'serverRequest/resolved') {
      const resolved = resolvedParams.safeParse(params);
      if (!resolved.success) return;
      for (const [key, p] of pending)
        if (p.rpcId === resolved.data.requestId) {
          pending.delete(key);
          publishPermissions();
        }
      return;
    }
    if (method === 'item/started') {
      const patch = fileItem.safeParse(params);
      if (patch.success) {
        const { id: itemId, changes } = patch.data.item;
        // a rename shows where the file goes: that is what the approval allows
        patchFiles.set(
          itemId,
          changes.slice(0, 20).map((c) => ({ path: c.path, to: c.kind?.move_path ?? undefined })),
        );
        patchWritten.set(
          itemId,
          changes
            .slice(0, MAX_PATCH_CHANGES)
            .flatMap((c) => (c.kind?.move_path ? [c.path, c.kind.move_path] : [c.path])),
        );
        // Accept edits answers only the variants Codex 0.172.0 defines, each with what it needs:
        // a change the app cannot fully read (a new variant, a missing kind) is left to the user,
        // and so is a patch too large to read whole.
        if (changes.length <= MAX_PATCH_CHANGES && changes.every(knownChange))
          patchTargets.set(
            itemId,
            changes.flatMap((c) => (c.kind?.move_path ? [c.path, c.kind.move_path] : [c.path])),
          );
      }
    }
    if (method === 'turn/started' && turn && turn.id === undefined) {
      const started = turnParams.safeParse(params);
      if (started.success) bindTurn(started.data.turn.id);
    }
    const events = live.notification(method, params, now());
    if (events.some((e) => e.type === 'message.assistant')) clearPreview();
    emit(events);
    if (method === 'turn/completed' && turn) {
      const done = turnParams.safeParse(params);
      if (done.success && done.data.turn.id === turn.id) {
        // a completed turn is where a branch can fork the thread (`lastTurnId`, phase 5i.3)
        const point = ClaudeNativeSessionId.safeParse(turn.id);
        if (point.success) options.onTurnPoint?.(point.data);
        finishTurn();
      }
    }
  };

  const child: ChildProcess = superviseChild({
    name: 'codex',
    command: options.codex.command,
    args: [...options.codex.args, 'app-server'],
    cwd: options.cwd,
    env: childEnv(options.env ?? process.env),
    stdin: true,
    onStdout: (chunk) => rpc.push(chunk),
    expectedExit: () => stopping,
    report: options.report,
  });
  // the app-server and every process it starts are in one Job Object (ADR 0022)
  const processes = createProcessGroup({
    onUncontained: () =>
      report({
        kind: 'codex-setup',
        name: 'ProcessJobUnavailable',
        message:
          'The Codex session is not in a Job Object: stopping it may leave processes it started running',
      }),
  });
  processes.contain(child);
  let ending: Promise<void> | undefined;
  /**
   * Ends what the server left in its job and closes the job, once, for the server's exit, its
   * `close` and close(). It starts on `exit`, not on `close`: `close` waits for every copy of the
   * server's pipes, and a process it started that inherited stdout would hold it open for good.
   */
  const endProcesses = () =>
    (ending ??= processes.drain(DRAIN_MS).finally(() => processes.close()));
  // after the job ended, what still holds the pipes is outside any job (no addon): let them go
  closePipesAfterExit(child, { first: endProcesses });
  const rpc: RpcClient = createRpcClient(
    (line) => {
      const input = child.stdin;
      if (!input?.writable) return false;
      input.write(line);
      return true;
    },
    {
      onNotification,
      onRequest: (rpcId, method, params) => {
        const tool = APPROVALS[method as keyof typeof APPROVALS];
        if (tool) onApproval(rpcId, tool, params);
        else rpc.respondError(rpcId, -32601, 'Not supported by this client');
      },
      onInvalid: () => invalidLines++,
      onRefused: (method) =>
        report({
          kind: 'codex-setup',
          name: 'CodexMethodRefused',
          message: `The app refused to call ${method}: it is not one of the methods a session uses`,
        }),
    },
    CODEX_SESSION_METHODS,
  );

  const killFailed = () =>
    report({
      kind: 'child-exit',
      name: 'ProcessTreeNotEnded',
      message:
        'Could not end every process of a Codex session (taskkill failed or did not finish): commands it started may still be running',
    });
  /** Ends the session's processes: its Job Object, or taskkill when it has none. */
  const killSession = (settings: KillTreeOptions = {}): Teardown =>
    killTree(child, killFailed, { ...settings, endJob: () => processes.end(child) });
  let teardown: Teardown | undefined;
  const exited = new Promise<void>((resolve) => {
    child.on('close', () => {
      rpc.close();
      clearPreview();
      clearPermissions();
      if (invalidLines > 0) {
        report({
          kind: 'child-stderr',
          name: 'InvalidRpcLine',
          message: `Ignored ${invalidLines} stdout line(s) that were not JSON-RPC`,
        });
        invalidLines = 0;
      }
      if (turn) {
        clearTimeout(turn.interruptTimer);
        emit(live.endTurn(now(), stopping ? 'interrupted' : 'process-failed'));
        turn = undefined;
      }
      if (!stopping && status !== 'closed')
        report({
          kind: 'codex-setup',
          name: 'CodexServerExited',
          message: 'The Codex server stopped: reopen the session',
        });
      // the server is gone: what it left in the job ends, whatever the session state (close() and
      // terminate() skip a closed session); started on `exit` already, close() joins it
      void endProcesses();
      setStatus('closed');
      resolve();
    });
  });

  // ── the turns ──
  function bindTurn(turnId: string) {
    const current = turn;
    if (!current || current.id !== undefined) return;
    current.id = turnId;
    emit(live.bindTurn(turnId, now()));
    if (!reportedThread) {
      // the thread exists on disk once a turn ran: from here a saved session can resume it
      reportedThread = true;
      options.onSessionId(threadId);
    }
    if (current.interruptRequested) requestInterrupt(current);
  }
  function finishTurn() {
    if (turn) clearTimeout(turn.interruptTimer);
    turn = undefined;
    clearPreview();
    clearPermissions();
    patchFiles.clear();
    patchWritten.clear();
    patchTargets.clear();
    if (status === 'running') setStatus('idle');
  }
  function requestInterrupt(current: NonNullable<typeof turn>) {
    if (!current.id) return;
    rpc
      .request('turn/interrupt', { threadId, turnId: current.id }, timeouts.interrupt)
      .catch(() => undefined);
    // A server that never confirms may still be running the turn: the workspace stays busy until
    // the whole process tree is gone (the turn then ends as interrupted on `close`).
    current.interruptTimer ??= setTimeout(() => {
      if (turn !== current || status === 'closed' || stopping) return;
      report({
        kind: 'codex-setup',
        name: 'InterruptNotConfirmed',
        message: 'Codex did not confirm the interrupt: the session was stopped',
      });
      stopping = true;
      teardown?.cancel();
      teardown = killSession({ wait: true });
    }, timeouts.interrupt);
  }
  const start = (text: string, config: AgentConfig) => {
    const effective = resolveCodexConfig(config, { models, defaults });
    emit(live.startTurn(now(), runConfig(config), effective, cliVersion));
    const access = config.access ?? 'manual';
    const current: NonNullable<typeof turn> = { access, interruptRequested: false };
    turn = current;
    setStatus('running');
    rpc
      .request(
        'turn/start',
        {
          threadId,
          input: [{ type: 'text', text, text_elements: [] }],
          ...codexTurnPolicy(access, threadSandbox),
          ...(effective.model ? { model: effective.model } : {}),
          ...(effective.effort ? { effort: effective.effort } : {}),
        },
        timeouts.turn,
      )
      .then((value) => {
        const parsed = turnResponse.safeParse(value);
        if (!parsed.success)
          throw new RpcError('turn/start', 'closed', 'Unexpected answer to turn/start');
        bindTurn(parsed.data.turn.id);
      })
      .catch((error: unknown) => {
        if (turn !== current) return;
        emit(live.endTurn(now(), 'failed'));
        finishTurn();
        if (!stopping)
          report({
            kind: 'codex-setup',
            name: 'TurnStartFailed',
            message: `Codex did not start the turn: ${clean(error instanceof Error ? error.message : String(error)).slice(0, 300)}`,
          });
      });
  };

  // ── handshake ──
  const unexpected = (method: string) => {
    const error = new Error(`Unexpected answer to ${method}: the Codex session was not opened`);
    error.name = 'CodexUnexpectedResponse';
    return error;
  };
  const handshake = async () => {
    const init = initializeResponse.safeParse(
      await rpc.request(
        'initialize',
        {
          clientInfo: {
            name: 'vernier',
            title: 'Vernier',
            version: options.clientVersion ?? '0.0.0',
          },
          capabilities: null,
        },
        timeouts.open,
      ),
    );
    if (!init.success) throw unexpected('initialize');
    cliVersion = codexVersion(init.data.userAgent);
    if (cliVersion && !tested.includes(cliVersion) && !warnedVersions.has(cliVersion)) {
      warnedVersions.add(cliVersion);
      report({
        kind: 'codex-setup',
        name: 'UntestedCodexVersion',
        message: `Codex ${cliVersion} is not among the tested versions (${tested.join(', ')})`,
      });
    }
    rpc.notify('initialized');
    const account = accountResponse.safeParse(await rpc.request('account/read', {}, timeouts.open));
    // an answer that does not say who is signed in is not taken as a sign-in
    if (!account.success) throw unexpected('account/read');
    if (account.data.account === null) {
      const error = new Error(
        'Codex is not signed in: run `codex login` or sign in to the Codex app',
      );
      error.name = 'CodexNotSignedIn';
      throw error;
    }
    let cursor: string | null | undefined;
    for (let page = 0; page < MAX_MODEL_PAGES; page++) {
      const list = codexModelListSchema.safeParse(
        await rpc.request('model/list', cursor ? { cursor } : {}, timeouts.open),
      );
      if (!list.success) break;
      for (const entry of list.data.data) {
        const model = toAgentModel(entry);
        if (model && !models.some((m) => m.id === model.id)) models.push(model);
      }
      cursor = list.data.nextCursor;
      if (!cursor) break;
    }
    const config = configResponse.safeParse(
      await rpc.request('config/read', { cwd: options.cwd }, timeouts.open).catch(() => undefined),
    );
    const resume = ClaudeNativeSessionId.safeParse(options.resume).data;
    // a branch (phase 5i.3): a new thread with the source thread's turns up to `lastTurnId`
    const forkAt =
      resume && options.fork ? ClaudeNativeSessionId.parse(options.fork.at) : undefined;
    const opened = threadResponse.parse(
      await rpc.request(
        forkAt ? 'thread/fork' : resume ? 'thread/resume' : 'thread/start',
        {
          ...(resume ? { threadId: resume, excludeTurns: true } : {}),
          ...(forkAt ? { lastTurnId: forkAt } : {}),
          cwd: options.cwd,
          ...CODEX_THREAD_POLICY,
        },
        timeouts.open,
      ),
    );
    checkThreadPolicy(opened);
    threadSandbox = opened.sandbox;
    threadId = opened.thread.id;
    reportedThread = resume !== undefined && resume === threadId;
    defaults = config.success
      ? codexDefaults(config.data.config.model, config.data.config.model_reasoning_effort)
      : codexDefaults(opened.model, opened.reasoningEffort);
  };
  try {
    await handshake();
  } catch (error) {
    stopping = true;
    const down = killSession();
    await Promise.race([exited, new Promise((r) => setTimeout(r, timeouts.close))]);
    down.abandon();
    processes.close();
    throw error;
  }

  return {
    id,
    get threadId() {
      return threadId;
    },
    get status() {
      return status;
    },
    hooks: false,
    send(text, config = { model: null, effort: null, access: 'manual' }) {
      if (status === 'closed') return 'closed';
      if (turn) return 'busy';
      start(text.length > MAX_MESSAGE_CHARS ? text.slice(0, MAX_MESSAGE_CHARS) : text, config);
      return 'started';
    },
    respond(requestId: string, choice: ClaudePermissionChoice, edit?: unknown) {
      const request = pending.get(requestId);
      if (!request) return 'stale';
      // The app-server takes no changed arguments (phase 5i.2): they stay read-only.
      if (edit !== undefined) return 'invalid-edit';
      if (choice === 'session' && !request.canRemember) return 'failed';
      const decision =
        choice === 'approve' ? 'accept' : choice === 'session' ? 'acceptForSession' : 'decline';
      pending.delete(requestId);
      rpc.respond(request.rpcId, { decision });
      emit(
        live.approvalResolved(
          {
            toolUseId: request.itemId,
            tool: request.tool,
            decision: choice === 'deny' ? 'denied' : 'allowed',
          },
          now(),
        ),
      );
      publishPermissions();
      return 'resolved';
    },
    reportErrors(errors, at) {
      if (errors.length) emit(live.appErrors(errors, at.toISOString()));
    },
    reportAppEvents(drafts, at) {
      if (drafts.length) emit(live.appEvents(drafts, at.toISOString()));
    },
    interrupt() {
      const current = turn;
      if (!current || status === 'closed') return false;
      clearPreview();
      clearPermissions('cancel');
      current.interruptRequested = true;
      requestInterrupt(current);
      return true;
    },
    terminate() {
      if (status === 'closed') return;
      stopping = true;
      teardown?.cancel();
      teardown = killSession({ wait: true });
      processes.close();
    },
    catalog(saved) {
      return codexCatalog(models, defaults, saved);
    },
    restoreConfig(config) {
      live.restoreConfig(runConfig(config));
    },
    async close() {
      if (status === 'closed') return;
      stopping = true;
      if (turn) {
        clearTimeout(turn.interruptTimer);
        emit(live.endTurn(now(), 'interrupted'));
        turn = undefined;
      }
      clearPreview();
      clearPermissions('cancel');
      setStatus('closed');
      child.stdin?.end();
      teardown ??= killSession();
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        Promise.all([exited, teardown.done]),
        new Promise((r) => (timer = setTimeout(r, timeouts.close))),
      ]);
      clearTimeout(timer);
      // nothing of the teardown outlives close(): a late taskkill could name a reused PID
      teardown.abandon();
      await endProcesses();
      rpc.close();
    },
  };
}
