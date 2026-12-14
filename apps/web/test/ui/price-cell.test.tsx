import { fireEvent, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { NumberText } from '../../components/ui/NumberText.tsx';
import { PriceCell } from '../../components/ui/PriceCell.tsx';
import { mockReducedMotion } from './motion.ts';

let restore: (() => void) | undefined;
afterEach(() => {
  restore?.();
  restore = undefined;
});

const overlay = (root: HTMLElement) => root.querySelector<HTMLElement>('[data-flash]');

describe('PriceCell', () => {
  it('PriceCell flashes on change and not under prefers-reduced-motion', () => {
    restore = mockReducedMotion(false);
    const { container, rerender } = render(<PriceCell value="0.000000000001234" />);
    expect(overlay(container)).toBeNull();

    rerender(<PriceCell value="0.000000000001300" />);
    let flash = overlay(container) as HTMLElement;
    expect(flash.dataset.flash).toBe('up');
    // 12% of the up colour, faded out by opacity over the 600ms flash token.
    expect(flash.className).toContain('bg-up/12');
    expect(flash.className).toContain('animate-flash');
    fireEvent.animationEnd(flash);
    expect(overlay(container)).toBeNull();

    rerender(<PriceCell value="0.0000000000012" />);
    flash = overlay(container) as HTMLElement;
    expect(flash.dataset.flash).toBe('down');
    expect(flash.className).toContain('bg-down/12');

    // The same value written differently is no change.
    fireEvent.animationEnd(flash);
    rerender(<PriceCell value="0.00000000000120" />);
    expect(overlay(container)).toBeNull();

    restore();
    restore = mockReducedMotion(true);
    rerender(<PriceCell value="5" />);
    expect(overlay(container)).toBeNull();
    expect(container.textContent).toContain('$5.00');
  });

  it('shows the formatted price and gives screen readers the full decimal', () => {
    const { container } = render(<PriceCell value="0.000000000001234" />);
    const [spoken, shown] = [...(container.firstElementChild as HTMLElement).children].filter(
      (el) => !el.hasAttribute('data-flash'),
    ) as [HTMLElement, HTMLElement];
    expect(spoken.className).toContain('sr-only');
    expect(spoken.textContent).toBe('0.000000000001234 US dollars');
    expect(shown.getAttribute('aria-hidden')).toBe('true');
    // The zero count is drawn as a <sub> of the mono digits, which every font has, rather than
    // the Unicode subscript characters, which fall back to another font.
    expect(shown.textContent).toBe('$0.0111234');
    expect(shown.querySelector('sub')?.textContent).toBe('11');
    expect((container.firstElementChild as HTMLElement).className).toContain('font-mono');
  });

  it('NumberText draws subscript zero counts with <sub> and leaves other text alone', () => {
    const { container } = render(
      <>
        <NumberText text="0.0₁₇1" />
        <NumberText text="$4.52K" />
      </>,
    );
    const [dust, plain] = [...container.children] as [HTMLElement, HTMLElement];
    expect(dust.innerHTML).toBe('0.0<sub>17</sub>1');
    expect(plain.innerHTML).toBe('$4.52K');
  });

  it('takes other formats, such as a token amount', () => {
    const { container } = render(
      <PriceCell value="1240000" format={(v) => `${v} x`} spoken={(v) => `${v} tokens`} />,
    );
    expect(container.textContent).toBe('1240000 tokens1240000 x');
  });
});
