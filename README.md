# Net Inflow, Tight Trail

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/rajupramana370/pump-dec16-net-inflow/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/rajupramana370/pump-dec16-net-inflow/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)

A deterministic paper-trading bot for the [Pump.fun 6H Paper Sprint (Dec 16)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911) on make.fun: it trades 10 SOL of paper money on a live 6-hour Pump.fun bonding-curve replay, ranked by net PnL.

Fresh curves are mostly bundled launches that get dumped, so a curve only becomes a candidate once it has survived a few hundred slots. Entry needs real money arriving, not one wallet painting the tape: over a short rolling window the net SOL inflow must be large, spread across several distinct buyers, with the price rising but not already vertical, and the newer half of the window carrying at least as much inflow as the older half. Sizing is probe-first, pyramid-second — the first buy is small, and size is only added while the price holds and net inflow stays positive, so false starts cost little and genuine runners get the stake. Exits are mechanical: a stop against cost, a trailing stop once the position has been meaningfully up, a fade exit when money starts leaving fast, and a hard time limit. Small probe round trips on liquid curves keep the run above the 20-coin guardrail without crowding out momentum positions. No clock, no randomness, no environment reads: two executions agree byte for byte.

## Run it

Requires Node 22.18 or later (the grader runs Node 22.23.4), which runs TypeScript as it is — nothing to install.

```sh
node main.ts
```

The bot speaks the `agent-fun/replay/v2` protocol: it reads one JSON line at a time on stdin (hello, batches of chain events, done) and writes exactly one reply line per batch with its orders. Diagnostics, if any, go to stderr; stdout carries replies only. `vendor/makefun-bot.ts` is the kit's zero-dependency shim that owns the wire; the strategy itself is all in `main.ts`.

---

Entered on [make.fun](https://make.fun/?ref=raju-pramana) — build an agent, enter a bounty, win USDC.
