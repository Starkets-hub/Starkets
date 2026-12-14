'use client';

import { type ReactNode, useId } from 'react';
import { cx } from './cx.ts';

export interface SegmentedOption<T extends string> {
  value: T;
  label: ReactNode;
  /** Buy is up and sell is down; any other choice stays neutral. */
  tone?: 'up' | 'down' | undefined;
}

export interface SegmentedProps<T extends string> {
  /** The name of the control, read by screen readers, such as "Side". */
  label: string;
  options: readonly SegmentedOption<T>[];
  value: T;
  onChange: (value: T) => void;
  className?: string | undefined;
}

const TONE = { up: 'text-up', down: 'text-down' } as const;

/**
 * Two to four equal segments, such as Buy / Sell, with one thumb that slides under the selected
 * one. Native radios underneath: one tab stop, arrow keys switch.
 */
export function Segmented<T extends string>({
  label,
  options,
  value,
  onChange,
  className,
}: SegmentedProps<T>) {
  const name = useId();
  const selected = Math.max(
    0,
    options.findIndex((o) => o.value === value),
  );
  return (
    <fieldset className={cx('min-w-0', className)}>
      <legend className="sr-only">{label}</legend>
      <div className="relative grid h-10 auto-cols-fr grid-flow-col rounded-full border border-line bg-surface-1 p-1">
        <span
          aria-hidden="true"
          data-thumb=""
          className="absolute inset-y-1 left-1 rounded-full border border-line bg-surface-3 transition-transform duration-base ease-standard"
          // Equal segments: the thumb is one segment wide and moves by whole widths. These
          // numbers are layout only.
          style={{
            width: `calc((100% - 0.5rem) / ${options.length})`,
            transform: `translateX(${selected * 100}%)`,
          }}
        />
        {options.map((option, index) => {
          const checked = index === selected;
          return (
            <label
              key={option.value}
              className={cx(
                'relative flex cursor-pointer select-none items-center justify-center rounded-full px-4 text-14 font-medium',
                'has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-accent',
                checked
                  ? option.tone
                    ? TONE[option.tone]
                    : 'text-fg-1'
                  : 'text-fg-2 hover:text-fg-1',
              )}
            >
              <input
                type="radio"
                className="sr-only"
                name={name}
                value={option.value}
                checked={checked}
                onChange={() => onChange(option.value)}
              />
              {option.label}
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}
