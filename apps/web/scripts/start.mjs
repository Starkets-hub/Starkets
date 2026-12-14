// Serves the production build on port 3001 (the API keeps 3000) through the self-contained
// server that output 'standalone' writes. That server ships without the static files, so they
// are copied next to it first, the layout Next.js documents. Works the same on every platform.
import { cpSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** Copies .next/static and public/ beside the standalone server and returns its path. */
export function prepareStandalone(appDir) {
  const manifest = join(appDir, '.next', 'required-server-files.json');
  if (!existsSync(manifest)) {
    throw new Error('There is no production build; run pnpm --filter web build first.');
  }
  const { relativeAppDir } = JSON.parse(readFileSync(manifest, 'utf8'));
  const serverDir = join(appDir, '.next', 'standalone', relativeAppDir ?? '');
  const server = join(serverDir, 'server.js');
  if (!existsSync(server)) {
    throw new Error(
      'The build has no standalone server; keep output "standalone" in next.config.ts and build again.',
    );
  }
  replace(join(appDir, '.next', 'static'), join(serverDir, '.next', 'static'));
  if (existsSync(join(appDir, 'public'))) {
    replace(join(appDir, 'public'), join(serverDir, 'public'));
  }
  return server;
}

function replace(from, to) {
  rmSync(to, { recursive: true, force: true });
  cpSync(from, to, { recursive: true });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let server;
  try {
    server = prepareStandalone(fileURLToPath(new URL('..', import.meta.url)));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
  // Fixed, so a PORT exported for the API cannot move the web app onto it.
  process.env.PORT = '3001';
  // Every interface, as next start does; a HOSTNAME a shell sets for itself is not an address.
  process.env.HOSTNAME = '0.0.0.0';
  // The standalone server sends no telemetry; this keeps it so if that ever changes.
  process.env.NEXT_TELEMETRY_DISABLED = '1';
  await import(pathToFileURL(server).href);
}
