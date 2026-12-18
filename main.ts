// Net-inflow momentum bot for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Idea: fresh curves are mostly bundled launches that get dumped, so a curve only
// becomes a candidate once it has survived a few hundred slots. Entry needs real
// money arriving, not one wallet painting the tape: over a short rolling window
// the net SOL inflow must be large, spread across several distinct buyers, with
// the price rising but not already vertical, and the newer half of the window
// carrying at least as much inflow as the older half (flow still accelerating).
//
// Sizing is probe-first, pyramid-second: the first buy is small, and size is only
// added while the price holds at or above the last buy and net inflow stays
// positive, so false starts cost little and genuine runners get the stake.
// Every order respects the 1%-of-real-reserve cap with headroom.
//
// Exits are mechanical: a stop against cost, a trailing stop once the position
// has been meaningfully up, a fade exit when money starts leaving fast, and a
// hard time limit. Nothing is held hoping for a rescue.
//
// The guardrail needs round trips of at least 0.01 SOL on at least 20 coins.
// Momentum entries count toward that; if they lag, small probe round trips on
// liquid curves (buy 0.02 SOL, sell as soon as it lands) fill the gap early,
// one at a time, never crowding out a momentum position.
//
// Deterministic: no clock, no randomness, no environment. Iteration is over
// insertion-ordered maps fed by the batch stream, and every tie is broken by
// mint string so two executions agree byte for byte.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125; // protocol + creator fallback, as a share of the trade

// Entry signal.
const WINDOW = 40; // slots of tape the signal reads
const MIN_AGE = 400; // slots since CreateEvent before entry is allowed
const MIN_NET_SOL = 1.2; // net inflow over the window
const MIN_BUYS = 4;
const MIN_BUYERS = 4;
const MIN_PRICE_UP = 0.04;
const MAX_PRICE_UP = 1.2;
const NEAR_HIGH = 0.94;
const MIN_REAL_SOL = 2;
const MAX_REAL_SOL = 80;

// Sizing.
const INITIAL_SOL = 0.08;
const ADD_SOL = 0.25;
const STAKE_SOL = 1.6;
const MAX_MAIN = 4; // one committed slot stays free for guardrail probes
const MAX_EXPOSURE_SOL = 5;
const BUY_SLIP_BPS = 1500;

// Exits.
const STOP_LOSS = 0.18;
const TRAIL = 0.28;
const TRAIL_ARM = 0.08;
const FADE_WINDOW = 20;
const FADE_NET_SOL = -1.5;
const MAX_HOLD = 1800; // slots
const COOLDOWN = 200; // slots after an exit before the same curve is eligible again
const MAX_ENTRIES_PER_COIN = 2;

// Guardrail probes.
const TARGET_COINS = 24;
const PROBE_SOL = 0.02;
const PROBE_MIN_REAL_SOL = 5;
const PROBE_GAP = 500; // slots between probe buys

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  trades: Trade[];
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  peakValue: number;
  spentSol: number;
  lastBuyPrice: number;
  probe: boolean;
}

const tapes = new Map<Pubkey, Tape>();
const held = new Map<Pubkey, Held>();
const roundTripped = new Set<Pubkey>();
const boughtOnce = new Set<Pubkey>();
let lastProbeSlot = -PROBE_GAP;
let firstSlot = -1;

function tapeFor(mint: Pubkey): Tape {
  let t = tapes.get(mint);
  if (t === undefined) {
    t = { trades: [], entries: 0, lastExit: -COOLDOWN };
    tapes.set(mint, t);
  }
  return t;
}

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

interface Signal {
  netSol: number;
  buys: number;
  buyers: number;
  priceUp: number;
  nearHigh: number;
  accelOk: boolean;
}

function signalAt(mint: Pubkey, slot: number, price: number): Signal | null {
  const t = tapes.get(mint);
  if (t === undefined) return null;
  const from = slot - WINDOW;
  let net = 0;
  let buys = 0;
  let high = 0;
  let startPrice = 0;
  let olderNet = 0;
  let newerNet = 0;
  const buyers = new Set<string>();
  for (const tr of t.trades) {
    if (tr.slot < from) continue;
    if (startPrice === 0) startPrice = tr.price;
    if (tr.price > high) high = tr.price;
    const signed = tr.buy ? tr.sol : -tr.sol;
    net += signed;
    if (tr.slot < slot - WINDOW / 2) olderNet += signed;
    else newerNet += signed;
    if (tr.buy) {
      buys += 1;
      buyers.add(tr.user);
    }
  }
  if (startPrice === 0 || high === 0 || price === 0) return null;
  return {
    netSol: net,
    buys,
    buyers: buyers.size,
    priceUp: price / startPrice - 1,
    nearHigh: price / high,
    accelOk: newerNet >= olderNet * 0.8,
  };
}

function netOver(mint: Pubkey, slot: number, window: number): number {
  const t = tapes.get(mint);
  if (t === undefined) return 0;
  let net = 0;
  for (const tr of t.trades) {
    if (tr.slot >= slot - window) net += tr.buy ? tr.sol : -tr.sol;
  }
  return net;
}

function entrySignal(state: BotState, mint: Pubkey, slot: number): Signal | null {
  const c = state.curves.get(mint);
  if (c === undefined || c.complete) return null;
  if (c.created_slot === null || slot - c.created_slot < MIN_AGE) return null;
  const realSol = Number(c.real_quote_reserves) / LAMPORTS;
  if (realSol < MIN_REAL_SOL || realSol > MAX_REAL_SOL) return null;
  const t = tapeFor(mint);
  if (t.entries >= MAX_ENTRIES_PER_COIN) return null;
  if (slot - t.lastExit < COOLDOWN) return null;
  const sig = signalAt(mint, slot, priceOf(state, mint));
  if (sig === null) return null;
  if (sig.netSol < MIN_NET_SOL) return null;
  if (sig.buys < MIN_BUYS || sig.buyers < MIN_BUYERS) return null;
  if (sig.priceUp < MIN_PRICE_UP || sig.priceUp > MAX_PRICE_UP) return null;
  if (sig.nearHigh < NEAR_HIGH) return null;
  if (!sig.accelOk) return null;
  return sig;
}

function buyOrder(state: BotState, mint: Pubkey, wantSol: number): OrderInput | null {
  const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
  const sol = Math.min(wantSol, capSol * 0.9);
  if (sol < 0.011) return null;
  const freeSol = Number(state.freeCashLamports()) / LAMPORTS;
  if (sol + 0.001 > freeSol) return null;
  return {
    side: 'buy',
    mint,
    quote_lamports: BigInt(Math.floor(sol * LAMPORTS)),
    max_slippage_bps: BUY_SLIP_BPS,
  };
}

function exposureSol(state: BotState): number {
  let total = 0;
  for (const pos of state.positions.values()) total += Number(pos.cost_lamports) / LAMPORTS;
  for (const p of state.pending.values()) {
    if (p.order.side === 'buy') total += Number(p.order.quote_lamports) / LAMPORTS;
  }
  return total;
}

function pendingOn(state: BotState, mint: Pubkey): boolean {
  for (const p of state.pending.values()) if (p.order.mint === mint) return true;
  return false;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const orders: OrderInput[] = [];

    // Fold this batch's tape and fills into our own bookkeeping.
    for (const e of batch.events) {
      if (e.event === 'TradeEvent') {
        const t = tapeFor(e.mint);
        const vt = Number(BigInt(e.virtual_token_reserves));
        const vq = Number(BigInt(e.virtual_quote_reserves));
        t.trades.push({
          slot: e.slot,
          buy: e.is_buy,
          sol: Number(BigInt(e.quote_amount)) / LAMPORTS,
          user: e.user,
          price: vt > 0 ? vq / vt : 0,
        });
        while (t.trades.length > 0 && t.trades[0].slot < slot - 400) t.trades.shift();
      }
    }
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy') {
        boughtOnce.add(f.mint);
        const h = held.get(f.mint);
        if (h !== undefined) h.spentSol += Number(BigInt(f.quote_lamports)) / LAMPORTS;
      } else if (boughtOnce.has(f.mint)) {
        roundTripped.add(f.mint);
      }
    }
    // Positions the account no longer holds are closed, however they closed.
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint) && !pendingOn(state, mint)) {
        held.delete(mint);
        tapeFor(mint).lastExit = slot;
      }
    }

    // 1) Exits first: a sell frees its slot for everything below.
    for (const [mint, pos] of state.positions) {
      const h = held.get(mint);
      if (h === undefined) {
        // A position we did not record (should not happen): adopt it as a probe
        // so it is sold straight back rather than held blind.
        held.set(mint, { opened: slot, peakValue: 0, spentSol: Number(pos.cost_lamports) / LAMPORTS, lastBuyPrice: priceOf(state, mint), probe: true });
        continue;
      }
      if (pendingOn(state, mint)) continue;
      const value = closeValueSol(state, mint);
      if (value > h.peakValue) h.peakValue = value;
      const cost = Number(pos.cost_lamports) / LAMPORTS;
      let exit = h.probe;
      if (!exit && cost > 0 && value < cost * (1 - STOP_LOSS)) exit = true;
      if (!exit && h.peakValue > cost * (1 + TRAIL_ARM) && value < h.peakValue * (1 - TRAIL)) exit = true;
      if (!exit && slot - h.opened > MAX_HOLD) exit = true;
      if (!exit && value < cost * 1.05 && netOver(mint, slot, FADE_WINDOW) < FADE_NET_SOL) exit = true;
      if (exit) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
      }
    }

    const mainCount = [...held.values()].filter((h) => !h.probe).length;
    const committed = state.committedPositionCount();
    const exposure = exposureSol(state);

    // 2) Pyramid into strength on positions already proving themselves.
    if (exposure < MAX_EXPOSURE_SOL) {
      for (const [mint, h] of held) {
        if (h.probe || pendingOn(state, mint)) continue;
        if (!state.positions.has(mint)) continue;
        if (h.spentSol >= STAKE_SOL) continue;
        const price = priceOf(state, mint);
        if (price < h.lastBuyPrice * 0.99) continue;
        if (netOver(mint, slot, WINDOW) <= 0) continue;
        const order = buyOrder(state, mint, Math.min(ADD_SOL, STAKE_SOL - h.spentSol));
        if (order !== null) {
          orders.push(order);
          h.lastBuyPrice = price;
        }
      }
    }

    // 3) New momentum entries, strongest net inflow first, mint as tie-break.
    if (mainCount < MAX_MAIN && committed < state.hello.caps.max_open_positions && exposure < MAX_EXPOSURE_SOL) {
      const candidates: { mint: Pubkey; net: number }[] = [];
      for (const mint of tapes.keys()) {
        if (held.has(mint) || state.positions.has(mint) || pendingOn(state, mint)) continue;
        const sig = entrySignal(state, mint, slot);
        if (sig !== null) candidates.push({ mint, net: sig.netSol });
      }
      candidates.sort((a, b) => b.net - a.net || (a.mint < b.mint ? -1 : 1));
      let room = Math.min(MAX_MAIN - mainCount, state.hello.caps.max_open_positions - committed);
      for (const cand of candidates) {
        if (room <= 0) break;
        const order = buyOrder(state, cand.mint, INITIAL_SOL);
        if (order === null) continue;
        orders.push(order);
        tapeFor(cand.mint).entries += 1;
        held.set(cand.mint, {
          opened: slot,
          peakValue: 0,
          spentSol: 0,
          lastBuyPrice: priceOf(state, cand.mint),
          probe: false,
        });
        room -= 1;
      }
    }

    // 4) Guardrail probes: only when coin count lags and a slot is genuinely free.
    const coinsDone = roundTripped.size;
    const probeOpen = [...held.values()].some((h) => h.probe);
    if (
      coinsDone < TARGET_COINS &&
      !probeOpen &&
      slot - lastProbeSlot >= PROBE_GAP &&
      state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length <
        state.hello.caps.max_open_positions
    ) {
      let best: Pubkey | null = null;
      let bestReal = 0;
      for (const [mint, c] of state.curves) {
        if (c.complete || held.has(mint) || roundTripped.has(mint) || pendingOn(state, mint)) continue;
        if (c.created_slot === null || slot - c.created_slot < MIN_AGE) continue;
        const realSol = Number(c.real_quote_reserves) / LAMPORTS;
        if (realSol < PROBE_MIN_REAL_SOL) continue;
        if (slot - c.reserves_slot > 100) continue; // still trading
        if (realSol > bestReal || (realSol === bestReal && best !== null && mint < best)) {
          best = mint;
          bestReal = realSol;
        }
      }
      if (best !== null) {
        const order = buyOrder(state, best, PROBE_SOL);
        if (order !== null) {
          orders.push(order);
          held.set(best, { opened: slot, peakValue: 0, spentSol: 0, lastBuyPrice: priceOf(state, best), probe: true });
          lastProbeSlot = slot;
        }
      }
    }

    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  },
});
