'use client';

import type { ReactNode } from 'react';
import { cx } from './cx.ts';
import { Field } from './Field.tsx';

export interface AmountInputProps {
  /** Names the field with its unit, such as "Amount in USD". */
  label: ReactNode;
  /** The text as typed. The caller parses it into an exact bigint (parseUnits). */
  value: string;
  onValueChange: (text: string) => void;
  /** A unit before the number, such as "$". */
  prefix?: string | undefined;
  /** A unit after the number, such as a ticker. */
  suffix?: ReactNode;
  /** The secondary line, such as the quote-asset amount of a USD amount. */
  hint?: ReactNode;
  error?: ReactNode;
  placeholder?: string | undefined;
  name?: string | undefined;
  disabled?: boolean | undefined;
  className?: string | undefined;
}

/**
 * A large amount field, USD first (spec 5.9.1). It hands back the text untouched, with no float
 * step, so pasted or partial input such as ".5" or "1,000.50" reaches the parser as typed.
 */
export function AmountInput({
  label,
  value,
  onValueChange,
  prefix,
  suffix,
  hint,
  error,
  placeholder = '0',
  name,
  disabled,
  className,
}: AmountInputProps) {
  return (
    <Field label={label} hint={hint} error={error} className={className}>
      {(control) => (
        <div
          className={cx(
            'flex h-14 items-center gap-2 rounded-input border bg-surface-1 px-4',
            // One border colour per state: an error stays amber, hover gives way to focus, and a
            // disabled box has neither.
            error
              ? 'border-warn'
              : disabled
                ? 'border-line'
                : 'border-line hover:not-has-focus-visible:border-line-hover has-focus-visible:border-accent',
            // The input's own ring is off; the whole box carries it.
            'has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-accent',
          )}
        >
          {prefix && (
            <span aria-hidden="true" className="font-mono text-20 text-fg-2">
              {prefix}
            </span>
          )}
          <input
            {...control}
            type="text"
            inputMode="decimal"
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
            enterKeyHint="done"
            name={name}
            disabled={disabled}
            placeholder={placeholder}
            value={value}
            onChange={(event) => onValueChange(event.target.value)}
            className="h-full w-0 min-w-0 flex-1 bg-transparent font-mono text-20 text-fg-1 outline-none placeholder:text-fg-3 disabled:cursor-not-allowed disabled:text-fg-3"
          />
          {suffix && <span className="shrink-0 font-mono text-14 text-fg-2">{suffix}</span>}
        </div>
      )}
    </Field>
  );
}
