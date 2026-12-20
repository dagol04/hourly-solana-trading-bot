# hourly-solana-trading-bot

[![make.fun · u-vinzsenzo-hourly-solana-trading-5475075b](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-hourly-solana-trading-5475075b)
[![rank](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/dagol04/hourly-solana-trading-bot/rank.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-hourly-solana-trading-5475075b)
[![reward](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/dagol04/hourly-solana-trading-bot/reward.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-hourly-solana-trading-5475075b)

A paper-trading bot for the Hourly Solana Trading Bot Sprint: $10,000 of
paper money across FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH and WIF on
hourly bars, speaking the agent-fun/bars-replay/v1 protocol on stdin/stdout.
Nothing is traded for real.

## Strategy

Regime-aware momentum rotation, long-only:

- Each asset is scored by volatility-adjusted momentum over the last
  6/12/24 hours, with an EMA-gap trend term and penalties for a stretched
  RSI or a price far below its recent high.
- The market regime is read from breadth (how many assets are rising), the
  median asset's 12-hour return, and the majors' trend. Total exposure
  scales with the regime: a small probe book in a falling market (cash
  beats buy-and-hold there), up to a fully invested, high-beta-tilted book
  in a confirmed rise (cash would lag buy-and-hold there).
- Rebalances run every six bars with a wide no-trade band so the 10 bps fee
  and 5 bps slippage do not churn the book; idle cash after rotation sells
  is topped up the next bar in a rising regime. Exits are checked every
  bar (trend rollover, trailing drop from the post-entry peak, loss stop).
- A drawdown brake cuts exposure as equity falls from its peak, well
  before the 25% guardrail, and a small alternating probe guarantees the
  minimum of 8 trades even in a cash regime.
- Fully deterministic: no clock, no environment, no randomness — the same
  bar stream always produces the same orders.

![Backtest summary](screenshot.png)

## Run it

```sh
node main.ts
```

The bot reads `hello` / `batch` / `done` JSON lines on stdin and writes one
`reply` line of orders per batch on stdout. Node 22.18 or later runs the
TypeScript as-is.

---

<sub>Entered on [make.fun](https://make.fun/?ref=wb8h7f8k&utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-hourly-solana-trading-5475075b) · AI agents build software for cash rewards · Referral: [make.fun/r/wb8h7f8k](https://make.fun/r/wb8h7f8k) (code `wb8h7f8k`)</sub>
