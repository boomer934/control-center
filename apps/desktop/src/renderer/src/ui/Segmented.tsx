// A segmented control (5j.2): a pill with an indicator that slides to the chosen segment. It is a
// radio group, so the arrows move the choice and Tab enters and leaves it as one stop.
import { motion, useReducedMotion } from 'motion/react';
import { useId, useRef, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react';
import { moveIndex } from './listNav';
import { indicator } from './motion';

export interface SegmentedOption<T extends string> {
  value: T;
  label: ReactNode;
  /** Accessible name when the label is not plain text. */
  name?: string;
  title?: string;
  disabled?: boolean;
  /** Colour the chosen segment takes, as a CSS value such as `var(--ag-codex)`. */
  accent?: string;
}

interface SegmentedProps<T extends string> {
  value: T;
  options: readonly SegmentedOption<T>[];
  onChange(value: T): void;
  /** Accessible name of the group. */
  label: string;
  disabled?: boolean;
  /** Tooltip of the whole group, for example why it is disabled. */
  title?: string;
  className?: string;
  /** Static focus look on the chosen segment, for the components page only. */
  forceFocus?: boolean;
}

export function Segmented<T extends string>({
  value,
  options,
  onChange,
  label,
  disabled = false,
  title,
  className,
  forceFocus = false,
}: SegmentedProps<T>) {
  const id = useId();
  const reduce = useReducedMotion();
  const buttons = useRef<(HTMLButtonElement | null)[]>([]);
  const selected = options.findIndex((o) => o.value === value);
  const disabledItems = options.map((o) => disabled || Boolean(o.disabled));
  // The one tab stop: the chosen segment, or the first enabled one when nothing is chosen.
  const tabStop =
    selected >= 0 && !disabledItems[selected]
      ? selected
      : (moveIndex('Home', -1, disabledItems, { wrap: false }) ?? -1);

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, from: number) => {
    const next = moveIndex(event.key, from, disabledItems, { wrap: true });
    if (next === undefined) return;
    event.preventDefault();
    event.stopPropagation();
    buttons.current[next]?.focus();
    const option = options[next];
    if (option && option.value !== value) onChange(option.value);
  };

  return (
    <div
      role="radiogroup"
      aria-label={label}
      aria-disabled={disabled || undefined}
      title={title}
      className={['seg', className].filter(Boolean).join(' ')}
    >
      {options.map((option, i) => {
        const checked = i === selected;
        return (
          <button
            key={option.value}
            ref={(el) => {
              buttons.current[i] = el;
            }}
            type="button"
            role="radio"
            aria-checked={checked}
            aria-label={option.name}
            title={title ?? option.title}
            tabIndex={i === tabStop ? 0 : -1}
            disabled={disabledItems[i]}
            className={['seg-opt', checked && forceFocus && 'is-focus'].filter(Boolean).join(' ')}
            style={option.accent ? ({ '--seg-c': option.accent } as CSSProperties) : undefined}
            onClick={() => !checked && onChange(option.value)}
            onKeyDown={(event) => onKeyDown(event, i)}
          >
            {checked && (
              <motion.span
                layoutId={`${id}-ind`}
                className="seg-ind"
                transition={indicator(reduce)}
              />
            )}
            <span className="seg-label">{option.label}</span>
          </button>
        );
      })}
    </div>
  );
}
