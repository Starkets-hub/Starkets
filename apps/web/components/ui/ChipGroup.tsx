'use client';

import { type ReactNode, useId } from 'react';
import { chipClass, isFigures } from './Chip.tsx';
import { cx } from './cx.ts';

export interface ChipOption<T extends string> {
  value: T;
  label: ReactNode;
  disabled?: boolean | undefined;
  /** Geist Mono; on by default for a label of figures alone. */
  mono?: boolean | undefined;
}

export interface ChipGroupProps<T extends string> {
  /** The name of the group, read by screen readers, such as "Tax". */
  label: string;
  options: readonly ChipOption<T>[];
  value: T;
  onChange: (value: T) => void;
  className?: string | undefined;
}

/**
 * One choice among chips, such as the tax presets or the dev-buy amounts. Native radios under
 * the chips give one tab stop and arrow keys that move the selection, in every browser.
 */
export function ChipGroup<T extends string>({
  label,
  options,
  value,
  onChange,
  className,
}: ChipGroupProps<T>) {
  const name = useId();
  return (
    <fieldset className={cx('min-w-0', className)}>
      <legend className="sr-only">{label}</legend>
      <div className="flex flex-wrap gap-2">
        {options.map((option) => {
          const checked = option.value === value;
          return (
            <label
              key={option.value}
              className={cx(
                chipClass(checked, option.disabled, option.mono ?? isFigures(option.label)),
                // The radio itself is hidden, so its focus ring is drawn on the chip.
                'has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-accent',
                !option.disabled && 'cursor-pointer',
              )}
            >
              <input
                type="radio"
                className="sr-only"
                name={name}
                value={option.value}
                checked={checked}
                disabled={option.disabled}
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
