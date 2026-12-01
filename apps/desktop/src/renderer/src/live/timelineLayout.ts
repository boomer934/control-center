import type { TimelineMark } from './replay';

/** A mark's minimum share of the track: on the minimum track width it fits a 24 px hit target. */
export const MARK_WIDTH = 0.05;
/** Free space kept after a mark on its row. */
export const GAP = 0.006;
/** A lane with at most this many marks draws each one, on as many rows as they need. */
export const MAX_BUTTONS = 60;
/** Rows of a busier lane. When the marks do not fit, the last row holds the groups instead. */
export const MAX_ROWS = 3;
/** Group cells across the track: each one is wide enough for a mark and a gap. */
export const COLUMNS = Math.floor(1 / (MARK_WIDTH + GAP));
const COLUMN = 1 / COLUMNS;

export interface PlacedMark {
  kind: 'mark';
  mark: TimelineMark;
  left: number;
  right: number;
  row: number;
}

/** Marks that found no free row, drawn as one button in their column. */
export interface MarkGroup {
  kind: 'group';
  id: string;
  /** In time order: the first one is where the replay goes. */
  marks: TimelineMark[];
  left: number;
  right: number;
  row: number;
  from: number;
  to: number;
  /** The most frequent tone, for the glyph. */
  tone: TimelineMark['tone'];
  errors: number;
}

export type LaneItem = PlacedMark | MarkGroup;

export interface LaneLayout {
  items: LaneItem[];
  rows: number;
}

interface Span {
  mark: TimelineMark;
  left: number;
  right: number;
}

/** Marks that always keep their own button unless more of them overlap than there are rows. */
export function isPriority(mark: TimelineMark): boolean {
  return (
    Boolean(mark.checkpoint) ||
    mark.tone === 'error' ||
    mark.tone === 'waiting' ||
    mark.event?.type === 'permission.resolved'
  );
}

function spans(marks: readonly TimelineMark[], start: number, end: number): Span[] {
  const scale = end - start || 1;
  return marks.map((mark) => {
    const left = Math.min((mark.at - start) / scale, 1 - MARK_WIDTH);
    const right = Math.max(left + MARK_WIDTH, ((mark.end ?? mark.at) - start) / scale);
    return { mark, left, right };
  });
}

function mergeByLeft(a: Span[], b: Span[]): Span[] {
  if (!a.length) return b;
  if (!b.length) return a;
  const out: Span[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (j >= b.length || (i < a.length && a[i]!.left <= b[j]!.left)) out.push(a[i++]!);
    else out.push(b[j++]!);
  }
  return out;
}

/**
 * First fit, one layer after the other: each layer is in time order and only sees the rows
 * the earlier layers left free. Every row keeps the end of its last span and a cursor into the
 * spans reserved by earlier layers, so the work is linear in the number of marks.
 */
function place(layers: Span[][], rowCount: number) {
  let reserved: Span[][] = Array.from({ length: rowCount }, () => []);
  const placed: PlacedMark[] = [];
  const overflow: Span[] = [];
  for (const layer of layers) {
    const ends = new Array<number>(rowCount).fill(-Infinity);
    const cursors = new Array<number>(rowCount).fill(0);
    const added: Span[][] = Array.from({ length: rowCount }, () => []);
    for (const span of layer) {
      let row = -1;
      for (let r = 0; r < rowCount; r++) {
        if (ends[r]! > span.left) continue;
        const taken = reserved[r]!;
        let cursor = cursors[r]!;
        while (cursor < taken.length && taken[cursor]!.right + GAP <= span.left) cursor++;
        cursors[r] = cursor;
        const blocker = taken[cursor];
        if (blocker && blocker.left < span.right + GAP) continue;
        row = r;
        break;
      }
      if (row < 0) {
        overflow.push(span);
        continue;
      }
      ends[row] = span.right + GAP;
      added[row]!.push(span);
      placed.push({ kind: 'mark', mark: span.mark, left: span.left, right: span.right, row });
    }
    reserved = reserved.map((taken, r) => mergeByLeft(taken, added[r]!));
  }
  return { placed, overflow };
}

/** One button per column for the marks without a row; a lone mark keeps its own button. */
function fold(overflow: Span[], row: number): LaneItem[] {
  const cells: Span[][] = Array.from({ length: COLUMNS }, () => []);
  for (const span of overflow) {
    const column = Math.min(COLUMNS - 1, Math.max(0, Math.floor(span.left / COLUMN)));
    cells[column]!.push(span);
  }
  const items: LaneItem[] = [];
  cells.forEach((cell, column) => {
    if (!cell.length) return;
    const left = column * COLUMN;
    const right = left + MARK_WIDTH;
    if (cell.length === 1) {
      items.push({ kind: 'mark', mark: cell[0]!.mark, left, right, row });
      return;
    }
    const marks = cell.map((span) => span.mark).sort((a, b) => a.at - b.at);
    const tones = new Map<TimelineMark['tone'], number>();
    let to = -Infinity;
    let errors = 0;
    for (const mark of marks) {
      tones.set(mark.tone, (tones.get(mark.tone) ?? 0) + 1);
      to = Math.max(to, mark.end ?? mark.at);
      if (mark.tone === 'error') errors++;
    }
    let tone: TimelineMark['tone'] = marks[0]!.tone;
    for (const [candidate, count] of tones) if (count > tones.get(tone)!) tone = candidate;
    items.push({
      kind: 'group',
      id: `group:${column}`,
      marks,
      left,
      right,
      row,
      from: marks[0]!.at,
      to,
      tone,
      errors,
    });
  });
  return items;
}

/**
 * Lay out one lane on the shared scale. Every mark gets its own button, on as many rows as it
 * needs, when the lane has at most MAX_BUTTONS marks or they fit in MAX_ROWS rows. Otherwise
 * two rows of marks and a row of groups, so a lane has at most
 * 2 × ⌈1 / (MARK_WIDTH + GAP)⌉ + COLUMNS buttons (53) whatever the number of events.
 * Checkpoints, errors and permissions take the rows first, and the selected mark is never
 * folded into a group.
 */
export function layoutLane(
  marks: readonly TimelineMark[],
  start: number,
  end: number,
  selectedId?: string,
): LaneLayout {
  const all = spans(marks, start, end);
  const loose = place([all], marks.length <= MAX_BUTTONS ? marks.length : MAX_ROWS);
  if (!loose.overflow.length) {
    let rows = 0;
    for (const item of loose.placed) rows = Math.max(rows, item.row + 1);
    return { items: loose.placed, rows };
  }
  const markRows = MAX_ROWS - 1;
  const priority = all.filter((span) => isPriority(span.mark));
  const rest = all.filter((span) => !isPriority(span.mark));
  let packed = place([priority, rest], markRows);
  if (selectedId && packed.overflow.some((span) => span.mark.id === selectedId)) {
    const unselected = (span: Span) => span.mark.id !== selectedId;
    packed = place(
      [
        all.filter((span) => span.mark.id === selectedId),
        priority.filter(unselected),
        rest.filter(unselected),
      ],
      markRows,
    );
  }
  return { items: [...packed.placed, ...fold(packed.overflow, markRows)], rows: MAX_ROWS };
}

const TONE_NOUNS: Record<TimelineMark['tone'], string> = {
  read: 'reads',
  search: 'searches',
  write: 'writes',
  shell: 'commands',
  agent: 'agent calls',
  mcp: 'MCP calls',
  web: 'web requests',
  other: 'tool calls',
  neutral: 'session updates',
  error: 'errors',
  waiting: 'permission requests',
};

function clock(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

/**
 * "42 more events, mostly reads, 2 errors, 0:12–0:14", relative to the start of the scale. It
 * starts with the visible count, so a voice command can name the button.
 */
export function groupLabel(group: MarkGroup, start: number): string {
  const parts = [`${groupCount(group)} more events`, `mostly ${TONE_NOUNS[group.tone]}`];
  if (group.errors && group.tone !== 'error')
    parts.push(`${group.errors} ${group.errors === 1 ? 'error' : 'errors'}`);
  const from = clock(group.from - start);
  const to = clock(group.to - start);
  parts.push(from === to ? from : `${from}–${to}`);
  return parts.join(', ');
}

/**
 * The visible count, at most three characters so it fits a group of the minimum width: "42",
 * "249", "2k". The "+" before it is drawn only where there is room.
 */
export function groupCount(group: MarkGroup): string {
  const n = group.marks.length;
  return n < 1000 ? String(n) : `${Math.round(n / 1000)}k`;
}
