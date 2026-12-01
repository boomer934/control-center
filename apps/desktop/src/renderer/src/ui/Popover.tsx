// A floating surface anchored under its trigger (5j.2). It flips above when there is no room
// below, closes on a click outside or on Esc, and gives the focus back to the trigger on Esc.
// No dependency: positions are measured with getBoundingClientRect and applied as `fixed`.
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import { popover } from './motion';

export type PopoverCloseReason = 'escape' | 'outside';

interface PopoverProps {
  open: boolean;
  onClose(reason: PopoverCloseReason): void;
  /** The trigger: the popover sits under it and the focus returns to it on Esc. */
  anchor: RefObject<HTMLElement | null>;
  children: ReactNode;
  /** Edge of the trigger the popover lines up with. */
  align?: 'start' | 'end';
  /** At least as wide as the trigger (selects). */
  matchWidth?: boolean;
  /** Drawn in place, open and still: the components page only. */
  inline?: boolean;
  className?: string;
  style?: CSSProperties;
  /** Accessible name of the surface when it is not a listbox itself (a menu of radios…). */
  label?: string;
}

interface Placement {
  top: number;
  left: number;
  minWidth?: number;
  side: 'below' | 'above';
}

/** Reads a spacing token in px, so the gap to the trigger stays a design-system value. */
function tokenPx(name: string): number {
  const value = parseFloat(getComputedStyle(document.documentElement).getPropertyValue(name));
  return Number.isFinite(value) ? value : 0;
}

/** Where the surface goes: under the trigger, or above it when it does not fit and above does. */
export function place(
  anchor: { top: number; bottom: number; left: number; right: number; width: number },
  surface: { width: number; height: number },
  viewport: { width: number; height: number },
  gap: number,
  align: 'start' | 'end',
): { top: number; left: number; side: 'below' | 'above' } {
  const below = viewport.height - anchor.bottom - gap;
  const above = anchor.top - gap;
  const side = surface.height > below && above > below ? 'above' : 'below';
  const top = side === 'below' ? anchor.bottom + gap : anchor.top - gap - surface.height;
  const wanted = align === 'start' ? anchor.left : anchor.right - surface.width;
  const left = Math.min(Math.max(wanted, gap), Math.max(gap, viewport.width - surface.width - gap));
  return { top: Math.max(gap, top), left, side };
}

/**
 * Origin of the box a `fixed` element is placed in. It is the viewport, unless an ancestor has a
 * transform (the dialogs do): then it is that ancestor's padding box.
 */
function fixedOrigin(el: HTMLElement): { x: number; y: number } {
  for (let node = el.parentElement; node && node !== document.body; node = node.parentElement) {
    const css = getComputedStyle(node);
    if (css.transform !== 'none' || css.filter !== 'none' || css.perspective !== 'none') {
      const r = node.getBoundingClientRect();
      return { x: r.left + node.clientLeft, y: r.top + node.clientTop };
    }
  }
  return { x: 0, y: 0 };
}

export function Popover({
  open,
  onClose,
  anchor,
  children,
  align = 'start',
  matchWidth = false,
  inline = false,
  className,
  style,
  label,
}: PopoverProps) {
  const surface = useRef<HTMLDivElement>(null);
  const reduce = useReducedMotion();
  const [placement, setPlacement] = useState<Placement>();
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const measure = useCallback(() => {
    const a = anchor.current?.getBoundingClientRect();
    const s = surface.current;
    if (!a || !s) return;
    const gap = tokenPx('--sp-2');
    const minWidth = matchWidth ? a.width : undefined;
    const width = Math.max(s.offsetWidth, minWidth ?? 0);
    const spot = place(
      a,
      { width, height: s.offsetHeight },
      { width: window.innerWidth, height: window.innerHeight },
      gap,
      align,
    );
    const origin = fixedOrigin(s);
    setPlacement({ ...spot, top: spot.top - origin.y, left: spot.left - origin.x, minWidth });
  }, [anchor, align, matchWidth]);

  useLayoutEffect(() => {
    if (!open || inline) {
      setPlacement(undefined);
      return;
    }
    measure();
    window.addEventListener('resize', measure);
    // Scrolling any ancestor moves the trigger: follow it rather than float away from it.
    window.addEventListener('scroll', measure, true);
    return () => {
      window.removeEventListener('resize', measure);
      window.removeEventListener('scroll', measure, true);
    };
  }, [open, inline, measure]);

  useEffect(() => {
    if (!open || inline) return;
    const outside = (event: PointerEvent) => {
      const target = event.target as Node;
      if (surface.current?.contains(target) || anchor.current?.contains(target)) return;
      onCloseRef.current('outside');
    };
    document.addEventListener('pointerdown', outside, true);
    return () => document.removeEventListener('pointerdown', outside, true);
  }, [open, inline, anchor]);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || event.key !== 'Escape') return;
    event.preventDefault();
    // An Esc that closes the popover must not also close the dialog or dock around it.
    event.stopPropagation();
    onCloseRef.current('escape');
    anchor.current?.focus();
  };

  const motionProps = popover(reduce);
  const positioned: CSSProperties = inline
    ? {}
    : {
        position: 'fixed',
        top: placement?.top ?? 0,
        left: placement?.left ?? 0,
        minWidth: placement?.minWidth,
        // No visibility:hidden before the first measure: it would refuse the focus a select
        // gives its list. The measure runs in a layout effect, before the first paint, and the
        // entrance starts from opacity 0 anyway.
        transformOrigin: placement?.side === 'above' ? 'bottom left' : 'top left',
      };

  const body = (
    <AnimatePresence>
      {open && (
        <motion.div
          ref={surface}
          role={label ? 'group' : undefined}
          aria-label={label}
          className={['pop', inline && 'pop-inline', className].filter(Boolean).join(' ')}
          data-side={placement?.side ?? 'below'}
          style={{ ...positioned, ...style }}
          onKeyDown={onKeyDown}
          initial={inline ? false : motionProps.initial}
          animate={motionProps.animate}
          exit={motionProps.exit}
        >
          {children}
        </motion.div>
      )}
    </AnimatePresence>
  );

  if (inline) return body;
  // Inside a dialog the surface stays in the dialog, so its focus trap and inert frame keep
  // working; anywhere else it goes to the body, above every panel.
  const host = anchor.current?.closest<HTMLElement>('.modal, [role="dialog"]') ?? document.body;
  return createPortal(body, host);
}
