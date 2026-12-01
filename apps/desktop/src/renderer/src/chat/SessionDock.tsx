import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { AgentEvent } from '@control-center/event-schema';
import {
  MAX_CLAUDE_MESSAGE_CHARS,
  type ClaudeHistoryRecord,
  type ClaudeHistorySummary,
  type ClaudePermission,
  type ClaudePermissionChoice,
} from '@control-center/ipc-contract/claude';
import { Glyph, Icon } from '../ui/icons';
import { Button, Kbd } from '../ui/primitives';
import { MessageMarkdown as Text } from '../ui/MessageMarkdown';
import { Spark } from '../ui/Spark';
import { latestTurn, modelWarning } from './agentConfig';
import { providerName, worktreeLabel, type AgentChat, type ChatProvider } from './useAgentChat';
import './session.css';

const tokenCount = new Intl.NumberFormat('en-US');

/** The access levels (phase 5j.1); the picker with icons and descriptions comes with 5j.2. */
const ACCESS_LEVELS = [
  { value: 'manual', label: 'Manual' },
  { value: 'auto-edit', label: 'Accept edits' },
  { value: 'full', label: 'Full access' },
] as const;

function accessNoticeText(notice: AgentChat['accessNotice'], name: string): string {
  switch (notice) {
    case 'full-not-restored':
      return 'Full access is not restored. Choose it again.';
    case 'full-disabled':
      return 'Full access is disabled by your Claude settings. Back to Manual.';
    case 'access-not-applied':
      return `${name} did not apply the access level. Back to Manual.`;
    default:
      return '';
  }
}

function AgentConfiguration({ chat }: { chat: AgentChat }) {
  const turn = useMemo(
    () => latestTurn(chat.records, chat.provider),
    [chat.records, chat.provider],
  );
  const modelSelect = useRef<HTMLSelectElement>(null);
  const focusModel = useRef(false);
  const { catalog } = chat;
  useLayoutEffect(() => {
    if (!catalog || !focusModel.current) return;
    focusModel.current = false;
    modelSelect.current?.focus();
  }, [catalog]);
  if (!catalog) {
    return (
      <Button
        variant="ghost"
        disabled={chat.pending}
        onClick={() => {
          focusModel.current = true;
          void chat.prepare();
        }}
      >
        Configure {chat.name}
      </Button>
    );
  }

  const { current, defaults, models } = catalog;
  const selectedModel = models.find((model) => model.id === (current.model ?? defaults.model));
  const defaultModel = models.find((model) => model.id === defaults.model)?.label ?? defaults.model;
  const availableEfforts = selectedModel?.efforts ?? [...new Set(models.flatMap((m) => m.efforts))];
  const efforts =
    current.effort && !availableEfforts.includes(current.effort)
      ? [...availableEfforts, current.effort]
      : availableEfforts;
  const warning =
    !chat.dismissedModelWarning && !chat.muteModelWarnings && modelWarning(turn, catalog);
  const disabled = chat.status !== 'idle';
  const dismiss = (mute: boolean) => {
    modelSelect.current?.focus();
    chat.dismissModelWarning(mute);
  };

  return (
    <>
      <div className="session-config" role="group" aria-label="Next turn configuration">
        <label>
          Model
          <select
            ref={modelSelect}
            value={current.model ?? ''}
            disabled={disabled}
            aria-disabled={chat.pending || undefined}
            onChange={(event) => {
              if (chat.pending) return;
              const model = event.target.value || null;
              const next = models.find((item) => item.id === model);
              const effort = current.effort;
              void chat.configure({
                model,
                effort: next && effort && !next.efforts.includes(effort) ? null : effort,
              });
            }}
          >
            <option value="">CLI default{defaultModel && ` (${defaultModel})`}</option>
            {models.map(({ id, label }) => (
              <option key={id} value={id}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label>
          Effort
          <select
            value={current.effort ?? ''}
            disabled={disabled || !efforts.length}
            aria-disabled={chat.pending || undefined}
            onChange={(event) => {
              if (!chat.pending)
                void chat.configure({ model: current.model, effort: event.target.value || null });
            }}
          >
            <option value="">CLI default{defaults.effort && ` (${defaults.effort})`}</option>
            {efforts.map((effort) => (
              <option key={effort} value={effort}>
                {effort}
              </option>
            ))}
          </select>
        </label>
        <label>
          Access
          <select
            value={current.access ?? 'manual'}
            disabled={disabled}
            aria-disabled={chat.pending || undefined}
            onChange={(event) => {
              if (!chat.pending)
                void chat.configure({
                  model: current.model,
                  effort: current.effort,
                  access: event.target.value as (typeof ACCESS_LEVELS)[number]['value'],
                });
            }}
          >
            {ACCESS_LEVELS.map(({ value, label }) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
      </div>
      <div className={chat.accessNotice ? 'session-model-warning' : 'sr-only'}>
        <p role="status">{accessNoticeText(chat.accessNotice, chat.name)}</p>
      </div>
      <div className={warning ? 'session-model-warning' : 'sr-only'}>
        <p role="status">
          {warning && (
            <>
              {warning.uncertain
                ? `If the model changes, ${chat.name} will reread the conversation`
                : `${chat.name} will reread the conversation`}
              {warning.contextTokens === undefined
                ? '. Token estimate unavailable.'
                : ` (about ${tokenCount.format(warning.contextTokens)} input tokens).`}{' '}
              The next turn may take longer and cost more.
            </>
          )}
        </p>
        {warning && (
          <div className="session-actions">
            <Button variant="ghost" onClick={() => dismiss(false)}>
              Dismiss warning
            </Button>
            <Button variant="ghost" onClick={() => dismiss(true)}>
              Hide for this session
            </Button>
          </div>
        )}
      </div>
    </>
  );
}
const EASE_OUT = [0.22, 1, 0.36, 1] as const;

/** First prompts offered on an empty session: they fill the composer, they never send. */
const SUGGESTIONS = [
  'Explain how this project is organized',
  'Run the tests and fix what fails',
  'Review my uncommitted changes',
];

type ToolResult = Extract<AgentEvent, { type: 'tool.completed' | 'tool.failed' }>;

function groupTools(records: ClaudeHistoryRecord[]) {
  const results = new Map<string, ToolResult>();
  for (const record of records) {
    if (record.kind !== 'events') continue;
    for (const event of record.events) {
      if (event.type === 'tool.completed' || event.type === 'tool.failed')
        results.set(event.toolUseId, event);
    }
  }
  return results;
}

/** A turn of the conversation rises into place once, when it arrives. */
function Enter({ children, className }: { children: ReactNode; className?: string }) {
  const reduce = useReducedMotion();
  return (
    <motion.div
      className={className}
      initial={reduce ? false : { opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.22, ease: EASE_OUT }}
    >
      {children}
    </motion.div>
  );
}

function Who({ name }: { name: string }) {
  return (
    <h3 className="session-who">
      <span className="session-avatar" aria-hidden="true">
        <Spark />
      </span>
      {name}
    </h3>
  );
}

/** One tool call: a compact row that opens on its arguments and, when it failed, the reason. */
function ToolCall({
  event,
  result,
}: {
  event: Extract<AgentEvent, { type: 'tool.called' }>;
  result?: ToolResult;
}) {
  const [open, setOpen] = useState(false);
  const reduce = useReducedMotion();
  const state = result?.type === 'tool.failed' ? 'error' : result ? 'done' : 'running';
  const status = state === 'error' ? 'Failed' : state === 'done' ? 'Done' : 'Running';
  const detail = Boolean(event.target) || result?.type === 'tool.failed';
  return (
    <div className={`session-tool s-${state}`} data-state={state}>
      <button
        type="button"
        className="session-tool-row"
        aria-expanded={detail ? open : undefined}
        disabled={!detail}
        onClick={() => setOpen((v) => !v)}
      >
        <Glyph name={`s-${state}`} />
        <span className="session-tool-name">{event.tool}</span>
        {event.target && <span className="session-tool-target">{event.target}</span>}
        <span className="sr-only">· {status}</span>
        {detail && <Icon name="chev-r" className={`session-tool-chev${open ? ' open' : ''}`} />}
      </button>
      <AnimatePresence initial={false}>
        {open && (
          <motion.div
            className="session-tool-body"
            initial={reduce ? { opacity: 0 } : { height: 0, opacity: 0 }}
            animate={reduce ? { opacity: 1 } : { height: 'auto', opacity: 1 }}
            exit={reduce ? { opacity: 0 } : { height: 0, opacity: 0 }}
            transition={{ duration: 0.2, ease: EASE_OUT }}
          >
            {event.target && <pre>{event.target}</pre>}
            {result?.type === 'tool.failed' && (
              <p className="session-tool-fail">{result.detail ?? result.reason}</p>
            )}
          </motion.div>
        )}
      </AnimatePresence>
      {state === 'running' && <span className="prog run" aria-hidden="true" />}
    </div>
  );
}

const Transcript = memo(function Transcript({ records }: { records: ClaudeHistoryRecord[] }) {
  const results = groupTools(records);
  return records.map((record, index) =>
    record.kind === 'prompt' ? (
      <Enter className="session-message session-prompt" key={index}>
        <h3 className="sr-only">You</h3>
        <p>{record.text}</p>
      </Enter>
    ) : record.kind === 'checkpoint-warning' ? (
      <Enter className="session-note warn" key={index}>
        <Glyph name="s-error" />
        <p role="status">Turn started without a Git checkpoint ({record.code}).</p>
      </Enter>
    ) : record.kind === 'events' ? (
      record.events.map((event) => {
        const key = `${index}-${event.seq}`;
        if (event.type === 'message.assistant') {
          return (
            <Enter className="session-message" key={key}>
              <Who
                name={
                  event.agentId !== 'main'
                    ? 'Subagent'
                    : event.provider === 'codex'
                      ? providerName.codex
                      : providerName.claude
                }
              />
              <div className="session-md">
                <Text text={event.text} />
              </div>
            </Enter>
          );
        }
        if (event.type === 'tool.called') {
          return (
            <Enter className="session-tool-wrap" key={key}>
              <ToolCall event={event} result={results.get(event.toolUseId)} />
            </Enter>
          );
        }
        if (event.type === 'notification' && event.provider === 'codex') {
          const [heading, ...lines] = event.message.split('\n');
          return (
            <details className="session-update shell-muted" key={key}>
              <summary>{lines.length ? heading : 'Codex update'}</summary>
              <p>{lines.length ? lines.join('\n') : event.message}</p>
            </details>
          );
        }
        if (event.type === 'session.ended' && !event.ok) {
          return (
            <Enter className="session-note" key={key}>
              <Glyph name={event.reason === 'interrupted' ? 's-idle' : 's-error'} />
              <p>
                {event.reason === 'interrupted'
                  ? 'Turn stopped.'
                  : (event.summary ?? 'The turn ended with an error. See Problems for details.')}
              </p>
            </Enter>
          );
        }
        return null;
      })
    ) : null,
  );
});

function Permission({
  request,
  provider,
  pending,
  respond,
}: {
  request: ClaudePermission;
  provider: ChatProvider;
  pending: boolean;
  respond(choice: ClaudePermissionChoice): void;
}) {
  const reduce = useReducedMotion();
  return (
    <motion.section
      className="session-permission"
      aria-labelledby={request.requestId}
      initial={reduce ? false : { opacity: 0, y: 10, scale: 0.98 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      transition={{ type: 'spring', stiffness: 420, damping: 34 }}
    >
      <h3 id={request.requestId}>
        <span className="session-permission-mark" aria-hidden="true">
          <Glyph name="s-waiting" />
        </span>
        <span>
          Allow <b>{request.tool}</b>?
        </span>
      </h3>
      <pre id={`${request.requestId}-arguments`} tabIndex={0} aria-label="Tool arguments">
        {request.details}
      </pre>
      {request.truncated && (
        <p className="shell-muted">Approval includes the arguments omitted from this preview.</p>
      )}
      <div className="session-actions">
        <Button variant="primary" disabled={pending} onClick={() => respond('approve')}>
          Approve
        </Button>
        <Button disabled={pending} onClick={() => respond('deny')}>
          Deny
        </Button>
        {request.canRemember && (
          <Button
            variant="ghost"
            disabled={pending}
            onClick={() => respond('session')}
            aria-describedby={`${request.requestId}-scope`}
          >
            Always in this session
          </Button>
        )}
      </div>
      {request.canRemember && (
        <p id={`${request.requestId}-scope`} className="shell-muted">
          {provider === 'codex'
            ? 'Applies to the scope shown in the request.'
            : 'Applies to this exact tool and arguments.'}
        </p>
      )}
    </motion.section>
  );
}

function Welcome({ children, title, text }: { children?: ReactNode; title: string; text: string }) {
  const reduce = useReducedMotion();
  return (
    <motion.div
      className="session-welcome"
      initial={reduce ? false : { opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.3, ease: EASE_OUT }}
    >
      <span className="session-welcome-mark" aria-hidden="true">
        <Spark />
      </span>
      <h3>{title}</h3>
      <p>{text}</p>
      {children}
    </motion.div>
  );
}

const SEND_ICON = (
  <svg viewBox="0 0 16 16" aria-hidden="true" className="session-send-ic">
    <path d="M8 13V3.5M3.75 7.5 8 3.25l4.25 4.25" />
  </svg>
);

export function SessionDock({
  chat,
  onProviderChange,
  workspace,
  chooseWorkspace,
  permissionFocus,
  draftFocus,
  consumeDraftFocus,
  showHistory,
  setShowHistory,
  onHistoryLoaded,
}: {
  chat: AgentChat;
  onProviderChange(provider: ChatProvider): void;
  workspace?: string;
  chooseWorkspace(): void;
  permissionFocus: number;
  draftFocus: boolean;
  consumeDraftFocus(): void;
  showHistory: boolean;
  setShowHistory(show: boolean): void;
  onHistoryLoaded(): void;
}) {
  const [history, setHistory] = useState<ClaudeHistorySummary[] | null>(null);
  const [historyError, setHistoryError] = useState(false);
  const scroll = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const handledFocus = useRef(0);
  const composer = useRef<HTMLTextAreaElement>(null);
  const running = chat.status === 'running';
  const archived = Boolean(chat.historyId && !chat.id);
  const permission = chat.permissions[0];
  const { draft } = chat;
  const identity = chat.worktree ? worktreeLabel(chat.worktree) : undefined;
  const { listHistory } = chat;
  const status = !workspace
    ? 'No workspace'
    : chat.permissions.length
      ? `Waits for you (${chat.permissions.length})`
      : running
        ? 'Working'
        : archived
          ? 'Saved session, read only'
          : chat.status === 'closed'
            ? 'Closed'
            : chat.id
              ? 'Ready'
              : 'New session';
  const tone = chat.permissions.length ? 'waiting' : running ? 'running' : 'idle';

  useLayoutEffect(() => {
    if (!showHistory && following.current && scroll.current)
      scroll.current.scrollTop = scroll.current.scrollHeight;
  }, [chat.records, chat.partial, chat.permissions, showHistory]);

  useLayoutEffect(() => {
    if (!permission || permissionFocus === handledFocus.current) return;
    handledFocus.current = permissionFocus;
    document.getElementById(`${permission.requestId}-arguments`)?.focus();
  }, [permission, permissionFocus]);

  useLayoutEffect(() => {
    if (!composer.current || !draft || !draftFocus) return;
    composer.current.focus();
    composer.current.setSelectionRange(draft.length, draft.length);
    consumeDraftFocus();
  }, [draft, draftFocus, consumeDraftFocus]);

  useEffect(() => {
    if (!showHistory) return;
    let current = true;
    setHistory(null);
    setHistoryError(false);
    void listHistory().then(
      (sessions) => {
        if (current) setHistory(sessions);
      },
      () => {
        if (current) setHistoryError(true);
      },
    );
    return () => {
      current = false;
    };
  }, [listHistory, showHistory]);

  const empty = !chat.records.length && !running && !chat.partial;

  return (
    <aside
      className="dock-fill dock-side session-dock"
      aria-label="Session"
      data-testid="right-dock"
    >
      <header className="session-heading">
        <span className={`session-head-mark s-${tone}`} aria-hidden="true">
          <Spark turning={running} />
        </span>
        <div className="session-head-text">
          <h2 className="dock-title">Session</h2>
          <span className={`session-status s-${tone}`} aria-hidden="true">
            {status}
          </span>
        </div>
        <div className="session-actions">
          {workspace && (
            <Button
              variant="ghost"
              aria-pressed={showHistory}
              disabled={chat.pending}
              onClick={() => setShowHistory(!showHistory)}
              title="Saved sessions of this workspace"
            >
              <Icon name="restore" />
              History
            </Button>
          )}
          {(chat.id || archived) && (
            <Button
              variant="ghost"
              disabled={running || chat.pending}
              onClick={() => {
                setShowHistory(false);
                following.current = true;
                void chat.newSession();
              }}
            >
              <Icon name="plus" />
              New chat
            </Button>
          )}
        </div>
      </header>
      {workspace && (
        <div className="session-context">
          <label className="session-provider">
            Agent
            <select
              value={chat.provider}
              disabled={chat.pending}
              onChange={(event) => {
                onProviderChange(event.currentTarget.value === 'codex' ? 'codex' : 'claude');
              }}
            >
              <option value="claude">Claude</option>
              <option value="codex">Codex</option>
            </select>
          </label>
          {identity && (
            <p className="session-worktree" title={identity}>
              {identity}
            </p>
          )}
        </div>
      )}
      <div className="sr-only" role="status">
        {permission
          ? `${chat.name}${identity ? ` · ${identity}` : ''} needs permission for ${permission.tool}. ${chat.permissions.length} pending.`
          : running
            ? `${chat.name} is running.`
            : ''}
      </div>
      {chat.error && (
        <p className="session-note error" role="alert">
          <Glyph name="s-error" />
          <span>{chat.error}</span>
        </p>
      )}
      {!workspace ? (
        <div className="session-scroll">
          <Welcome
            title="Open a workspace"
            text="Pick the folder for this session. Its files appear on the map, and every read, edit and command lights them up."
          >
            <Button variant="primary" onClick={chooseWorkspace}>
              <Icon name="folder" />
              Open workspace
            </Button>
          </Welcome>
        </div>
      ) : showHistory && chat.permissions.length === 0 ? (
        <section className="session-scroll" aria-label="Session history">
          {historyError ? (
            <p className="session-note error" role="alert">
              <Glyph name="s-error" />
              <span>Could not load history. Reopen History to retry.</span>
            </p>
          ) : history === null ? (
            <p className="shell-muted" role="status">
              Loading sessions…
            </p>
          ) : history.length === 0 ? (
            <Welcome
              title="No saved sessions"
              text={`Sessions of this workspace are kept here once ${chat.name} has answered.`}
            />
          ) : (
            <ul className="session-history">
              {history.map(({ id, title, updatedAt }, i) => (
                <motion.li
                  key={id}
                  initial={{ opacity: 0, x: -6 }}
                  animate={{ opacity: 1, x: 0 }}
                  transition={{ duration: 0.2, delay: Math.min(i, 8) * 0.025, ease: EASE_OUT }}
                >
                  <Button
                    variant="ghost"
                    disabled={running || chat.pending}
                    onClick={async () => {
                      following.current = false;
                      if (await chat.loadHistory(id)) onHistoryLoaded();
                      setShowHistory(false);
                    }}
                  >
                    <span>{title || `${chat.name} session`}</span>
                    <time dateTime={updatedAt}>{new Date(updatedAt).toLocaleString()}</time>
                  </Button>
                </motion.li>
              ))}
            </ul>
          )}
        </section>
      ) : (
        <div
          className="session-scroll"
          ref={scroll}
          onScroll={(event) => {
            const { scrollTop, scrollHeight, clientHeight } = event.currentTarget;
            following.current = scrollHeight - scrollTop - clientHeight <= 24;
          }}
          tabIndex={0}
          aria-label="Conversation"
        >
          {empty && !archived && (
            <Welcome
              title={`What should ${chat.name} do?`}
              text="Describe a task. You will see each file it reads or edits on the map, and approve what needs your say."
            >
              <div className="session-suggest">
                {SUGGESTIONS.map((text) => (
                  <button
                    key={text}
                    type="button"
                    className="session-chip"
                    onClick={() => {
                      chat.setDraft(text);
                      composer.current?.focus();
                    }}
                  >
                    {text}
                  </button>
                ))}
              </div>
            </Welcome>
          )}
          <Transcript records={chat.records} />
          {chat.partial ? (
            <article className="session-message" data-testid={`${chat.provider}-streaming`}>
              <Who name={chat.name} />
              <p className="session-stream">{chat.partial}</p>
            </article>
          ) : (
            running && (
              <Enter className="session-working">
                <Spark turning />
                <span>Working</span>
              </Enter>
            )
          )}
        </div>
      )}
      {permission && (
        <Permission
          key={permission.requestId}
          request={permission}
          provider={chat.provider}
          pending={chat.pending}
          respond={(choice) => void chat.respond(permission.requestId, choice)}
        />
      )}
      {workspace &&
        (archived || chat.status !== 'closed') &&
        (archived ? (
          <div className="session-composer session-resume">
            {chat.resumable ? (
              <Button
                variant="primary"
                disabled={chat.pending}
                onClick={() => {
                  setShowHistory(false);
                  void chat.resume();
                }}
              >
                Resume session
              </Button>
            ) : (
              <p className="shell-muted">
                This session ended before {chat.name} assigned it an ID.
              </p>
            )}
          </div>
        ) : (
          <form
            className="session-composer"
            onSubmit={async (event) => {
              event.preventDefault();
              if (!draft.trim() || running || chat.pending) return;
              following.current = true;
              setShowHistory(false);
              await chat.send(draft);
            }}
          >
            <AgentConfiguration chat={chat} />
            <label htmlFor="session-prompt" className="sr-only">
              Message {chat.name}
            </label>
            <div className="composer-box">
              <textarea
                ref={composer}
                id="session-prompt"
                rows={1}
                value={draft}
                placeholder={
                  running
                    ? `${chat.name} is working…`
                    : `Ask ${chat.name} to change, explain or fix…`
                }
                maxLength={MAX_CLAUDE_MESSAGE_CHARS}
                onChange={(event) => chat.setDraft(event.target.value)}
                onKeyDown={(event) => {
                  // Enter sends, Shift+Enter starts a new line (Ctrl+Enter still sends).
                  if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing)
                    return;
                  event.preventDefault();
                  event.currentTarget.form?.requestSubmit();
                }}
              />
              <div className="composer-bar">
                <span className="composer-hint" aria-hidden="true">
                  <Kbd>Enter</Kbd> send <Kbd>Shift</Kbd>+<Kbd>Enter</Kbd> new line
                </span>
                {running ? (
                  <Button disabled={chat.pending} onClick={() => void chat.interrupt()}>
                    <Icon name="stop" />
                    Stop
                  </Button>
                ) : (
                  <button
                    type="submit"
                    className="composer-send"
                    aria-label="Send"
                    title="Send (Enter)"
                    disabled={!draft.trim() || chat.pending}
                  >
                    {SEND_ICON}
                  </button>
                )}
              </div>
            </div>
          </form>
        ))}
    </aside>
  );
}
