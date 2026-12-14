import type { ReactElement } from 'react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('geist/font/sans', () => ({
  GeistSans: { variable: 'geist-sans-variable', className: 'geist-sans' },
}));
vi.mock('geist/font/mono', () => ({
  GeistMono: { variable: 'geist-mono-variable', className: 'geist-mono' },
}));
const connection = vi.fn(async () => {});
vi.mock('next/server', () => ({ connection }));

const { default: RootLayout } = await import('../app/layout.tsx');

describe('root layout', () => {
  it('loads both Geist families from the local package and paints the page with the tokens', async () => {
    const html = (await RootLayout({ children: null })) as ReactElement<{
      className: string;
      children: ReactElement<{ className: string }>;
    }>;
    expect(html.props.className.split(' ')).toEqual(
      expect.arrayContaining(['geist-sans-variable', 'geist-mono-variable']),
    );
    expect(html.props.children.props.className.split(' ')).toEqual(
      expect.arrayContaining(['bg-bg', 'text-fg-1', 'font-sans']),
    );
  });

  it('renders on request, so every page gets its own nonce', async () => {
    await RootLayout({ children: null });
    expect(connection).toHaveBeenCalled();
  });
});
