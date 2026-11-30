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
import type { Replay } from './useReplay';
import './timeline.css';

// The chart has a minimum track width. On that width, 5% fits a 24 px hit target.
const MARK_WIDTH = 0.05;
const GAP = 0.006;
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

function packLane(marks: TimelineMark[], start: number, end: number) {
  const tracks: number[] = [];
  const positions = marks.map((mark) => {
    const left = Math.min((mark.at - start) / (end - start), 1 - MARK_WIDTH);
    const right = Math.max(left + MARK_WIDTH, ((mark.end ?? mark.at) - start) / (end - start));
    const free = tracks.findIndex((occupiedUntil) => occupiedUntil <= left);
    const row = free < 0 ? tracks.length : free;
    tracks[row] = right + GAP;
    return { mark, left, right, row };
  });
  return { positions, rows: tracks.length };
}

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
  const lanes = useMemo(
    () =>
      timeline.lanes.map((lane) => ({
        ...lane,
        ...packLane(lane.marks, timeline.start, timeline.end),
      })),
    [timeline],
  );
  return (
    <ul className="timeline-lanes" aria-label="Agent lanes">
      {lanes.map(({ id, name, parent, depth, session, status, positions, rows }) => {
        const scope = session?.worktree ? worktreeLabel(session.worktree) : session?.workspaceName;
        const label = scope ? `${name} · ${scope}` : name;
        const current = Boolean(session && activeSession === session.id);
        return (
          <li
            key={id}
            className="timeline-lane"
            style={
              { '--timeline-depth': Math.min(3, depth), '--timeline-rows': rows } as CSSProperties
            }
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
              {positions.map(({ mark, left, right, row }) => (
                <button
                  type="button"
                  className="timeline-event"
                  key={mark.id}
                  data-tone={mark.tone}
                  aria-pressed={selectedId === mark.id && (!session || current)}
                  aria-label={
                    mark.checkpoint && review && (!session || current)
                      ? 'Review Git checkpoint'
                      : mark.label
                  }
                  title={
                    mark.checkpoint && (!session || current) && reviewDisabled
                      ? 'Wait for the current turn to finish'
                      : `${elapsedTime(mark.at - timeline.start)} · ${mark.label}`
                  }
                  disabled={Boolean(
                    mark.checkpoint && review && reviewDisabled && (!session || current),
                  )}
                  style={
                    {
                      '--timeline-x': `${left * 100}%`,
                      '--timeline-w': `${(right - left) * 100}%`,
                      '--timeline-row': row,
                    } as CSSProperties
                  }
                  onClick={() =>
                    mark.checkpoint && review && (!session || current)
                      ? review(mark.checkpoint)
                      : choose(mark, session)
                  }
                >
                  <Glyph name={mark.glyph ?? MARK_GLYPHS[mark.tone] ?? 's-idle'} />
                  <span className="timeline-event-label">{mark.label}</span>
                </button>
              ))}
            </div>
          </li>
        );
      })}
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
  const choose = useCallback(
    (mark: TimelineMark, session?: SessionIdentity) => {
      if (session && session.id !== activeSession && onSwitchSession)
        onSwitchSession(session, mark);
      else seek(mark.at, mark);
    },
    [activeSession, onSwitchSession, seek],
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
              switchSession={onSwitchSession}
              review={onCheckpoint}
            />
          </div>
        </>
      ) : (
        <p className="timeline-empty">No activity recorded yet.</p>
      )}
    </section>
  );
}
