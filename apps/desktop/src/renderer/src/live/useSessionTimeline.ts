import { useEffect, useMemo, useRef, useState } from 'react';
import { buildSessionTimeline, type SessionStream } from './replay';

/** New events reach the shared timeline at most this often; the map itself stays live. */
export const TIMELINE_INTERVAL_MS = 250;

/** What the lanes are, as opposed to the events in them: a change here is shown at once. */
function sessionsKey(sessions: readonly SessionStream[], activeId?: string): string {
  return JSON.stringify([
    activeId ?? null,
    sessions.map(({ identity, status, live }) => [
      identity.id,
      identity.workspaceId,
      identity.workspaceName ?? null,
      identity.worktree?.name ?? null,
      identity.worktree?.branch ?? null,
      status,
      Boolean(live),
    ]),
  ]);
}

/**
 * The shared timeline of every held session. Each streamed event changes a session's records,
 * and the session's timeline is rebuilt from all of its events. Drawing is bounded per lane
 * (see timelineLayout.ts), but that rebuild grows with the session, so new events are applied
 * at most once per interval. Switching, loading or closing a session, or a change of its status,
 * is applied in the same render: a lane must never offer the session it replaced.
 */
export function useSessionTimeline(
  sessions: readonly SessionStream[],
  activeId?: string,
  interval = TIMELINE_INTERVAL_MS,
) {
  const key = sessionsKey(sessions, activeId);
  const [shown, setShown] = useState({ sessions, activeId, key });
  const latest = useRef(shown);
  const timer = useRef<number | undefined>(undefined);
  const last = useRef(0);

  if (key !== shown.key) setShown({ sessions, activeId, key });

  useEffect(() => {
    latest.current = { sessions, activeId, key };
    if (timer.current !== undefined) return;
    const wait = Math.max(0, last.current + interval - performance.now());
    timer.current = window.setTimeout(() => {
      timer.current = undefined;
      last.current = performance.now();
      setShown(latest.current);
    }, wait);
  }, [sessions, activeId, key, interval]);

  useEffect(
    () => () => {
      window.clearTimeout(timer.current);
      // Strict Mode remounts: let the next input schedule a new update.
      timer.current = undefined;
    },
    [],
  );

  return useMemo(() => buildSessionTimeline(shown.sessions, shown.activeId), [shown]);
}
