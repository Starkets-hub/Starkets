import { vi } from 'vitest';

/**
 * Replaces window.matchMedia so `(prefers-reduced-motion: reduce)` matches or not. Returns the
 * restore function.
 */
export function mockReducedMotion(reduce: boolean): () => void {
  const original = window.matchMedia;
  const matchMedia = vi.fn((query: string) => ({
    matches: reduce && query.includes('prefers-reduced-motion: reduce'),
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(() => false),
  }));
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: matchMedia,
  });
  return () => {
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: original,
    });
  };
}
