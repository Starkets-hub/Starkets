import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Sheet } from '../../components/ui/Sheet.tsx';
import { type ToastInput, ToastProvider, useToast } from '../../components/ui/Toast.tsx';
import { mockReducedMotion } from './motion.ts';

let show: (toast: ToastInput) => void = () => {};

function Grab() {
  show = useToast().show;
  return null;
}

function Page({ withBuy }: { withBuy: boolean }) {
  return (
    <ToastProvider>
      <Grab />
      {withBuy && <button type="button">Buy</button>}
    </ToastProvider>
  );
}

const FILLED: ToastInput = {
  message: 'Bought 1.24M $MEME for $50.00',
  link: { href: 'https://sepolia.voyager.online/tx/0xabc' },
};

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('Toast', () => {
  it('announces one toast politely, with a link to the explorer in a new tab', () => {
    render(
      <ToastProvider>
        <Grab />
      </ToastProvider>,
    );
    const region = screen.getByRole('status');
    expect(region.getAttribute('aria-live')).toBe('polite');
    expect(region.textContent).toBe('');
    act(() => show(FILLED));
    expect(region.textContent).toContain('Bought 1.24M $MEME for $50.00');
    const link = screen.getByRole('link', { name: /View on explorer/ });
    expect(link.getAttribute('href')).toBe('https://sepolia.voyager.online/tx/0xabc');
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toBe('noopener noreferrer');
  });

  it('shows one at a time: a new toast replaces the last', () => {
    render(
      <ToastProvider>
        <Grab />
      </ToastProvider>,
    );
    act(() => show(FILLED));
    act(() => show({ message: 'Sold 25% of $MEME' }));
    expect(screen.queryByText('Bought 1.24M $MEME for $50.00')).toBeNull();
    expect(screen.getByText('Sold 25% of $MEME')).toBeDefined();
    expect(screen.getAllByRole('button', { name: 'Dismiss' })).toHaveLength(1);
  });

  it('leaves on its own, but not while the pointer or focus is on it', () => {
    render(
      <ToastProvider duration={6000}>
        <Grab />
      </ToastProvider>,
    );
    act(() => show(FILLED));
    const toast = screen
      .getByText('Bought 1.24M $MEME for $50.00')
      .closest('[data-toast]') as Element;
    fireEvent.pointerEnter(toast);
    act(() => vi.advanceTimersByTime(10_000));
    expect(screen.queryByText('Bought 1.24M $MEME for $50.00')).not.toBeNull();
    fireEvent.pointerLeave(toast);
    act(() => vi.advanceTimersByTime(5999));
    expect(screen.queryByText('Bought 1.24M $MEME for $50.00')).not.toBeNull();
    act(() => vi.advanceTimersByTime(1));
    expect(screen.queryByText('Bought 1.24M $MEME for $50.00')).toBeNull();
  });

  it('closes from its dismiss button', () => {
    render(
      <ToastProvider>
        <Grab />
      </ToastProvider>,
    );
    act(() => show({ message: 'Fees claimed' }));
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByText('Fees claimed')).toBeNull();
  });

  it('a toast that replaces one under a resting pointer is held from the start', () => {
    render(
      <ToastProvider duration={6000}>
        <Grab />
      </ToastProvider>,
    );
    act(() => show(FILLED));
    fireEvent.pointerEnter(screen.getByText(/Bought/).closest('[data-toast]') as Element);
    // The new card appears under the pointer, so no pointerenter reaches it.
    const matches = Element.prototype.matches;
    const hover = vi.spyOn(Element.prototype, 'matches');
    hover.mockImplementation(function (this: Element, selector: string) {
      return selector === ':hover' ? this.hasAttribute('data-toast') : matches.call(this, selector);
    });
    act(() => show({ message: 'Sold 25% of $MEME' }));
    hover.mockRestore();
    act(() => vi.advanceTimersByTime(10_000));
    expect(screen.queryByText('Sold 25% of $MEME')).not.toBeNull();
    fireEvent.pointerLeave(
      screen.getByText('Sold 25% of $MEME').closest('[data-toast]') as Element,
    );
    act(() => vi.advanceTimersByTime(6000));
    expect(screen.queryByText('Sold 25% of $MEME')).toBeNull();
  });

  it('after Dismiss, focus goes back to where it was before the toast', () => {
    render(
      <ToastProvider>
        <Grab />
        <button type="button">Buy</button>
      </ToastProvider>,
    );
    const buy = screen.getByRole('button', { name: 'Buy' });
    act(() => buy.focus());
    act(() => show(FILLED));
    const dismiss = screen.getByRole('button', { name: 'Dismiss' });
    act(() => dismiss.focus());
    fireEvent.click(dismiss);
    expect(screen.queryByText(/Bought/)).toBeNull();
    expect(document.activeElement).toBe(buy);
  });

  it('after Dismiss, focus falls to the page when that element is gone', () => {
    const { rerender } = render(<Page withBuy />);
    act(() => screen.getByRole('button', { name: 'Buy' }).focus());
    act(() => show(FILLED));
    const dismiss = screen.getByRole('button', { name: 'Dismiss' });
    act(() => dismiss.focus());
    rerender(<Page withBuy={false} />);
    fireEvent.click(dismiss);
    expect(screen.queryByText(/Bought/)).toBeNull();
    expect(document.activeElement).toBe(document.body);
  });

  it('a focused toast that is replaced hands focus to the new one, and Dismiss still returns it', () => {
    render(<Page withBuy />);
    const buy = screen.getByRole('button', { name: 'Buy' });
    act(() => buy.focus());
    act(() => show(FILLED));
    act(() => screen.getByRole('link', { name: /View on explorer/ }).focus());
    act(() => show({ message: 'Sold 25% of $MEME' }));
    const dismiss = screen.getByRole('button', { name: 'Dismiss' });
    expect(screen.getByText('Sold 25% of $MEME').closest('[data-toast]')).toBe(
      dismiss.closest('[data-toast]'),
    );
    expect(document.activeElement).toBe(dismiss);
    // Focus on it holds it.
    act(() => vi.advanceTimersByTime(10_000));
    expect(screen.queryByText('Sold 25% of $MEME')).not.toBeNull();
    fireEvent.click(dismiss);
    expect(document.activeElement).toBe(buy);
  });

  it('a toast that is replaced while focus is elsewhere leaves focus alone', () => {
    render(<Page withBuy />);
    const buy = screen.getByRole('button', { name: 'Buy' });
    act(() => show(FILLED));
    act(() => buy.focus());
    act(() => show({ message: 'Sold 25% of $MEME' }));
    expect(document.activeElement).toBe(buy);
  });

  it('useToast outside a provider says what is missing', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(() => render(<Grab />)).toThrow('useToast needs a ToastProvider above it.');
  });
});

/** The z-index of a fixed layer, from its z-<n> class. */
const layer = (el: Element) => Number(/(?:^|\s)z-(\d+)(?:\s|$)/.exec(el.className)?.[1]);

describe('Toast over an open sheet', () => {
  it('stacks above the sheet, and its explorer link takes focus and joins the Tab cycle', () => {
    const restore = mockReducedMotion(true);
    render(
      <ToastProvider>
        <Grab />
        <Sheet open title="Confirm launch" onClose={() => {}}>
          <button type="button">Launch token</button>
        </Sheet>
      </ToastProvider>,
    );
    act(() => show(FILLED));
    const dialog = screen.getByRole('dialog', { name: 'Confirm launch' });
    const region = screen.getByRole('status');
    // The page behind the sheet is inert, but the toast layer is not.
    expect(region.closest('[inert]')).toBeNull();
    // It keeps clear of the sheet's actions while a sheet is open: below 768px the sheet rises
    // from the bottom with its action bar there, so the toast moves to the top of the window;
    // above, the 440px side panel fills the right edge, so the toast moves left of it.
    expect(document.documentElement.hasAttribute('data-sheet-open')).toBe(true);
    const classes = region.className.split(' ');
    expect(classes).toEqual(
      expect.arrayContaining([
        'bottom-4',
        'in-data-sheet-open:max-md:top-4',
        'in-data-sheet-open:max-md:bottom-auto',
        'in-data-sheet-open:md:left-6',
        'in-data-sheet-open:md:right-[calc(440px+12px+24px)]',
      ]),
    );
    expect(layer(region)).toBeGreaterThan(layer(dialog));
    expect(layer(region)).toBeGreaterThan(
      layer(document.querySelector('[data-sheet-backdrop]') as Element),
    );

    // Focus can sit on the link: the sheet does not pull it back.
    const link = screen.getByRole('link', { name: /View on explorer/ });
    act(() => link.focus());
    expect(document.activeElement).toBe(link);

    // Tab runs from the sheet's last control into the toast, and from the toast's last control
    // back to the sheet's first.
    const close = screen.getByRole('button', { name: 'Close' });
    const launch = screen.getByRole('button', { name: 'Launch token' });
    const dismiss = screen.getByRole('button', { name: 'Dismiss' });
    act(() => launch.focus());
    fireEvent.keyDown(launch, { key: 'Tab' });
    expect(document.activeElement).toBe(link);
    act(() => dismiss.focus());
    fireEvent.keyDown(dismiss, { key: 'Tab' });
    expect(document.activeElement).toBe(close);
    fireEvent.keyDown(close, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(dismiss);
    restore();
  });
});
