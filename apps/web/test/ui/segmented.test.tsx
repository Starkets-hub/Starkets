import { fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it } from 'vitest';
import { Segmented } from '../../components/ui/Segmented.tsx';

function Side() {
  const [side, setSide] = useState<'buy' | 'sell'>('buy');
  return (
    <Segmented
      label="Side"
      value={side}
      onChange={setSide}
      options={[
        { value: 'buy', label: 'Buy', tone: 'up' },
        { value: 'sell', label: 'Sell', tone: 'down' },
      ]}
    />
  );
}

describe('Segmented', () => {
  it('switches on a click and colours buy up and sell down', () => {
    render(<Side />);
    const group = screen.getByRole('group', { name: 'Side' });
    const buy = screen.getByRole('radio', { name: 'Buy' }) as HTMLInputElement;
    const sell = screen.getByRole('radio', { name: 'Sell' }) as HTMLInputElement;
    expect(group.contains(buy) && buy.name === sell.name).toBe(true);
    const segment = (radio: HTMLElement) => radio.closest('label') as HTMLElement;
    expect(buy.checked).toBe(true);
    expect(segment(buy).className).toContain('text-up');
    expect(segment(sell).className).not.toContain('text-down');

    fireEvent.click(sell);
    expect(sell.checked).toBe(true);
    expect(segment(sell).className).toContain('text-down');
    expect(segment(buy).className).not.toContain('text-up');
  });

  it('slides one thumb with a transform', () => {
    render(<Side />);
    const thumb = document.querySelector('[data-thumb]') as HTMLElement;
    expect(thumb.style.transform).toBe('translateX(0%)');
    fireEvent.click(screen.getByRole('radio', { name: 'Sell' }));
    expect(thumb.style.transform).toBe('translateX(100%)');
    expect(thumb.className).toContain('transition-transform');
  });
});
