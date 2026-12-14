import { GeistMono } from 'geist/font/mono';
import { GeistSans } from 'geist/font/sans';
import type { Metadata } from 'next';
import { connection } from 'next/server';
import type { ReactNode } from 'react';
import './globals.css';

export const metadata: Metadata = {
  title: 'Starkets',
};

export default async function RootLayout({ children }: { children: ReactNode }) {
  // Every page renders on request, so its scripts carry that request's policy nonce.
  await connection();
  return (
    <html lang="en" className={`${GeistSans.variable} ${GeistMono.variable}`}>
      <body className="bg-bg font-sans text-14 text-fg-1 antialiased">{children}</body>
    </html>
  );
}
