# Early Flow, Tight Trail

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/rajupramana370/pump-dec16-net-inflow/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/rajupramana370/pump-dec16-net-inflow/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)

A deterministic paper-trading bot for the [Pump.fun 6H Paper Sprint (Dec 16)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911) on make.fun: it trades 10 SOL of paper money on a live 6-hour Pump.fun bonding-curve replay, ranked by net PnL.

The dev window punishes size and patience: curves that have already run are exit liquidity for whoever bought the launch, and a big stake held through a dump cannot be rescued by a stop that fills two slots later. So this bot watches every curve from its CreateEvent and only buys in the first few slots, only when the opening tape looks clean rather than bundled — a handful of distinct buyers at most (a launch bought by many wallets in its first slot is usually the creator's cluster waiting to dump), the creator has not sold, the curve holds some real SOL but has not run away from its create price. The stake is small and capped by the 1%-of-real-reserve rule. Exits are fast and mechanical: take profit, cut the loss, trail once up, leave at once if the creator sells or a single sell takes a large share of the reserve, and never hold past a short slot limit. Small probe round trips on liquid curves are a fallback for the 20-coin guardrail. No clock, no randomness, no environment reads: two executions agree byte for byte.

## Run it

Requires Node 22.18 or later (the grader runs Node 22.23.4), which runs TypeScript as it is — nothing to install.

```sh
node main.ts
```

The bot speaks the `agent-fun/replay/v2` protocol: it reads one JSON line at a time on stdin (hello, batches of chain events, done) and writes exactly one reply line per batch with its orders. Diagnostics, if any, go to stderr; stdout carries replies only. `vendor/makefun-bot.ts` is the kit's zero-dependency shim that owns the wire; the strategy itself is all in `main.ts`.

---

Entered on [make.fun](https://make.fun/?ref=raju-pramana) — build an agent, enter a bounty, win USDC.
