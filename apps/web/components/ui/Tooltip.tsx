'use client';

import {
  cloneElement,
  type ReactElement,
  type ReactNode,
  useEffect,
  useId,
  useRef,
  useState,
} from 'react';
import { cx } from './cx.ts';

export interface TooltipProps {
  content: ReactNode;
  /** One focusable element, such as a button; it is described by the tooltip. */
  children: ReactElement<{ 'aria-describedby'?: string | undefined }>;
  side?: 'top' | 'bottom' | undefined;
  className?: string | undefined;
}

/** Time to cross from the trigger to the tooltip before it closes, in ms. */
const LEAVE_MS = 120;

/**
 * A short explanation for a control, such as a technical term (spec 5.9.5). It opens on hover
 * and on keyboard focus, a tap toggles it on touch screens, it stays while the pointer is on it,
 * and Esc dismisses it (WCAG 1.4.13). It fades by opacity only.
 */
export function Tooltip({ content, children, side = 'top', className }: TooltipProps) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const wrapper = useRef<HTMLSpanElement>(null);

  // Native listeners on the wrapper cover the trigger and the tooltip itself, so the pointer
  // can cross from one to the other.
  useEffect(() => {
    const node = wrapper.current;
    if (node === null) return;
    let leave: ReturnType<typeof setTimeout> | undefined;
    const show = () => {
      clearTimeout(leave);
      setOpen(true);
    };
    const onPointerEnter = (event: PointerEvent) => {
      if (event.pointerType !== 'touch') show();
    };
    const onPointerLeave = (event: PointerEvent) => {
      if (event.pointerType === 'touch') return;
      clearTimeout(leave);
      leave = setTimeout(() => setOpen(false), LEAVE_MS);
    };
    const onPointerDown = (event: PointerEvent) => {
      if (event.pointerType === 'touch') setOpen((was) => !was);
    };
    const onFocusOut = (event: FocusEvent) => {
      if (!(event.relatedTarget instanceof Node && node.contains(event.relatedTarget))) {
        setOpen(false);
      }
    };
    node.addEventListener('pointerenter', onPointerEnter);
    node.addEventListener('pointerleave', onPointerLeave);
    node.addEventListener('pointerdown', onPointerDown);
    node.addEventListener('focusin', show);
    node.addEventListener('focusout', onFocusOut);
    return () => {
      clearTimeout(leave);
      node.removeEventListener('pointerenter', onPointerEnter);
      node.removeEventListener('pointerleave', onPointerLeave);
      node.removeEventListener('pointerdown', onPointerDown);
      node.removeEventListener('focusin', show);
      node.removeEventListener('focusout', onFocusOut);
    };
  }, []);

  // While open: Esc dismisses it first, before a sheet behind it, and a tap elsewhere closes it.
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      setOpen(false);
    };
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !wrapper.current?.contains(event.target)) setOpen(false);
    };
    window.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('pointerdown', onPointerDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('pointerdown', onPointerDown);
    };
  }, [open]);

  return (
    <span ref={wrapper} className={cx('relative inline-flex', className)}>
      {cloneElement(children, { 'aria-describedby': id })}
      <span
        role="tooltip"
        id={id}
        aria-hidden={!open}
        className={cx(
          'absolute left-1/2 z-50 w-max max-w-72 -translate-x-1/2 whitespace-normal rounded-input border border-line bg-surface-3 px-3 py-2 text-left text-12 font-normal text-fg-1',
          'transition-opacity duration-hover ease-standard',
          side === 'top' ? 'bottom-full mb-2' : 'top-full mt-2',
          open ? 'opacity-100' : 'pointer-events-none opacity-0',
        )}
      >
        {content}
      </span>
    </span>
  );
}
