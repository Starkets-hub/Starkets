import type { HTMLAttributes, ReactNode } from 'react';
import { cx } from './cx.ts';

/**
 * Neutral for type labels (Native, Stable, Just launched), amber for a caution (Warming up).
 * Green and red belong to up and down, and gold to stock badges, so no badge offers them.
 */
export type BadgeTone = 'neutral' | 'warn';

export interface BadgeProps extends HTMLAttributes<HTMLSpanElement> {
  tone?: BadgeTone | undefined;
  children: ReactNode;
}

const TONE: Record<BadgeTone, string> = {
  neutral: 'border-line bg-surface-3 text-fg-2',
  warn: 'border-warn/30 bg-warn/10 text-warn',
};

/** A small pill label. */
export function Badge({ tone = 'neutral', className, ...rest }: BadgeProps) {
  return (
    <span
      className={cx(
        'inline-flex h-5 items-center gap-1 whitespace-nowrap rounded-full border px-2 text-12 font-medium',
        TONE[tone],
        className,
      )}
      {...rest}
    />
  );
}
