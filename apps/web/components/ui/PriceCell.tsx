'use client';

import { useState } from 'react';
import { ariaUsd, compareDecimal, formatUsd } from '../../lib/format.ts';
import { useReducedMotion } from '../../lib/use-reduced-motion.ts';
import { cx } from './cx.ts';
import { NumberText } from './NumberText.tsx';

export interface PriceCellProps {
  /** An exact decimal string, such as a USD price from the API. */
  value: string;
  /** The display; formatUsd by default. */
  format?: ((value: string) => string) | undefined;
  /** The full value for screen readers; ariaUsd by default. */
  spoken?: ((value: string) => string) | undefined;
  className?: string | undefined;
}

type Flash = { direction: 'up' | 'down'; run: number };

/**
 * A live number. When its value changes, the cell's background flashes the up or down colour at
 * 12% for 600ms: an overlay fades out by opacity. No bouncing digits, and with reduced motion it
 * stays still. Screen readers get the full decimal, never the abbreviation.
 */
export function PriceCell({
  value,
  format = formatUsd,
  spoken = ariaUsd,
  className,
}: PriceCellProps) {
  const reduced = useReducedMotion();
  const [previous, setPrevious] = useState(value);
  const [flash, setFlash] = useState<Flash | null>(null);

  if (value !== previous) {
    setPrevious(value);
    const order = compareDecimal(value, previous);
    if (!reduced && order !== 0) {
      // A new run restarts the fade even when the direction repeats.
      setFlash({ direction: order > 0 ? 'up' : 'down', run: (flash?.run ?? 0) + 1 });
    }
  }

  return (
    <span className={cx('relative inline-flex font-mono tabular-nums', className)}>
      {flash && (
        <span
          key={flash.run}
          aria-hidden="true"
          data-flash={flash.direction}
          onAnimationEnd={() => setFlash(null)}
          className={cx(
            'pointer-events-none absolute -inset-x-1 inset-y-0 animate-flash',
            flash.direction === 'up' ? 'bg-up/12' : 'bg-down/12',
          )}
        />
      )}
      <span className="sr-only">{spoken(value)}</span>
      <span aria-hidden="true" className="relative">
        <NumberText text={format(value)} />
      </span>
    </span>
  );
}
