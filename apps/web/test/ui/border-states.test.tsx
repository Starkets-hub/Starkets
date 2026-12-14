import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { AmountInput } from '../../components/ui/AmountInput.tsx';
import { Chip } from '../../components/ui/Chip.tsx';
import { controlClass } from '../../components/ui/Field.tsx';

/** The border colour classes of a class list, with their variants. */
const borders = (className: string) =>
  className
    .split(/\s+/)
    .filter((c) => /^(?:[\w-]+:)*border-(?:line|line-hover|accent|warn)(?:\/\d+)?$/.test(c));

// Each state of a control gets its border colour from exactly one rule, so no state depends on
// which rule the stylesheet happens to put last.
describe('border states', () => {
  it('a chip: idle with a hover border, selected in the accent, disabled with no hover', () => {
    render(
      <>
        <Chip>Idle</Chip>
        <Chip selected>Selected</Chip>
        <Chip disabled>Disabled</Chip>
        <Chip selected disabled>
          Both
        </Chip>
      </>,
    );
    const chip = (name: string) => screen.getByRole('button', { name }).className;
    expect(borders(chip('Idle'))).toEqual(['border-line', 'hover:border-line-hover']);
    expect(borders(chip('Selected'))).toEqual(['border-accent']);
    for (const name of ['Disabled', 'Both']) {
      expect(borders(chip(name)), name).toEqual(['border-line']);
      expect(chip(name), name).not.toMatch(/(?:^|\s)(?:hover|active):/);
    }
  });

  it('the amount box: hover only when not focused, focus in the accent, an error in amber alone', () => {
    const box = (error?: string, disabled?: boolean) => {
      const { unmount } = render(
        <AmountInput
          label="Amount"
          value=""
          onValueChange={() => {}}
          error={error}
          disabled={disabled}
        />,
      );
      const className = (screen.getByLabelText('Amount').parentElement as HTMLElement).className;
      unmount();
      return className;
    };
    expect(borders(box())).toEqual([
      'border-line',
      'hover:not-has-focus-visible:border-line-hover',
      'has-focus-visible:border-accent',
    ]);
    expect(borders(box('Enter an amount like 25 or 0.5'))).toEqual(['border-warn']);
    // Disabled: no hover and no focus border.
    expect(borders(box(undefined, true))).toEqual(['border-line']);
  });

  it('a text control: hover, focus and invalid each exclude the others, and disabled has no hover', () => {
    expect(borders(controlClass)).toEqual([
      'border-line',
      'enabled:hover:not-focus-visible:not-aria-invalid:border-line-hover',
      'focus-visible:not-aria-invalid:border-accent',
      'aria-invalid:border-warn',
    ]);
  });
});
