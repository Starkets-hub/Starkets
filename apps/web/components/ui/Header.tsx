'use client';

import { List } from '@phosphor-icons/react/dist/ssr/List';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { type ReactNode, useState } from 'react';
import { cx } from './cx.ts';
import { Sheet } from './Sheet.tsx';

/** The sections of the app. Agents leads to a placeholder until its own plan replaces it. */
export const SECTIONS = [
  { href: '/', label: 'Explore' },
  { href: '/launch', label: 'Launch' },
  { href: '/stocks', label: 'Stocks' },
  { href: '/portfolio', label: 'Portfolio' },
  { href: '/agents', label: 'Agents' },
] as const;

/** Whether a section is the current one: Explore is the home page, the others their subtree. */
function isCurrent(href: string, pathname: string): boolean {
  if (href === '/') return pathname === '/';
  return pathname === href || pathname.startsWith(`${href}/`);
}

export interface HeaderProps {
  /** The token search. */
  search?: ReactNode;
  /** The wallet button. */
  wallet?: ReactNode;
}

/**
 * The floating header of spec 5.9.4: a bar inset from the page edges, not glued to them, with
 * the wordmark, the sections, the search and the wallet. On small screens the sections move into
 * a sheet. Blur is used here and on sheets only.
 */
export function Header({ search, wallet }: HeaderProps) {
  const pathname = usePathname() ?? '/';
  const [menu, setMenu] = useState(false);

  return (
    <header className="sticky top-0 z-30 px-4 pt-3 md:px-gutter md:pt-4">
      <div className="mx-auto flex h-14 max-w-page items-center gap-2 rounded-full border border-line bg-surface-1/80 pr-2 pl-5 shadow-[inset_0_1px_0_var(--color-line-hover)] backdrop-blur-md md:gap-6">
        <Link
          href="/"
          aria-label="Starkets home"
          className="shrink-0 text-16 font-semibold text-fg-1"
        >
          Starkets
        </Link>
        <nav aria-label="Main" className="hidden md:block">
          <ul className="flex items-center gap-1">
            {SECTIONS.map((section) => {
              const current = isCurrent(section.href, pathname);
              return (
                <li key={section.href}>
                  <Link
                    href={section.href}
                    aria-current={current ? 'page' : undefined}
                    className={cx(
                      'inline-flex h-9 items-center rounded-full px-3 text-14 font-medium',
                      current ? 'bg-surface-3 text-fg-1' : 'text-fg-2 hover:text-fg-1',
                    )}
                  >
                    {section.label}
                  </Link>
                </li>
              );
            })}
          </ul>
        </nav>
        <div className="ml-auto flex min-w-0 items-center gap-2">
          {search}
          {wallet}
          <button
            type="button"
            aria-label="Menu"
            aria-haspopup="dialog"
            aria-expanded={menu}
            onClick={() => setMenu(true)}
            className="inline-flex size-10 shrink-0 items-center justify-center rounded-full text-fg-2 transition-transform duration-hover ease-standard hover:bg-surface-3 hover:text-fg-1 active:scale-98 md:hidden"
          >
            <List size={20} weight="light" aria-hidden="true" />
          </button>
        </div>
      </div>
      <Sheet open={menu} onClose={() => setMenu(false)} title="Menu">
        <nav aria-label="Sections">
          <ul className="flex flex-col gap-1">
            {SECTIONS.map((section) => {
              const current = isCurrent(section.href, pathname);
              return (
                <li key={section.href}>
                  <Link
                    href={section.href}
                    aria-current={current ? 'page' : undefined}
                    onClick={() => setMenu(false)}
                    className={cx(
                      'flex h-12 items-center rounded-input px-3 text-16 font-medium',
                      current ? 'bg-surface-3 text-fg-1' : 'text-fg-2 hover:text-fg-1',
                    )}
                  >
                    {section.label}
                  </Link>
                </li>
              );
            })}
          </ul>
        </nav>
      </Sheet>
    </header>
  );
}
