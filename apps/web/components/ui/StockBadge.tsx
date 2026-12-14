import { cx } from './cx.ts';
import { Tooltip } from './Tooltip.tsx';

/** The provenance line every stock badge carries, verbatim (spec 5.8). */
export const STOCK_PROVENANCE =
  'Ondo Global Markets token · bridged 1:1 via StarkGate · issuer-redeemable on origin chain';

/** Every stock badge also says this (spec 6.4). */
export const ISSUER_CONTROLS = 'Issuer controls apply';

/**
 * The gold mark of a real stock asset. Gold means only that, so the mark lives here and nowhere
 * else; a stock card in a picker can show it next to its own label.
 */
export function StockMark({ className }: { className?: string | undefined }) {
  return (
    <span
      aria-hidden="true"
      className={cx('inline-block size-1.5 rotate-45 bg-stock', className)}
    />
  );
}

export interface StockBadgeProps {
  /** The stock token's ticker, such as NVDAon. */
  ticker: string;
  className?: string | undefined;
}

/** A stock token's badge: the gold mark and the ticker, with its provenance in a tooltip. */
export function StockBadge({ ticker, className }: StockBadgeProps) {
  return (
    <Tooltip
      content={
        <>
          <span className="block">{STOCK_PROVENANCE}</span>
          <span className="mt-1 block text-fg-2">{ISSUER_CONTROLS}</span>
        </>
      }
    >
      <button
        type="button"
        aria-label={`${ticker} stock token`}
        className={cx(
          'inline-flex h-6 cursor-help items-center gap-1.5 rounded-full border border-stock/30 bg-stock/10 px-2 font-mono text-12 text-stock',
          className,
        )}
      >
        <StockMark />
        {ticker}
      </button>
    </Tooltip>
  );
}
