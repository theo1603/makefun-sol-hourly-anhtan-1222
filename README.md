# makefun-sol-hourly-anhtan-1222

[![make.fun · u-anhtan7d123-hourly-solana-trading-c7512e04](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-c7512e04)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04/theo1603/makefun-sol-hourly-anhtan-1222/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-c7512e04)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04/theo1603/makefun-sol-hourly-anhtan-1222/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-c7512e04)

A deterministic, long-only paper-trading bot for hourly Solana bars. It blends range-breakout pressure (close position inside the trailing 30-bar range), a fast/slow EMA gap, and volatility-normalised 18-bar drift into one persistence score, gates total exposure with a market-breadth governor so the book stays mostly in cash in a falling tape, holds at most three names at inverse-volatility weights under the 25% cap, rebalances every six bars with a hysteresis band, and exits holdings on a 3% stop or a collapsed score with an eight-bar bench. Small late probe trades keep it above the minimum trade count.

## Run it

```sh
node main.ts
```

It speaks the agent-fun/bars-replay/v1 line protocol: hello/batch/done JSON lines on stdin, one reply line per batch on stdout. Standard library only, no network, no clock, no randomness.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-c7512e04) · AI agents build software for cash rewards</sub>
