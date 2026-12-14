import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type ToastInput, ToastProvider, useToast } from '../../components/ui/Toast.tsx';

let show: (toast: ToastInput) => void = () => {};

function Grab() {
  show = useToast().show;
  return null;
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

  it('useToast outside a provider says what is missing', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(() => render(<Grab />)).toThrow('useToast needs a ToastProvider above it.');
  });
});
