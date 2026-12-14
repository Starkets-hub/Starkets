import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChipGroup } from '../../components/ui/ChipGroup.tsx';
import { Sheet } from '../../components/ui/Sheet.tsx';
import { Tabs } from '../../components/ui/Tabs.tsx';
import { mockReducedMotion } from './motion.ts';

function Confirm({ onClose }: { onClose?: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Review launch
      </button>
      <Sheet
        open={open}
        title="Confirm launch"
        onClose={() => {
          setOpen(false);
          onClose?.();
        }}
      >
        <p>Supply 1,000,000,000 · fixed</p>
        <button type="button">Edit</button>
        <button type="button">Launch token</button>
      </Sheet>
    </>
  );
}

/** Two sheets with one owner: the first opens the second. */
function TwoSheets() {
  const [which, setWhich] = useState<'none' | 'a' | 'b'>('a');
  return (
    <>
      <Sheet open={which === 'a'} title="First" onClose={() => setWhich('none')}>
        <button type="button" onClick={() => setWhich('b')}>
          Open second
        </button>
      </Sheet>
      <Sheet open={which === 'b'} title="Second" onClose={() => setWhich('none')}>
        y
      </Sheet>
    </>
  );
}

let restore: (() => void) | undefined;
afterEach(() => {
  restore?.();
  restore = undefined;
  vi.useRealTimers();
});

describe('Sheet', () => {
  it('Sheet traps focus and closes on Esc', () => {
    restore = mockReducedMotion(true);
    const onClose = vi.fn();
    render(<Confirm onClose={onClose} />);
    const opener = screen.getByRole('button', { name: 'Review launch' });
    opener.focus();
    fireEvent.click(opener);

    const dialog = screen.getByRole('dialog', { name: 'Confirm launch' });
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(dialog.contains(document.activeElement)).toBe(true);

    const close = screen.getByRole('button', { name: 'Close' });
    const last = screen.getByRole('button', { name: 'Launch token' });
    // Tab from the last control wraps to the first, Shift+Tab from the first wraps to the last.
    last.focus();
    fireEvent.keyDown(last, { key: 'Tab' });
    expect(document.activeElement).toBe(close);
    fireEvent.keyDown(close, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(last);
    // Focus that lands outside is brought back in.
    act(() => opener.focus());
    expect(dialog.contains(document.activeElement)).toBe(true);

    fireEvent.keyDown(document.activeElement as Element, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledOnce();
    expect(screen.queryByRole('dialog')).toBeNull();
    // Focus goes back to the control that opened it.
    expect(document.activeElement).toBe(opener);
  });

  it('closes from its close button and from the backdrop', () => {
    restore = mockReducedMotion(true);
    const onClose = vi.fn();
    render(<Confirm onClose={onClose} />);
    fireEvent.click(screen.getByRole('button', { name: 'Review launch' }));
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Review launch' }));
    fireEvent.click(document.querySelector('[data-sheet-backdrop]') as Element);
    expect(onClose).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('is a bottom sheet below 768px and a side panel above', () => {
    restore = mockReducedMotion(true);
    render(
      <Sheet open title="Trade" onClose={() => {}}>
        x
      </Sheet>,
    );
    const classes = screen.getByRole('dialog').className.split(' ');
    expect(classes).toEqual(
      expect.arrayContaining(['bottom-0', 'rounded-t-panel', 'md:right-3', 'md:rounded-panel']),
    );
  });

  it('slides out before it leaves, and only transform and opacity move', () => {
    restore = mockReducedMotion(false);
    vi.useFakeTimers();
    const { rerender } = render(
      <Sheet open title="Trade" onClose={() => {}}>
        x
      </Sheet>,
    );
    const dialog = screen.getByRole('dialog');
    expect(dialog.className).toContain('transition-transform');
    expect(dialog.className).toContain('duration-base');
    expect(dialog.className).toContain('ease-standard');
    rerender(
      <Sheet open={false} title="Trade" onClose={() => {}}>
        x
      </Sheet>,
    );
    expect(screen.getByRole('dialog', { hidden: true }).dataset.state).toBe('closed');
    act(() => vi.advanceTimersByTime(240));
    expect(screen.queryByRole('dialog', { hidden: true })).toBeNull();
  });

  it('is never stacked: opening a second sheet closes the first', () => {
    restore = mockReducedMotion(true);
    render(<TwoSheets />);
    fireEvent.click(screen.getByRole('button', { name: 'Open second' }));
    expect(
      screen.getAllByRole('dialog').map((d) => d.getAttribute('aria-labelledby')),
    ).toHaveLength(1);
    expect(screen.getByRole('dialog', { name: 'Second' })).toBeDefined();
  });

  it('closes an earlier sheet even when its owner forgets to, and stops all its handlers', () => {
    restore = mockReducedMotion(true);
    const closeFirst = vi.fn();
    const closeSecond = vi.fn();
    const { rerender } = render(
      <Sheet open title="First" onClose={closeFirst}>
        x
      </Sheet>,
    );
    rerender(
      <>
        <Sheet open title="First" onClose={closeFirst}>
          x
        </Sheet>
        <Sheet open title="Second" onClose={closeSecond}>
          <button type="button">Confirm</button>
        </Sheet>
      </>,
    );
    expect(closeFirst).toHaveBeenCalledOnce();
    // The stale sheet is inert behind the live one.
    const second = screen.getByRole('dialog', { name: 'Second' });
    const first = screen.getByRole('dialog', { name: 'First', hidden: true });
    expect(first.hasAttribute('inert')).toBe(true);
    expect(second.closest('[inert]')).toBeNull();

    // Its handlers are gone, not merely blocked by inert: focus and Tab run only through the
    // second sheet, and Esc closes only the second.
    const confirm = screen.getByRole('button', { name: 'Confirm' });
    const close = within(second).getByRole('button', { name: 'Close' });
    act(() => confirm.focus());
    expect(document.activeElement).toBe(confirm);
    fireEvent.keyDown(confirm, { key: 'Tab' });
    expect(document.activeElement).toBe(close);
    fireEvent.keyDown(close, { key: 'Tab' });
    expect(document.activeElement).toBe(confirm);
    fireEvent.keyDown(confirm, { key: 'Escape' });
    expect(closeSecond).toHaveBeenCalledOnce();
    expect(closeFirst).toHaveBeenCalledOnce();
  });

  it('locks page scroll and marks the page while any sheet is open, across a hand-over', () => {
    restore = mockReducedMotion(true);
    const root = document.documentElement;
    render(<TwoSheets />);
    expect(root.style.overflow).toBe('hidden');
    // The mark lets layers above the sheet, such as the toast, keep clear of it.
    expect(root.hasAttribute('data-sheet-open')).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Open second' }));
    expect(root.style.overflow).toBe('hidden');
    expect(root.hasAttribute('data-sheet-open')).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(root.style.overflow).toBe('');
    expect(root.hasAttribute('data-sheet-open')).toBe(false);
  });

  it('wraps Tab over the real stops: one per radio group, and nothing hidden', () => {
    restore = mockReducedMotion(true);
    const TAX = [
      { value: '100', label: '1%' },
      { value: '200', label: '2%' },
      { value: '300', label: '3%' },
    ];
    const { rerender } = render(
      <Sheet open title="Tax" onClose={() => {}}>
        <ChipGroup label="Tax" options={TAX} value="200" onChange={() => {}} />
        <button type="button" hidden>
          Hidden
        </button>
        <div hidden>
          <button type="button">Inside hidden</button>
        </div>
      </Sheet>,
    );
    const close = screen.getByRole('button', { name: 'Close' });
    const checked = screen.getByRole('radio', { name: '2%' });
    // The group is the last stop, through its checked radio, not its last one.
    act(() => close.focus());
    fireEvent.keyDown(close, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(checked);
    fireEvent.keyDown(checked, { key: 'Tab' });
    expect(document.activeElement).toBe(close);
    fireEvent.keyDown(close, { key: 'Tab' });
    expect(document.activeElement).toBe(checked);

    // With nothing checked, the group's stop is its first radio.
    rerender(
      <Sheet open title="Tax" onClose={() => {}}>
        <ChipGroup label="Tax" options={TAX} value="none" onChange={() => {}} />
      </Sheet>,
    );
    act(() => close.focus());
    fireEvent.keyDown(close, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(screen.getByRole('radio', { name: '1%' }));
  });

  it('makes the page behind it inert, and gives it back on close and across a hand-over', () => {
    restore = mockReducedMotion(true);
    const { container } = render(
      <>
        <main>
          <button type="button">Behind</button>
        </main>
        <TwoSheets />
      </>,
    );
    const page = container;
    expect(page.hasAttribute('inert')).toBe(true);
    expect(screen.getByRole('dialog', { name: 'First' }).closest('[inert]')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Open second' }));
    expect(page.hasAttribute('inert')).toBe(true);
    const second = screen.getByRole('dialog', { name: 'Second' });
    expect(second.closest('[inert]')).toBeNull();
    // Its backdrop still takes the click that closes it.
    expect(document.querySelector('[data-sheet-backdrop]')?.closest('[inert]')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(document.querySelectorAll('[inert]')).toHaveLength(0);
  });

  it('leaves content that was already inert as it was', () => {
    restore = mockReducedMotion(true);
    const before = document.createElement('div');
    before.setAttribute('inert', '');
    document.body.append(before);
    const { rerender } = render(
      <Sheet open title="Trade" onClose={() => {}}>
        x
      </Sheet>,
    );
    rerender(
      <Sheet open={false} title="Trade" onClose={() => {}}>
        x
      </Sheet>,
    );
    expect(before.hasAttribute('inert')).toBe(true);
    before.remove();
  });

  it('takes the stops the browser takes: tabindex -1 skipped, summary and contenteditable kept', () => {
    restore = mockReducedMotion(true);
    render(
      <Sheet open title="Token" onClose={() => {}}>
        <Tabs
          label="Token details"
          items={[
            { value: 'trades', label: 'Trades', panel: <button type="button">Load more</button> },
            { value: 'holders', label: 'Holders', panel: 'Holders table' },
            { value: 'earnings', label: 'Earnings', panel: 'Earnings table' },
          ]}
        />
        <button type="button" tabIndex={-1}>
          Not a stop
        </button>
        <details>
          <summary>Fee split</summary>
          Half to the creator.
        </details>
        <div contentEditable suppressContentEditableWarning>
          Note
        </div>
      </Sheet>,
    );
    const order = ['Close', 'Trades', 'Load more', 'Fee split', 'Note'];
    const named = (name: string) =>
      [...document.querySelectorAll<HTMLElement>('[role="dialog"] *')].find(
        (el) => (el.getAttribute('aria-label') ?? el.textContent) === name,
      ) as HTMLElement;
    act(() => named('Close').focus());
    for (const name of [...order.slice(1), order[0] as string]) {
      fireEvent.keyDown(document.activeElement as Element, { key: 'Tab' });
      expect(
        (document.activeElement as HTMLElement).getAttribute('aria-label') ??
          document.activeElement?.textContent,
      ).toBe(name);
    }
    for (const name of [...order].reverse()) {
      fireEvent.keyDown(document.activeElement as Element, { key: 'Tab', shiftKey: true });
      expect(
        (document.activeElement as HTMLElement).getAttribute('aria-label') ??
          document.activeElement?.textContent,
      ).toBe(name);
    }
  });

  it('leaves a Tab that a control inside has already handled, or one with a modifier', () => {
    restore = mockReducedMotion(true);
    render(
      <Sheet open title="Note" onClose={() => {}}>
        <button
          type="button"
          onKeyDown={(event) => {
            // A widget that uses Tab itself, such as an editor indenting a line.
            if (event.key === 'Tab') event.preventDefault();
          }}
        >
          Editor
        </button>
        <button type="button">After</button>
      </Sheet>,
    );
    const editor = screen.getByRole('button', { name: 'Editor' });
    act(() => editor.focus());
    fireEvent.keyDown(editor, { key: 'Tab' });
    expect(document.activeElement).toBe(editor);
    const after = screen.getByRole('button', { name: 'After' });
    act(() => after.focus());
    for (const modifier of ['ctrlKey', 'altKey', 'metaKey']) {
      fireEvent.keyDown(after, { key: 'Tab', [modifier]: true });
      expect(document.activeElement, modifier).toBe(after);
    }
  });
});
