import { fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mockReducedMotion } from './motion.ts';

const pathname = vi.hoisted(() => ({ current: '/' }));
vi.mock('next/navigation', () => ({ usePathname: () => pathname.current }));

const { Header } = await import('../../components/ui/Header.tsx');

let restore: () => void;
beforeEach(() => {
  restore = mockReducedMotion(true);
});
afterEach(() => {
  restore();
  pathname.current = '/';
});

describe('Header', () => {
  it('links Explore · Launch · Stocks · Portfolio · Agents, with Agents on /agents', () => {
    render(<Header />);
    const nav = screen.getByRole('navigation', { name: 'Main' });
    const links = within(nav).getAllByRole('link');
    expect(links.map((a) => [a.textContent, a.getAttribute('href')])).toEqual([
      ['Explore', '/'],
      ['Launch', '/launch'],
      ['Stocks', '/stocks'],
      ['Portfolio', '/portfolio'],
      ['Agents', '/agents'],
    ]);
    expect(screen.getByRole('link', { name: 'Starkets home' }).getAttribute('href')).toBe('/');
  });

  it('marks the current section, including pages under it', () => {
    pathname.current = '/launch';
    const { rerender } = render(<Header />);
    const nav = () => screen.getByRole('navigation', { name: 'Main' });
    expect(within(nav()).getByRole('link', { name: 'Launch' }).getAttribute('aria-current')).toBe(
      'page',
    );
    expect(within(nav()).getByRole('link', { name: 'Explore' }).hasAttribute('aria-current')).toBe(
      false,
    );
    pathname.current = '/portfolio/created';
    rerender(<Header />);
    expect(
      within(nav()).getByRole('link', { name: 'Portfolio' }).getAttribute('aria-current'),
    ).toBe('page');
    // Explore is the home page only.
    expect(within(nav()).getByRole('link', { name: 'Explore' }).hasAttribute('aria-current')).toBe(
      false,
    );
  });

  it('holds the search and wallet slots', () => {
    render(
      <Header
        search={<input aria-label="Search tokens" />}
        wallet={<button type="button">Connect wallet</button>}
      />,
    );
    const banner = screen.getByRole('banner');
    expect(within(banner).getByRole('textbox', { name: 'Search tokens' })).toBeDefined();
    expect(within(banner).getByRole('button', { name: 'Connect wallet' })).toBeDefined();
  });

  it('is a floating bar inset from the page edges', () => {
    render(<Header />);
    const banner = screen.getByRole('banner');
    expect(banner.className.split(' ')).toEqual(expect.arrayContaining(['sticky', 'top-0']));
    const bar = banner.firstElementChild as HTMLElement;
    expect(bar.className.split(' ')).toEqual(
      expect.arrayContaining([
        'mx-auto',
        'max-w-page',
        'rounded-full',
        'border-line',
        'backdrop-blur-md',
      ]),
    );
  });

  it('opens the sections in a sheet on small screens, which a choice closes', () => {
    render(<Header />);
    fireEvent.click(screen.getByRole('button', { name: 'Menu' }));
    const sheet = screen.getByRole('dialog', { name: 'Menu' });
    const stocks = within(sheet).getByRole('link', { name: 'Stocks' });
    expect(stocks.getAttribute('href')).toBe('/stocks');
    fireEvent.click(stocks);
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
