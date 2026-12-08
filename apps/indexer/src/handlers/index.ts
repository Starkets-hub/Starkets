/**
 * The indexer's handlers, built from one set of dependencies. They share nothing at runtime:
 * each owns its tables and keeps only range-local state, which `prepare` and `rebuild` reset.
 * The Points rollback is among them, so no poller built from this list can roll the chain back
 * without rolling the Points ledger back with it.
 */

import { createPointsRollbackHandler } from '../points.ts';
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
    createPointsRollbackHandler(),
  ];
}
