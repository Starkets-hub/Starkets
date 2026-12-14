'use client';

import { type KeyboardEvent, type ReactNode, useId, useRef, useState } from 'react';
import { cx } from './cx.ts';

export interface TabItem<T extends string> {
  value: T;
  label: ReactNode;
  panel: ReactNode;
}

export interface TabsProps<T extends string> {
  /** The name of the tab list, read by screen readers, such as "Token activity". */
  label: string;
  items: readonly TabItem<T>[];
  /** The selected tab when controlled. */
  value?: T | undefined;
  defaultValue?: T | undefined;
  onChange?: ((value: T) => void) | undefined;
  className?: string | undefined;
}

/**
 * Tabs such as Trades, Holders, and Earnings & burns. Arrow keys move and select, Home and End
 * jump to the ends; only the active panel renders. The accent underline of the active tab grows
 * with a transform.
 */
export function Tabs<T extends string>({
  label,
  items,
  value,
  defaultValue,
  onChange,
  className,
}: TabsProps<T>) {
  const id = useId();
  const [own, setOwn] = useState<T | undefined>(defaultValue ?? items[0]?.value);
  const current = value ?? own;
  const tabs = useRef<(HTMLButtonElement | null)[]>([]);
  const index = Math.max(
    0,
    items.findIndex((item) => item.value === current),
  );
  const active = items[index];
  // The tab that has focus, while focus is in the list. Arrows move from it and the one tab stop
  // follows it, so a controlled Tabs whose owner does not change the value (manual activation)
  // never falls out of step with the focus.
  const [focused, setFocused] = useState<number | null>(null);
  const from = focused ?? index;

  const select = (next: number) => {
    const item = items[next];
    if (item === undefined) return;
    setOwn(item.value);
    if (item.value !== current) onChange?.(item.value);
    tabs.current[next]?.focus();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    const last = items.length - 1;
    const next =
      event.key === 'ArrowRight'
        ? from === last
          ? 0
          : from + 1
        : event.key === 'ArrowLeft'
          ? from === 0
            ? last
            : from - 1
          : event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? last
              : null;
    if (next === null) return;
    event.preventDefault();
    select(next);
  };

  return (
    <div className={className}>
      <div role="tablist" aria-label={label} className="flex gap-1 border-b border-line">
        {items.map((item, i) => {
          const selected = i === index;
          return (
            <button
              key={item.value}
              ref={(el) => {
                tabs.current[i] = el;
              }}
              type="button"
              role="tab"
              id={`${id}-tab-${i}`}
              aria-selected={selected}
              // Only the active panel exists, so only its tab points at it.
              aria-controls={selected ? `${id}-panel` : undefined}
              tabIndex={i === from ? 0 : -1}
              onClick={() => select(i)}
              onKeyDown={onKeyDown}
              onFocus={() => setFocused(i)}
              onBlur={(event) => {
                if (!event.currentTarget.parentElement?.contains(event.relatedTarget)) {
                  setFocused(null);
                }
              }}
              className={cx(
                'relative h-10 px-3 text-14 font-medium',
                selected ? 'text-fg-1' : 'text-fg-2 hover:text-fg-1',
              )}
            >
              {item.label}
              <span
                aria-hidden="true"
                data-indicator=""
                className={cx(
                  'absolute inset-x-3 -bottom-px h-0.5 rounded-full bg-accent transition-transform duration-base ease-standard',
                  selected ? 'scale-x-100' : 'scale-x-0',
                )}
              />
            </button>
          );
        })}
      </div>
      {active && (
        <div
          role="tabpanel"
          id={`${id}-panel`}
          aria-labelledby={`${id}-tab-${index}`}
          className="pt-4"
        >
          {active.panel}
        </div>
      )}
    </div>
  );
}
