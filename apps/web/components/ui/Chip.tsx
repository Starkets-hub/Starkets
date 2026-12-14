import type { ButtonHTMLAttributes, ReactNode } from 'react';
import { cx } from './cx.ts';

/**
 * The look of a chip, shared by Chip and ChipGroup: the accent marks the selected one. Each
 * state is one branch, so a state never depends on which rule the stylesheet puts last; a
 * disabled chip has no hover and no press.
 */
export function chipClass(selected: boolean, disabled = false, mono = false): string {
  return cx(
    'inline-flex h-8 select-none items-center justify-center gap-1.5 whitespace-nowrap rounded-input border px-3 text-13 font-medium tabular-nums',
    mono && 'font-mono',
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

/** A label of figures alone, such as "1%", "$25" or "0.5": set in Geist Mono (spec 5.9.4). */
export function isFigures(label: ReactNode): boolean {
  return typeof label === 'number' || (typeof label === 'string' && /^[\d$%.,+\s-]+$/.test(label));
}

export interface ChipProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  selected?: boolean | undefined;
  /** Geist Mono; on by default for a label of figures alone. */
  mono?: boolean | undefined;
  children: ReactNode;
}

/** A toggle chip, such as a market filter; for one choice among several, use ChipGroup. */
export function Chip({
  selected = false,
  mono,
  className,
  type = 'button',
  children,
  ...rest
}: ChipProps) {
  return (
    <button
      type={type}
      aria-pressed={selected}
      className={cx(chipClass(selected, rest.disabled, mono ?? isFigures(children)), className)}
      {...rest}
    >
      {children}
    </button>
  );
}
