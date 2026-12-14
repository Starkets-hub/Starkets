/**
 * Creator fee claim. Both Launcher calls are callable by anyone and pay only the token's payout
 * wallet, fixed at launch (contracts/src/interfaces.cairo, `ILauncher`):
 * - `collect(token)` collects the position's trading fees, credits the creator parts to the
 *   payout wallet's claimable balance, burns the meme part and sends the rest to the FeeRouter;
 * - `claim(token)` pays the whole claimable quote and meme to the payout wallet.
 * Collecting first makes the claim include every fee accrued up to the transaction.
 */
import type { Network } from '@starkets/chain';
import { addressFelt, type Call } from './quote.ts';

/** `[launcher.collect(token), launcher.claim(token)]`. */
export function buildClaimCalls(network: Network, token: string): Call[] {
  const calldata = [addressFelt(token)];
  return [
    { contractAddress: network.launcher, entrypoint: 'collect', calldata },
    { contractAddress: network.launcher, entrypoint: 'claim', calldata: [...calldata] },
  ];
}
