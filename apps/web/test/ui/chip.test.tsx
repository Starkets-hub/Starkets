import { fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { Chip } from '../../components/ui/Chip.tsx';
import { ChipGroup } from '../../components/ui/ChipGroup.tsx';

const TAX = [
  { value: '100', label: '1%' },
  { value: '200', label: '2%' },
  { value: '300', label: '3%', disabled: true },
  { value: '500', label: '5%' },
];

function Tax({ onChange }: { onChange?: (value: string) => void }) {
  const [value, setValue] = useState('100');
  return (
    <ChipGroup
      label="Tax"
      options={TAX}
      value={value}
      onChange={(next) => {
        setValue(next);
        onChange?.(next);
      }}
    />
  );
}

describe('Chip', () => {
  it('is a toggle button that marks its state with the accent', () => {
    const onClick = vi.fn();
    const { rerender } = render(<Chip onClick={onClick}>Stocks</Chip>);
    const chip = screen.getByRole('button', { name: 'Stocks' });
    expect(chip.getAttribute('aria-pressed')).toBe('false');
    expect(chip.className).not.toContain('border-accent');
    fireEvent.click(chip);
    expect(onClick).toHaveBeenCalledOnce();
    rerender(
      <Chip selected onClick={onClick}>
        Stocks
      </Chip>,
    );
    expect(chip.getAttribute('aria-pressed')).toBe('true');
    expect(chip.className).toContain('border-accent');
  });
});

describe('ChipGroup', () => {
  it('is a group of native radios, so it has one tab stop and arrow keys in every browser', () => {
    render(<Tax />);
    const group = screen.getByRole('group', { name: 'Tax' });
    const radios = screen.getAllByRole('radio') as HTMLInputElement[];
    expect(radios.every((r) => group.contains(r))).toBe(true);
    expect(radios.map((r) => r.tagName)).toEqual(['INPUT', 'INPUT', 'INPUT', 'INPUT']);
    expect(new Set(radios.map((r) => r.name)).size).toBe(1);
    expect(radios.map((r) => r.checked)).toEqual([true, false, false, false]);
    expect(radios.map((r) => r.disabled)).toEqual([false, false, true, false]);
  });

  it('selects on click, marks the chip with the accent, and refuses a disabled chip', () => {
    const onChange = vi.fn();
    render(<Tax onChange={onChange} />);
    fireEvent.click(screen.getByRole('radio', { name: '3%' }));
    expect(onChange).not.toHaveBeenCalled();
    const two = screen.getByRole('radio', { name: '2%' }) as HTMLInputElement;
    fireEvent.click(two);
    expect(onChange).toHaveBeenCalledWith('200');
    expect(two.checked).toBe(true);
    const chip = two.closest('label') as HTMLElement;
    expect(chip.className).toContain('border-accent');
    expect(chip.className).toContain('has-focus-visible:outline-accent');
    const one = screen.getByRole('radio', { name: '1%' }).closest('label') as HTMLElement;
    expect(one.className).not.toContain('border-accent');
  });
});

describe('chip labels', () => {
  it('sets numbers and amounts in Geist Mono and words in the interface face', () => {
    render(
      <>
        <Chip>$25</Chip>
        <Chip>Stocks</Chip>
        <Chip mono>Max</Chip>
        <ChipGroup
          label="Tax"
          value="100"
          onChange={() => {}}
          options={[
            { value: '100', label: '1%' },
            { value: 'custom', label: 'Custom' },
          ]}
        />
      </>,
    );
    const face = (el: HTMLElement) => el.className.split(' ').includes('font-mono');
    expect(face(screen.getByRole('button', { name: '$25' }))).toBe(true);
    expect(face(screen.getByRole('button', { name: 'Stocks' }))).toBe(false);
    expect(face(screen.getByRole('button', { name: 'Max' }))).toBe(true);
    const chip = (name: string) =>
      screen.getByRole('radio', { name }).closest('label') as HTMLElement;
    expect(face(chip('1%'))).toBe(true);
    expect(face(chip('Custom'))).toBe(false);
  });
});
