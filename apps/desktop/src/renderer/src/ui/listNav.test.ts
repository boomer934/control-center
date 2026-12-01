import { describe, expect, it } from 'vitest';
import { isTypeAheadKey, moveIndex, typeAhead } from './listNav';

const none = [false, false, false, false];

describe('moveIndex (Select: no wrap)', () => {
  const opts = { wrap: false };

  it('moves down and up by one', () => {
    expect(moveIndex('ArrowDown', 1, none, opts)).toBe(2);
    expect(moveIndex('ArrowUp', 1, none, opts)).toBe(0);
  });

  it('stays on the edge instead of wrapping', () => {
    expect(moveIndex('ArrowDown', 3, none, opts)).toBe(3);
    expect(moveIndex('ArrowUp', 0, none, opts)).toBe(0);
  });

  it('jumps with Home and End', () => {
    expect(moveIndex('Home', 2, none, opts)).toBe(0);
    expect(moveIndex('End', 0, none, opts)).toBe(3);
  });

  it('skips disabled items, also for Home and End', () => {
    const disabled = [true, false, true, false];
    expect(moveIndex('ArrowDown', 1, disabled, opts)).toBe(3);
    expect(moveIndex('ArrowUp', 3, disabled, opts)).toBe(1);
    expect(moveIndex('Home', 3, disabled, opts)).toBe(1);
    expect(moveIndex('End', 1, [false, false, false, true], opts)).toBe(2);
  });

  it('stays when the only items beyond are disabled', () => {
    expect(moveIndex('ArrowDown', 1, [false, false, true, true], opts)).toBe(1);
  });

  it('lands on the first or last item when nothing is active', () => {
    expect(moveIndex('ArrowDown', -1, none, opts)).toBe(0);
    expect(moveIndex('ArrowUp', -1, none, opts)).toBe(3);
  });

  it('ignores other keys and lists with nothing enabled', () => {
    expect(moveIndex('a', 0, none, opts)).toBeUndefined();
    expect(moveIndex('Enter', 0, none, opts)).toBeUndefined();
    expect(moveIndex('ArrowDown', 0, [true, true], opts)).toBeUndefined();
    expect(moveIndex('ArrowDown', -1, [], opts)).toBeUndefined();
  });
});

describe('moveIndex (Segmented: wrap)', () => {
  const opts = { wrap: true };

  it('moves with left and right, and also with up and down', () => {
    expect(moveIndex('ArrowRight', 0, none, opts)).toBe(1);
    expect(moveIndex('ArrowLeft', 1, none, opts)).toBe(0);
    expect(moveIndex('ArrowDown', 1, none, opts)).toBe(2);
    expect(moveIndex('ArrowUp', 2, none, opts)).toBe(1);
  });

  it('wraps around both ends', () => {
    expect(moveIndex('ArrowRight', 3, none, opts)).toBe(0);
    expect(moveIndex('ArrowLeft', 0, none, opts)).toBe(3);
  });

  it('wraps past disabled items', () => {
    expect(moveIndex('ArrowRight', 2, [false, true, false, true], opts)).toBe(0);
  });

  it('stays on a lone enabled item', () => {
    expect(moveIndex('ArrowRight', 1, [true, false, true], opts)).toBe(1);
  });
});

describe('typeAhead', () => {
  const labels = ['Opus 5.5', 'Sonnet 5.5', 'Haiku 5.5', 'Sonnet 4'];

  it('finds the next item that starts with the letter, ignoring case', () => {
    expect(typeAhead('s', 0, labels, none)).toBe(1);
    expect(typeAhead('H', 0, labels, none)).toBe(2);
  });

  it('cycles through the matches when the same letter is typed again', () => {
    expect(typeAhead('s', 1, labels, none)).toBe(3);
    expect(typeAhead('ss', 3, labels, none)).toBe(1);
  });

  it('refines the current match while a word is typed', () => {
    expect(typeAhead('so', 1, labels, none)).toBe(1);
    expect(typeAhead('sonnet 4', 1, labels, none)).toBe(3);
  });

  it('skips disabled items and returns nothing without a match', () => {
    expect(typeAhead('s', 0, labels, [false, true, false, false])).toBe(3);
    expect(typeAhead('x', 0, labels, none)).toBeUndefined();
    expect(typeAhead('', 0, labels, none)).toBeUndefined();
  });

  it('feeds only printable keys without modifiers', () => {
    const key = (
      k: string,
      mod: Partial<Record<'ctrlKey' | 'metaKey' | 'altKey', boolean>> = {},
    ) => ({
      key: k,
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      ...mod,
    });
    expect(isTypeAheadKey(key('a'))).toBe(true);
    expect(isTypeAheadKey(key('5'))).toBe(true);
    expect(isTypeAheadKey(key(' '))).toBe(false);
    expect(isTypeAheadKey(key('ArrowDown'))).toBe(false);
    expect(isTypeAheadKey(key('a', { ctrlKey: true }))).toBe(false);
  });
});
