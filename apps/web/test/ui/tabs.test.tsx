import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { Tabs } from '../../components/ui/Tabs.tsx';

const ITEMS = [
  { value: 'trades', label: 'Trades', panel: <p>Trades table</p> },
  { value: 'holders', label: 'Holders', panel: <p>Holders table</p> },
  { value: 'earnings', label: 'Earnings & burns', panel: <p>Earnings table</p> },
] as const;

describe('Tabs', () => {
  it('follows the tabs pattern: one tab stop, arrows, Home and End, and a labelled panel', () => {
    const onChange = vi.fn();
    render(<Tabs label="Token activity" items={ITEMS} onChange={onChange} />);
    expect(screen.getByRole('tablist', { name: 'Token activity' })).toBeDefined();
    const tabs = screen.getAllByRole('tab');
    expect(tabs.map((t) => t.getAttribute('aria-selected'))).toEqual(['true', 'false', 'false']);
    expect(tabs.map((t) => t.tabIndex)).toEqual([0, -1, -1]);

    const panel = screen.getByRole('tabpanel', { name: 'Trades' });
    expect(panel.textContent).toBe('Trades table');
    expect((tabs[0] as HTMLElement).getAttribute('aria-controls')).toBe(panel.id);

    (tabs[0] as HTMLElement).focus();
    fireEvent.keyDown(tabs[0] as HTMLElement, { key: 'ArrowRight' });
    expect(onChange).toHaveBeenLastCalledWith('holders');
    expect(document.activeElement).toBe(tabs[1]);
    expect(screen.getByRole('tabpanel').textContent).toBe('Holders table');

    fireEvent.keyDown(document.activeElement as Element, { key: 'End' });
    expect(document.activeElement).toBe(tabs[2]);
    fireEvent.keyDown(document.activeElement as Element, { key: 'ArrowRight' });
    expect(document.activeElement).toBe(tabs[0]);
    fireEvent.keyDown(document.activeElement as Element, { key: 'ArrowLeft' });
    expect(document.activeElement).toBe(tabs[2]);
    fireEvent.keyDown(document.activeElement as Element, { key: 'Home' });
    expect(document.activeElement).toBe(tabs[0]);
  });

  it('switches on click and marks the active tab with the accent', () => {
    render(<Tabs label="Token activity" items={ITEMS} />);
    fireEvent.click(screen.getByRole('tab', { name: 'Earnings & burns' }));
    const active = screen.getByRole('tab', { name: 'Earnings & burns' });
    expect(active.getAttribute('aria-selected')).toBe('true');
    const indicator = active.querySelector('[data-indicator]') as HTMLElement;
    expect(indicator.className).toContain('bg-accent');
    expect(indicator.className).toContain('scale-x-100');
    const idle = screen
      .getByRole('tab', { name: 'Trades' })
      .querySelector('[data-indicator]') as HTMLElement;
    expect(idle.className).toContain('scale-x-0');
    expect(screen.getByRole('tabpanel').textContent).toBe('Earnings table');
  });

  it('can be controlled', () => {
    const { rerender } = render(<Tabs label="A" items={ITEMS} value="holders" />);
    expect(screen.getByRole('tabpanel').textContent).toBe('Holders table');
    rerender(<Tabs label="A" items={ITEMS} value="earnings" />);
    expect(screen.getByRole('tabpanel').textContent).toBe('Earnings table');
  });

  it('controlled with no onChange, arrows move focus from the focused tab and stay in sync', () => {
    render(<Tabs label="A" items={ITEMS} value="holders" />);
    const tabs = screen.getAllByRole('tab') as HTMLElement[];
    const [trades, holders, earnings] = tabs as [HTMLElement, HTMLElement, HTMLElement];
    act(() => holders.focus());
    fireEvent.keyDown(holders, { key: 'ArrowRight' });
    expect(document.activeElement).toBe(earnings);
    // The one tab stop follows focus, so Tab out and back returns here.
    expect(tabs.map((t) => t.tabIndex)).toEqual([-1, -1, 0]);
    fireEvent.keyDown(earnings, { key: 'ArrowRight' });
    expect(document.activeElement).toBe(trades);
    fireEvent.keyDown(trades, { key: 'ArrowLeft' });
    expect(document.activeElement).toBe(earnings);
    // The selection is the owner's: it has not moved.
    expect(holders.getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('tabpanel').textContent).toBe('Holders table');
    // Once focus leaves the list, its tab stop is the selected tab again.
    act(() => earnings.blur());
    expect(tabs.map((t) => t.tabIndex)).toEqual([-1, 0, -1]);
  });
});
