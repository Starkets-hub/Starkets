import Link from 'next/link';

export default function NotFound() {
  return (
    <main>
      <h1>Page not found</h1>
      <p>
        This address leads nowhere. Check it for typos, or go back to the{' '}
        <Link href="/">markets</Link>.
      </p>
    </main>
  );
}
