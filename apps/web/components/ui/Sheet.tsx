'use client';

import { X } from '@phosphor-icons/react/dist/ssr/X';
import {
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

/** Everything that may be a Tab stop; tabIndexOf decides which ones are. */
const CANDIDATES =
  'a, area, button, input, select, textarea, iframe, object, embed, summary, audio, video, [contenteditable], [tabindex]';

/**
 * An element's place in the Tab order, -1 for none: its tabindex attribute when it has a valid
 * one, otherwise 0 for what the browser makes tabbable on its own. Worked out here because
 * tabIndex does not say it reliably: it is 0 for a link without href and a disabled button.
 */
function tabIndexOf(el: HTMLElement): number {
  if ((el as HTMLElement & { disabled?: unknown }).disabled === true) return -1;
  if (el instanceof HTMLInputElement && el.type === 'hidden') return -1;
  const attribute = el.getAttribute('tabindex');
  if (attribute !== null && /^\s*[+-]?\d+\s*$/.test(attribute))
    return Number.parseInt(attribute, 10);
  if (el instanceof HTMLAnchorElement || el instanceof HTMLAreaElement) {
    return el.hasAttribute('href') ? 0 : -1;
  }
  if (el instanceof HTMLMediaElement) return el.controls ? 0 : -1;
  if (el.tagName === 'SUMMARY') {
    // Only the first summary of a details element is its toggle.
    const parent = el.parentElement;
    return parent?.tagName === 'DETAILS' && parent.querySelector(':scope > summary') === el
      ? 0
      : -1;
  }
  if (
    el instanceof HTMLButtonElement ||
    el instanceof HTMLInputElement ||
    el instanceof HTMLSelectElement ||
    el instanceof HTMLTextAreaElement ||
    el instanceof HTMLIFrameElement ||
    el instanceof HTMLObjectElement ||
    el instanceof HTMLEmbedElement
  ) {
    return 0;
  }
  // An editing host, not an element inside one.
  const editable = el.getAttribute('contenteditable');
  if (editable !== null && editable.toLowerCase() !== 'false') {
    const host = el.parentElement?.closest('[contenteditable]');
    return host && host.getAttribute('contenteditable')?.toLowerCase() !== 'false' ? -1 : 0;
  }
  return -1;
}

/**
 * Layers that stay usable above an open sheet, such as the toast: they paint above it, focus may
 * go to them, and Tab runs through them after the sheet's own controls.
 */
export const ABOVE_MODAL = '[data-above-modal]';

const aboveModal = (): HTMLElement[] => [...document.querySelectorAll<HTMLElement>(ABOVE_MODAL)];

/** Whether an element is rendered: not under [hidden] or [inert], and not display:none. */
function rendered(el: HTMLElement): boolean {
  if (el.closest('[hidden], [inert]') !== null) return false;
  return typeof el.checkVisibility === 'function'
    ? el.checkVisibility({ visibilityProperty: true })
    : true;
}

/**
 * The elements Tab stops at inside a container, in document order, as the browser takes them:
 * those with a tab index of 0 or more that are rendered and enabled, and one stop per radio
 * group, its checked radio or else its first. Positive tab indexes are not reordered; the kit
 * does not use them.
 */
function tabStops(root: Element): HTMLElement[] {
  const all = [...root.querySelectorAll<HTMLElement>(CANDIDATES)].filter(
    (el) => tabIndexOf(el) >= 0 && rendered(el),
  );
  const radios = new Map<string, HTMLInputElement[]>();
  for (const el of all) {
    if (el instanceof HTMLInputElement && el.type === 'radio' && el.name !== '') {
      radios.set(el.name, [...(radios.get(el.name) ?? []), el]);
    }
  }
  return all.filter((el) => {
    if (!(el instanceof HTMLInputElement && el.type === 'radio' && el.name !== '')) return true;
    const group = radios.get(el.name) ?? [];
    return el === (group.find((radio) => radio.checked) ?? group[0]);
  });
}

/**
 * Moves focus one Tab stop on, through the sheet and then the layers above it, wrapping at both
 * ends. Each move is made here rather than left to the browser: the sheet is the last thing in
 * the page, so a native Tab past its end would leave for the browser's own controls.
 */
function cycleTab(event: globalThis.KeyboardEvent, panel: HTMLElement): void {
  const own = tabStops(panel);
  const stops = [...own, ...aboveModal().flatMap(tabStops)];
  event.preventDefault();
  const count = stops.length;
  if (count === 0) {
    panel.focus();
    return;
  }
  const back = event.shiftKey;
  const active = document.activeElement;
  const at = stops.indexOf(active as HTMLElement);
  let next: HTMLElement | undefined;
  if (at >= 0) next = stops[(at + (back ? -1 : 1) + count) % count];
  else if (active instanceof Node && active !== panel && panel.contains(active)) {
    // Focus on something that is not a stop of its own: go to the stop on the side of it.
    const follows = (a: Node, b: Node) =>
      Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
    next = back
      ? (own.findLast((stop) => follows(stop, active)) ?? stops[count - 1])
      : (own.find((stop) => follows(active, stop)) ?? stops[own.length % count]);
  } else next = back ? stops[count - 1] : stops[0];
  next?.focus();
}

/**
 * The sheet on screen. Sheets never stack: opening one closes the one before, which hands over
 * the control that opened it so focus can still go back there.
 */
let current: { id: string; supersede: () => Element | null } | null = null;

/**
 * Open sheets hold the page lock together, so a hand-over never lets go of it: the page does not
 * scroll, and <html> carries data-sheet-open, which layers above the sheet, such as the toast,
 * use to keep clear of the sheet's actions.
 */
let locks = 0;
let unlockedOverflow = '';

function lockScroll(): () => void {
  const root = document.documentElement;
  if (locks === 0) unlockedOverflow = root.style.overflow;
  locks += 1;
  root.style.overflow = 'hidden';
  root.setAttribute('data-sheet-open', '');
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    locks -= 1;
    if (locks === 0) {
      root.style.overflow = unlockedOverflow;
      root.removeAttribute('data-sheet-open');
    }
  };
}

/**
 * Makes everything in the page inert except the given elements and their ancestors, so screen
 * readers that ignore aria-modal cannot browse behind the sheet. Content that was inert already
 * is left alone. Returns the undo, which is safe to call twice.
 */
function inertOutside(keep: Element[]): () => void {
  const ancestors = new Set<Element>();
  for (const el of keep) {
    for (
      let node = el.parentElement;
      node !== null && node !== document.body;
      node = node.parentElement
    ) {
      ancestors.add(node);
    }
  }
  const marked: Element[] = [];
  const visit = (parent: Element) => {
    for (const child of parent.children) {
      if (keep.includes(child) || ['SCRIPT', 'STYLE', 'TEMPLATE', 'LINK'].includes(child.tagName)) {
        continue;
      }
      if (ancestors.has(child)) visit(child);
      else if (!child.hasAttribute('inert')) {
        child.setAttribute('inert', '');
        marked.push(child);
      }
    }
  };
  visit(document.body);
  return () => {
    for (const el of marked.splice(0)) el.removeAttribute('inert');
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
  const backdrop = useRef<HTMLDivElement>(null);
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
      const target = event.target;
      if (node === null || !(target instanceof Node) || node.contains(target)) return;
      if (aboveModal().some((layer) => layer.contains(target))) return;
      node.focus();
    };
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        requestClose();
      } else if (
        event.key === 'Tab' &&
        panel.current !== null &&
        // A control inside that handled Tab itself keeps it, and so does a shortcut.
        !event.defaultPrevented &&
        !event.ctrlKey &&
        !event.altKey &&
        !event.metaKey
      ) {
        cycleTab(event, panel.current);
      }
    };
    const unlock = lockScroll();
    const keep = [panel.current, backdrop.current, ...aboveModal()].filter(
      (el): el is HTMLElement => el !== null,
    );
    const restoreInert = inertOutside(keep);
    document.addEventListener('focusin', onFocusIn);
    document.addEventListener('keydown', onKeyDown);
    // Undone before focus goes back to the opener, which cannot take focus while inert.
    const release = () => {
      document.removeEventListener('focusin', onFocusIn);
      document.removeEventListener('keydown', onKeyDown);
      restoreInert();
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

  if (!present || !client) return null;
  const state = open ? 'open' : 'closed';

  return createPortal(
    <>
      <div
        ref={backdrop}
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
