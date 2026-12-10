/** `pnpm --filter api openapi`: regenerates the committed `openapi.json`. */
import { writeFileSync } from 'node:fs';
import { OPENAPI_PATH, renderOpenApi } from './openapi.ts';

writeFileSync(OPENAPI_PATH, renderOpenApi());
