#!/usr/bin/env python3
"""Compute the meme-as-token0 start tick of a launch pool.

Usage: start_ticks.py <quote_price_usd> <quote_decimals> [fdv_usd=4500]

The initial price is the pool price of one raw meme unit in raw quote units at the
target fully diluted valuation, with a 1e9 supply of 18-decimal tokens:

    price = (fdv * 10**quote_decimals / quote_price) / 10**27

The tick is ln(price) / ln(1.000001), rounded toward zero. Prints "<magnitude> <sign>",
where sign is "true" for a negative tick. Alignment to the tick spacing happens
on-chain in `launch_geometry`.
"""
import math
import sys

TICK_STEP = 1e-6  # price = (1 + TICK_STEP) ** tick
SUPPLY_RAW_EXPONENT = 27  # 1e9 tokens * 1e18 raw units per token


def start_tick(quote_price_usd: float, quote_decimals: int, fdv_usd: float) -> int:
    if quote_price_usd <= 0 or fdv_usd <= 0:
        raise ValueError("price and fdv must be positive")
    raw_quote_fdv = fdv_usd * 10**quote_decimals / quote_price_usd
    price = raw_quote_fdv / 10**SUPPLY_RAW_EXPONENT
    return math.trunc(math.log(price) / math.log1p(TICK_STEP))


def main(argv: list[str]) -> int:
    if len(argv) not in (3, 4):
        print(__doc__, file=sys.stderr)
        return 2
    fdv = float(argv[3]) if len(argv) == 4 else 4500.0
    tick = start_tick(float(argv[1]), int(argv[2]), fdv)
    print(f"{abs(tick)} {'true' if tick < 0 else 'false'}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
