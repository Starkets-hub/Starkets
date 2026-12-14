import { cx } from './cx.ts';

export interface ProgressBarProps {
  /**
   * Progress from 0 to 1. A number is allowed here: it only sizes the fill and is never money.
   */
  value: number;
  /** The name of the bar, such as "Graduation". */
  label: string;
  /** The progress in words, such as "42% to graduation". */
  valueText?: string | undefined;
  /** The fill, neutral by default; the graduation bar passes its own. */
  fillClassName?: string | undefined;
  className?: string | undefined;
}

/** A thin bar whose fill slides in by transform. */
export function ProgressBar({
  value,
  label,
  valueText,
  fillClassName = 'bg-fg-2',
  className,
}: ProgressBarProps) {
  const progress = Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
  const percent = Math.round(progress * 100);
  // The fill's offset, to a tenth of a percent.
  const offset = Math.round((progress - 1) * 1000) / 10;
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={percent}
      aria-valuetext={valueText}
      className={cx('h-1.5 w-full overflow-hidden rounded-full bg-surface-3', className)}
    >
      <div
        className={cx(
          'h-full w-full rounded-full transition-transform duration-slow ease-standard',
          fillClassName,
        )}
        style={{ transform: `translateX(${offset}%)` }}
      />
    </div>
  );
}
