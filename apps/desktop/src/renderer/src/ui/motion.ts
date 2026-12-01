// Motion presets of the design system (5j.2). Every animation of the renderer takes its curve,
// duration or spring from here or from the CSS tokens, never from literals in a component.
// Durations and curves are read from design/tokens.json, the source of tokens.css, so the two
// cannot drift; springs live only here because they are not CSS values.
import type { Transition } from 'motion/react';
import tokens from '../../../../../../design/tokens.json';

type CubicBezier = [number, number, number, number];

const ms = (value: string): number => {
  const match = /^(\d+(?:\.\d+)?)ms$/.exec(value);
  if (!match) throw new Error(`Not a duration in ms: ${value}`);
  return Number(match[1]) / 1000;
};

const bezier = (value: number[]): CubicBezier => {
  if (value.length !== 4) throw new Error('A cubic bezier has four numbers');
  return value as CubicBezier;
};

/** `--ease-out`, `--ease-in`, `--ease-io`. */
export const EASE_OUT = bezier(tokens.motion.easing.out.$value);
export const EASE_IN = bezier(tokens.motion.easing.in.$value);
export const EASE_IO = bezier(tokens.motion.easing.io.$value);

/** `--dur-1..3` in seconds, the unit of `motion`: hover and colour, state changes, overlays. */
export const DUR_1 = ms(tokens.motion.duration['1'].$value);
export const DUR_2 = ms(tokens.motion.duration['2'].$value);
export const DUR_3 = ms(tokens.motion.duration['3'].$value);

/** Indicators, switches and the pressed state: quick, no visible overshoot. */
export const springSnappy = {
  type: 'spring',
  stiffness: 420,
  damping: 34,
} as const satisfies Transition;
/** Entrances of cards, dialogs, toasts and messages: a little softer. */
export const springSoft = {
  type: 'spring',
  stiffness: 380,
  damping: 30,
} as const satisfies Transition;

/** Popovers, selects and menus: in from the trigger in 160 ms, out in 120 ms (FASE_5j.md). */
export const POP_IN = 0.16;
export const POP_OUT = 0.12;

/**
 * Enter and exit of a floating surface. With reduced motion only the opacity changes, so nothing
 * moves on screen.
 */
export function popover(reduce: boolean | null) {
  const hidden = reduce ? { opacity: 0 } : { opacity: 0, scale: 0.96 };
  return {
    initial: hidden,
    animate: { opacity: 1, scale: 1, transition: { duration: POP_IN, ease: EASE_OUT } },
    exit: { ...hidden, transition: { duration: POP_OUT, ease: EASE_IN } },
  };
}

/** A sliding indicator (Segmented, Select highlight): springs, or an instant jump when reduced. */
export function indicator(reduce: boolean | null): Transition {
  return reduce ? { duration: 0 } : springSnappy;
}
