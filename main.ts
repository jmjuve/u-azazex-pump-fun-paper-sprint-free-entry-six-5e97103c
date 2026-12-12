// Pump.fun Paper Sprint — momentum breakout bot (paper only, replay protocol agent-fun/replay/v2).
//
// Most fresh pump.fun curves decay; the ones that pay show a broad-based breakout: price
// rising over ~250 slots, many distinct buyers, buy volume dominating sell volume, and a
// real SOL reserve deep enough that the 1%-of-reserve order cap allows a meaningful stake
// with small own-impact, yet not so close to completion that upside is gone. We buy that
// breakout in modest size (dev-window forward returns are negative on average, so stake
// discipline is the edge), ride it with a trailing stop, and recycle the position slot:
// guardrails want round trips of at least 0.01 SOL on at least 20 coins with at most 5
// positions open, so turnover and pacing matter as much as picking winners.
//
// Entry filters (mints that traded in the current batch): reserve 8..45 SOL, age >= 80
// slots, momentum +8%..+60% over ~250 slots, >=16 trades and >=10 distinct buyers in the
// window, buy volume >= 2x sell volume and >= 4 SOL, no buyer over 45% of buy volume,
// creator not a heavy recent seller, one entry per mint ever. Stake 0.06..0.12 SOL by
// score, capped by the reserve cap and 12% of free cash. Slippage tolerance 600 bps.
// Guardrail pacing: if distinct coins traded lag one per 2000 elapsed slots, small 0.03
// SOL fallback entries on any liquid active curve keep the 20-coin bar reachable inside
// a six-hour final.
//
// Exits: hard stop -7%, trailing stop -10% from peak (tightens to -7% once up 25%+),
// take-profit +45%, time stop 1200 slots, stale-curve exit after 400 slots without a
// trade. Deterministic: no clock, no randomness, no network, no secrets, paper only.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);
const WINDOW = 250; // slots of history used for momentum / flow features
const MIN_RESERVE_SOL = 8;
const MAX_RESERVE_SOL = 45;
const MIN_STAKE = 20_000_000n; // 0.02 SOL
const MAX_STAKE = 200_000_000n; // 0.20 SOL
const BUY_SLIPPAGE_BPS = 600;
const SELL_SLIPPAGE_BPS = 900;

interface Tick {
  slot: number;
  price: number; // virtual quote / virtual token, SOL per token (scaled, ratio only)
  reserve: number; // real quote reserve, SOL
  buyVol: number; // quote SOL bought in this trade (0 for sells)
  sellVol: number;
  user: string;
  creatorSell: boolean;
}

interface Track {
  ticks: Tick[];
  createdSlot: number | null;
  creator: string | null;
  lastTradeSlot: number;
  entries: number;
  cooldownUntil: number;
}

interface Held {
  entryPrice: number;
  peakPrice: number;
  entrySlot: number;
  pendingSell: boolean;
}

const tracks = new Map<string, Track>();
const held = new Map<string, Held>();
let firstSlot = -1;
let roundTripMints = new Set<string>();

function trackOf(mint: string): Track {
  let t = tracks.get(mint);
  if (!t) {
    t = { ticks: [], createdSlot: null, creator: null, lastTradeSlot: -1, entries: 0, cooldownUntil: -1 };
    tracks.set(mint, t);
  }
  return t;
}

function priceOf(vQuote: bigint, vToken: bigint): number {
  if (vToken <= 0n) return 0;
  return Number(vQuote) / Number(vToken);
}

// Score a mint for a breakout entry; returns null when any hard filter fails.
function breakoutScore(t: Track, slot: number): number | null {
  const ticks = t.ticks;
  if (ticks.length < 18) return null;
  const now = ticks[ticks.length - 1];
  if (now.reserve < MIN_RESERVE_SOL || now.reserve > MAX_RESERVE_SOL) return null;
  if (t.createdSlot !== null && slot - t.createdSlot < 80) return null;
  if (slot < t.cooldownUntil || t.entries >= 1) return null;

  // Reference tick: the last tick at or before slot-WINDOW, else the oldest we have.
  let ref = ticks[0];
  for (const tick of ticks) {
    if (tick.slot <= slot - WINDOW) ref = tick;
    else break;
  }
  if (ref === now || ref.price <= 0) return null;
  const span = now.slot - ref.slot;
  if (span < 40) return null; // too little history to call it momentum
  const momentum = now.price / ref.price - 1;
  if (momentum < 0.08 || momentum > 0.6) return null;

  let buyVol = 0;
  let sellVol = 0;
  let trades = 0;
  let creatorSellVol = 0;
  let windowPeak = 0;
  const buyers = new Map<string, number>();
  for (const tick of ticks) {
    if (tick.slot < slot - WINDOW) continue;
    trades += 1;
    if (tick.price > windowPeak) windowPeak = tick.price;
    buyVol += tick.buyVol;
    sellVol += tick.sellVol;
    if (tick.creatorSell) creatorSellVol += tick.sellVol;
    if (tick.buyVol > 0) buyers.set(tick.user, (buyers.get(tick.user) ?? 0) + tick.buyVol);
  }
  if (trades < 16 || buyers.size < 10) return null;
  if (buyVol < 2.0 * Math.max(sellVol, 0.01)) return null;
  if (buyVol < 4) return null; // real money must be flowing in, not dust
  let topBuyer = 0;
  for (const v of buyers.values()) topBuyer = Math.max(topBuyer, v);
  if (buyVol > 0 && topBuyer / buyVol > 0.45) return null;
  if (creatorSellVol > 0.25 * Math.max(buyVol, 0.01)) return null;

  // Prefer strong-but-not-vertical momentum, broad participation, deep reserve.
  const flowScore = Math.min(buyVol / Math.max(sellVol, 0.05), 6) / 6;
  const breadth = Math.min(buyers.size, 30) / 30;
  const depth = Math.min(now.reserve, 45) / 45;
  const momScore = 1 - Math.abs(momentum - 0.18) / 0.3;
  return 0.4 * momScore + 0.25 * flowScore + 0.2 * breadth + 0.15 * depth;
}

await runBot({
  onBatch(state, batch) {
    if (firstSlot < 0) firstSlot = batch.slot;
    const orders: OrderInput[] = [];
    const touched = new Set<string>();

    // Ingest this batch's events into per-mint history (state.curves already folded them).
    for (const e of batch.events) {
      const t = trackOf(e.mint);
      if (e.event === 'CreateEvent') {
        t.createdSlot = e.slot;
        t.creator = e.creator;
      } else if (e.event === 'TradeEvent') {
        const quote = Number(BigInt(e.quote_amount)) / SOL;
        t.ticks.push({
          slot: e.slot,
          price: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
          reserve: Number(BigInt(e.real_quote_reserves)) / SOL,
          buyVol: e.is_buy ? quote : 0,
          sellVol: e.is_buy ? 0 : quote,
          user: e.user,
          creatorSell: !e.is_buy && t.creator !== null && e.user === t.creator,
        });
        t.lastTradeSlot = e.slot;
        touched.add(e.mint);
        // Keep roughly the last 700 slots of ticks; older history only hurts speed.
        while (t.ticks.length > 2 && t.ticks[0].slot < batch.slot - 700) t.ticks.shift();
        if (t.ticks.length > 900) t.ticks.splice(0, t.ticks.length - 900);
      }
    }

    // Register fills: a filled buy starts exit tracking; a filled sell closes it.
    for (const f of batch.fills) {
      if (f.status !== 'filled') {
        const h = held.get(f.mint);
        if (h && f.side === 'sell') h.pendingSell = false;
        continue;
      }
      if (f.side === 'buy') {
        const curve = state.curves.get(f.mint);
        const p = curve ? priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves) : 0;
        if (!held.has(f.mint)) {
          held.set(f.mint, { entryPrice: p, peakPrice: p, entrySlot: batch.slot, pendingSell: false });
        }
        roundTripMints.add(f.mint);
      } else {
        const h = held.get(f.mint);
        if (h && !state.positions.has(f.mint)) {
          held.delete(f.mint);
          const t = trackOf(f.mint);
          const curve = state.curves.get(f.mint);
          const p = curve ? priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves) : 0;
          if (h.entryPrice > 0 && p > 0 && p < h.entryPrice) t.cooldownUntil = batch.slot + 3000;
        } else if (h) {
          h.pendingSell = false;
        }
      }
    }
    // Positions the harness closed itself (complete/flatten) leave our book too.
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint)) held.delete(mint);
    }

    // ---- Exits first: freeing a slot matters more than a new entry.
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      let h = held.get(mint);
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (!h) {
        h = { entryPrice: price, peakPrice: price, entrySlot: batch.slot, pendingSell: false };
        held.set(mint, h);
      }
      if (price > h.peakPrice) h.peakPrice = price;
      if (h.pendingSell || price <= 0 || h.entryPrice <= 0) continue;
      const ret = price / h.entryPrice - 1;
      const fromPeak = h.peakPrice > 0 ? price / h.peakPrice - 1 : 0;
      const peakRet = h.peakPrice / h.entryPrice - 1;
      const trail = peakRet >= 0.25 ? -0.07 : -0.1;
      const t = tracks.get(mint);
      const stale = t !== undefined && batch.slot - t.lastTradeSlot > 400;
      const timedOut = batch.slot - h.entrySlot > 1200;
      if (ret <= -0.07 || fromPeak <= trail || ret >= 0.45 || stale || timedOut) {
        if (orders.length < state.hello.caps.max_orders_per_batch) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: pos.token_amount,
            max_slippage_bps: SELL_SLIPPAGE_BPS,
          });
          h.pendingSell = true;
        }
      }
    }

    // ---- Entries: rank this batch's touched mints by breakout score.
    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    // Sells sent this batch do not free a slot until they fill, so slotsFree stands.
    if (slotsFree > 0 && orders.length < state.hello.caps.max_orders_per_batch) {
      const candidates: { mint: string; score: number; stakeSol?: number }[] = [];
      for (const mint of touched) {
        if (state.positions.has(mint) || held.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const t = tracks.get(mint);
        if (!t) continue;
        const score = breakoutScore(t, batch.slot);
        if (score !== null) candidates.push({ mint, score });
      }
      // Guardrail pacing: the final is six hours (~54k slots) and needs round trips on
      // 20+ coins. If distinct coins traded lag one per 2000 elapsed slots, fall back to
      // small stakes on any liquid, actively-traded curve so compliance is never missed.
      const elapsed = batch.slot - firstSlot;
      const distinct = roundTripMints.size + held.size;
      if (candidates.length === 0 && elapsed > 6000 && distinct < Math.min(24, elapsed / 2000)) {
        for (const mint of touched) {
          if (state.positions.has(mint) || held.has(mint)) continue;
          const curve = state.curves.get(mint);
          const t = tracks.get(mint);
          if (!curve || curve.complete || !t || t.entries >= 1) continue;
          const reserve = Number(curve.real_quote_reserves) / SOL;
          if (reserve < 5 || reserve > 60) continue;
          let recent = 0;
          let bv = 0;
          let sv = 0;
          for (const tick of t.ticks) {
            if (tick.slot < batch.slot - WINDOW) continue;
            recent += 1;
            bv += tick.buyVol;
            sv += tick.sellVol;
          }
          if (recent >= 8 && bv >= 0.8 * Math.max(sv, 0.01)) {
            candidates.push({ mint, score: 0.1, stakeSol: 0.03 });
          }
        }
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

      let free = state.freeCashLamports();
      const tx = state.txFeeLamports();
      for (const c of candidates) {
        if (slotsFree <= 0 || orders.length >= state.hello.caps.max_orders_per_batch) break;
        const cap = state.maxBuyLamports(c.mint);
        // Stronger score, bigger stake (0.06..0.12 SOL; 0.03 fallback), never over the cap.
        const want = BigInt(Math.round((c.stakeSol ?? 0.06 + 0.06 * c.score) * SOL));
        let stake = want < cap ? want : cap;
        if (stake > MAX_STAKE) stake = MAX_STAKE;
        const cashCap = (free * 12n) / 100n;
        if (stake > cashCap && cashCap >= MIN_STAKE) stake = cashCap;
        if (stake < MIN_STAKE) continue;
        if (free < stake + tx) continue;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: stake, max_slippage_bps: BUY_SLIPPAGE_BPS });
        trackOf(c.mint).entries += 1;
        free -= stake + tx;
        slotsFree -= 1;
      }
    }
    return orders;
  },
});
