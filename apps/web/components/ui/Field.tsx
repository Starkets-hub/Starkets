'use client';

import { Warning } from '@phosphor-icons/react/dist/ssr/Warning';
import { type ReactNode, useId } from 'react';
import { cx } from './cx.ts';

/** What a field hands its control: the label target and the line that describes it. */
export interface FieldControlProps {
  id: string;
  'aria-describedby'?: string | undefined;
  'aria-invalid'?: true | undefined;
}

export interface FieldProps {
  label: ReactNode;
  /** One line that explains the row (spec 5.9.1). */
  hint?: ReactNode;
  /** Names the cause and the fix in one sentence; it takes the hint's place. */
  error?: ReactNode;
  /** Beside the label, such as a character counter. */
  aside?: ReactNode;
  children: (control: FieldControlProps) => ReactNode;
  className?: string | undefined;
}

/**
 * The look of a text control inside a Field. Hover, focus and invalid each set the border alone:
 * invalid stays amber, hover gives way to focus, and a disabled control has no hover.
 */
export const controlClass = cx(
  'h-10 w-full rounded-input border border-line bg-surface-1 px-3 text-14 text-fg-1 placeholder:text-fg-3',
  'enabled:hover:not-focus-visible:not-aria-invalid:border-line-hover focus-visible:not-aria-invalid:border-accent aria-invalid:border-warn',
  'disabled:cursor-not-allowed disabled:text-fg-3',
);

/**
 * One form row: a label, the control, and one line under it, the hint or the error. Errors are
 * amber, as red means only down.
 */
export function Field({ label, hint, error, aside, children, className }: FieldProps) {
  const id = useId();
  const messageId = `${id}-message`;
  // An error of false or '' (as in error={touched && message}) is no error: the hint stays.
  const hasError = Boolean(error);
  const message = hasError ? error : hint;
  const hasMessage = Boolean(message);
  return (
    <div className={cx('flex flex-col gap-2', className)}>
      <div className="flex items-baseline justify-between gap-4">
        <label htmlFor={id} className="text-13 font-medium text-fg-1">
          {label}
        </label>
        {aside && <span className="font-mono text-12 text-fg-2">{aside}</span>}
      </div>
      {children({
        id,
        ...(hasMessage ? { 'aria-describedby': messageId } : {}),
        ...(hasError ? { 'aria-invalid': true as const } : {}),
      })}
      {hasMessage && (
        <p
          id={messageId}
          className={cx('flex items-start gap-1.5 text-13', hasError ? 'text-warn' : 'text-fg-2')}
        >
          {hasError && (
            <Warning size={16} weight="light" aria-hidden="true" className="mt-0.5 shrink-0" />
          )}
          <span>{message}</span>
        </p>
      )}
    </div>
  );
}
