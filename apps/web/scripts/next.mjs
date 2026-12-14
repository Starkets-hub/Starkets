// Runs the Next.js CLI with its telemetry turned off. Setting the variable here, rather than in
// the package scripts, works the same in every shell, and unlike `next telemetry disable` it
// never writes the user's global Next.js settings. Child processes Next.js starts inherit it.
import { createRequire } from 'node:module';

process.env.NEXT_TELEMETRY_DISABLED = '1';
createRequire(import.meta.url)('next/dist/bin/next');
