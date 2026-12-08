/**
 * Event and entry point selectors. An event selector is `sn_keccak` of the Cairo event name, the
 * first key of every event a `#[derive(starknet::Event)]` enum variant emits; the tracked ones
 * are computed once, at module load.
 *
 * A name is not unique across contracts: Ekubo Core and the TradeRouter both emit `Swapped`,
 * and ERC20 and ERC721 both emit `Transfer`. Decoders therefore dispatch on the emitter too.
 */
import { hash } from 'starknet';

const EVENT_NAMES = [
  // Launcher
  'TokenLaunched',
  'FeesCollected',
  'Claimed',
  'GradArmed',
  'GradReset',
  'Graduated',
  // FeeRouter
  'Notified',
  'Split',
  'StageAdvanced',
  'ProtocolConverted',
  'BuybackBurned',
  'FeeWalletsUpdated',
  'PlatformTokenSet',
  // QuoteRegistry
  'QuoteProposed',
  'QuoteExecuted',
  'QuoteCancelled',
  'QuoteEnabled',
  // TradeRouter and Ekubo Core
  'Swapped',
  // Ekubo Core
  'PoolInitialized',
  'PositionUpdated',
  // ERC20 (LaunchToken) and ERC721 (Ekubo Positions NFT)
  'Transfer',
] as const;

export type EventName = (typeof EVENT_NAMES)[number];

/**
 * `sn_keccak` of an event or entry point name, as `0x` plus 64 lowercase hex digits. View calls
 * (`starknet_call`) name their entry point by this selector.
 */
export function selectorOf(name: string): string {
  return `0x${BigInt(hash.getSelectorFromName(name)).toString(16).padStart(64, '0')}`;
}

/** Selector of each tracked event name, as `0x` plus 64 lowercase hex digits. */
export const SELECTORS: Readonly<Record<EventName, string>> = Object.freeze(
  Object.fromEntries(EVENT_NAMES.map((name) => [name, selectorOf(name)])) as Record<
    EventName,
    string
  >,
);
