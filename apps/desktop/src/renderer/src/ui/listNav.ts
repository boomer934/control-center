// Keyboard logic shared by Select (listbox) and Segmented (radio group). Pure functions, so the
// behaviour is tested without a DOM: the components only map key events to these results.

/** Index reached by a navigation key, skipping disabled items; `undefined` for any other key. */
export function moveIndex(
  key: string,
  from: number,
  disabled: readonly boolean[],
  { wrap }: { wrap: boolean },
): number | undefined {
  const count = disabled.length;
  if (count === 0 || disabled.every(Boolean)) return undefined;
  const firstFrom = (start: number, step: 1 | -1): number | undefined => {
    for (let i = start; i >= 0 && i < count; i += step) if (!disabled[i]) return i;
    return undefined;
  };
  switch (key) {
    case 'Home':
      return firstFrom(0, 1);
    case 'End':
      return firstFrom(count - 1, -1);
    case 'ArrowDown':
    case 'ArrowRight':
    case 'ArrowUp':
    case 'ArrowLeft': {
      const step = key === 'ArrowDown' || key === 'ArrowRight' ? 1 : -1;
      // Nothing active yet: the first key lands on the first (or last) enabled item.
      if (from < 0 || from >= count) return step === 1 ? firstFrom(0, 1) : firstFrom(count - 1, -1);
      for (let n = 1; n < count; n++) {
        const raw = from + step * n;
        if (!wrap && (raw < 0 || raw >= count)) break;
        const i = (raw + count) % count;
        if (!disabled[i]) return i;
      }
      // At the edge without wrapping, or no other enabled item: stay.
      return disabled[from] ? firstFrom(0, 1) : from;
    }
    default:
      return undefined;
  }
}

/** Is this key a printable character that should feed the type-ahead search? */
export function isTypeAheadKey(event: {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
}): boolean {
  return (
    event.key.length === 1 && event.key !== ' ' && !event.ctrlKey && !event.metaKey && !event.altKey
  );
}

/**
 * Type-ahead: the first enabled item, after the current one, whose label starts with the typed
 * text. Typing the same letter again cycles through the items that start with it.
 */
export function typeAhead(
  query: string,
  from: number,
  labels: readonly string[],
  disabled: readonly boolean[],
): number | undefined {
  const q = query.toLowerCase();
  if (!q) return undefined;
  const count = labels.length;
  const repeated = q.length > 1 && [...q].every((c) => c === q[0]);
  const needle = repeated ? q[0]! : q;
  // A longer query keeps refining the current match; a single or repeated letter moves on.
  const start = needle.length > 1 ? Math.max(from, 0) : from + 1;
  for (let n = 0; n < count; n++) {
    const i = (((start + n) % count) + count) % count;
    if (!disabled[i] && labels[i]!.toLowerCase().startsWith(needle)) return i;
  }
  return undefined;
}
