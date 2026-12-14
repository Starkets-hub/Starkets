import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { Button } from '../../components/ui/Button.tsx';

describe('Button', () => {
  it('Button busy shows its label and is not clickable', () => {
    const onClick = vi.fn();
    render(
      <Button busy busyLabel="Confirming…" onClick={onClick}>
        Buy $MEME
      </Button>,
    );
    const button = screen.getByRole('button', { name: 'Confirming…' });
    expect(button.getAttribute('aria-busy')).toBe('true');
    expect(button.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(button);
    expect(onClick).not.toHaveBeenCalled();
    // It stays focusable, so keyboard users do not lose their place while it confirms.
    expect(button.hasAttribute('disabled')).toBe(false);
    button.focus();
    expect(document.activeElement).toBe(button);
  });

  it('says "Confirming…" when busy with no label of its own', () => {
    render(<Button busy>Launch token</Button>);
    expect(screen.getByRole('button').textContent).toBe('Confirming…');
  });

  it('runs its action when not busy, and is a plain button by default', () => {
    const onClick = vi.fn();
    render(<Button onClick={onClick}>Launch token</Button>);
    const button = screen.getByRole('button', { name: 'Launch token' });
    expect(button.getAttribute('type')).toBe('button');
    fireEvent.click(button);
    expect(onClick).toHaveBeenCalledOnce();
  });

  it('fills only the primary variant with the gradient, and every variant presses to 0.98', () => {
    render(
      <>
        <Button>Primary</Button>
        <Button variant="secondary">Secondary</Button>
        <Button variant="ghost">Ghost</Button>
      </>,
    );
    const [primary, secondary, ghost] = screen.getAllByRole('button') as [
      HTMLElement,
      HTMLElement,
      HTMLElement,
    ];
    expect(primary.className).toContain('gradient-button');
    expect(secondary.className).not.toContain('gradient');
    expect(ghost.className).not.toContain('gradient');
    for (const button of [primary, secondary, ghost]) {
      expect(button.className).toContain('active:scale-98');
      // Only transform animates, at the hover duration and the token easing.
      expect(button.className).toContain('transition-transform');
      expect(button.className).toContain('duration-hover');
      expect(button.className).toContain('ease-standard');
    }
  });

  it('a disabled button ignores clicks', () => {
    const onClick = vi.fn();
    render(
      <Button disabled onClick={onClick}>
        Buy $MEME
      </Button>,
    );
    fireEvent.click(screen.getByRole('button'));
    expect(onClick).not.toHaveBeenCalled();
  });

  it('a busy button does not press, and callers cannot clear its busy state', () => {
    render(
      <Button busy aria-busy={false} aria-disabled={false}>
        Buy $MEME
      </Button>,
    );
    const button = screen.getByRole('button');
    expect(button.className).not.toContain('active:scale-98');
    expect(button.getAttribute('aria-busy')).toBe('true');
    expect(button.getAttribute('aria-disabled')).toBe('true');
  });
});
