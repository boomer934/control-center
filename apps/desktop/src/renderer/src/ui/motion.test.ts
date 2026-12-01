import { describe, expect, it } from 'vitest';
import {
  DUR_1,
  DUR_2,
  DUR_3,
  EASE_OUT,
  indicator,
  popover,
  springSnappy,
  springSoft,
} from './motion';
import { place } from './Popover';

describe('motion presets', () => {
  // Read from design/tokens.json, the source of tokens.css (`build-tokens --check` keeps the
  // CSS in step): motion and CSS transitions share one set of durations and curves.
  it('read the duration and curve tokens, in seconds', () => {
    expect([DUR_1, DUR_2, DUR_3]).toEqual([0.15, 0.2, 0.3]);
    expect(EASE_OUT).toEqual([0.22, 1, 0.36, 1]);
  });

  it('keep the springs of FASE_5j', () => {
    expect(springSnappy).toEqual({ type: 'spring', stiffness: 420, damping: 34 });
    expect(springSoft).toEqual({ type: 'spring', stiffness: 380, damping: 30 });
  });

  it('only fade with reduced motion', () => {
    expect(popover(true).initial).toEqual({ opacity: 0 });
    expect(popover(false).initial).toEqual({ opacity: 0, scale: 0.96 });
    expect(indicator(true)).toEqual({ duration: 0 });
    expect(indicator(false)).toBe(springSnappy);
  });
});

describe('popover placement', () => {
  const viewport = { width: 1000, height: 600 };
  const anchor = (top: number, left = 100) => ({
    top,
    bottom: top + 24,
    left,
    right: left + 80,
    width: 80,
  });

  it('sits under the trigger, lined up with its start', () => {
    expect(place(anchor(100), { width: 200, height: 120 }, viewport, 4, 'start')).toEqual({
      top: 128,
      left: 100,
      side: 'below',
    });
  });

  it('flips above when it does not fit below and above has more room', () => {
    expect(place(anchor(500), { width: 200, height: 120 }, viewport, 4, 'start')).toEqual({
      top: 376,
      left: 100,
      side: 'above',
    });
  });

  it('stays below when neither side fits but below has more room', () => {
    expect(place(anchor(200), { width: 200, height: 500 }, viewport, 4, 'start').side).toBe(
      'below',
    );
  });

  it('lines up with the end and stays inside the window', () => {
    expect(place(anchor(100), { width: 200, height: 50 }, viewport, 4, 'end').left).toBe(4);
    expect(place(anchor(100, 900), { width: 200, height: 50 }, viewport, 4, 'start').left).toBe(
      796,
    );
  });
});
