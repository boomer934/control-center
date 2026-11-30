import { useEffect, useMemo, useRef, useState } from 'react';
import { buildSessionTimeline, type SessionStream } from './replay';

/** The shared timeline is rebuilt at most this often; the map itself stays live. */
export const TIMELINE_INTERVAL_MS = 250;

/**
 * The shared timeline of every held session. Each streamed event changes a session's records,
 * and rebuilding and redrawing every lane per event costs more than the frame budget with long
 * sessions, so the latest input is applied at most once per interval.
 */
export function useSessionTimeline(
  sessions: readonly SessionStream[],
  activeId?: string,
  interval = TIMELINE_INTERVAL_MS,
) {
  const [shown, setShown] = useState({ sessions, activeId });
  const latest = useRef(shown);
  const timer = useRef<number | undefined>(undefined);
  const last = useRef(0);

  useEffect(() => {
    latest.current = { sessions, activeId };
    if (timer.current !== undefined) return;
    const wait = Math.max(0, last.current + interval - performance.now());
    timer.current = window.setTimeout(() => {
      timer.current = undefined;
      last.current = performance.now();
      setShown(latest.current);
    }, wait);
  }, [sessions, activeId, interval]);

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
