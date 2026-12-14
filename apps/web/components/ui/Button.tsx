import type { ButtonHTMLAttributes, MouseEvent, ReactNode } from 'react';
import { cx } from './cx.ts';

export type ButtonVariant = 'primary' | 'secondary' | 'ghost';
export type ButtonSize = 'sm' | 'md' | 'lg';

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  /** primary carries the brand gradient and marks the one main action of a view. */
  variant?: ButtonVariant | undefined;
  size?: ButtonSize | undefined;
  /** Fills the width of its container, as the launch and trade buttons do. */
  block?: boolean | undefined;
  /**
   * The action is in flight: the button shows busyLabel, refuses clicks and stays focusable,
   * so a keyboard user keeps their place.
   */
  busy?: boolean | undefined;
  busyLabel?: string | undefined;
  children: ReactNode;
}

const VARIANT: Record<ButtonVariant, string> = {
  primary: 'gradient-button text-bg',
  secondary: 'border border-line bg-surface-3 text-fg-1 hover:border-line-hover',
  ghost: 'text-fg-2 hover:bg-surface-2 hover:text-fg-1',
};

const SIZE: Record<ButtonSize, string> = {
  sm: 'h-8 px-3 text-13',
  md: 'h-10 px-4 text-14',
  lg: 'h-12 px-6 text-16',
};

/**
 * A pill button. It presses to scale(0.98); only that transform animates, so hover colours
 * change at once.
 */
export function Button({
  variant = 'primary',
  size = 'md',
  block = false,
  busy = false,
  busyLabel = 'Confirming…',
  type = 'button',
  className,
  onClick,
  children,
  ...rest
}: ButtonProps) {
  const handleClick = (event: MouseEvent<HTMLButtonElement>) => {
    if (busy) {
      event.preventDefault();
      return;
    }
    onClick?.(event);
  };
  return (
    <button
      type={type}
      aria-busy={busy || undefined}
      aria-disabled={busy || undefined}
      onClick={handleClick}
      className={cx(
        'inline-flex select-none items-center justify-center gap-2 whitespace-nowrap rounded-full font-medium',
        'transition-transform duration-hover ease-standard active:scale-98',
        'disabled:cursor-not-allowed disabled:opacity-40 disabled:active:scale-100',
        busy && 'cursor-progress',
        VARIANT[variant],
        SIZE[size],
        block && 'w-full',
        className,
      )}
      {...rest}
    >
      {busy ? busyLabel : children}
    </button>
  );
}
