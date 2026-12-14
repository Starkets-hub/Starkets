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
      {...rest}
      type={type}
      // Busy wins over whatever the caller passes, so the state cannot be cleared by accident.
      aria-busy={busy ? true : rest['aria-busy']}
      aria-disabled={busy ? true : rest['aria-disabled']}
      onClick={handleClick}
      className={cx(
        'inline-flex select-none items-center justify-center gap-2 whitespace-nowrap rounded-full font-medium',
        'transition-transform duration-hover ease-standard',
        // Only a button that will act presses in.
        busy || rest.disabled ? undefined : 'active:scale-98',
        'disabled:cursor-not-allowed disabled:opacity-40',
        busy && 'cursor-progress',
        VARIANT[variant],
        SIZE[size],
        block && 'w-full',
        className,
      )}
    >
      {busy ? busyLabel : children}
    </button>
  );
}
