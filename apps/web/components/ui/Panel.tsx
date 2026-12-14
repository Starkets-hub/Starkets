import type { HTMLAttributes, ReactNode } from 'react';
import { cx } from './cx.ts';

export interface PanelProps extends HTMLAttributes<HTMLElement> {
  as?: 'section' | 'div' | 'aside' | 'form' | undefined;
  /** Classes of the inner surface, such as its padding. */
  innerClassName?: string | undefined;
  children: ReactNode;
}

/**
 * The nested frame of spec 5.9.4 for the launch steps, the live preview and the trade panel: a
 * faint shell with a hairline, a 4px inset, and an inner surface with a 1px top highlight. The
 * inner corners are the panel radius less the inset, so the two curves stay concentric. List
 * rows and table cells stay flat and do not use it.
 */
export function Panel({
  as: Tag = 'section',
  className,
  innerClassName = 'p-4 md:p-6',
  children,
  ...rest
}: PanelProps) {
  return (
    <Tag className={cx('rounded-panel border border-line bg-surface-1 p-1', className)} {...rest}>
      <div
        className={cx(
          'rounded-[calc(var(--radius-panel)-4px)] bg-surface-2 shadow-[inset_0_1px_0_var(--color-line-hover)]',
          innerClassName,
        )}
      >
        {children}
      </div>
    </Tag>
  );
}
