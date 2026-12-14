import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { EmptyState } from '../../components/ui/EmptyState.tsx';
import { ProgressBar } from '../../components/ui/ProgressBar.tsx';
import { Skeleton } from '../../components/ui/Skeleton.tsx';

describe('ProgressBar', () => {
  it('is a labelled progressbar whose fill moves by transform', () => {
    render(<ProgressBar label="Graduation" value={0.42} valueText="42% to graduation" />);
    const bar = screen.getByRole('progressbar', { name: 'Graduation' });
    expect(bar.getAttribute('aria-valuenow')).toBe('42');
    expect(bar.getAttribute('aria-valuemin')).toBe('0');
    expect(bar.getAttribute('aria-valuemax')).toBe('100');
    expect(bar.getAttribute('aria-valuetext')).toBe('42% to graduation');
    const fill = bar.firstElementChild as HTMLElement;
    expect(fill.style.transform).toBe('translateX(-58%)');
    expect(fill.className).toContain('transition-transform');
    expect(fill.className).not.toContain('gradient');
  });

  it('clamps values outside 0 to 1, and takes a fill class', () => {
    const { rerender } = render(<ProgressBar label="A" value={1.7} />);
    expect((screen.getByRole('progressbar').firstElementChild as HTMLElement).style.transform).toBe(
      'translateX(0%)',
    );
    rerender(<ProgressBar label="A" value={Number.NaN} fillClassName="bg-fg-1" />);
    const fill = screen.getByRole('progressbar').firstElementChild as HTMLElement;
    expect(fill.style.transform).toBe('translateX(-100%)');
    expect(fill.className).toContain('bg-fg-1');
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('0');
  });
});

describe('Skeleton', () => {
  it('is hidden from screen readers and does not move', () => {
    const { container } = render(<Skeleton className="h-5 w-24" />);
    const block = container.firstElementChild as HTMLElement;
    expect(block.getAttribute('aria-hidden')).toBe('true');
    expect(block.className).toContain('bg-surface-3');
    expect(block.className).toContain('h-5');
    expect(block.className).not.toMatch(/animate-/);
  });
});

describe('EmptyState', () => {
  it('says what happened and what to do next', () => {
    render(
      <EmptyState
        title="No trades yet"
        body="Be the first: buy with $10."
        action={<button type="button">Buy $MEME</button>}
      />,
    );
    expect(screen.getByRole('heading', { name: 'No trades yet' })).toBeDefined();
    expect(screen.getByText('Be the first: buy with $10.')).toBeDefined();
    expect(screen.getByRole('button', { name: 'Buy $MEME' })).toBeDefined();
  });
});
