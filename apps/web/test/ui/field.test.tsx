import { fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { AmountInput } from '../../components/ui/AmountInput.tsx';
import { controlClass, Field } from '../../components/ui/Field.tsx';

describe('Field', () => {
  it('labels its control and describes it with the hint', () => {
    render(
      <Field label="Name" hint="Up to 32 characters">
        {(control) => <input {...control} className={controlClass} />}
      </Field>,
    );
    const input = screen.getByLabelText('Name');
    const hint = document.getElementById(input.getAttribute('aria-describedby') ?? '');
    expect(hint?.textContent).toBe('Up to 32 characters');
    expect(input.hasAttribute('aria-invalid')).toBe(false);
  });

  it('shows the error in place of the hint, in amber, and marks the control invalid', () => {
    render(
      <Field label="Ticker" hint="Up to 10 characters" error="Use A to Z and 0 to 9 only.">
        {(control) => <input {...control} className={controlClass} />}
      </Field>,
    );
    const input = screen.getByLabelText('Ticker');
    expect(input.getAttribute('aria-invalid')).toBe('true');
    const message = document.getElementById(input.getAttribute('aria-describedby') ?? '');
    expect(message?.textContent).toBe('Use A to Z and 0 to 9 only.');
    expect(message?.className).toContain('text-warn');
    expect(screen.queryByText('Up to 10 characters')).toBeNull();
  });

  it('keeps the hint when error is false or empty, as error={touched && message} passes', () => {
    for (const error of [false, '']) {
      const { unmount } = render(
        <Field label="Ticker" hint="Up to 10 characters" error={error}>
          {(control) => <input {...control} className={controlClass} />}
        </Field>,
      );
      const input = screen.getByLabelText('Ticker');
      const hint = document.getElementById(input.getAttribute('aria-describedby') ?? '');
      expect(hint?.textContent, String(error)).toBe('Up to 10 characters');
      expect(hint?.className).toContain('text-fg-2');
      expect(input.hasAttribute('aria-invalid')).toBe(false);
      unmount();
    }
  });

  it('control styling shows an accent border on focus and an amber one when invalid', () => {
    expect(controlClass).toContain('focus-visible:not-aria-invalid:border-accent');
    expect(controlClass).toContain('aria-invalid:border-warn');
    expect(controlClass).toContain('placeholder:text-fg-3');
  });
});

function Amount({ onValueChange }: { onValueChange: (text: string) => void }) {
  const [value, setValue] = useState('');
  return (
    <AmountInput
      label="Amount in USD"
      prefix="$"
      hint="≈ 0.000143 NVDAon"
      value={value}
      onValueChange={(text) => {
        setValue(text);
        onValueChange(text);
      }}
    />
  );
}

describe('AmountInput', () => {
  it('is a decimal text field that hands back exactly what was typed', () => {
    const onValueChange = vi.fn();
    render(<Amount onValueChange={onValueChange} />);
    const input = screen.getByLabelText('Amount in USD') as HTMLInputElement;
    expect(input.type).toBe('text');
    expect(input.inputMode).toBe('decimal');
    expect(input.getAttribute('autocomplete')).toBe('off');
    expect(input.className).toContain('font-mono');
    // It grows from zero, so its default 20-character width never widens a narrow column.
    expect(input.className.split(' ')).toEqual(expect.arrayContaining(['w-0', 'flex-1']));
    // No float step: the text goes to the caller untouched, to be parsed into a bigint there.
    for (const text of ['0.0000000000000000001', '1,000.50', ' 25 ', '.5']) {
      fireEvent.change(input, { target: { value: text } });
      expect(onValueChange).toHaveBeenLastCalledWith(text);
      expect(input.value).toBe(text);
    }
  });

  it('keeps the quote-asset line when error is false or empty', () => {
    for (const error of [false, '']) {
      const { unmount } = render(
        <AmountInput
          label="Amount in USD"
          hint="≈ 0.000143 NVDAon"
          error={error}
          value=""
          onValueChange={() => {}}
        />,
      );
      const input = screen.getByLabelText('Amount in USD');
      const hint = document.getElementById(input.getAttribute('aria-describedby') ?? '');
      expect(hint?.textContent, String(error)).toBe('≈ 0.000143 NVDAon');
      expect(input.hasAttribute('aria-invalid')).toBe(false);
      unmount();
    }
  });

  it('shows its unit and the quote-asset line under it', () => {
    render(<Amount onValueChange={() => {}} />);
    const input = screen.getByLabelText('Amount in USD');
    expect(screen.getByText('$').getAttribute('aria-hidden')).toBe('true');
    const hint = document.getElementById(input.getAttribute('aria-describedby') ?? '');
    expect(hint?.textContent).toBe('≈ 0.000143 NVDAon');
  });
});
