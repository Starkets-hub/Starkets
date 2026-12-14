'use client';

import { X } from '@phosphor-icons/react/dist/ssr/X';
import {
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useEffectEvent,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { createPortal } from 'react-dom';
import { useReducedMotion } from '../../lib/use-reduced-motion.ts';
import { cx } from './cx.ts';

export interface SheetProps {
  open: boolean;
  /** Called on Esc, the close button, the backdrop, or when another sheet opens. */
  onClose: () => void;
  /** The heading, which also names the dialog. */
  title: string;
  description?: ReactNode;
  children: ReactNode;
  className?: string | undefined;
}

/** The panel and sheet duration token, in ms: the sheet unmounts once it has slid out. */
const EXIT_MS = 240;

const FOCUSABLE =
  'a[href], area[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), iframe, [contenteditable="true"], [tabindex]:not([tabindex="-1"])';

/**
 * The sheet on screen. Sheets never stack: opening one closes the one before, which hands over
 * the control that opened it so focus can still go back there.
 */
let current: { id: string; supersede: () => Element | null } | null = null;

/** Open sheets hold the page scroll lock together, so a hand-over never lets the page scroll. */
let locks = 0;
let unlockedOverflow = '';

function lockScroll(): () => void {
  const root = document.documentElement;
  if (locks === 0) unlockedOverflow = root.style.overflow;
  locks += 1;
  root.style.overflow = 'hidden';
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    locks -= 1;
    if (locks === 0) root.style.overflow = unlockedOverflow;
  };
}

const noop = () => () => {};

/**
 * A modal sheet: a bottom sheet below 768px and a side panel above. It traps focus, closes on
 * Esc, and returns focus to the control that opened it. It slides with a transform and fades its
 * backdrop with opacity; with reduced motion it appears and leaves at once.
 */
export function Sheet({ open, onClose, title, description, children, className }: SheetProps) {
  const id = useId();
  const reduced = useReducedMotion();
  const client = useSyncExternalStore(
    noop,
    () => true,
    () => false,
  );
  const panel = useRef<HTMLDivElement>(null);
  const requestClose = useEffectEvent(() => onClose());

  // Stays mounted while it slides out.
  const [present, setPresent] = useState(open);
  if (open && !present) setPresent(true);

  useEffect(() => {
    if (open || !present) return;
    if (reduced) {
      setPresent(false);
      return;
    }
    const timer = setTimeout(() => setPresent(false), EXIT_MS);
    return () => clearTimeout(timer);
  }, [open, present, reduced]);

  // Focus, the stack rule, Esc and the scroll lock, for as long as it is open.
  useEffect(() => {
    if (!open || !client) return;
    let opener: Element | null = document.activeElement;
    if (current !== null && current.id !== id) opener = current.supersede() ?? opener;

    const onFocusIn = (event: FocusEvent) => {
      const node = panel.current;
      if (node && event.target instanceof Node && !node.contains(event.target)) node.focus();
    };
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        requestClose();
      }
    };
    const unlock = lockScroll();
    document.addEventListener('focusin', onFocusIn);
    document.addEventListener('keydown', onKeyDown);
    const release = () => {
      document.removeEventListener('focusin', onFocusIn);
      document.removeEventListener('keydown', onKeyDown);
      unlock();
    };

    let superseded = false;
    current = {
      id,
      // A newer sheet takes over: stop trapping focus at once, even if the owner keeps this one
      // open, and pass on the control to return focus to.
      supersede: () => {
        superseded = true;
        release();
        requestClose();
        return opener;
      },
    };
    panel.current?.focus();

    return () => {
      release();
      if (current?.id === id) current = null;
      if (!superseded && opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  }, [open, client, id]);

  const trapTab = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Tab' || panel.current === null) return;
    const items = [...panel.current.querySelectorAll<HTMLElement>(FOCUSABLE)];
    const first = items[0];
    const last = items.at(-1);
    if (first === undefined || last === undefined) {
      event.preventDefault();
      return;
    }
    const active = document.activeElement;
    if (event.shiftKey && (active === first || active === panel.current)) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && active === last) {
      event.preventDefault();
      first.focus();
    }
  };

  if (!present || !client) return null;
  const state = open ? 'open' : 'closed';

  return createPortal(
    <>
      <div
        aria-hidden="true"
        data-sheet-backdrop=""
        data-state={state}
        onClick={onClose}
        className={cx(
          'fixed inset-0 z-40 bg-bg/70 backdrop-blur-sm transition-opacity duration-base ease-standard starting:opacity-0',
          open ? 'opacity-100' : 'pointer-events-none opacity-0',
        )}
      />
      <div
        ref={panel}
        role="dialog"
        aria-modal="true"
        aria-labelledby={`${id}-title`}
        aria-describedby={description ? `${id}-description` : undefined}
        tabIndex={-1}
        data-state={state}
        onKeyDown={trapTab}
        className={cx(
          'fixed inset-x-0 bottom-0 z-50 flex max-h-[90dvh] flex-col overflow-hidden rounded-t-panel border-t border-line bg-surface-2 shadow-[inset_0_1px_0_var(--color-line-hover)] outline-none',
          'md:inset-y-3 md:right-3 md:left-auto md:max-h-none md:w-[440px] md:rounded-panel md:border',
          'transition-transform duration-base ease-standard',
          'starting:translate-y-full md:starting:translate-x-[calc(100%+12px)] md:starting:translate-y-0',
          !open && 'translate-y-full md:translate-x-[calc(100%+12px)] md:translate-y-0',
          className,
        )}
      >
        <div
          aria-hidden="true"
          className="mx-auto mt-2 h-1 w-10 rounded-full bg-line-hover md:hidden"
        />
        <div className="flex items-start gap-4 px-4 pt-4 md:px-6 md:pt-6">
          <div className="min-w-0 flex-1">
            <h2 id={`${id}-title`} className="text-20 font-semibold">
              {title}
            </h2>
            {description && (
              <p id={`${id}-description`} className="mt-1 text-14 text-fg-2">
                {description}
              </p>
            )}
          </div>
          <button
            type="button"
            aria-label="Close"
            onClick={onClose}
            className="-mt-1.5 -mr-2 inline-flex size-10 shrink-0 items-center justify-center rounded-full text-fg-2 transition-transform duration-hover ease-standard hover:bg-surface-3 hover:text-fg-1 active:scale-98"
          >
            <X size={20} weight="light" aria-hidden="true" />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-4 pt-4 pb-6 md:px-6">{children}</div>
      </div>
    </>,
    document.body,
  );
}
