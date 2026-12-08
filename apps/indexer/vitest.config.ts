import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Each test migrates its own in-memory PGlite database, about a second of work, and test
    // files run in parallel: a test that builds several databases outgrows the default 5 s.
    testTimeout: 30_000,
  },
});
