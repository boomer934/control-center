import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react';
import type { AgentEvent, ErrorOrigin } from '@control-center/event-schema';
import type {
  ClaudeEditable,
  ClaudePermission,
  ClaudePermissionChoice,
  ClaudeRespondResult,
} from '@control-center/ipc-contract/claude';
import type { ChatProvider } from '../chat/identity';
import type { TerminalError } from '@control-center/ipc-contract/terminal';
import { PermissionRequest } from '../chat/PermissionRequest';
import { Glyph } from '../ui/icons';
import { Button, Sigil } from '../ui/primitives';
import {
  configurationLabel,
  fileNodeId,
  type ActivityView,
  type AgentPresence,
  type ResolveFile,
} from './activity';
import { indexInspection, markForNode, summarizeEvents } from './inspection';
import { MachineInventory } from './MachineInventory';
import { ProjectErrorActions } from './ProjectErrorActions';
import { elapsedTime, ReplayActivity, type ReplayRecord, type TimelineMark } from './replay';
import { resolveErrorPath } from './resolve';
import { requestForFile } from './requests';
import { SessionFileActions } from './SessionFileActions';
import type { Replay } from './useReplay';
import './inspection.css';

/** The pending requests of the session shown, in the order the agent asked (phase 5i.2). */
export interface PendingRequests {
  requests: readonly ClaudePermission[];
  provider: ChatProvider;
  pending: boolean;
  respond(
    requestId: string,
    choice: ClaudePermissionChoice,
    edit?: ClaudeEditable,
  ): Promise<ClaudeRespondResult | undefined>;
}

export interface MapInspection {
  layoutRef: RefObject<HTMLDivElement | null>;
  selectedNode?: string;
  selectedAgent?: string;
  inspectNode(node: string, error?: boolean): void;
  inspectAgent(agent: string): void;
}

const number = new Intl.NumberFormat('en-US');
const noTerminalErrors: readonly TerminalError[] = [];
const stateLabel: Record<AgentPresence['state'], string> = {
  idle: 'Thinking',
  reading: 'Reading',
  writing: 'Writing',
  running: 'Running',
  waiting: 'Waiting for you',
  error: 'Failed',
  done: 'Done',
};

const ERROR_ORIGIN: Record<ErrorOrigin, string> = {
  terminal: 'Terminal',
  command: 'Agent command',
  docker: 'Docker',
  'dev-server': 'Dev server',
  test: 'Tests',
};

function eventCount(events: readonly { at: number }[], at: number) {
  let from = 0;
  let to = events.length;
  while (from < to) {
    const mid = Math.floor((from + to) / 2);
    if (events[mid]!.at <= at) from = mid + 1;
    else to = mid;
  }
  return from;
}

type InspectionEvent = AgentEvent | (TerminalError & { type: 'terminal.error' });

function eventFields(
  event: InspectionEvent,
  summary: ReturnType<typeof summarizeEvents>,
  errorPath: string | undefined,
  agent: AgentPresence | undefined,
) {
  const call =
    'toolUseId' in event && event.toolUseId ? summary.calls.get(event.toolUseId) : undefined;
  const path = errorPath ?? ('file' in event ? event.file?.path : call?.target);
  const error =
    event.type === 'error.detected' || event.type === 'terminal.error' ? event : undefined;
  const write = event.type === 'file.written' ? event : path ? summary.writes.get(path) : undefined;
  const diff =
    write && 'toolUseId' in event && write.toolUseId === event.toolUseId ? write.diff : undefined;
  const change = event.type === 'session.configChanged' ? event : undefined;
  const start = event.type === 'session.started' ? event : undefined;
  return [
    [
      'Tool',
      event.type !== 'tool.called' && (call?.tool ?? ('tool' in event ? event.tool : undefined)),
    ],
    ['Error', error?.message],
    [
      'Target',
      event.type !== 'tool.called' &&
        path &&
        (error?.line ? `${path}:${error.line}${error.column ? `:${error.column}` : ''}` : path),
    ],
    ['Origin', error && `${ERROR_ORIGIN[error.origin]} · ${error.language}`],
    ['Changes', diff && `+${diff.add} / −${diff.del}`],
    [
      'Model',
      change
        ? (change.model ?? 'CLI default')
        : (('model' in event ? event.model : undefined) ?? (!start && agent?.model)),
    ],
    ['Effort', change ? (change.effort ?? 'CLI default') : start ? start.effort : agent?.effort],
    ['Previous model', change?.previousModel],
    ['Previous effort', change?.previousEffort],
    ['Changed by', change && (change.by === 'user' ? 'You' : 'Provider')],
    ['Task', event.type === 'agent.spawned' ? event.task : undefined],
    ['Update', event.type === 'notification' ? event.message : undefined],
    ['Detail', 'detail' in event ? event.detail : 'reason' in event ? event.reason : undefined],
    [
      'Duration',
      'durationMs' in event && event.durationMs !== undefined
        ? elapsedTime(Math.round(event.durationMs))
        : undefined,
    ],
  ].filter((entry): entry is [string, string] => Boolean(entry[1]));
}

function Inspector({
  mark,
  view,
  summary,
  start,
  workspaceId,
  errorPath,
  onDraft,
  sessionId,
  diffs,
  runsFinished,
  requests,
}: {
  mark?: TimelineMark;
  view: ActivityView;
  summary: ReturnType<typeof summarizeEvents>;
  start: number;
  workspaceId?: string | undefined;
  errorPath: string | undefined;
  onDraft?: ((text: string) => void) | undefined;
  /** The open session shown, when its files can be diffed and tested now (phase 5i.1). */
  sessionId?: string | undefined;
  /** The attribution the session last announced for each file (`file.diffAvailable`). */
  diffs: ReadonlyMap<string, boolean>;
  /** How many test runs of the session have ended (`test.finished`). */
  runsFinished: number;
  /** The live session's pending requests: one shown for a waiting agent's node or row (5i.2). */
  requests?: PendingRequests | undefined;
}) {
  const [json, setJson] = useState(false);
  const [copyStatus, setCopyStatus] = useState('');
  const raw = useRef<HTMLTextAreaElement>(null);
  const copyButton = useRef<HTMLButtonElement>(null);
  const event: InspectionEvent | undefined = mark?.terminalError
    ? { ...mark.terminalError, type: 'terminal.error' }
    : mark?.event;
  const agentId = mark?.event?.agentId;
  const agent = view.agents.find((item) => item.id === agentId);
  const error =
    event?.type === 'error.detected' || event?.type === 'terminal.error' ? event : undefined;
  const filePath = mark?.nodeId?.startsWith('f:') ? mark.nodeId.slice(2) : undefined;
  // A file node shows the request about that file, never another one of the same agent; the
  // agent's own node or row shows the first one, as the dock does.
  const waiting = requests && agent?.state === 'waiting' ? requests.requests : undefined;
  const request = waiting && (filePath ? requestForFile(waiting, filePath) : waiting[0]);

  function copy() {
    if (!raw.current) return;
    raw.current.select();
    // This trusted click uses Chromium's selection copy. The renderer still has no
    // async clipboard or clipboard-read permission.
    const copied = document.execCommand('copy');
    copyButton.current?.focus();
    setCopyStatus(copied ? 'Copied' : 'Press Ctrl+C in the JSON field');
  }

  return (
    <section
      className={error && workspaceId ? 'live-inspector inspection-with-error' : 'live-inspector'}
      aria-label="Event inspector"
    >
      <header className="inspection-header">
        <h2 className="dock-title">Inspector</h2>
        {event && (
          <div role="group" aria-label="Inspector view">
            <Button variant="ghost" aria-pressed={!json} onClick={() => setJson(false)}>
              Details
            </Button>
            <Button variant="ghost" aria-pressed={json} onClick={() => setJson(true)}>
              JSON
            </Button>
          </div>
        )}
      </header>
      {event && mark ? (
        json ? (
          <div className="inspection-json">
            <textarea
              ref={raw}
              readOnly
              aria-label="Event JSON"
              value={JSON.stringify(mark.terminalError ?? event, null, 2)}
            />
            <div className="inspection-copy">
              <Button ref={copyButton} onClick={copy}>
                Copy JSON
              </Button>
              <span role="status">{copyStatus}</span>
            </div>
          </div>
        ) : (
          <div className="inspection-detail">
            <h3>{mark.label}</h3>
            <p>
              {agentId ? (
                <>
                  {agent?.name ?? agentId} ·{' '}
                  <time dateTime={mark.event?.timestamp}>{elapsedTime(mark.at - start)}</time>
                </>
              ) : (
                <time dateTime={mark.terminalError?.at}>
                  {new Date(mark.at).toLocaleTimeString()}
                </time>
              )}
            </p>
            {requests && request && (
              <PermissionRequest
                key={request.requestId}
                className="session-permission inspection-permission"
                request={request}
                provider={requests.provider}
                pending={requests.pending}
                respond={(choice, edit) => requests.respond(request.requestId, choice, edit)}
              />
            )}
            {waiting && waiting.length > 0 && !request && (
              <p className="shell-muted">
                This agent is waiting on a request about another file. Select the agent on the map
                to review it.
              </p>
            )}
            {waiting && request && !filePath && waiting.length > 1 && (
              <p className="shell-muted">
                {waiting.length - 1} more{' '}
                {waiting.length === 2 ? 'request follows' : 'requests follow'} this one.
              </p>
            )}
            <dl>
              {eventFields(event, summary, errorPath, agent).map(([name, value]) => (
                <div key={name}>
                  <dt>{name}</dt>
                  <dd>{value}</dd>
                </div>
              ))}
            </dl>
            {error && workspaceId && (
              <ProjectErrorActions
                key={mark.id}
                workspaceId={workspaceId}
                error={error}
                path={errorPath}
                onDraft={onDraft}
              />
            )}
            {sessionId && filePath && (
              <SessionFileActions
                key={`${sessionId}:${filePath}`}
                sessionId={sessionId}
                path={filePath}
                attributable={diffs.get(filePath)}
                runsFinished={runsFinished}
              />
            )}
          </div>
        )
      ) : (
        <p className="inspection-detail">
          {requests
            ? 'An agent is waiting for you. Select its node on the map, or its row in Agents, to review the request.'
            : 'Select an event, agent, or active map node.'}
        </p>
      )}
    </section>
  );
}

export function LiveInspection({
  records,
  replay,
  terminalErrors = noTerminalErrors,
  resolveFile,
  workspaceId,
  onDraft,
  pendingPermission,
  requests,
  sessionId,
  children,
}: {
  records: readonly ReplayRecord[];
  replay: Replay;
  terminalErrors?: readonly TerminalError[];
  resolveFile?: ResolveFile | undefined;
  workspaceId?: string | undefined;
  onDraft?: ((text: string) => void) | undefined;
  pendingPermission?: boolean;
  /** The session's pending requests, answered from the inspector (phase 5i.2). */
  requests?: PendingRequests | undefined;
  /** The open session whose files can be diffed and tested (phase 5i.1). */
  sessionId?: string | undefined;
  children(inspection: MapInspection): ReactNode;
}) {
  const { timeline, at, selected, select } = replay;
  const layoutRef = useRef<HTMLDivElement>(null);
  const index = useMemo(() => indexInspection(records, timeline), [records, timeline]);
  const projection = useMemo(() => new ReplayActivity(records, index.events), [records, index]);
  const [clock, setClock] = useState(Date.now);
  const time = at ?? Math.max(clock, index.events.at(-1)?.at ?? 0);
  const count = eventCount(index.events, time);
  const summary = useMemo(
    () => summarizeEvents(index.events.slice(0, count).map(({ event }) => event)),
    [index, count],
  );
  const view = projection.viewAt(time, {
    exactAgentLifecycle: true,
    pendingPermission: at === undefined && pendingPermission,
  });
  const commands = summary.commands.filter((event) => {
    const agent = view.agents.find((item) => item.id === event.agentId);
    return (
      agent?.state !== 'waiting' || (agent.action && agent.action.toolUseId !== event.toolUseId)
    );
  });
  const active = view.agents.some((agent) => agent.alive);
  useEffect(() => {
    if (at !== undefined || !active) return;
    const timer = window.setInterval(() => setClock(Date.now()), 250);
    return () => window.clearInterval(timer);
  }, [at, active]);

  const current = selected && index.byId.get(selected.id);
  const selectedError = selected?.terminalError;
  const terminalPath =
    at === undefined && selectedError && resolveFile && terminalErrors.includes(selectedError)
      ? resolveErrorPath(selectedError, resolveFile)
      : undefined;
  const terminalMark =
    terminalPath !== undefined && selected?.nodeId === fileNodeId(terminalPath)
      ? selected
      : undefined;
  const mark = terminalMark ?? (current && current.at <= time ? current : undefined);
  const agentError = mark?.event?.type === 'error.detected' ? mark.event : undefined;
  const errorPath = terminalMark
    ? terminalPath
    : agentError && resolveFile && resolveErrorPath(agentError, resolveFile);
  const cutoff = at ?? Infinity;
  const inspectNode = useCallback(
    (node: string, preferError = false) => {
      select(
        markForNode(index.byNode.get(node), {
          node,
          cutoff,
          preferError,
          terminalErrors,
          resolveFile,
        }),
      );
    },
    [index, select, cutoff, terminalErrors, resolveFile],
  );
  const inspectAgent = useCallback(
    (id: string) => {
      select(
        timeline?.lanes
          .find((lane) => lane.id === id)
          ?.marks.findLast((item) => item.at <= cutoff && item.event),
      );
    },
    [select, cutoff, timeline],
  );
  const inspection = useMemo(
    () => ({
      layoutRef,
      selectedNode: mark?.nodeId,
      selectedAgent: mark?.event?.agentId,
      inspectNode,
      inspectAgent,
    }),
    [mark, inspectNode, inspectAgent],
  );
  const hasActivity = Boolean(timeline && index.events.length);
  const commandText = commands.map((event) => event.target ?? event.tool).join(' · ');
  /** The last attribution announced for each file of the session (phase 5i.1). */
  const { diffs, runsFinished } = useMemo(() => {
    const out = new Map<string, boolean>();
    let finished = 0;
    for (const { event } of index.events)
      if (event.type === 'file.diffAvailable' && !event.file.external)
        out.set(event.file.path, event.attributable);
      else if (event.type === 'test.finished') finished++;
    return { diffs: out, runsFinished: finished };
  }, [index]);

  return (
    <div className="live-inspection-stack">
      <div className="live-inspection-layout" ref={layoutRef}>
        <div
          className="sr-only"
          data-testid="agent-announcements"
          aria-live="polite"
          aria-relevant="additions"
        >
          {hasActivity &&
            view.agents.map((agent) => {
              const failure = summary.failures.get(agent.id);
              return (
                <span key={agent.id}>
                  {agent.state === 'waiting' && (
                    <span>
                      {agent.name}: {stateLabel.waiting}.
                    </span>
                  )}
                  {failure && (
                    <span key={failure.id}>
                      {agent.name}: {stateLabel.error}. {failure.detail ?? failure.reason}.
                    </span>
                  )}
                </span>
              );
            })}
        </div>
        {children(inspection)}
        {(hasActivity || terminalMark) && (
          <aside
            className={hasActivity ? 'live-inspection' : 'live-inspection inspection-only'}
            aria-label="Live activity"
          >
            <section className="live-agents" aria-label="Agents" hidden={!hasActivity}>
              <header className="inspection-header">
                <h2 className="dock-title">Agents</h2>
              </header>
              <div className="inspection-body">
                <ul className="inspection-agents">
                  {view.agents.map((agent) => {
                    const permission = summary.permissions.get(agent.id);
                    const failure = summary.failures.get(agent.id);
                    const usage = summary.usage.get(agent.id);
                    const config = configurationLabel(agent);
                    const status =
                      agent.label === 'delegating' ? 'Delegating' : stateLabel[agent.state];
                    const target = commands.some(
                      (event) => event.toolUseId === agent.action?.toolUseId,
                    )
                      ? undefined
                      : agent.action?.target;
                    const seconds =
                      agent.action && Math.floor(Math.max(0, time - agent.action.since) / 1000);
                    return (
                      <li key={agent.id}>
                        <button
                          type="button"
                          className="inspection-agent"
                          onClick={() => inspectAgent(agent.id)}
                          aria-pressed={mark?.event?.agentId === agent.id}
                        >
                          <Sigil code={agent.code} agent={agent.kind} />
                          <span>
                            <strong>{agent.name}</strong>
                            <span className={`inspection-state s-${agent.state}`}>
                              <Glyph name={`s-${agent.state}`} />
                              {status}
                              {seconds !== undefined && <span>· {seconds}s</span>}
                            </span>
                          </span>
                        </button>
                        {config && (
                          <p>
                            <code>{config}</code>
                          </p>
                        )}
                        {target && (
                          <p className="inspection-target" title={target}>
                            <code>{target}</code>
                          </p>
                        )}
                        {agent.state === 'waiting' && permission?.detail && (
                          <p>{permission.detail}</p>
                        )}
                        {failure && (
                          <p className="inspection-failure">
                            Last error · {failure.detail ?? failure.reason}
                          </p>
                        )}
                        {usage && view.agents.length > 1 && (
                          <p>{number.format(usage.total)} tokens</p>
                        )}
                      </li>
                    );
                  })}
                </ul>
                {view.agents.length === 0 && <p>No activity at this time.</p>}
                <dl className="inspection-summary">
                  <div>
                    <dt>Files</dt>
                    <dd>
                      {summary.reads.size} read · {summary.writes.size} changed
                    </dd>
                  </div>
                  <div>
                    <dt>Local commands</dt>
                    <dd className="inspection-target" title={commandText || undefined}>
                      {commandText || 'None running in this session'}
                    </dd>
                  </div>
                  <div>
                    <dt>Session usage</dt>
                    <dd>
                      {summary.usage.size
                        ? `${number.format(summary.total)} tokens · ${number.format(summary.cache)} cached`
                        : 'No token usage recorded'}
                    </dd>
                    {summary.usage.size > 0 && (
                      <dd>
                        {summary.local > 0
                          ? `${number.format(summary.local)} local tokens`
                          : 'No local tokens recorded'}
                      </dd>
                    )}
                    {summary.durationMs !== undefined && (
                      <dd>{elapsedTime(Math.round(summary.durationMs))} recorded</dd>
                    )}
                  </div>
                </dl>
              </div>
            </section>
            <Inspector
              key={mark?.id ?? 'none'}
              mark={mark}
              view={view}
              summary={summary}
              start={timeline?.start ?? 0}
              workspaceId={workspaceId}
              errorPath={errorPath}
              onDraft={replay.archived ? undefined : onDraft}
              sessionId={replay.archived || at !== undefined ? undefined : sessionId}
              diffs={diffs}
              runsFinished={runsFinished}
              requests={replay.archived || at !== undefined ? undefined : requests}
            />
          </aside>
        )}
      </div>
      {timeline && index.events.length > 0 && <MachineInventory />}
    </div>
  );
}
