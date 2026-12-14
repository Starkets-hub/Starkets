import type { ButtonHTMLAttributes, ReactNode } from 'react';
import { cx } from './cx.ts';

/**
 * The look of a chip, shared by Chip and ChipGroup: the accent marks the selected one. Each
 * state is one branch, so a state never depends on which rule the stylesheet puts last; a
 * disabled chip has no hover and no press.
 */
export function chipClass(selected: boolean, disabled = false): string {
  return cx(
    'inline-flex h-8 select-none items-center justify-center gap-1.5 whitespace-nowrap rounded-input border px-3 text-13 font-medium tabular-nums',
    disabled
      ? 'cursor-not-allowed border-line bg-surface-2 text-fg-3'
      : cx(
          'transition-transform duration-hover ease-standard active:scale-98',
          selected
            ? 'border-accent bg-surface-3 text-accent'
            : 'border-line bg-surface-2 text-fg-2 hover:border-line-hover hover:text-fg-1',
        ),
  );
}

export interface ChipProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  selected?: boolean | undefined;
  children: ReactNode;
}

/** A toggle chip, such as a market filter; for one choice among several, use ChipGroup. */
export function Chip({ selected = false, className, type = 'button', ...rest }: ChipProps) {
  return (
    <button
      type={type}
      aria-pressed={selected}
      className={cx(chipClass(selected, rest.disabled), className)}
      {...rest}
    />
  );
}
