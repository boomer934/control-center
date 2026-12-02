// The agent sessions of the app's windows, shared by the `claude:*` and `codex:*` IPC methods.
//
// Like the terminals (4.2), every session belongs to the window that opened it (`owner`): only
// that window can drive it, only that window receives its updates, and the session closes with
// the window. Since 5g.1 (ADR 0021) a session is bound to the root it opened in, not to the active
// workspace: a message or a permission decision passes while that root still resolves to the same
// canonical folder, so sessions on two worktrees run and answer side by side. Turns exclude each
// other per Git worktree, across providers and windows. The provider only changes how a session
// runs (`open`), what can be chosen (`catalog`) and where its history lives.
//
// The access level (phase 5j.1, ADR 0023) is the service's own: a new session starts at the
// user's default (never `full`), a resumed one at its last level unless that was `full`, and
// `full` passes only after the user confirms a native dialog of the main, every time.
import { randomUUID } from 'node:crypto';
import { win32 } from 'node:path';
import type { ErrorInput } from '@control-center/app-log';
import {
  makeTextCleaner,
  type AgentEvent,
  type AppEventDraft,
  type ErrorDraft,
} from '@control-center/event-schema';
import {
  isConfigInCatalog,
  type AgentAccess,
  type AgentAccessNotice,
  type AgentCatalog,
  type AgentConfig,
  type AgentConfigureResult,
  type AgentPreferences,
  type GitCheckpoint,
  type GitError,
} from '@control-center/ipc-contract';
import {
  CLAUDE_EVENTS_PER_UPDATE,
  MAX_CLAUDE_MESSAGE_CHARS,
  type ClaudeHistoryRecord,
  type ClaudePermission,
  type ClaudeEditable,
  type ClaudePermissionChoice,
  type ClaudeRespondResult,
  type ClaudeSendResult,
  type ClaudeUpdate,
  type ClaudeWorktree,
} from '@control-center/ipc-contract/claude';
import type { ClaudeEditConfirmation, ConfirmEdit } from '../claude/permissions';
import { GitFailure } from '../git/repository';
import type { TurnStart } from '../git/service';
import type { DiffTracker } from './diff-tracker';
import { createClaudeHistory, type HistoryRecord } from '../claude/history';
import { resolveWorkspaceRoot } from '../workspace/paths';
import { describeWorktree, worktreeKey, type Worktree } from './worktree';

export type AgentProvider = 'claude' | 'codex';
export type AgentSessionStatus = 'idle' | 'running' | 'closed';
export type AgentStartResult =
  | 'started'
  | 'workspace-unavailable'
  | 'claude-unavailable'
  | 'codex-unavailable'
  | 'history-unavailable'
  | 'limit'
  | 'failed';
type Publish = (update: ClaudeUpdate) => void;

/** What the service needs of a running session, whatever the provider. */
export interface AgentSession {
  readonly status: AgentSessionStatus;
  /** True when hook events reach the session (Claude's bridge); always false for Codex. */
  readonly hooks: boolean;
  /** Starts a turn with `config` (already checked against the catalog). */
  send(text: string, config?: AgentConfig): 'started' | 'busy' | 'closed';
  /** `edit`: changed arguments (Claude only, phase 5i.2); a Codex session never receives one. */
  respond(
    requestId: string,
    choice: ClaudePermissionChoice,
    edit?: ClaudeEditable,
    confirm?: ConfirmEdit,
  ): Promise<ClaudeRespondResult> | ClaudeRespondResult;
  reportErrors(errors: readonly ErrorDraft[], at: Date): void;
  /** Adds events the app produced itself (test runs, diffs: phase 5i.1) to the session. */
  reportAppEvents?(drafts: readonly AppEventDraft[], at: Date): void;
  interrupt(): boolean;
  /** Synchronous end of the running turn, for app quit. */
  terminate(): void;
  close(): Promise<void>;
  /**
   * The catalog the provider reported while the session opened (Codex `model/list`), with
   * `saved` as the current choice when the catalog offers it. Absent: the service's own catalog.
   */
  catalog?(saved: AgentConfig | undefined): AgentCatalog;
  /** The choice of a resumed session's last turns, once the catalog has accepted it. */
  restoreConfig?(config: AgentConfig): void;
}

/** What every provider's `open` receives. */
export interface AgentOpenOptions {
  sessionId: string;
  /** Workspace root, already verified by the workspace service. */
  cwd: string;
  dataDir: string;
  /** The provider's own id of the session to resume. */
  resume?: string;
  /**
   * A branch's first opening (phase 5i.3): fork the provider's session `resume`, cut at `at` (the
   * turn point the source history saved), instead of resuming it.
   */
  fork?: { at: string };
  /** Model and effort of the resumed session's last turns, when the catalog offers them. */
  resumeConfig?: AgentConfig;
  env?: NodeJS.ProcessEnv;
  report: (input: ErrorInput) => unknown;
  onEvents: (events: AgentEvent[]) => void;
  onStatus: (status: AgentSessionStatus) => void;
  onPermissions: (requests: ClaudePermission[]) => void;
  onPartial: (text: string) => void;
  onSessionId: (id: string) => void;
  /**
   * Where the provider's session stands as a turn ends (phase 5i.3): Claude's last assistant
   * message, Codex's turn id. Called before the status leaves `running`.
   */
  onTurnPoint?: (at: string) => void;
  /** The CLI did not apply the access level (phase 5j.1): the session drops to `manual`. */
  onAccessRefused?: (notice: AgentAccessNotice) => void;
}

/** What the native dialog before `full` names (phase 5j.1). */
export interface FullAccessRequest {
  provider: AgentProvider;
  /** The session's worktree, as the chat shows it. */
  worktree: ClaudeWorktree;
}

/** The native dialog before edited arguments reach the agent (phase 5i.2, ADR 0026). */
export interface EditConfirmRequest extends ClaudeEditConfirmation {
  /** The session's worktree, as the chat shows it. */
  worktree: ClaudeWorktree;
}

export interface AgentServiceDeps<P> {
  provider: AgentProvider;
  dataDir: string;
  report: (input: ErrorInput) => unknown;
  maxSessions: number;
  /** How to run the provider's CLI, looked up at each start; undefined: not installed. */
  program: () => Promise<P | undefined>;
  open: (options: AgentOpenOptions, program: P) => Promise<AgentSession>;
  /** The catalog known before the session opens, with `saved` as current when it offers it. */
  catalog: (saved: AgentConfig | undefined) => Promise<AgentCatalog>;
  /**
   * Whether a choice is valid in the session's catalog. Default: `isConfigInCatalog`.
   */
  accepts?: (config: AgentConfig, catalog: AgentCatalog) => boolean;
  /** Runs before the first session opens (Claude: folders left by a crash). */
  beforeFirstStart?: Promise<void>;
  env?: NodeJS.ProcessEnv;
  /**
   * The checkpoint before a turn. `worktreeKey` is the session's worktree, checked just before:
   * the Git panel and the checkpoints share one lock per worktree (5g.1).
   */
  prepareTurn?: (
    root: string,
    workspaceId: string,
    active: () => boolean,
    create: boolean,
    worktreeKey: string,
  ) => Promise<TurnStart | null>;
  /**
   * After a turn (phase 5i.3): the fork point of the worktree as the turn left it, or null. Runs
   * once the turn is over; the next turn on the worktree waits for it (`settle`).
   */
  endTurn?: (
    root: string,
    workspaceId: string,
    active: () => boolean,
    worktreeKey: string,
  ) => Promise<GitCheckpoint | null>;
  /**
   * Waits until no session of either provider is saving the end of a turn on worktree `key`.
   * Default: this service's own sessions.
   */
  settle?: (worktreeKey: string) => Promise<void> | undefined;
  /**
   * Which turn of which session changed which file (phase 5i.1), shared with the other provider:
   * an attribution holds only across all the sessions of a worktree.
   */
  diffs?: DiffTracker;
  /**
   * The access level new sessions start with (phase 5j.1). Default: `manual`.
   */
  preferences?: () => Promise<AgentPreferences>;
  /**
   * Asks the user, in the main process, to let the session of window `owner` run at `full`
   * (phase 5j.1). Absent: `full` is never applied.
   */
  confirmFullAccess?: (owner: number, request: FullAccessRequest) => Promise<boolean>;
  /**
   * Asks the user, in the main process, to send the arguments they edited for a request of the
   * session of window `owner` (phase 5i.2). Absent: edited arguments never reach the agent.
   */
  confirmEdit?: (owner: number, request: EditConfirmRequest) => Promise<boolean>;
  /** The worktree holding a session's root, read at every start and turn. Default: Git. */
  worktree?: (root: string) => Promise<Worktree>;
  /**
   * Whether a session's root still resolves to the same canonical folder: checked before every
   * message and permission decision. Default: `resolveWorkspaceRoot`.
   */
  verifyRoot?: (root: string) => Promise<boolean>;
}

const verifyCanonical = async (root: string) => (await resolveWorkspaceRoot(root)) === root;

interface Entry {
  owner: number;
  workspaceId: string;
  root: string;
  worktree: Worktree;
  /** The worktree record is saved with the first prompt of each opening. */
  worktreeSaved?: boolean;
  preparing?: boolean;
  firstTurnStarted?: boolean;
  historyId: string;
  record?: (record: ClaudeHistoryRecord) => void;
  /** Writes a record to the history without publishing it (the chat already has it). */
  save?: (record: HistoryRecord) => void;
  /** The app's id of the running turn (phase 5i.3); its end is saved with it. */
  turnId?: string;
  /** The provider's point at the end of the running turn (phase 5i.3). */
  turnPoint?: string;
  /** The end of the last turn being saved (its fork point, phase 5i.3). */
  finishing?: Promise<void>;
  clean: (text: string) => string;
  publish: Publish;
  /** Model, effort and access level for the next turn, and what could be chosen. */
  catalog: AgentCatalog;
  /** Counts `configure` calls: a confirmation answered after a newer choice is dropped. */
  configSeq: number;
  /** A `full` confirmation is open for this session. */
  confirming?: boolean;
  session?: AgentSession;
  opening?: Promise<AgentSession>;
  closed: boolean;
  closing?: Promise<void>;
}

const NO_CONFIG: AgentConfig = { model: null, effort: null };

/** A session as the test runs and the diffs of phase 5i.1 see it. */
export interface AgentSessionTarget {
  /** The session's key in the diff tracker, unique across providers. */
  key: string;
  provider: AgentProvider;
  workspaceId: string;
  /** The folder the session opened in: its events' paths are relative to it. */
  root: string;
  worktree: Worktree;
  /** The worktree as the chat names it (folder name, cleaned). */
  worktreeName: string;
  /** Whether the root still resolves to the same canonical folder. */
  verify(): Promise<boolean>;
  /** Adds app events to the session; false when it is closed or not open yet. */
  emit(drafts: readonly AppEventDraft[]): boolean;
  /** Cleans free text for the session's events (root → `.`, home → `~`, secrets). */
  clean(text: string): string;
}
const LABEL: Record<AgentProvider, string> = { claude: 'Claude', codex: 'Codex' };

/** The session's worktree as the chat and the history see it: name and branch, cleaned. */
function worktreeRecord(entry: Entry): ClaudeWorktree {
  const name = entry.clean(entry.worktree.name);
  const branch = entry.worktree.branch && entry.clean(entry.worktree.branch);
  return { kind: 'worktree', name: name || 'workspace', branch: branch || null };
}

/**
 * The model, effort and access level the user last chose in a saved session, from its
 * `session.configChanged` events: a resumed session keeps them (phases 5f and 5j.1), except `full`
 * (see `restoredAccess`). Undefined when the session never changed them.
 */
export function lastChosenConfig(records: readonly ClaudeHistoryRecord[]): AgentConfig | undefined {
  let found: AgentConfig | undefined;
  for (const record of records)
    if (record.kind === 'events')
      for (const event of record.events)
        if (event.type === 'session.configChanged' && event.by === 'user')
          found = {
            model: event.model ?? null,
            effort: event.effort ?? null,
            access: event.access ?? 'manual',
          };
  return found;
}

/**
 * The access level a session opens with: the saved one when it resumes, else the user's default.
 * `full` never comes back from a file: it falls to `manual`, with a notice for the composer.
 */
export function restoredAccess(
  saved: AgentAccess | undefined,
  fallback: AgentAccess,
): { access: AgentAccess; notice?: AgentAccessNotice } {
  if (saved === 'full') return { access: 'manual', notice: 'full-not-restored' };
  return { access: saved ?? (fallback === 'full' ? 'manual' : fallback) };
}

export function createAgentService<P>(deps: AgentServiceDeps<P>) {
  const { provider } = deps;
  const label = LABEL[provider];
  const setupKind = `${provider}-setup` as const;
  const sessions = new Map<string, Entry>();
  const history = createClaudeHistory(deps.dataDir, `${provider}-history`);
  const accepts = deps.accepts ?? ((config, catalog) => isConfigInCatalog(config, catalog.models));
  const ready = deps.beforeFirstStart ?? Promise.resolve();
  const readWorktree = deps.worktree ?? ((root: string) => describeWorktree(root));
  const verifyRoot = deps.verifyRoot ?? verifyCanonical;
  const preferences = async (): Promise<AgentPreferences> =>
    (await deps.preferences?.().catch(() => undefined)) ?? { defaultAccess: 'manual' };
  /** Sets the session's access level and tells its window, with why when it is not the user's. */
  const setAccess = (id: string, entry: Entry, access: AgentAccess, notice?: AgentAccessNotice) => {
    entry.configSeq++;
    entry.catalog = { ...entry.catalog, current: { ...entry.catalog.current, access } };
    entry.publish({ kind: 'config', id, catalog: entry.catalog, ...(notice ? { notice } : {}) });
  };

  const diffKey = (id: string) => `${provider}:${id}`;
  const owned = (owner: number | undefined, id: string) => {
    const entry = sessions.get(id);
    return entry && !entry.closed && entry.owner === owner ? entry : undefined;
  };
  /** A turn, a checkpoint or a closing session keeps its worktree busy. Omit the key to check all. */
  const isWorktreeBusy = (key?: string) =>
    [...sessions.values()].some(
      (entry) =>
        (key === undefined || entry.worktree.key === key) &&
        (entry.preparing || entry.session?.status === 'running' || (entry.closed && entry.closing)),
    );

  const release = (id: string, entry: Entry) => {
    if (sessions.get(id) === entry) sessions.delete(id);
  };
  /**
   * Resolves once no session of this service is saving a turn's end on worktree `key`; undefined
   * when none is, so a turn does not wait for nothing.
   */
  const settled = (key: string): Promise<void> | undefined => {
    const pending = [...sessions.values()]
      .filter((entry) => entry.worktree.key === key && entry.finishing)
      .map((entry) => entry.finishing);
    return pending.length ? Promise.all(pending).then(() => undefined) : undefined;
  };
  const settle = deps.settle ?? settled;
  /**
   * The turn is over (phase 5i.3): its fork point is saved, then `turn-end` (with the checkpoint,
   * or null) and the provider's point. A closed session saves no checkpoint.
   */
  const finishTurn = (entry: Entry) => {
    const turnId = entry.turnId;
    if (!turnId) return;
    const point = entry.turnPoint;
    entry.turnId = undefined;
    entry.turnPoint = undefined;
    const active = () => !entry.closed;
    const done = (async () => {
      const checkpoint =
        deps.endTurn && active()
          ? await deps
              .endTurn(entry.root, entry.workspaceId, active, entry.worktree.key)
              .catch(() => null)
          : null;
      if (point) entry.save?.({ kind: 'turn-point', turnId, at: point });
      entry.record?.({ kind: 'turn-end', turnId, checkpoint });
    })().finally(() => {
      if (entry.finishing === done) entry.finishing = undefined;
    });
    entry.finishing = done;
  };
  const dispose = (id: string, entry: Entry) => {
    entry.closed = true;
    if (sessions.get(id) === entry) deps.diffs?.close(diffKey(id));
    return (entry.closing ??= (async () => {
      try {
        const session = entry.session ?? (await entry.opening?.catch(() => undefined));
        await session?.close();
      } finally {
        await entry.finishing;
        await history.flush(entry.workspaceId, entry.historyId);
        release(id, entry);
      }
    })());
  };

  return {
    async start(
      owner: number,
      request: { id: string; workspaceId: string; historyId?: string },
      cwd: string,
      publish: Publish,
    ): Promise<AgentStartResult> {
      const { id, workspaceId } = request;
      if (sessions.has(id) || sessions.size >= deps.maxSessions) return 'limit';
      const historyId = request.historyId ?? randomUUID();
      if ([...sessions.values()].some((entry) => entry.historyId === historyId))
        return 'history-unavailable';
      const clean = makeTextCleaner(cwd);
      const entry: Entry = {
        owner,
        workspaceId,
        root: cwd,
        // Until Git answers, the workspace itself: a turn cannot start before the session opens.
        worktree: { key: worktreeKey(cwd), name: win32.basename(cwd) || 'workspace', branch: null },
        historyId,
        clean,
        publish,
        catalog: { models: [], defaults: NO_CONFIG, current: NO_CONFIG },
        configSeq: 0,
        closed: false,
      };
      sessions.set(id, entry);
      try {
        await ready;
        const previous = request.historyId ? await history.read(workspaceId, historyId) : null;
        // a saved session resumes; a branch (5i.3) forks its source's session, or starts afresh
        // with its history when the context goes as an exported message
        const branch = previous?.records[0]?.kind === 'origin';
        if (request.historyId && !previous?.resume && !previous?.fork && !branch) {
          release(id, entry);
          return 'history-unavailable';
        }
        const forkFrom = !previous?.resume ? previous?.fork : undefined;
        const [program, worktree, prefs] = await Promise.all([
          deps.program(),
          readWorktree(cwd),
          preferences(),
        ]);
        entry.worktree = worktree;
        const chosen = previous ? lastChosenConfig(previous.records) : undefined;
        // The catalog judges the model and the effort; the access level is the service's own.
        const saved = chosen && { model: chosen.model, effort: chosen.effort };
        // a resumed chat without a recorded level was run before 5j.1, at Manual: never wider
        const opening = restoredAccess(chosen?.access, previous ? 'manual' : prefs.defaultAccess);
        const withAccess = (catalog: AgentCatalog): AgentCatalog => ({
          ...catalog,
          defaults: { ...catalog.defaults, access: prefs.defaultAccess },
          current: { ...catalog.current, access: opening.access },
        });
        const catalog = await deps.catalog(saved);
        // A saved choice the catalog no longer offers (or never did: an altered file) is dropped,
        // and neither reaches the command line nor names itself in a later event. The saved
        // access (even `full`) is restored only as the last runs' level: the first run then
        // reports the change to the level it really uses.
        const resumeConfig =
          chosen &&
          (saved && catalog.current === saved
            ? { ...saved, access: chosen.access }
            : { model: null, effort: null, access: chosen.access });
        entry.catalog = withAccess(catalog);
        if (entry.closed) return 'failed';
        if (program === undefined) {
          release(id, entry);
          return `${provider}-unavailable`;
        }
        let hooksOn = false;
        const write = history.writer(workspaceId, historyId, previous !== null, () =>
          deps.report({
            origin: 'main',
            source: provider,
            kind: setupKind,
            name: 'HistoryWriteFailed',
            message: `Could not save ${label} session history`,
          }),
        );
        entry.record = (record) => {
          write(record);
          // an origin is written once, with the branch's history (5i.3): never a live update
          if (record.kind !== 'origin') publish({ ...record, id });
        };
        entry.save = write;
        entry.opening = deps.open(
          {
            sessionId: id,
            cwd,
            dataDir: deps.dataDir,
            resume: previous?.resume ?? forkFrom?.resume,
            ...(forkFrom ? { fork: { at: forkFrom.at } } : {}),
            resumeConfig,
            env: deps.env,
            report: deps.report,
            onEvents: (events: AgentEvent[]) => {
              for (let i = 0; i < events.length; i += CLAUDE_EVENTS_PER_UPDATE) {
                const batch = events.slice(i, i + CLAUDE_EVENTS_PER_UPDATE);
                // Some upstream event labels and IDs are free text. Clean them before disk I/O.
                const safe = JSON.parse(
                  JSON.stringify(batch, (_key, value: unknown) =>
                    typeof value === 'string' ? clean(value) : value,
                  ),
                ) as AgentEvent[];
                deps.diffs?.events(diffKey(id), safe);
                entry.record?.({ kind: 'events', events: safe });
              }
            },
            onStatus: (status) => {
              // the turn is over (or the session is): its files' diffs are announced now
              if (status !== 'running' && !entry.closed) deps.diffs?.turnEnded(diffKey(id));
              if (status !== 'running') finishTurn(entry);
              publish({ kind: 'status', id, status, hooks: hooksOn });
            },
            onTurnPoint: (at) => {
              if (entry.turnId) entry.turnPoint = at;
            },
            onPermissions: (requests) => publish({ kind: 'permissions', id, requests }),
            onPartial: (text) => publish({ kind: 'partial', id, text }),
            onSessionId: (nativeId) => write({ kind: 'resume', id: nativeId }),
            onAccessRefused: (notice) => {
              if (!entry.closed) setAccess(id, entry, 'manual', notice);
            },
          },
          program,
        );
        const session = await entry.opening;
        // The disposer is responsible for closing a session that finishes opening late.
        if (entry.closed) return 'failed';
        entry.opening = undefined;
        hooksOn = session.hooks;
        if (session.catalog) {
          const reported = session.catalog(saved);
          if (saved && reported.current === saved)
            session.restoreConfig?.({ ...saved, access: chosen?.access });
          entry.catalog = withAccess(reported);
        }
        entry.session = session;
        deps.diffs?.open(diffKey(id), {
          root: cwd,
          workspaceId,
          worktreeKey: entry.worktree.key,
          emit: (drafts) => session.reportAppEvents?.(drafts, new Date()),
        });
        publish({ kind: 'status', id, status: 'idle', hooks: hooksOn });
        publish({
          kind: 'config',
          id,
          catalog: entry.catalog,
          ...(opening.notice ? { notice: opening.notice } : {}),
        });
        publish({ ...worktreeRecord(entry), id });
        return 'started';
      } catch (error) {
        release(id, entry);
        deps.report({
          origin: 'main',
          source: provider,
          kind: setupKind,
          name: error instanceof Error ? error.name : 'Error',
          message: `Could not open a ${label} session: ${error instanceof Error ? error.message : String(error)}`,
        });
        return 'failed';
      }
    },

    async send(
      owner: number | undefined,
      id: string,
      text: string,
      /** Sessions of other providers (and Git panel writes) that would make the worktree busy. */
      othersBusy: (worktreeKey: string) => boolean = () => false,
    ): Promise<ClaudeSendResult> {
      const usable = () => {
        const entry = owned(owner, id);
        if (!entry) return 'closed';
        if (!entry.session || entry.preparing || entry.session.status === 'running') return 'busy';
        return entry;
      };
      let before: ReturnType<typeof usable> = usable();
      if (typeof before === 'string') return before;
      // the end of the last turn on this worktree (its fork point, 5i.3) is saved first
      const ending = settle(before.worktree.key);
      if (ending) {
        await ending;
        before = usable();
        if (typeof before === 'string') return before;
      }
      // The worktree is read again: Git initialized in a parent folder (or a removed repository)
      // moves the session to another lock key, and the session must be opened again (5g.1).
      const [rooted, current] = await Promise.all([
        verifyRoot(before.root).catch(() => false),
        readWorktree(before.root).catch(() => undefined),
      ]);
      if (!rooted || current?.key !== before.worktree.key)
        return owned(owner, id) ? 'workspace-unavailable' : 'closed';
      // Checked again after the wait: another send, a close or a turn may have come in between.
      const entry = usable();
      if (typeof entry === 'string') return entry;
      if (entry !== before) return 'closed';
      if (isWorktreeBusy(entry.worktree.key) || othersBusy(entry.worktree.key)) return 'busy';
      const session = entry.session!;
      const active = () => !entry.closed;
      let turnStart: TurnStart | null = null;
      let checkpointWarning: GitError | undefined;
      if (deps.prepareTurn) {
        entry.preparing = true;
        try {
          turnStart = await deps.prepareTurn(
            entry.root,
            entry.workspaceId,
            active,
            !entry.firstTurnStarted,
            entry.worktree.key,
          );
        } catch (error) {
          if (entry.closed) return 'closed';
          const failure = error instanceof GitFailure ? error : undefined;
          const code = failure?.reason ?? 'failed';
          if (!active() || code === 'workspace-unavailable') return 'workspace-unavailable';
          if (code === 'busy') return 'checkpoint-busy';
          if (code === 'failed' || code === 'too-large') {
            deps.report({
              origin: 'main',
              source: 'git',
              kind: setupKind,
              name: 'CheckpointFailed',
              message: `Could not save the Git checkpoint (${failure?.detail ?? code})`,
            });
          }
          checkpointWarning = code;
        } finally {
          entry.preparing = false;
        }
        if (entry.closed) return 'closed';
      }
      const record = entry.record;
      const earlyRecords: ClaudeHistoryRecord[] = [];
      // The session may emit events synchronously before reporting whether it started the turn.
      entry.record = (event) => earlyRecords.push(event);
      // the turn's window opens before the session can report a write of it
      deps.diffs?.turnStarted(diffKey(id), turnStart?.baseline ?? null);
      let result: ClaudeSendResult;
      try {
        result = session.send(text, entry.catalog.current);
      } finally {
        entry.record = record;
      }
      if (result !== 'started') {
        deps.diffs?.turnEnded(diffKey(id));
        return result;
      }
      const checkpoint = turnStart?.checkpoint;
      entry.firstTurnStarted = true;
      entry.turnId = randomUUID();
      entry.turnPoint = undefined;
      record?.({
        kind: 'prompt',
        text: entry
          .clean(text.slice(0, MAX_CLAUDE_MESSAGE_CHARS))
          .slice(0, MAX_CLAUDE_MESSAGE_CHARS),
      });
      if (!entry.worktreeSaved) {
        entry.worktreeSaved = true;
        entry.save?.(worktreeRecord(entry));
      }
      if (checkpoint) record?.({ kind: 'checkpoint', checkpoint });
      if (checkpointWarning) record?.({ kind: 'checkpoint-warning', code: checkpointWarning });
      for (const event of earlyRecords) record?.(event);
      return result;
    },

    isWorktreeBusy,
    /** Waits until no session of this provider is saving a turn's end on worktree `key`. */
    settled,

    /** The open session `id` of window `owner`, for its test runs and diffs (phase 5i.1). */
    target(owner: number | undefined, id: string): AgentSessionTarget | undefined {
      const entry = owned(owner, id);
      const session = entry?.session;
      if (!entry || !session) return undefined;
      return {
        key: diffKey(id),
        provider,
        workspaceId: entry.workspaceId,
        root: entry.root,
        worktree: entry.worktree,
        worktreeName: worktreeRecord(entry).name,
        // as before a turn: Git initialized in a parent folder (or a removed repository) moves
        // the folder to another worktree, whose lock this session does not hold (5g.1)
        verify: async () => {
          const [rooted, current] = await Promise.all([
            verifyRoot(entry.root).catch(() => false),
            readWorktree(entry.root).catch(() => undefined),
          ]);
          return rooted && current?.key === entry.worktree.key;
        },
        emit: (drafts) => {
          if (entry.closed || owned(owner, id) !== entry || !session.reportAppEvents) return false;
          session.reportAppEvents(drafts, new Date());
          return true;
        },
        clean: entry.clean,
      };
    },

    /**
     * Errors a terminal of `owner` found in `workspaceId` (phase 5e): they join the events of
     * that window's open sessions on the same workspace.
     */
    reportErrors(owner: number, workspaceId: string, errors: readonly ErrorDraft[], at: Date) {
      for (const entry of sessions.values())
        if (entry.owner === owner && entry.workspaceId === workspaceId && !entry.closed)
          entry.session?.reportErrors(errors, at);
    },

    /**
     * A permission decision for one pending request of one session. The request ids are the
     * session's own: a decision never reaches another session, even on the same worktree.
     */
    async respond(
      owner: number | undefined,
      request: {
        id: string;
        requestId: string;
        choice: ClaudePermissionChoice;
        edit?: ClaudeEditable | undefined;
      },
    ): Promise<ClaudeRespondResult> {
      const entry = owned(owner, request.id);
      if (!entry?.session) return 'stale';
      if (!(await verifyRoot(entry.root).catch(() => false))) return 'failed';
      // The same session, still open: not one closed and reopened under the same id meanwhile.
      if (owned(owner, request.id) !== entry) return 'stale';
      const confirmEdit = deps.confirmEdit;
      const confirm: ConfirmEdit | undefined =
        confirmEdit && owner !== undefined
          ? (edit) => confirmEdit(owner, { ...edit, worktree: worktreeRecord(entry) })
          : undefined;
      return entry.session.respond(request.requestId, request.choice, request.edit, confirm);
    },

    /**
     * Model, effort and access level for the session's next turns (phases 5f and 5j.1). Only
     * values of the catalog the session published pass; a turn already running keeps its own.
     * Moving to `full` needs the user's yes in the main's native dialog, asked every time: a
     * renderer cannot turn it on by itself. While that dialog is open, nothing else changes the
     * level and a second `full` request is cancelled.
     */
    async configure(
      owner: number | undefined,
      request: { id: string } & AgentConfig,
    ): Promise<AgentConfigureResult> {
      const entry = owned(owner, request.id);
      // Only once the session is open: its catalog is final then, and nothing overwrites a choice.
      if (!entry?.session || owner === undefined) return 'closed';
      const current = entry.catalog.current;
      const config: AgentConfig = {
        model: request.model,
        effort: request.effort,
        access: request.access ?? current.access ?? 'manual',
      };
      if (!accepts(config, entry.catalog)) return 'invalid';
      if (entry.confirming) return 'cancelled';
      if (
        current.model === config.model &&
        current.effort === config.effort &&
        current.access === config.access
      )
        return 'applied';
      const seq = ++entry.configSeq;
      if (config.access === 'full' && current.access !== 'full') {
        if (!deps.confirmFullAccess) return 'invalid';
        entry.confirming = true;
        const confirm = deps.confirmFullAccess;
        // a dialog that fails counts as Cancel
        const confirmed = await Promise.resolve()
          .then(() => confirm(owner, { provider, worktree: worktreeRecord(entry) }))
          .catch(() => false)
          .finally(() => {
            entry.confirming = false;
          });
        // The same session, still open, and no other choice in between.
        if (owned(owner, request.id) !== entry) return 'closed';
        if (!confirmed || entry.configSeq !== seq) return 'cancelled';
      }
      entry.catalog = { ...entry.catalog, current: config };
      entry.publish({ kind: 'config', id: request.id, catalog: entry.catalog });
      return 'applied';
    },

    interrupt(owner: number | undefined, id: string): boolean {
      return owned(owner, id)?.session?.interrupt() ?? false;
    },

    async close(owner: number | undefined, id: string): Promise<boolean> {
      const entry = owned(owner, id);
      if (!entry) return false;
      await dispose(id, entry);
      return true;
    },

    closeOwner(owner: number): Promise<void> {
      const mine = [...sessions].filter(([, e]) => e.owner === owner);
      return Promise.all(mine.map(([id, e]) => dispose(id, e))).then(() => undefined);
    },

    /** App quit: ends every running process now; the files go at the next start. */
    terminateAll(): void {
      for (const entry of sessions.values()) entry.session?.terminate();
    },

    async closeAll(): Promise<void> {
      const results = await Promise.allSettled([...sessions].map(([id, e]) => dispose(id, e)));
      for (const result of results) {
        if (result.status === 'rejected') throw result.reason;
      }
    },

    listHistory: history.list,
    /** A saved session with the main's own records (turn points, fork), for a branch (5i.3). */
    readSaved: (workspaceId: string, id: string) => history.read(workspaceId, id),
    /** Writes a branch's history (5i.3); the file must not exist. */
    createHistory: history.create,
    async readHistory(workspaceId: string, id: string) {
      const result = await history.read(workspaceId, id);
      return result && { records: result.records, resumable: result.resume !== undefined };
    },
  };
}
