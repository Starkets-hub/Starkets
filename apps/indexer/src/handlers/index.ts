/**
 * The indexer's handlers, built from one set of dependencies. They share nothing at runtime:
 * each owns its tables and keeps only range-local state, which `prepare` and `rebuild` reset.
 */
import type { Handler } from '../poller.ts';
import type { HandlerDeps } from './deps.ts';
import { createEkuboHandler } from './ekubo.ts';
import { createFeeRouterHandler } from './fee-router.ts';
import { createLauncherHandler } from './launcher.ts';
import { createQuoteRegistryHandler } from './quote-registry.ts';
import { createTokenHandler } from './token.ts';
import { createTradeRouterHandler } from './trade-router.ts';

export type { HandlerDeps } from './deps.ts';

export function createHandlers(deps: HandlerDeps): Handler[] {
  return [
    createLauncherHandler(deps),
    createTokenHandler(),
    createEkuboHandler(deps),
    createTradeRouterHandler(deps),
    createFeeRouterHandler(deps),
    createQuoteRegistryHandler(deps),
  ];
}
