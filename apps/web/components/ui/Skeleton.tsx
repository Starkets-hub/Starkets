import { cx } from './cx.ts';

/**
 * A still placeholder for content that is loading; size it with classes. It does not shimmer:
 * the page stays calm, and the container that loads sets aria-busy.
 */
export function Skeleton({ className }: { className?: string | undefined }) {
  return (
    <span
      aria-hidden="true"
      className={cx('block h-4 w-full rounded-input bg-surface-3', className)}
    />
  );
}
