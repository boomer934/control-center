import {
  memo,
  useCallback,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  type CSSProperties,
  type KeyboardEvent,
} from 'react';
import type { GitCheckpoint } from '@control-center/ipc-contract';
import { worktreeLabel, type SessionIdentity } from '../chat/identity';
import { Glyph } from '../ui/icons';
import { Button } from '../ui/primitives';
import { elapsedTime, type Timeline, type TimelineMark } from './replay';
import { groupCount, groupLabel, layoutLane } from './timelineLayout';
import type { Replay } from './useReplay';
import './timeline.css';

const MARK_GLYPHS: Partial<Record<TimelineMark['tone'], string>> = {
  read: 's-reading',
  search: 'i-search',
  write: 's-writing',
  shell: 'i-term',
  mcp: 'i-mcp',
  web: 'i-ext',
  agent: 'i-branch',
  waiting: 's-waiting',
  error: 's-error',
};

type TimelineLane = Timeline['lanes'][number];

interface LaneProps {
  lane: TimelineLane;
  start: number;
  end: number;
  selectedId?: string;
  /** The lane belongs to the active session (or to no session). */
  current: boolean;
  reviewDisabled?: boolean;
  choose(mark: TimelineMark, session?: SessionIdentity): void;
  switchSession?(session: SessionIdentity): void;
  review?(checkpoint: GitCheckpoint): void;
}

const sameSession = (a?: SessionIdentity, b?: SessionIdentity) =>
  a === b ||
  (a?.id === b?.id &&
    a?.provider === b?.provider &&
    a?.workspaceId === b?.workspaceId &&
    a?.workspaceName === b?.workspaceName &&
    a?.worktree?.name === b?.worktree?.name &&
    a?.worktree?.branch === b?.worktree?.branch);

/**
 * The shared timeline is rebuilt with new lane objects; a lane whose marks array, scale and
 * labels did not change is not drawn again (an idle session next to a streaming one).
 */
function sameLane(a: LaneProps, b: LaneProps) {
  return (
    a.lane.marks === b.lane.marks &&
    a.lane.id === b.lane.id &&
    a.lane.name === b.lane.name &&
    a.lane.status === b.lane.status &&
    a.lane.depth === b.lane.depth &&
    a.lane.parent === b.lane.parent &&
    sameSession(a.lane.session, b.lane.session) &&
    a.start === b.start &&
    a.end === b.end &&
    a.selectedId === b.selectedId &&
    a.current === b.current &&
    a.reviewDisabled === b.reviewDisabled &&
    a.choose === b.choose &&
    a.switchSession === b.switchSession &&
    a.review === b.review
  );
}

const Lane = memo(function Lane({
  lane,
  start,
  end,
  selectedId,
  current,
  reviewDisabled,
  choose,
  switchSession,
  review,
}: LaneProps) {
  const { id, name, parent, depth, session, status, marks } = lane;
  const { items, rows } = useMemo(
    () => layoutLane(marks, start, end, selectedId),
    [marks, start, end, selectedId],
  );
  const scope = session?.worktree ? worktreeLabel(session.worktree) : session?.workspaceName;
  const label = scope ? `${name} · ${scope}` : name;
  const reviewable = Boolean(review) && current;
  return (
    <li
      className="timeline-lane"
      style={{ '--timeline-depth': Math.min(3, depth), '--timeline-rows': rows } as CSSProperties}
      data-parent={parent}
    >
      {session && depth === 0 && switchSession ? (
        <button
          type="button"
          className="timeline-agent timeline-session"
          aria-current={current || undefined}
          aria-label={label}
          aria-describedby={`${id}-status`}
          title={label}
          onClick={() => switchSession(session)}
        >
          <span>{name}</span>
          {session.worktree && (
            <span className="timeline-worktree">
              <span>{session.worktree.name}</span>
              {session.worktree.branch && <span>{session.worktree.branch}</span>}
            </span>
          )}
          {!session.worktree && session.workspaceName && (
            <span className="timeline-worktree">
              <span>{session.workspaceName}</span>
            </span>
          )}
          <span className="timeline-session-status" id={`${id}-status`}>
            {status}
          </span>
        </button>
      ) : (
        <span className="timeline-agent" title={name}>
          {name}
        </span>
      )}
      <div
        className="timeline-track"
        role="group"
        aria-label={`${depth === 0 ? label : name} events`}
      >
        {items.map((item) => {
          const position = {
            '--timeline-x': `${item.left * 100}%`,
            '--timeline-w': `${(item.right - item.left) * 100}%`,
            '--timeline-row': item.row,
          } as CSSProperties;
          if (item.kind === 'group') {
            const description = groupLabel(item, start);
            return (
              <button
                type="button"
                className="timeline-event timeline-group"
                key={item.id}
                data-alert={item.errors ? 'error' : undefined}
                aria-label={description}
                title={`${description} · Go to the first one`}
                style={position}
                onClick={() => choose(item.marks[0]!, session)}
              >
                <span className="timeline-group-plus">+</span>
                <span className="timeline-group-count">{groupCount(item)}</span>
              </button>
            );
          }
          const { mark } = item;
          const checkpoint = reviewable ? mark.checkpoint : undefined;
          return (
            <button
              type="button"
              className="timeline-event"
              key={mark.id}
              data-tone={mark.tone}
              aria-pressed={selectedId === mark.id && current}
              aria-label={checkpoint ? 'Review Git checkpoint' : mark.label}
              title={
                mark.checkpoint && current && reviewDisabled
                  ? 'Wait for the current turn to finish'
                  : `${elapsedTime(mark.at - start)} · ${mark.label}`
              }
              disabled={Boolean(checkpoint && reviewDisabled)}
              style={position}
              onClick={() => (checkpoint ? review!(checkpoint) : choose(mark, session))}
            >
              <Glyph name={mark.glyph ?? MARK_GLYPHS[mark.tone] ?? 's-idle'} />
              <span className="timeline-event-label">{mark.label}</span>
            </button>
          );
        })}
      </div>
    </li>
  );
}, sameLane);

const TimelineLanes = memo(function TimelineLanes({
  timeline,
  selectedId,
  activeSession,
  reviewDisabled,
  choose,
  switchSession,
  review,
}: {
  timeline: Timeline;
  selectedId?: string;
  activeSession?: string;
  reviewDisabled?: boolean;
  choose(mark: TimelineMark, session?: SessionIdentity): void;
  switchSession?(session: SessionIdentity): void;
  review?(checkpoint: GitCheckpoint): void;
}) {
  return (
    <ul className="timeline-lanes" aria-label="Agent lanes">
      {timeline.lanes.map((lane) => (
        <Lane
          key={lane.id}
          lane={lane}
          start={timeline.start}
          end={timeline.end}
          selectedId={selectedId}
          current={!lane.session || lane.session.id === activeSession}
          reviewDisabled={reviewDisabled}
          choose={choose}
          switchSession={switchSession}
          review={review}
        />
      ))}
    </ul>
  );
});

export function SessionTimeline({
  replay,
  sessionTimeline,
  activeSession,
  onSwitchSession,
  restoreFocus,
  onHistory,
  onCheckpoint,
  reviewDisabled,
}: {
  replay: Replay;
  sessionTimeline?: Timeline;
  activeSession?: string;
  onSwitchSession?(session: SessionIdentity, mark?: TimelineMark): void;
  restoreFocus?(): void;
  onHistory?(): void;
  onCheckpoint?(checkpoint: GitCheckpoint): void;
  reviewDisabled?: boolean;
}) {
  const scrubberId = useId();
  const { at, archived, playing, selected, seek, togglePlayback } = replay;
  const timeline = sessionTimeline ?? replay.timeline;
  const hasActivity = Boolean(timeline?.stops.length);
  const chart = useRef<HTMLDivElement>(null);
  // The parent passes new callbacks on each render: the lanes get stable ones that call the
  // latest, so an unchanged lane is not drawn again.
  const latest = useRef({ activeSession, onSwitchSession, onCheckpoint, seek });
  useLayoutEffect(() => {
    latest.current = { activeSession, onSwitchSession, onCheckpoint, seek };
  });
  const choose = useCallback((mark: TimelineMark, session?: SessionIdentity) => {
    const { activeSession, onSwitchSession, seek } = latest.current;
    if (session && session.id !== activeSession && onSwitchSession) onSwitchSession(session, mark);
    else seek(mark.at, mark);
  }, []);
  const canSwitch = Boolean(onSwitchSession);
  const switchSession = useMemo(
    () =>
      canSwitch
        ? (session: SessionIdentity) => latest.current.onSwitchSession?.(session)
        : undefined,
    [canSwitch],
  );
  const canReview = Boolean(onCheckpoint);
  const review = useMemo(
    () =>
      canReview
        ? (checkpoint: GitCheckpoint) => latest.current.onCheckpoint?.(checkpoint)
        : undefined,
    [canReview],
  );
  useLayoutEffect(() => {
    if (!restoreFocus) return;
    const target =
      chart.current?.querySelector<HTMLButtonElement>('.timeline-event[aria-pressed="true"]') ??
      chart.current?.querySelector<HTMLButtonElement>('.timeline-session[aria-current="true"]');
    target?.focus();
    restoreFocus();
  }, [restoreFocus]);
  const position = at ?? timeline?.end ?? 0;

  function step(event: KeyboardEvent<HTMLInputElement>) {
    if (!timeline) return;
    if (event.code === 'Space') {
      event.preventDefault();
      togglePlayback();
      return;
    }
    if (event.key === 'End' && !archived) {
      event.preventDefault();
      seek();
      return;
    }
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const direction = event.key === 'ArrowLeft' ? -1 : 1;
    if (event.shiftKey) {
      seek(Math.min(timeline.end, Math.max(timeline.start, position + direction * 10_000)));
      return;
    }
    // Step through the active session's own stops: the map only shows that session.
    const stops = (replay.timeline ?? timeline).stops;
    const next =
      direction < 0 ? stops.findLast((t) => t < position) : stops.find((t) => t > position);
    seek(next ?? (direction < 0 ? timeline.start : timeline.end));
  }

  if (!timeline && !onHistory) return null;
  const elapsed = timeline && elapsedTime(position - timeline.start);
  const duration = timeline && elapsedTime(timeline.end - timeline.start);
  return (
    <section className="session-timeline" aria-label="Session timeline">
      <header className="timeline-header">
        <h2 className="dock-title">Timeline</h2>
        {hasActivity && (
          <>
            <span className="timeline-mode">
              {archived ? 'Replay · read-only' : at === undefined ? 'Live' : 'Replay'}
            </span>
            <Button onClick={togglePlayback}>{playing ? 'Pause' : 'Play'}</Button>
            {!archived && at !== undefined && <Button onClick={() => seek()}>Back to live</Button>}
          </>
        )}
        {onHistory && (
          <Button variant="ghost" className="timeline-history" onClick={onHistory}>
            History
          </Button>
        )}
      </header>
      {timeline ? (
        <>
          {hasActivity && (
            <div className="timeline-scrub">
              <label htmlFor={scrubberId} className="sr-only">
                Replay position
              </label>
              <input
                id={scrubberId}
                type="range"
                min={timeline.start}
                max={timeline.end}
                step={1}
                value={position}
                aria-valuetext={`${elapsed} of ${duration}`}
                onChange={(event) => seek(event.currentTarget.valueAsNumber)}
                onKeyDown={step}
              />
              <span className="timeline-time" aria-hidden="true">
                {elapsed} / {duration}
              </span>
            </div>
          )}
          {selected && <p className="timeline-selection">{selected.label}</p>}
          <div
            ref={chart}
            className="timeline-chart"
            style={
              {
                '--timeline-cursor': `${((position - timeline.start) / (timeline.end - timeline.start)) * 100}%`,
              } as CSSProperties
            }
          >
            <TimelineLanes
              timeline={timeline}
              selectedId={selected?.id}
              activeSession={activeSession}
              reviewDisabled={reviewDisabled}
              choose={choose}
              switchSession={switchSession}
              review={review}
            />
          </div>
        </>
      ) : (
        <p className="timeline-empty">No activity recorded yet.</p>
      )}
    </section>
  );
}
