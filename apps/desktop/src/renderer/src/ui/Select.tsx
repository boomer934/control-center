// A listbox select in the style of the app (5j.2), in place of the native <select>: a pill
// trigger with a chevron, a popover with checked items and an optional second line, and the
// keyboard of a native select (arrows, Home/End, type-ahead, Enter/Space, Esc).
import { motion, useReducedMotion } from 'motion/react';
import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Icon } from './icons';
import { isTypeAheadKey, moveIndex, typeAhead } from './listNav';
import { indicator } from './motion';
import { Popover } from './Popover';

export interface SelectOption<T extends string> {
  value: T;
  label: string;
  /** One line under the label. */
  description?: string;
  icon?: ReactNode;
  disabled?: boolean;
}

interface SelectProps<T extends string> {
  value: T;
  options: readonly SelectOption<T>[];
  onChange(value: T): void;
  /** Accessible name and tooltip of the trigger, for example "Model". */
  label: string;
  disabled?: boolean;
  /** Tooltip when it differs from the label, for example why the select is disabled. */
  title?: string;
  className?: string;
  /** Open and still, drawn in place: the components page only. */
  staticOpen?: boolean;
  /** Static focus look, for the components page only. */
  forceFocus?: boolean;
}

/** Time after the last letter before the type-ahead starts a new word. */
const TYPE_AHEAD_MS = 500;

export function Select<T extends string>({
  value,
  options,
  onChange,
  label,
  disabled = false,
  title,
  className,
  staticOpen = false,
  forceFocus = false,
}: SelectProps<T>) {
  const id = useId();
  const reduce = useReducedMotion();
  const trigger = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [openState, setOpen] = useState(false);
  const open = staticOpen || openState;
  const selected = options.findIndex((o) => o.value === value);
  const [active, setActive] = useState(selected);
  const query = useRef({ text: '', at: 0 });
  const current = options[selected];
  const disabledItems = options.map((o) => Boolean(o.disabled));

  const show = (at = selected) => {
    if (disabled) return;
    setActive(at >= 0 ? at : (moveIndex('Home', -1, disabledItems, { wrap: false }) ?? -1));
    setOpen(true);
  };
  const close = (refocus: boolean) => {
    setOpen(false);
    if (refocus) trigger.current?.focus();
  };
  const commit = (index: number) => {
    const option = options[index];
    if (!option || option.disabled) return;
    if (option.value !== value) onChange(option.value);
    close(true);
  };

  // The listbox takes the focus while open, so the keys below reach it; the active option is
  // announced through aria-activedescendant.
  useEffect(() => {
    if (openState) list.current?.focus({ preventScroll: true });
  }, [openState]);

  useEffect(() => {
    if (!open || active < 0) return;
    document.getElementById(`${id}-o-${active}`)?.scrollIntoView({ block: 'nearest' });
  }, [open, active, id]);

  const onTriggerKey = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      show();
    }
  };

  const onListKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (staticOpen) return;
    // Keys the list handles stay here: the dock, the dialog or a global shortcut must not see them.
    const handled = () => {
      event.preventDefault();
      event.stopPropagation();
    };
    const moved = moveIndex(event.key, active, disabledItems, { wrap: false });
    if (moved !== undefined) {
      handled();
      setActive(moved);
      return;
    }
    if (event.key === 'Enter' || event.key === ' ') {
      handled();
      commit(active);
      return;
    }
    if (event.key === 'Tab') {
      close(false);
      return;
    }
    if (isTypeAheadKey(event)) {
      const now = event.timeStamp;
      const text =
        now - query.current.at > TYPE_AHEAD_MS ? event.key : query.current.text + event.key;
      query.current = { text, at: now };
      const found = typeAhead(
        text,
        active,
        options.map((o) => o.label),
        disabledItems,
      );
      if (found !== undefined) setActive(found);
      handled();
    }
  };

  return (
    <span className={['sel', staticOpen && 'is-static', className].filter(Boolean).join(' ')}>
      <button
        ref={trigger}
        type="button"
        className={['sel-trigger', forceFocus && 'is-focus'].filter(Boolean).join(' ')}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? `${id}-list` : undefined}
        aria-label={`${label}: ${current?.label ?? 'none'}`}
        title={title ?? label}
        disabled={disabled}
        data-open={open || undefined}
        onClick={() => (openState ? close(false) : show())}
        onKeyDown={onTriggerKey}
      >
        {current?.icon && <span className="sel-ic">{current.icon}</span>}
        <span className="sel-value">{current?.label ?? label}</span>
        <Icon name="chev" className="sel-chev" />
      </button>
      <Popover
        open={open}
        inline={staticOpen}
        onClose={() => setOpen(false)}
        anchor={trigger}
        matchWidth
        className="sel-pop"
      >
        <div
          ref={list}
          id={`${id}-list`}
          role="listbox"
          aria-label={label}
          tabIndex={-1}
          aria-activedescendant={active >= 0 ? `${id}-o-${active}` : undefined}
          className="sel-list"
          onKeyDown={onListKey}
        >
          {options.map((option, i) => {
            const isSelected = option.value === value;
            return (
              <div
                key={option.value}
                id={`${id}-o-${i}`}
                role="option"
                aria-selected={isSelected}
                aria-disabled={option.disabled || undefined}
                className={['sel-opt', option.description && 'has-desc'].filter(Boolean).join(' ')}
                data-active={i === active || undefined}
                onPointerMove={() => !option.disabled && i !== active && setActive(i)}
                onClick={() => commit(i)}
              >
                {i === active && (
                  <motion.span
                    layoutId={`${id}-hl`}
                    className="sel-hl"
                    transition={indicator(reduce)}
                  />
                )}
                {option.icon && <span className="sel-ic">{option.icon}</span>}
                <span className="sel-text">
                  <span className="sel-label">{option.label}</span>
                  {option.description && <span className="sel-desc">{option.description}</span>}
                </span>
                <Icon name="check" className={isSelected ? 'sel-tick' : 'sel-tick is-off'} />
              </div>
            );
          })}
        </div>
      </Popover>
    </span>
  );
}
