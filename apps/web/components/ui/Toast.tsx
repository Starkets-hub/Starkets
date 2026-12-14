'use client';

import { ArrowSquareOut } from '@phosphor-icons/react/dist/ssr/ArrowSquareOut';
import { Warning } from '@phosphor-icons/react/dist/ssr/Warning';
import { X } from '@phosphor-icons/react/dist/ssr/X';
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { cx } from './cx.ts';

export interface ToastInput {
  /** One sentence, such as the filled amount. */
  message: ReactNode;
  /** warn for a problem the visitor should notice; never green or red. */
  tone?: 'default' | 'warn' | undefined;
  /** A link out, such as the transaction on the explorer. */
  link?: { href: string; label?: string | undefined } | undefined;
}

interface ToastApi {
  /** Shows a toast, replacing the one on screen: there is only ever one. */
  show: (toast: ToastInput) => void;
  dismiss: () => void;
}

const ToastContext = createContext<ToastApi | null>(null);

/** The toast API of the nearest ToastProvider. */
export function useToast(): ToastApi {
  const api = useContext(ToastContext);
  if (api === null) throw new Error('useToast needs a ToastProvider above it.');
  return api;
}

export interface ToastProviderProps {
  children: ReactNode;
  /** How long a toast stays when nothing holds it, in ms. */
  duration?: number | undefined;
}

/**
 * Holds the one toast of the page and its polite live region. A toast leaves on its own after
 * `duration`, but not while the pointer or the focus is on it.
 */
export function ToastProvider({ children, duration = 6000 }: ToastProviderProps) {
  const [toast, setToast] = useState<(ToastInput & { id: number; takeFocus: boolean }) | null>(
    null,
  );
  const [held, setHeld] = useState(false);
  const next = useRef(0);
  const region = useRef<HTMLDivElement>(null);
  // Where Dismiss sends focus back to; it outlives a toast that another replaces.
  const returnFocus = useRef<HTMLElement | null>(null);

  const show = useCallback((input: ToastInput) => {
    next.current += 1;
    // A toast replaced while it has focus hands focus to the new one, which keeps the place to
    // return it to; otherwise the new one starts afresh.
    const takeFocus = region.current?.contains(document.activeElement) ?? false;
    if (!takeFocus) returnFocus.current = null;
    setHeld(false);
    setToast({ ...input, id: next.current, takeFocus });
  }, []);
  const dismiss = useCallback(() => setToast(null), []);
  const api = useMemo(() => ({ show, dismiss }), [show, dismiss]);

  useEffect(() => {
    if (toast === null || held) return;
    const timer = setTimeout(() => setToast(null), duration);
    return () => clearTimeout(timer);
  }, [toast, held, duration]);

  return (
    <ToastContext.Provider value={api}>
      {children}
      <div
        role="status"
        aria-live="polite"
        aria-atomic="true"
        // Above an open sheet, and reachable from it: a filled trade's toast appears while the
        // trade sheet is still open. It then keeps clear of the sheet's actions: at the top of
        // the window over a bottom sheet, and left of the side panel (440px wide, 12px from the
        // edge, plus a 24px gap).
        ref={region}
        data-above-modal=""
        className={cx(
          'pointer-events-none fixed inset-x-4 bottom-4 z-60 flex justify-center md:inset-x-auto md:right-6 md:bottom-6',
          'in-data-sheet-open:max-md:top-4 in-data-sheet-open:max-md:bottom-auto',
          'in-data-sheet-open:md:left-6 in-data-sheet-open:md:right-[calc(440px+12px+24px)]',
        )}
      >
        {toast && (
          <Toast
            key={toast.id}
            toast={toast}
            onDismiss={dismiss}
            onHold={setHeld}
            takeFocus={toast.takeFocus}
            returnFocus={returnFocus}
          />
        )}
      </div>
    </ToastContext.Provider>
  );
}

export interface ToastProps {
  toast: ToastInput;
  onDismiss: () => void;
  /** Told when the pointer or the focus arrives on the toast or leaves it. */
  onHold?: ((held: boolean) => void) | undefined;
  /** Moves focus to Dismiss as it appears, for a toast that replaces one that had focus. */
  takeFocus?: boolean | undefined;
  /** Where Dismiss returns focus, shared across toasts; each card keeps its own otherwise. */
  returnFocus?: { current: HTMLElement | null } | undefined;
}

/** Whether the pointer rests on an element, for one that appears under it. */
function hovered(node: Element): boolean {
  try {
    return node.matches(':hover');
  } catch {
    return false;
  }
}

/**
 * One toast card. It rises in by transform and opacity. After Dismiss, focus goes back to the
 * element that had it before focus came to the toast, if that element is still in the page;
 * otherwise the browser leaves it on the page body.
 */
export function Toast({ toast, onDismiss, onHold, takeFocus = false, returnFocus }: ToastProps) {
  const card = useRef<HTMLDivElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const own = useRef<HTMLElement | null>(null);
  const before = returnFocus ?? own;

  // Where focus was as the toast appeared, until focus arrives on the toast from somewhere else.
  // A replacing toast finds focus on the body, and keeps the place it was handed.
  useEffect(() => {
    const node = card.current;
    if (node === null) return;
    const active = document.activeElement;
    if (active instanceof HTMLElement && active !== document.body && !node.contains(active)) {
      before.current = active;
    }
    const onFocusIn = (event: FocusEvent) => {
      const from = event.relatedTarget;
      if (from instanceof HTMLElement && !node.contains(from)) before.current = from;
    };
    node.addEventListener('focusin', onFocusIn);
    return () => node.removeEventListener('focusin', onFocusIn);
  }, [before]);

  const dismiss = () => {
    const target = before.current;
    if (card.current?.contains(document.activeElement) && target?.isConnected) target.focus();
    onDismiss();
  };

  useEffect(() => {
    const node = card.current;
    if (node === null || onHold === undefined) return;
    // A toast that replaces one under a resting pointer gets no pointerenter: start held.
    let pointer = hovered(node);
    let focus = false;
    const update = () => onHold(pointer || focus);
    const listeners: [string, (event: Event) => void][] = [
      [
        'pointerenter',
        () => {
          pointer = true;
          update();
        },
      ],
      [
        'pointerleave',
        () => {
          pointer = false;
          update();
        },
      ],
      [
        'focusin',
        () => {
          focus = true;
          update();
        },
      ],
      [
        'focusout',
        (event) => {
          const to = (event as FocusEvent).relatedTarget;
          focus = to instanceof Node && node.contains(to);
          update();
        },
      ],
    ];
    for (const [type, listener] of listeners) node.addEventListener(type, listener);
    if (pointer) update();
    return () => {
      for (const [type, listener] of listeners) node.removeEventListener(type, listener);
    };
  }, [onHold]);

  // After the hold listeners, so the focus it takes also holds it.
  useEffect(() => {
    if (takeFocus) close.current?.focus();
  }, [takeFocus]);

  return (
    <div
      ref={card}
      data-toast=""
      className={cx(
        'pointer-events-auto flex w-full max-w-96 items-start gap-3 rounded-card border border-line bg-surface-3 p-4 shadow-[inset_0_1px_0_var(--color-line-hover)]',
        'transition-[opacity,translate] duration-base ease-standard starting:translate-y-2 starting:opacity-0',
      )}
    >
      {toast.tone === 'warn' && (
        <Warning size={20} weight="light" aria-hidden="true" className="shrink-0 text-warn" />
      )}
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <p className="text-14 text-fg-1">{toast.message}</p>
        {toast.link && (
          <a
            href={toast.link.href}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex w-fit items-center gap-1 text-13 text-fg-2 underline-offset-4 hover:text-fg-1 hover:underline"
          >
            {toast.link.label ?? 'View on explorer'}
            <ArrowSquareOut size={14} weight="light" aria-hidden="true" />
            <span className="sr-only">(opens in a new tab)</span>
          </a>
        )}
      </div>
      <button
        ref={close}
        type="button"
        aria-label="Dismiss"
        onClick={dismiss}
        className="-m-1 inline-flex size-8 shrink-0 items-center justify-center rounded-full text-fg-2 transition-transform duration-hover ease-standard hover:bg-surface-2 hover:text-fg-1 active:scale-98"
      >
        <X size={16} weight="light" aria-hidden="true" />
      </button>
    </div>
  );
}
