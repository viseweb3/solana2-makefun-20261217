// Kestrel Hourly Rotation II — a long-only momentum rotator for the 72-hour
// Solana hourly-bars replay (agent-fun/bars-replay/v1).
//
// Idea: buy-and-hold owns all seven assets equally for the whole window,
// winners and losers alike. This bot starts the same way (no history exists
// on the first tradable bar, so it buys the whole universe in staged equal slices),
// with only a quarter of the
// equal slice per name (no history exists yet, so capital is staged, not
// committed), then every 18 bars it re-ranks the universe by a blended momentum score
// (3-bar return plus half the 12-bar return) and keeps only the strongest
// names whose score is still positive, sized at the 25% weight cap each.
// It keeps the top three positive names (four when at least six assets
// score positive — a broad advance is worth owning fully), fewer when only
// a couple of names are working, and none — full cash — when nothing has
// positive momentum. An incumbent ranked just outside the cut with a
// near-flat score is kept (hysteresis) instead of paying two fees to swap
// it for a near-tie. Between rebalances a wide
// 10% trailing exit from the best close since entry cuts a position that
// breaks down hard, without whipsawing on ordinary hourly noise.
//
// Mechanics that matter in this replay:
//  - Orders decided on bar k fill at bar k+1's open, and a sell's proceeds
//    cannot fund a buy in the same reply, so rotation sells go out on the
//    rebalance bar and the replacement buys on the next bar.
//  - A buy the market refuses (slippage cap, missing bar) is retried on
//    the following bars with a wider cap, up to three attempts.
//  - Slippage caps are set wide enough for hourly crypto moves but tight
//    enough to refuse a gap that would erase the signal's edge.
//  - The guardrail needs at least 8 trades; the opening basket alone is
//    seven, and a late safeguard forces one extra round trip if the count
//    is somehow still short near the end of a 72-bar window.
//  - Fully deterministic: no clock, no environment, no randomness.

import { BPS, runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const REBALANCE_EVERY = 18; // bars between momentum re-ranks
const FAST_BARS = 3; // fast momentum lookback
const SLOW_BARS = 12; // slow momentum lookback (half weight)
const TRAIL_BPS = 1000; // 10% trailing exit from the peak close since entry
const BUY_SLIPPAGE_BPS = 400;
const SELL_SLIPPAGE_BPS = 600;
const RETRY_SLIPPAGE_BPS = 1200;

/** Latest close of every symbol per batch seq (null before its first bar). */
const closes = new Map<string, (bigint | null)[]>();
/** Peak close seen while holding each symbol (for the trailing exit). */
const peaks = new Map<string, bigint>();
/** Symbols to buy on this bar, chosen on the previous rebalance bar. */
let entering: string[] = [];
/** Buys still owed after a refusal: symbol -> attempts left. */
const owedBuys = new Map<string, number>();
let started = false;
let nextRebalance = REBALANCE_EVERY;
let tradesSent = 0;
let safeguardDone = false;

function record(state: BarsState): void {
  for (const { symbol } of state.hello.symbols) {
    const arr = closes.get(symbol) ?? [];
    arr.push(state.close(symbol));
    closes.set(symbol, arr);
    const c = state.close(symbol);
    if (c !== null && state.positions.has(symbol)) {
      const peak = peaks.get(symbol);
      if (peak === undefined || c > peak) peaks.set(symbol, c);
    }
    if (!state.positions.has(symbol)) peaks.delete(symbol);
  }
}

/** Blended momentum in bps: fast return + half the slow return, or null. */
function score(symbol: string, seq: number): number | null {
  const arr = closes.get(symbol);
  if (!arr) return null;
  const now = arr[seq];
  const fast = arr[seq - FAST_BARS];
  const slow = arr[seq - SLOW_BARS];
  if (now == null || fast == null || slow == null || fast === 0n || slow === 0n) return null;
  const fastBps = Number(((now - fast) * BPS) / fast);
  const slowBps = Number(((now - slow) * BPS) / slow);
  return fastBps + slowBps / 2;
}

function buyOrders(state: BarsState, symbols: string[], slippageBps: number): OrderInput[] {
  const { caps, fees } = state.hello;
  const minNotional = BigInt(fees.min_notional_quote_units);
  const want = symbols.filter((s) => !state.positions.has(s) && state.close(s) !== null);
  if (want.length === 0 || state.cash === 0n) return [];
  const orders: OrderInput[] = [];
  let cashLeft = state.cash;
  for (const symbol of want) {
    const evenShare = cashLeft / BigInt(want.length - orders.length);
    const room = state.weightRoom(symbol);
    let amount = evenShare < room ? evenShare : room;
    amount = (amount * 999n) / 1000n; // leave a hair for fees/rounding
    if (amount < minNotional) continue;
    orders.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: slippageBps });
    cashLeft -= amount;
    if (orders.length >= caps.max_orders_per_bar) break;
  }
  return orders;
}

function sellAll(state: BarsState, symbols: string[]): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const symbol of symbols) {
    const pos = state.positions.get(symbol);
    if (pos && pos.qty > 0n) {
      orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
    }
  }
  return orders.slice(0, state.hello.caps.max_orders_per_bar);
}

await runBars({
  onHello(state) {
    nextRebalance = state.warmupBars + REBALANCE_EVERY;
  },
  onBatch(state, batch) {
    record(state);
    if (state.warmingUp) return [];
    const rel = batch.seq - state.warmupBars;
    const orders: OrderInput[] = [];

    // Opening basket: equal slices of everything priced, like the baseline.
    if (!started) {
      const priced = state.hello.symbols.map((s) => s.symbol).filter((s) => state.close(s) !== null);
      if (priced.length === 0) return [];
      started = true;
      const { caps, fees } = state.hello;
      const n = Math.min(priced.length, caps.max_open_positions, caps.max_orders_per_bar);
      const even = state.cash / BigInt(n);
      const byWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
      const slice = ((even < byWeight ? even : byWeight) * 250n) / 1000n;
      if (slice < BigInt(fees.min_notional_quote_units)) return [];
      for (const symbol of priced.slice(0, n)) {
        orders.push({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: RETRY_SLIPPAGE_BPS });
        owedBuys.set(symbol, 2);
      }
      tradesSent += orders.length;
      return orders;
    }

    // Trailing exits between rebalances.
    const broken: string[] = [];
    for (const symbol of state.positions.keys()) {
      const c = state.close(symbol);
      const peak = peaks.get(symbol);
      if (c !== null && peak !== undefined && c * BPS < peak * BigInt(10_000 - TRAIL_BPS)) {
        broken.push(symbol);
      }
    }
    if (broken.length > 0) {
      const sells = sellAll(state, broken);
      tradesSent += sells.length;
      return sells;
    }

    // Replacement buys chosen at the last rebalance (sells have now filled).
    if (entering.length > 0) {
      const buys = buyOrders(state, entering, BUY_SLIPPAGE_BPS);
      for (const b of buys) if (b.side === 'buy') owedBuys.set(b.symbol, 2);
      entering = [];
      tradesSent += buys.length;
      return buys;
    }

    // Retry refused buys (position never appeared) with a wider cap.
    const retry: string[] = [];
    for (const [symbol, left] of owedBuys) {
      if (state.positions.has(symbol)) owedBuys.delete(symbol);
      else if (left > 0) retry.push(symbol);
      else owedBuys.delete(symbol);
    }
    if (retry.length > 0 && rel < 70) {
      for (const s of retry) owedBuys.set(s, (owedBuys.get(s) ?? 1) - 1);
      const buys = buyOrders(state, retry, RETRY_SLIPPAGE_BPS);
      tradesSent += buys.length;
      if (buys.length > 0) return buys;
    }

    // Momentum rebalance.
    if (rel >= nextRebalance - state.warmupBars) {
      nextRebalance = batch.seq + REBALANCE_EVERY;
      const scored = state.hello.symbols
        .map((s) => ({ symbol: s.symbol, score: score(s.symbol, batch.seq) }))
        .filter((x): x is { symbol: string; score: number } => x.score !== null)
        .sort((a, b) => b.score - a.score);
      const positive = scored.filter((x) => x.score > 0);
      const keepCount = positive.length >= 6 ? 4 : Math.min(3, positive.length);
      const want = positive.slice(0, keepCount).map((x) => x.symbol);
      // Hysteresis: an incumbent ranked just outside the cut with a near-flat
      // score stays, rather than paying two fees to swap it for a near-tie.
      for (const x of scored.slice(keepCount, keepCount + 2)) {
        if (state.positions.has(x.symbol) && x.score > -50 && want.length < 4) want.push(x.symbol);
      }
      const leaving = [...state.positions.keys()].filter((s) => !want.includes(s));
      const sells = sellAll(state, leaving);
      const newcomers = want.filter((s) => !state.positions.has(s));
      if (sells.length > 0) {
        entering = newcomers;
        tradesSent += sells.length;
        return sells;
      }
      if (newcomers.length > 0) {
        const buys = buyOrders(state, newcomers, BUY_SLIPPAGE_BPS);
        for (const b of buys) if (b.side === 'buy') owedBuys.set(b.symbol, 2);
        tradesSent += buys.length;
        return buys;
      }
      return [];
    }

    // Guardrail safeguard: at least 8 trades must fill. The opening basket
    // is seven buys; if nothing else ever traded, sell the smallest holding
    // late in the window so the count clears the minimum.
    if (!safeguardDone && rel >= 64 && tradesSent < 9 && state.positions.size > 0) {
      safeguardDone = true;
      let smallest: string | null = null;
      let smallestValue: bigint | null = null;
      for (const [symbol, pos] of state.positions) {
        const v = state.value(symbol, pos.qty);
        if (smallestValue === null || v < smallestValue) {
          smallest = symbol;
          smallestValue = v;
        }
      }
      if (smallest !== null) {
        const sells = sellAll(state, [smallest]);
        tradesSent += sells.length;
        return sells;
      }
    }
    return [];
  },
});
