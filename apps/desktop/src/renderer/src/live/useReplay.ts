import { useCallback, useEffect, useMemo, useState } from 'react';
import { buildTimeline, type ReplayRecord, type Timeline, type TimelineMark } from './replay';

export function useReplay(
  records: readonly ReplayRecord[],
  archived = false,
  sessionTimeline?: Timeline,
  initialMark?: TimelineMark,
) {
  const timeline = useMemo(() => buildTimeline(records), [records]);
  const range = sessionTimeline ?? timeline;
  const playback = timeline ?? range;
  const [position, setPosition] = useState(initialMark?.at);
  const [selected, setSelected] = useState(initialMark);
  const [playFrom, setPlayFrom] = useState<{ at: number; clock: number }>();
  const at = range && (position ?? (archived ? (timeline?.end ?? range.end) : undefined));
  const end = playback?.end;

  useEffect(() => {
    if (playFrom === undefined || end === undefined) return;
    let frame = 0;
    let painted = -Infinity;
    const tick = (now: number) => {
      const next = Math.min(end, playFrom.at + Math.round(Math.max(0, now - playFrom.clock)));
      if (now - painted >= 32 || next === end) {
        setPosition(next);
        painted = now;
      }
      if (next < end) frame = requestAnimationFrame(tick);
      else setPlayFrom(undefined);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [playFrom, end]);

  const seek = useCallback((time?: number, mark?: TimelineMark) => {
    setPlayFrom(undefined);
    setPosition(time);
    setSelected(mark);
  }, []);

  function togglePlayback() {
    if (!playback) return;
    if (playFrom !== undefined) {
      setPlayFrom(undefined);
    } else {
      // Play the active session's own run, not the gap before it on the shared scale.
      const from =
        at === undefined || at < playback.start || at >= playback.end ? playback.start : at;
      seek(from);
      setPlayFrom({ at: from, clock: performance.now() });
    }
  }

  return {
    timeline,
    at,
    archived,
    selected,
    select: setSelected,
    playing: playFrom !== undefined,
    seek,
    togglePlayback,
  };
}

export type Replay = ReturnType<typeof useReplay>;
