import { describe, expect, it } from 'vitest';
import * as trade from '../src/index.ts';

describe('package entry point', () => {
  it('exports the trade API and keeps the calldata encoders internal', () => {
    expect(Object.keys(trade).sort()).toEqual(
      [
        'MAX_HOPS',
        'QUOTE_MAX_AGE_MS',
        'QuoteError',
        'UNKNOWN_REVERT_MESSAGE',
        'autoSlippageBps',
        'buildLaunchCalls',
        'buildPoolGraph',
        'buildSwapCalls',
        'explainRevert',
        'findRoute',
        'formatUnits',
        'isQuoteFresh',
        'jsonRpcQuoteRpc',
        'launchedTokenFromReceipt',
        'minOut',
        'parseUnits',
        'poolKeyFromApi',
        'quoteExactIn',
        'quoteExactOut',
        'randomSalt',
        'validateLaunch',
      ].sort(),
    );
  });
});
