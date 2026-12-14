'use client';

import {
  cloneElement,
  type ReactElement,
  type ReactNode,
  useEffect,
  useId,
  useLayoutEffect,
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

/** The closest a tooltip comes to the edge of the window, in px. */
const EDGE = 8;

/** The space between the trigger and the tooltip, in px: mb-2 and mt-2. */
const GAP = 8;

/** Where an open tooltip sits: shifted sideways off an edge, and flipped when it lacks room. */
type Placement = { shift: number; flip: boolean };
const CENTRED: Placement = { shift: 0, flip: false };

/**
 * A short explanation for a control, such as a technical term (spec 5.9.5). It opens on hover
 * and on keyboard focus, a tap toggles it on touch screens, it stays while the pointer is on it,
 * and Esc dismisses it (WCAG 1.4.13). It fades by opacity only.
 */
export function Tooltip({ content, children, side = 'top', className }: TooltipProps) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const wrapper = useRef<HTMLSpanElement>(null);
  const tip = useRef<HTMLSpanElement>(null);
  const [placement, setPlacement] = useState<Placement>(CENTRED);

  // Measured before paint, and again on any scroll or resize while open, so it never shows cut
  // off by the edge of the window. Each measure starts from the trigger's box, not from where the
  // tooltip last sat.
  useLayoutEffect(() => {
    const anchor = wrapper.current;
    const node = tip.current;
    if (!open || anchor === null || node === null) {
      setPlacement(CENTRED);
      return;
    }
    const measure = () => {
      const at = anchor.getBoundingClientRect();
      const { width, height } = node.getBoundingClientRect();
      const left = at.left + at.width / 2 - width / 2;
      const right = left + width;
      const shift =
        left < EDGE
          ? EDGE - left
          : right > window.innerWidth - EDGE
            ? window.innerWidth - EDGE - right
            : 0;
      const roomAbove = at.top - GAP - height >= EDGE;
      const roomBelow = at.bottom + GAP + height <= window.innerHeight - EDGE;
      const flip = side === 'top' ? !roomAbove && roomBelow : !roomBelow && roomAbove;
      setPlacement((was) => (was.shift === shift && was.flip === flip ? was : { shift, flip }));
    };
    measure();
    // Capture catches a scroll in any container, not only the page.
    window.addEventListener('scroll', measure, { capture: true, passive: true });
    window.addEventListener('resize', measure, { capture: true, passive: true });
    return () => {
      window.removeEventListener('scroll', measure, { capture: true });
      window.removeEventListener('resize', measure, { capture: true });
    };
  }, [open, side]);
  const above = (side === 'top') !== placement.flip;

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
      {cloneElement(children, {
        // Added to a description the trigger already has, not put in its place.
        'aria-describedby': [children.props['aria-describedby'], id].filter(Boolean).join(' '),
      })}
      <span
        ref={tip}
        role="tooltip"
        id={id}
        aria-hidden={!open}
        className={cx(
          'absolute left-1/2 z-50 w-max max-w-72 -translate-x-1/2 whitespace-normal rounded-input border border-line bg-surface-3 px-3 py-2 text-left text-12 font-normal text-fg-1',
          'transition-opacity duration-hover ease-standard',
          above ? 'bottom-full mb-2' : 'top-full mt-2',
          open ? 'opacity-100' : 'pointer-events-none opacity-0',
        )}
        // Layout only: the sideways shift that keeps it inside the window.
        style={placement.shift === 0 ? undefined : { marginLeft: `${placement.shift}px` }}
      >
        {content}
      </span>
    </span>
  );
}
