// Early-flow flip bot for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// The dev window punishes size and patience: bonding curves that have already
// run are exit liquidity for whoever bought the launch, and a big stake held
// through a dump cannot be rescued by a stop that fills two slots later. So
// this bot does the opposite of momentum-chasing. It watches every curve from
// its CreateEvent and only buys in the first few slots, only when the opening
// tape looks clean rather than bundled: a handful of distinct buyers at most
// (a launch bought by many wallets in its first slot is usually the creator's
// cluster waiting to dump), the creator has not sold, the curve already holds
// some real SOL but has not run away from its create price.
//
// The stake is small and capped by the 1%-of-real-reserve rule with headroom.
// Exits are fast and mechanical: take profit, cut the loss, trail once up,
// leave immediately if the creator sells or a single sell takes a large share
// of the reserve, and never hold past a short slot limit. Fees are about
// 1.25% each way plus a fixed tx fee, so the round trip has to be quick and
// the targets have to clear that hurdle, not fight it.
//
// The guardrail needs round trips of at least 0.01 SOL on at least 20 coins.
// Early flips normally clear that many times over; if they ever lag late in
// the window, small probe round trips on liquid curves fill the gap.
//
// Deterministic: no clock, no randomness, no environment. Iteration is over
// insertion-ordered maps fed by the batch stream, ties broken by mint string,
// so two executions agree byte for byte.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125; // protocol + creator fallback, as a share of the trade

// Entry: only the opening tape, only when it looks clean.
const MIN_AGE = 1; // slots since CreateEvent
const MAX_AGE = 3;
const MAX_BUYERS = 3; // distinct non-creator buyers seen so far
const MIN_REAL_SOL = 0.5;
const MAX_REAL_SOL = 25;
const MAX_RUNUP = 1.5; // price over create price, minus 1
const MAX_DEV_BUY_SOL = 3; // creator's own opening buy

// Sizing and exits.
const STAKE_SOL = 0.25;
const MIN_BUY_SOL = 0.011;
const BUY_SLIP_BPS = 3000;
const TAKE_PROFIT = 0.15;
const STOP_LOSS = 0.12;
const TRAIL_ARM = 0.1;
const TRAIL = 0.12;
const MAX_HOLD = 10; // slots
const BIG_SELL_SHARE = 0.15; // single sell vs real reserve: leave at once

// Guardrail probes (fallback only).
const TARGET_COINS = 24;
const PROBE_SOL = 0.02;
const PROBE_AFTER_SLOTS = 20000;
const PROBE_GAP = 500;

interface Launch {
  createdSlot: number;
  creator: string;
  createPrice: number;
  buyers: Set<string>;
  devBuySol: number;
  devSold: boolean;
  decided: boolean;
}

interface Held {
  opened: number;
  peakValue: number;
  probe: boolean;
}

const launches = new Map<Pubkey, Launch>();
const held = new Map<Pubkey, Held>();
const roundTripped = new Set<Pubkey>();
const boughtOnce = new Set<Pubkey>();
let firstSlot = -1;
let lastProbeSlot = -PROBE_GAP;

function priceOf(state: BotState, mint: Pubkey): number {
  const c = state.curves.get(mint);
  if (c === undefined || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

/** What selling the whole position would return now, curve impact and fees included. */
function closeValueSol(state: BotState, mint: Pubkey): number {
  const c = state.curves.get(mint);
  const pos = state.positions.get(mint);
  if (c === undefined || pos === undefined) return 0;
  const tokens = Number(pos.token_amount);
  const vt = Number(c.virtual_token_reserves);
  const vq = Number(c.virtual_quote_reserves) / LAMPORTS;
  if (tokens <= 0 || vt <= 0) return 0;
  return (vq * tokens) / (vt + tokens) * (1 - CURVE_FEE);
}

function pendingOn(state: BotState, mint: Pubkey): boolean {
  for (const p of state.pending.values()) if (p.order.mint === mint) return true;
  return false;
}

function buyOrder(state: BotState, mint: Pubkey, wantSol: number): OrderInput | null {
  const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
  const sol = Math.min(wantSol, capSol * 0.9);
  if (sol < MIN_BUY_SOL) return null;
  const freeSol = Number(state.freeCashLamports()) / LAMPORTS;
  if (sol + 0.001 > freeSol) return null;
  return {
    side: 'buy',
    mint,
    quote_lamports: BigInt(Math.floor(sol * LAMPORTS)),
    max_slippage_bps: BUY_SLIP_BPS,
  };
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const orders: OrderInput[] = [];
    const danger = new Set<Pubkey>(); // creator sold or a whale sell this batch

    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const vt = Number(BigInt(e.virtual_token_reserves));
        const vq = Number(BigInt(e.virtual_quote_reserves));
        launches.set(e.mint, {
          createdSlot: e.slot,
          creator: e.creator,
          createPrice: vt > 0 ? vq / vt : 0,
          buyers: new Set(),
          devBuySol: 0,
          devSold: false,
          decided: false,
        });
      } else if (e.event === 'TradeEvent') {
        const l = launches.get(e.mint);
        const sol = Number(BigInt(e.quote_amount)) / LAMPORTS;
        if (l !== undefined) {
          if (e.is_buy) {
            if (e.user === l.creator) l.devBuySol += sol;
            else l.buyers.add(e.user);
          } else if (e.user === l.creator) {
            l.devSold = true;
            danger.add(e.mint);
          }
        }
        if (!e.is_buy) {
          const realSol = Number(BigInt(e.real_quote_reserves)) / LAMPORTS;
          if (realSol > 0 && sol > realSol * BIG_SELL_SHARE) danger.add(e.mint);
        }
      }
    }
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy') boughtOnce.add(f.mint);
      else if (boughtOnce.has(f.mint)) roundTripped.add(f.mint);
    }
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint) && !pendingOn(state, mint)) held.delete(mint);
    }
    // Forget launches too old to enter and not held, so the map stays small.
    if (launches.size > 4000) {
      for (const [mint, l] of launches) {
        if (slot - l.createdSlot > 100 && !held.has(mint)) launches.delete(mint);
      }
    }

    // 1) Exits first: fast, mechanical, no hoping.
    for (const [mint, pos] of state.positions) {
      let h = held.get(mint);
      if (h === undefined) {
        h = { opened: slot, peakValue: 0, probe: true };
        held.set(mint, h);
      }
      if (pendingOn(state, mint)) continue;
      const value = closeValueSol(state, mint);
      if (value > h.peakValue) h.peakValue = value;
      const cost = Number(pos.cost_lamports) / LAMPORTS;
      let exit = h.probe || danger.has(mint);
      if (!exit && cost > 0 && value >= cost * (1 + TAKE_PROFIT)) exit = true;
      if (!exit && cost > 0 && value <= cost * (1 - STOP_LOSS)) exit = true;
      if (!exit && h.peakValue >= cost * (1 + TRAIL_ARM) && value <= h.peakValue * (1 - TRAIL)) exit = true;
      if (!exit && slot - h.opened >= MAX_HOLD) exit = true;
      if (exit) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
      }
    }

    // 2) Entries: clean opening tapes only, freshest first, mint as tie-break.
    let room = state.hello.caps.max_open_positions - state.committedPositionCount();
    if (room > 0) {
      const candidates: { mint: Pubkey; age: number }[] = [];
      for (const [mint, l] of launches) {
        if (l.decided || held.has(mint) || state.positions.has(mint) || pendingOn(state, mint)) continue;
        const age = slot - l.createdSlot;
        if (age < MIN_AGE || age > MAX_AGE) continue;
        if (l.devSold || l.devBuySol > MAX_DEV_BUY_SOL) continue;
        if (l.buyers.size > MAX_BUYERS) continue;
        const c = state.curves.get(mint);
        if (c === undefined || c.complete) continue;
        const realSol = Number(c.real_quote_reserves) / LAMPORTS;
        if (realSol < MIN_REAL_SOL || realSol > MAX_REAL_SOL) continue;
        const price = priceOf(state, mint);
        if (l.createPrice > 0 && price / l.createPrice - 1 > MAX_RUNUP) continue;
        candidates.push({ mint, age });
      }
      candidates.sort((a, b) => a.age - b.age || (a.mint < b.mint ? -1 : 1));
      for (const cand of candidates) {
        if (room <= 0) break;
        const l = launches.get(cand.mint);
        if (l !== undefined) l.decided = true;
        const order = buyOrder(state, cand.mint, STAKE_SOL);
        if (order === null) continue;
        orders.push(order);
        held.set(cand.mint, { opened: slot, peakValue: 0, probe: false });
        room -= 1;
      }
    }

    // 3) Guardrail probes, only if coin count still lags late in the window.
    const probeOpen = [...held.values()].some((h) => h.probe);
    if (
      roundTripped.size < TARGET_COINS &&
      slot - firstSlot > PROBE_AFTER_SLOTS &&
      !probeOpen &&
      slot - lastProbeSlot >= PROBE_GAP &&
      state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length <
        state.hello.caps.max_open_positions
    ) {
      let best: Pubkey | null = null;
      let bestReal = 0;
      for (const [mint, c] of state.curves) {
        if (c.complete || held.has(mint) || roundTripped.has(mint) || pendingOn(state, mint)) continue;
        const realSol = Number(c.real_quote_reserves) / LAMPORTS;
        if (realSol < 5 || slot - c.reserves_slot > 100) continue;
        if (realSol > bestReal || (realSol === bestReal && best !== null && mint < best)) {
          best = mint;
          bestReal = realSol;
        }
      }
      if (best !== null) {
        const order = buyOrder(state, best, PROBE_SOL);
        if (order !== null) {
          orders.push(order);
          held.set(best, { opened: slot, peakValue: 0, probe: true });
          lastProbeSlot = slot;
        }
      }
    }

    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  },
});
