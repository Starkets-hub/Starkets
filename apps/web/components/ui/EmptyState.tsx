import type { ReactNode } from 'react';
import { cx } from './cx.ts';

export interface EmptyStateProps {
  title: string;
  /** What to do next (spec 5.9.5), such as "Be the first: buy with $10." */
  body?: ReactNode;
  action?: ReactNode;
  icon?: ReactNode;
  /** The heading level that fits the page outline. */
  headingLevel?: 2 | 3 | undefined;
  className?: string | undefined;
}

/** An empty list or view: one line on what happened, one on what to do next. */
export function EmptyState({
  title,
  body,
  action,
  icon,
  headingLevel = 3,
  className,
}: EmptyStateProps) {
  const Heading = headingLevel === 2 ? 'h2' : 'h3';
  return (
    <div className={cx('flex flex-col items-center gap-2 px-4 py-12 text-center', className)}>
      {icon && (
        <span aria-hidden="true" className="mb-2 text-fg-2">
          {icon}
        </span>
      )}
      <Heading className="text-16 font-semibold text-fg-1">{title}</Heading>
      {body && <p className="max-w-sm text-14 text-fg-2">{body}</p>}
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}
