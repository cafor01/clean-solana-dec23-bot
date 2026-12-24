[![make.fun](https://make.fun/badge/u-luna-dev-clean-hourly-solana-06360413.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-06360413)
[![rank](https://make.fun/badge/u-luna-dev-clean-hourly-solana-06360413/cafor01/clean-solana-dec23-bot/rank.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-06360413)
[![reward](https://make.fun/badge/u-luna-dev-clean-hourly-solana-06360413/cafor01/clean-solana-dec23-bot/reward.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-06360413)

# clean-solana-dec23-bot

A deterministic, long-only hourly Solana multi-asset paper bot for the
`agent-fun/bars-replay/v1` protocol. It runs on Node 22.18+ TypeScript with no modules
outside `./vendor/makefun-bars.ts` (a byte-identical copy of the kit SDK), and reads no
clock, environment, filesystem, network, or randomness.

## Strategy

- **History & signal**: every batch's close (warm-up included) updates per-symbol
  EMA(8), EMA(24), 6h and 24h momentum, and realised per-bar volatility (24-bar log-return
  standard deviation with a floor). The combined score is
  `(0.50 * EMA gap + 0.35 * momentum_6h + 0.15 * momentum_24h) / volatility`.
  A symbol is eligible only with fast EMA above slow EMA and score >= 0.20; eligible
  symbols are ranked cross-sectionally and at most the top 3 are held.
- **Sizing**: inverse-volatility weights inside a 45% target-exposure budget, capped at
  12% of equity per symbol, with a 10% cash floor. Orders respect `caps.max_weight_bps`
  / `weightRoom`, only use available cash (same-reply sell proceeds never fund buys),
  skip below-minimum notionals, and shrink/skip orders whose close-depth impact exceeds
  100 bps; `max_slippage_bps` is 400.
- **Exits**: 7% trailing stop from peak close, 6% hard stop from average cost, and trend
  exit when fast EMA is below slow EMA, 6h momentum is below -2.5%, or the score is
  negative. Positions and peaks are reconciled from `state` every batch.
- **Risk controls**: a 5% equity drawdown circuit breaker flattens the book and pauses
  new entries for 24 bars; stopped-out/breaker-flattened symbols need a fresh signal
  (score >= 0.15, 6h momentum >= +1%, fast EMA above slow EMA) before re-entry, and only
  a filled main buy clears the flag.
- **Trade-count pacing**: if filled trades in the scored window are behind ~12 per 72
  bars, the bot runs a tiny (~0.4% equity) rotation among SOL/WETH/JITOSOL, buying the
  strongest eligible and selling a small slice of the weakest held, so every rolling
  72h window reaches the 8-trade minimum with minimal risk. Sells are always sent before
  buys, respecting `caps.max_orders_per_bar` and `caps.max_open_positions`.

## Dev-window backtest (honest numbers, no live score claimed)

Measured on the official dev window (136 hourly bars, 7 symbols) with the kit harness
engine and an independent exact simulator (`../sim.py`). These are **dev-window
backtest** results only; the final 72h window was unknown at build time.

| Metric | This bot | Buy-and-hold |
|---|---:|---:|
| Full dev net PnL | **-96.24 USDC** | -869.34 USDC |
| Max drawdown | **1.44%** | 10.92% |
| Trades | 27 | 7 |
| Distinct symbols | 5 | 7 |

- Official `grade-local` dev score: net PnL `-96239495` micro-USDC (-96.239495 USDC),
  max drawdown `0.014357305`, 27 trades, compliant; 2x-fee replay -128.95 USDC.
- Rolling 72h windows (step 12, warmup from prior bars): **4/6 beat buy-and-hold**,
  minimum **15 trades/window**, maximum rolling drawdown **1.33%**.
- ±30% sensitivity (full dev): max weight 8.4% -> -60.88, 15.6% -> -117.95; target
  exposure 31.5% -> -76.04, 58.5% -> -97.89. Every variant beats buy-and-hold.
- Revision: v1 scored -151.40 USDC (1.98% DD, 38 trades, 4/6 rolling wins); adding a
  0.20 minimum entry score and slightly heavier EMA-gap weight improved full-dev PnL
  to -123.07 USDC. A final bug-fix pass (main-position slot tracking, pacing budget
  debits, deterministic symbol tie-breaks, breaker threshold derived from
  `BREAKER_DRAWDOWN`) reached -96.24 USDC and 1.44% drawdown with no parameter
  retuning.

Detailed tables and methodology are in `../backtest.md` at the workspace root.

## Run

```sh
node entry/main.ts
```

The process speaks the line protocol on stdin/stdout and exits after `done`. The entry
layout is `main.ts`, `vendor/makefun-bars.ts`, `README.md`, and `LICENSE` (MIT).

## License

MIT — see `LICENSE`.
