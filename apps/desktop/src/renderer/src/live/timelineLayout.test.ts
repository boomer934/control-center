import { describe, expect, it } from 'vitest';
import { fixture } from './labFixtures';
import { buildTimeline, type TimelineMark } from './replay';
import {
  COLUMNS,
  GAP,
  MAX_BUTTONS,
  groupCount,
  groupLabel,
  layoutLane,
  MARK_WIDTH,
  MAX_ROWS,
  type MarkGroup,
} from './timelineLayout';

const START = 1_000_000;
const END = START + 60_000;

let next = 0;
function mark(at: number, fields: Partial<TimelineMark> = {}): TimelineMark {
  const id = `m${next++}`;
  return { id, label: `Read ${id}`, at, tone: 'read', ...fields };
}

/** `count` marks within 3 ms, in time order. */
const crowd = (count: number, at = START) =>
  Array.from({ length: count }, (_, i) => mark(at + Math.floor((i * 3) / count)));

const byTime = (marks: TimelineMark[]) => [...marks].sort((a, b) => a.at - b.at);

const shown = (layout: ReturnType<typeof layoutLane>) =>
  new Set(layout.items.flatMap((item) => (item.kind === 'mark' ? [item.mark.id] : [])));

/** The layout before the groups: one row per overlap, found by a linear search. */
function unboundedRows(marks: TimelineMark[], start: number, end: number) {
  const tracks: number[] = [];
  return {
    positions: marks.map((mark) => {
      const left = Math.min((mark.at - start) / (end - start), 1 - MARK_WIDTH);
      const right = Math.max(left + MARK_WIDTH, ((mark.end ?? mark.at) - start) / (end - start));
      const free = tracks.findIndex((occupiedUntil) => occupiedUntil <= left);
      const row = free < 0 ? tracks.length : free;
      tracks[row] = right + GAP;
      return { id: mark.id, left, right, row };
    }),
    rows: tracks.length,
  };
}

describe('layoutLane', () => {
  it('draws 1,500 marks at the same instant with a handful of buttons', () => {
    const marks = crowd(1500);
    const layout = layoutLane(marks, START, END);
    expect(layout.items.length).toBeLessThanOrEqual(60);
    expect(layout.rows).toBe(MAX_ROWS);
    const groups = layout.items.filter((item): item is MarkGroup => item.kind === 'group');
    expect(groups).toHaveLength(1);
    // Every mark is either drawn or counted in a group.
    expect(shown(layout).size + groups[0]!.marks.length).toBe(1500);
    expect(groups[0]!.row).toBe(MAX_ROWS - 1);
  });

  it('keeps the button count bounded whatever the spread of the events', () => {
    for (const count of [60, 600, 6000]) {
      const marks = Array.from({ length: count }, (_, i) =>
        mark(START + Math.floor((i * 60_000) / count), {
          end: START + ((i * 60_000) / count) * 1.01,
        }),
      );
      const layout = layoutLane(marks, START, END);
      expect(layout.items.length).toBeLessThanOrEqual(60);
      expect(layout.items.filter((item) => item.kind === 'group').length).toBeLessThanOrEqual(
        COLUMNS,
      );
      const counted = layout.items.reduce(
        (sum, item) => sum + (item.kind === 'group' ? item.marks.length : 1),
        0,
      );
      expect(counted).toBe(count);
    }
  });

  it('draws up to MAX_BUTTONS marks in full and folds a busier lane', () => {
    const burst = layoutLane(crowd(MAX_BUTTONS), START, END);
    expect(burst.rows).toBe(MAX_BUTTONS);
    expect(shown(burst).size).toBe(MAX_BUTTONS);
    const crowded = layoutLane(crowd(MAX_BUTTONS + 1), START, END);
    expect(crowded.rows).toBe(MAX_ROWS);
    expect(crowded.items.map((item) => item.kind)).toEqual(['mark', 'mark', 'group']);
    // Past MAX_BUTTONS, four rows are already too many.
    const busy = Array.from({ length: MAX_BUTTONS + 4 }, (_, i) =>
      mark(START + Math.floor(i / 4) * 3_700),
    );
    const folded = layoutLane(busy, START, END);
    expect(folded.rows).toBe(MAX_ROWS);
    expect(folded.items.some((item) => item.kind === 'group')).toBe(true);
  });

  it('never lets two buttons of a row overlap', () => {
    const marks = byTime([...crowd(400), ...crowd(400, START + 20_000), mark(START + 50_000)]);
    const layout = layoutLane(marks, START, END);
    for (let row = 0; row < layout.rows; row++) {
      const items = layout.items.filter((item) => item.row === row).sort((a, b) => a.left - b.left);
      for (let i = 1; i < items.length; i++)
        expect(items[i]!.left).toBeGreaterThanOrEqual(items[i - 1]!.right);
    }
  });

  it('keeps checkpoints, errors and permissions on their own buttons in a crowd', () => {
    const checkpoint = mark(START + 1, {
      tone: 'neutral',
      label: 'Git checkpoint',
      checkpoint: { id: 'c1', at: new Date(START + 1).toISOString() } as TimelineMark['checkpoint'],
    });
    const error = mark(START + 2, { tone: 'error', label: 'Tool failed' });
    const waiting = mark(START + 30_000, { tone: 'waiting', label: 'Permission requested' });
    const marks = byTime([
      ...crowd(700),
      checkpoint,
      error,
      ...crowd(700, START + 29_999),
      waiting,
    ]);
    const visible = shown(layoutLane(marks, START, END));
    expect(visible.has(checkpoint.id)).toBe(true);
    expect(visible.has(error.id)).toBe(true);
    expect(visible.has(waiting.id)).toBe(true);
  });

  it('never folds the selected mark into a group', () => {
    const marks = crowd(1500);
    const chosen = marks[777]!;
    expect(shown(layoutLane(marks, START, END)).has(chosen.id)).toBe(false);
    expect(shown(layoutLane(marks, START, END, chosen.id)).has(chosen.id)).toBe(true);

    // Even when errors already fill the rows of that column.
    const errors = [mark(START, { tone: 'error' }), mark(START, { tone: 'error' })];
    const crowded = byTime([...errors, ...marks]);
    const layout = layoutLane(crowded, START, END, chosen.id);
    expect(shown(layout).has(chosen.id)).toBe(true);
    const group = layout.items.find((item): item is MarkGroup => item.kind === 'group')!;
    expect(group.errors).toBe(1);
  });

  it('a group starts at its first mark and describes what it holds', () => {
    const marks = byTime([
      ...crowd(80, START + 12_000),
      mark(START + 14_500, { tone: 'error', label: 'Tool failed' }),
      ...Array.from({ length: 5 }, () => mark(START + 12_500, { tone: 'write' })),
    ]);
    const layout = layoutLane(marks, START, END);
    const group = layout.items.find((item): item is MarkGroup => item.kind === 'group')!;
    expect(group.from).toBe(Math.min(...group.marks.map((m) => m.at)));
    expect(group.marks[0]!.at).toBe(group.from);
    expect(groupLabel(group, START)).toMatch(/^\d+ more events, mostly reads, 0:12(–0:1\d)?$/);
    expect(groupLabel(group, START).startsWith(groupCount(group))).toBe(true);
    expect(groupCount(group)).toBe(String(group.marks.length));
    // At most three characters, to fit a group of the minimum width.
    expect(groupCount({ ...group, marks: crowd(999) })).toBe('999');
    expect(groupCount({ ...group, marks: crowd(1500) })).toBe('2k');
    expect(groupCount({ ...group, marks: crowd(12_400) })).toBe('12k');
  });

  it('lays out a few marks exactly as before', () => {
    let lanes = 0;
    for (const name of ['01', '02', '03', '04', '05', '06', '07']) {
      const timeline = buildTimeline([{ kind: 'events', events: fixture(`sessione-${name}`) }])!;
      for (const lane of timeline.lanes) {
        const before = unboundedRows(lane.marks, timeline.start, timeline.end);
        const layout = layoutLane(lane.marks, timeline.start, timeline.end);
        lanes++;
        expect(layout.rows).toBe(before.rows);
        expect(
          layout.items.map((item) =>
            item.kind === 'mark'
              ? { id: item.mark.id, left: item.left, right: item.right, row: item.row }
              : item,
          ),
        ).toEqual(before.positions);
      }
    }
    expect(lanes).toBeGreaterThan(5);
  });
});
