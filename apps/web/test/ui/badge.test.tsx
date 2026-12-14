import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Badge } from '../../components/ui/Badge.tsx';
import { StockBadge } from '../../components/ui/StockBadge.tsx';
import { Tooltip } from '../../components/ui/Tooltip.tsx';

afterEach(() => {
  vi.useRealTimers();
});

function Tip() {
  return (
    <Tooltip content="Charged on buys and sells.">
      <button type="button">Tax</button>
    </Tooltip>
  );
}

describe('StockBadge', () => {
  it('StockBadge tooltip contains the exact provenance line', () => {
    render(<StockBadge ticker="NVDAon" />);
    const badge = screen.getByRole('button', { name: 'NVDAon stock token' });
    act(() => badge.focus());
    const tooltip = screen.getByRole('tooltip');
    expect(tooltip.textContent).toContain(
      'Ondo Global Markets token · bridged 1:1 via StarkGate · issuer-redeemable on origin chain',
    );
    expect(tooltip.textContent).toContain('Issuer controls apply');
    expect(badge.getAttribute('aria-describedby')).toBe(tooltip.id);
  });

  it('is gold, the one place gold is used, and shows the ticker in mono', () => {
    render(<StockBadge ticker="SPYon" />);
    const badge = screen.getByRole('button', { name: 'SPYon stock token' });
    expect(badge.className).toContain('text-stock');
    expect(badge.className).toContain('font-mono');
    expect(badge.textContent).toBe('SPYon');
  });
});

describe('Tooltip', () => {
  it('opens on focus, closes on blur, and is reachable without a mouse', () => {
    render(<Tip />);
    const trigger = screen.getByRole('button', { name: 'Tax' });
    expect(screen.queryByRole('tooltip')).toBeNull();
    act(() => trigger.focus());
    expect(screen.getByRole('tooltip').textContent).toBe('Charged on buys and sells.');
    act(() => trigger.blur());
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('opens on hover and stays while the pointer crosses to it', () => {
    vi.useFakeTimers();
    render(<Tip />);
    const trigger = screen.getByRole('button', { name: 'Tax' });
    fireEvent.pointerEnter(trigger.parentElement as Element);
    expect(screen.getByRole('tooltip')).toBeDefined();
    fireEvent.pointerLeave(trigger.parentElement as Element);
    act(() => vi.advanceTimersByTime(50));
    fireEvent.pointerEnter(trigger.parentElement as Element);
    act(() => vi.advanceTimersByTime(500));
    expect(screen.getByRole('tooltip')).toBeDefined();
    fireEvent.pointerLeave(trigger.parentElement as Element);
    act(() => vi.advanceTimersByTime(500));
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('Esc dismisses it without closing anything behind it', () => {
    render(<Tip />);
    const behind = vi.fn();
    document.addEventListener('keydown', behind);
    const trigger = screen.getByRole('button', { name: 'Tax' });
    act(() => trigger.focus());
    fireEvent.keyDown(trigger, { key: 'Escape' });
    expect(screen.queryByRole('tooltip')).toBeNull();
    expect(behind).not.toHaveBeenCalled();
    // A second Esc, with nothing to dismiss, goes through.
    fireEvent.keyDown(trigger, { key: 'Escape' });
    expect(behind).toHaveBeenCalledOnce();
    document.removeEventListener('keydown', behind);
  });

  it('stays inside the viewport: it shifts away from an edge and flips below when there is no room above', () => {
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect');
    // Wider than the space to the left of its centre, and above the top of the window.
    rect.mockImplementation(function (this: HTMLElement) {
      if (this.getAttribute('role') !== 'tooltip') return DOMRect.fromRect();
      return DOMRect.fromRect({ x: -40, y: -20, width: 240, height: 48 });
    });
    render(<Tip />);
    act(() => screen.getByRole('button', { name: 'Tax' }).focus());
    const tooltip = screen.getByRole('tooltip');
    expect(tooltip.style.marginLeft).toBe('48px');
    expect(tooltip.className).toContain('top-full');
    rect.mockRestore();
  });

  it('a tap toggles it on touch screens', () => {
    render(<Tip />);
    const trigger = screen.getByRole('button', { name: 'Tax' });
    fireEvent.pointerDown(trigger, { pointerType: 'touch' });
    expect(screen.getByRole('tooltip')).toBeDefined();
    fireEvent.pointerDown(document.body, { pointerType: 'touch' });
    expect(screen.queryByRole('tooltip')).toBeNull();
  });
});

describe('Badge', () => {
  it('is neutral by default and amber for a warning, never green, red or gold', () => {
    render(
      <>
        <Badge>Native</Badge>
        <Badge tone="warn">Warming up</Badge>
      </>,
    );
    const neutral = screen.getByText('Native');
    const warn = screen.getByText('Warming up');
    expect(neutral.className).toContain('text-fg-2');
    expect(warn.className).toContain('text-warn');
    for (const el of [neutral, warn]) expect(el.className).not.toMatch(/-(up|down|stock)\b/);
  });
});
