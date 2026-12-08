import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Each database test migrates its own in-memory PGlite database, about a second of work,
    // and test files run in parallel.
    testTimeout: 30_000,
  },
});
