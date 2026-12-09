// Momentum Rider — pump.fun 6H paper sprint bot (variant A).
//
// Strategy: ride curves that already show real momentum. A curve becomes a
// buy when it is mature enough to have survived the launch dump, its recent
// tape shows accelerating net SOL inflow from several distinct buyers, and
// its price is up over the window and sitting near the window high. The
// first buy is small; the bot pyramids into strength only, adding while the
// price holds above the last buy and inflow continues, up to a fixed stake.
// A position is sold whole on the first of a tight 5% stop loss, a 10%
// trailing stop from its best value (live from entry, so winners ride and
// losers are cut fast), or a 400-slot maximum hold. There is no fixed take
// profit: the trailing stop is what banks the runs. The replay closes
// completed curves itself.
//
// The bot speaks agent-fun/replay/v2 through the vendored SDK shim: it reads
// one hello, then one batch per slot, and answers each batch with its
// orders. Everything is deterministic: no clock, no randomness, iteration
// only over insertion-ordered maps fed by the batch stream.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

export interface MomentumParams {
  /** Entry lookback in slots. */
  window: number;
  /** Net buy SOL (buys minus sells) over the window. */
  minNetSol: number;
  /** Buy trades in the window. */
  minBuys: number;
  /** Distinct buying wallets in the window. */
  minBuyers: number;
  /** Price now over price at the window start, minus 1. */
  minPriceUp: number;
  /** Upper bound on that rise: skip curves that already ran too far. */
  maxPriceUp: number;
  /** Newer-half net inflow must be at least this multiple of the older half. */
  accel: number;
  /** Price now at least this share of the window high. */
  nearHigh: number;
  /** Curve real SOL bounds at entry. */
  minRqSol: number;
  maxRqSol: number;
  /** Slots since the CreateEvent before an entry is allowed. */
  minAge: number;
  /** Total SOL to put into one position at most. */
  stakeSol: number;
  /** First buy of a position (SOL). */
  initialSol: number;
  /** Each add-on buy (SOL). */
  addSol: number;
  /** Add only once the price is this much above the last buy's price. */
  addStep: number;
  /** Add only while net SOL over the entry window is at least this. */
  addNetSol: number;
  /** Slippage on buys (bps); sells always go out wide open so exits execute. */
  buySlipBps: number;
  /** Exits. */
  stopLoss: number;
  trail: number;
  /** The trailing stop arms once value reached cost * (1 + trailArm). */
  trailArm: number;
  takeProfit: number;
  /** Exit after this many slots held. */
  maxHold: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldown: number;
  /** Most entries per curve over the run. */
  maxEntries: number;
  /** Most momentum positions open at once. */
  maxMain: number;
}

export const DEFAULT_PARAMS: MomentumParams = {
  window: 60,
  minNetSol: 0.5,
  minBuys: 3,
  minBuyers: 4,
  minPriceUp: 0.05,
  maxPriceUp: 1.5,
  accel: 1.0,
  nearHigh: 0.9,
  minRqSol: 2,
  maxRqSol: 80,
  minAge: 40,
  stakeSol: 0.12,
  initialSol: 0.12,
  addSol: 0.05,
  addStep: 0.03,
  addNetSol: 0.3,
  buySlipBps: 500,
  stopLoss: 0.05,
  trail: 0.1,
  trailArm: 0,
  takeProfit: 10,
  maxHold: 400,
  cooldown: 300,
  maxEntries: 2,
  maxMain: 4,
};

const LAMPORTS_PER_SOL = 1_000_000_000n;
const SOL = 1e9;

interface Flow {
  slot: number;
  netSol: number;
  buys: number;
  buyer: string;
}

interface PricePoint {
  slot: number;
  price: number;
}

interface Tape {
  createdSlot: number;
  lastSlot: number;
  flows: Flow[];
  prices: PricePoint[];
  entries: number;
  lastExitSlot: number;
  lastBuyPrice: number;
  investedSol: number;
}

interface PositionNote {
  entrySlot: number;
  entryPrice: number;
  peakValueSol: number;
}

function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt);
}

function solOf(lamports: bigint): number {
  return Number(lamports) / SOL;
}

export function createMomentumBot(params: MomentumParams) {
  const tapes = new Map<string, Tape>();
  const notes = new Map<string, PositionNote>();

  function tapeFor(mint: string, slot: number): Tape {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = {
        createdSlot: slot,
        lastSlot: slot,
        flows: [],
        prices: [],
        entries: 0,
        lastExitSlot: -1_000_000,
        lastBuyPrice: 0,
        investedSol: 0,
      };
      tapes.set(mint, t);
    }
    return t;
  }

  function prune(slot: number): void {
    const horizon = params.window * 4 + params.maxHold;
    for (const [mint, t] of tapes) {
      if (slot - t.lastSlot > horizon && !notes.has(mint)) tapes.delete(mint);
    }
  }

  function windowStats(t: Tape, slot: number) {
    const from = slot - params.window;
    let netSol = 0;
    let netFirst = 0;
    let netSecond = 0;
    let buys = 0;
    const buyers = new Set<string>();
    for (const f of t.flows) {
      if (f.slot < from) continue;
      netSol += f.netSol;
      if (f.slot < from + params.window / 2) netFirst += f.netSol;
      else netSecond += f.netSol;
      buys += f.buys;
      if (f.buys > 0) buyers.add(f.buyer);
    }
    let startPrice = 0;
    let high = 0;
    for (const p of t.prices) {
      if (p.slot < from) continue;
      if (startPrice === 0) startPrice = p.price;
      if (p.price > high) high = p.price;
    }
    return { netSol, netFirst, netSecond, buys, buyers: buyers.size, startPrice, high };
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    const orders: OrderInput[] = [];
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();

    // 1. Fold this batch into the tapes: marks first, then events in order.
    for (const m of batch.marks) {
      const t = tapeFor(m.mint, slot);
      t.lastSlot = slot;
      const price = priceOf(BigInt(m.virtual_quote_reserves), BigInt(m.virtual_token_reserves));
      if (price > 0) {
        const last = t.prices[t.prices.length - 1];
        if (last === undefined || last.slot < slot) t.prices.push({ slot, price });
        else last.price = price;
      }
    }
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const t = tapeFor(e.mint, e.slot);
        t.createdSlot = e.slot;
        t.lastSlot = slot;
        const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (price > 0) t.prices.push({ slot: e.slot, price });
      } else if (e.event === 'TradeEvent') {
        const t = tapeFor(e.mint, e.slot);
        t.lastSlot = slot;
        const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (price > 0) {
          const last = t.prices[t.prices.length - 1];
          if (last === undefined || last.slot < e.slot) t.prices.push({ slot: e.slot, price });
          else last.price = price;
        }
        const sol = solOf(BigInt(e.sol_amount));
        t.flows.push({
          slot: e.slot,
          netSol: e.is_buy ? sol : -sol,
          buys: e.is_buy ? 1 : 0,
          buyer: e.is_buy ? e.user : '',
        });
      } else {
        const t = tapeFor(e.mint, e.slot);
        t.lastSlot = slot;
      }
      // Keep the tape bounded: drop flow and price points older than the window.
      const t = tapes.get(e.mint);
      if (t !== undefined) {
        const from = slot - params.window * 2;
        while (t.flows.length > 0 && t.flows[0].slot < from) t.flows.shift();
        while (t.prices.length > 0 && t.prices[0].slot < from) t.prices.shift();
      }
    }

    // 2. Exits: sell every held position that trips a rule, whole.
    for (const [mint, holding] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0) continue;
      const value = Number(holding.token_amount) * price / SOL;
      const cost = solOf(holding.cost_lamports);
      if (cost <= 0) continue;
      let note = notes.get(mint);
      if (note === undefined) {
        note = { entrySlot: slot, entryPrice: price, peakValueSol: value };
        notes.set(mint, note);
      }
      if (value > note.peakValueSol) note.peakValueSol = value;
      const pnl = value / cost - 1;
      const held = slot - note.entrySlot;
      const stopHit = pnl <= -params.stopLoss;
      const trailHit =
        note.peakValueSol >= cost * (1 + params.trailArm) &&
        value <= note.peakValueSol * (1 - params.trail);
      const profitHit = pnl >= params.takeProfit;
      const timeHit = held >= params.maxHold;
      if (stopHit || trailHit || profitHit || timeHit) {
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        if (free < tx) break;
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: 10_000,
        });
        free -= tx;
        const t = tapes.get(mint);
        if (t !== undefined) {
          t.lastExitSlot = slot;
          t.investedSol = 0;
        }
        notes.delete(mint);
      }
    }

    // 3. Pyramid adds: add to a held position while it is strong.
    for (const [mint, holding] of state.positions) {
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const t = tapes.get(mint);
      if (t === undefined) continue;
      if (t.investedSol >= params.stakeSol) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0 || t.lastBuyPrice <= 0) continue;
      if (price < t.lastBuyPrice * (1 + params.addStep)) continue;
      const stats = windowStats(t, slot);
      if (stats.netSol < params.addNetSol) continue;
      const cap = state.maxBuyLamports(mint);
      if (cap <= 0n) continue;
      let amount = BigInt(Math.floor(params.addSol * SOL));
      const room = BigInt(Math.floor((params.stakeSol - t.investedSol) * SOL));
      if (amount > room) amount = room;
      if (amount > cap) amount = cap;
      if (amount <= 0n || free < amount + tx) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: params.buySlipBps });
      free -= amount + tx;
      t.lastBuyPrice = price;
      t.investedSol += solOf(amount);
    }

    // 4. New entries: first-seen order, one buy per curve per batch at most.
    const openMain = state.committedPositionCount();
    let slotsLeft = params.maxMain - openMain;
    if (slotsLeft > 0) {
      for (const [mint, t] of tapes) {
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        if (slotsLeft <= 0) break;
        if (state.positions.has(mint)) continue;
        if (t.entries >= params.maxEntries) continue;
        if (slot - t.lastExitSlot < params.cooldown) continue;
        if (slot - t.createdSlot < params.minAge) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (price <= 0) continue;
        const rqSol = solOf(curve.real_quote_reserves);
        if (rqSol < params.minRqSol || rqSol > params.maxRqSol) continue;
        const stats = windowStats(t, slot);
        if (stats.startPrice <= 0 || stats.high <= 0) continue;
        const priceUp = price / stats.startPrice - 1;
        if (stats.netSol < params.minNetSol) continue;
        if (stats.buys < params.minBuys) continue;
        if (stats.buyers < params.minBuyers) continue;
        if (priceUp < params.minPriceUp || priceUp > params.maxPriceUp) continue;
        if (price < stats.high * params.nearHigh) continue;
        if (stats.netFirst > 0 && stats.netSecond < stats.netFirst * params.accel) continue;
        const cap = state.maxBuyLamports(mint);
        if (cap <= 0n) continue;
        let amount = BigInt(Math.floor(params.initialSol * SOL));
        if (amount > cap) amount = cap;
        if (amount <= 0n || free < amount + tx) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: params.buySlipBps });
        free -= amount + tx;
        slotsLeft -= 1;
        t.entries += 1;
        t.lastBuyPrice = price;
        t.investedSol = solOf(amount);
        notes.set(mint, { entrySlot: slot, entryPrice: price, peakValueSol: solOf(amount) });
      }
    }

    if (slot % 5000 === 0) prune(slot);
    return orders;
  }

  return onBatch;
}
