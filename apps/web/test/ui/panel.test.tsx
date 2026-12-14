import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { Panel } from '../../components/ui/Panel.tsx';

describe('Panel', () => {
  it('is a nested frame: a hairline shell, a 4px inset and an inner surface with a top highlight', () => {
    render(
      <Panel aria-label="Live preview" innerClassName="p-6">
        <p>Fixed supply</p>
      </Panel>,
    );
    const shell = screen.getByRole('region', { name: 'Live preview' });
    expect(shell.className.split(' ')).toEqual(
      expect.arrayContaining(['rounded-panel', 'border', 'border-line', 'bg-surface-1', 'p-1']),
    );
    const inner = shell.firstElementChild as HTMLElement;
    expect(inner.className.split(' ')).toEqual(
      expect.arrayContaining([
        'bg-surface-2',
        'shadow-[inset_0_1px_0_var(--color-line-hover)]',
        // Concentric corners: the inner radius is the panel radius less the inset.
        'rounded-[calc(var(--radius-panel)-4px)]',
        'p-6',
      ]),
    );
    expect(inner.textContent).toBe('Fixed supply');
  });

  it('renders as another element when asked', () => {
    const { container } = render(<Panel as="aside">x</Panel>);
    expect(container.firstElementChild?.tagName).toBe('ASIDE');
  });
});
