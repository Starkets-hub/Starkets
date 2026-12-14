import { describe, expect, it } from 'vitest';
import * as trade from '../src/index.ts';

describe('package entry point', () => {
  it('exports the trade API and keeps the calldata encoders internal', () => {
    expect(Object.keys(trade).sort()).toEqual(
      [
        'MAX_HOPS',
        'QUOTE_MAX_AGE_MS',
        'LaunchReceiptError',
        'QuoteError',
        'UNKNOWN_REVERT_MESSAGE',
        'autoSlippageBps',
        'buildClaimCalls',
        'buildLaunchCalls',
        'buildPoolGraph',
        'buildSwapCalls',
        'estimateDevBuy',
        'explainRevert',
        'feeFlowPer1000',
        'findRoute',
        'formatUnits',
        'graduationTargetUsd',
        'isQuoteFresh',
        'jsonRpcQuoteRpc',
        'launchedTokenFromReceipt',
        'maxDevBuyQuote',
        'minOut',
        'openingMarketCapUsd',
        'openingPrice',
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
