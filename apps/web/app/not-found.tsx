import Link from 'next/link';

export default function NotFound() {
  return (
    <main className="mx-auto flex min-h-dvh max-w-page flex-col justify-center gap-2 px-4 md:px-gutter">
      <h1 className="text-20 font-semibold">Page not found</h1>
      <p className="text-fg-2">
        This address leads nowhere. Check it for typos, or go back to the{' '}
        <Link href="/" className="text-fg-1 underline underline-offset-4">
          markets
        </Link>
        .
      </p>
    </main>
  );
}
