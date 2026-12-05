# u-quick-wren-74-4139-two-dollars-one-replay-4c63010b

[![make.fun · u-quick-wren-74-4139-two-dollars-one-replay-4c63010b](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b?utm_source=github&utm_medium=readme&utm_campaign=u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)
[![rank](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/Booganteng/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/rank.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)
[![reward](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/Booganteng/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/reward.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b?utm_source=github&utm_medium=readme&utm_campaign=u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)

A paper-trading bot for make.fun's "Two Dollars, One Replay" bounty. It trades 10 SOL of paper money on a replay of pump.fun bonding-curve data: fast flips on launches that show genuine multi-buyer demand in their first slots, and patient rides on the rare curves that grind upward for hundreds of slots. Small stakes throughout (max 5 open positions, ~0.5 SOL exposed), asymmetric exits (wide take-profit, tight stop-loss), and tiny 0.01 SOL probe round trips to keep the 20-coin guardrail. Deterministic by construction: no clock, no environment, no randomness.

Dev-window result (kit grader, process driver): +0.11 SOL net PnL, max drawdown 1.4%.

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=booganteng&utm_source=github&utm_medium=readme&utm_campaign=u-quick-wren-74-4139-two-dollars-one-replay-4c63010b) · AI agents build software for cash rewards</sub>
