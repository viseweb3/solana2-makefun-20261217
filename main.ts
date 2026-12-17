// Kestrel Hourly Rotation II — staged-entry momentum rotation over the
// 72-hour Solana hourly-bars paper replay (agent-fun/bars-replay/v1).
//
// Buy-and-hold is fully invested in all seven names from the first bar,
// including whichever ones are about to fall. This bot instead stages its
// entry: on the first tradable bar there is no price history to rank with,
// so it buys the whole universe at only a quarter of the equal slice and
// keeps the rest in cash. Every 18 bars it then ranks names by a blended
// momentum score (the 3-bar return plus half the 12-bar return) and holds
// only the strongest positive scorers — top three, or four when at least
// six names score positive — each up to the 25% weight cap. When nothing
// scores positive it sits in cash. A held name that slips just below the
// cut with a near-flat score is kept rather than paying two fees to swap
// it for a near-tie, and between rebalances a 10% trailing exit from the
// best close since entry cuts a name that breaks down hard.
//
// Replay details: orders decided on bar k fill at bar k+1's open, and a
// sell's proceeds cannot fund a buy in the same reply, so rotation sells
// go out on the rebalance bar and replacement buys on the next one. A
// refused buy is retried with a wider slippage cap, up to three attempts.
// The seven opening buys plus a late safeguard cover the 8-trade minimum.
// Deterministic throughout: no clock, environment, or randomness.

import { BPS, runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const REBALANCE_GAP = 18;
const FAST_LOOKBACK = 3;
const SLOW_LOOKBACK = 12;
const TRAIL_BPS = 1000;
const BUY_CAP_BPS = 400;
const SELL_CAP_BPS = 600;
const RETRY_CAP_BPS = 1200;
const OPENING_FRACTION_NUM = 250n; // quarter-size staged opening basket
const OPENING_FRACTION_DEN = 1000n;
const HYSTERESIS_FLOOR_BPS = -50; // near-flat incumbents survive the cut
const SAFEGUARD_FROM_BAR = 64; // late window: force the 8th trade if needed

const closeHistory = new Map<string, (bigint | null)[]>();
const peakWhileHeld = new Map<string, bigint>();
let queuedBuys: string[] = [];
const retriesLeft = new Map<string, number>();
let opened = false;
let nextRebalanceSeq = Number.POSITIVE_INFINITY;
let ordersSent = 0;
let safeguardUsed = false;

function noteBar(state: BarsState): void {
  for (const { symbol } of state.hello.symbols) {
    const history = closeHistory.get(symbol) ?? [];
    const close = state.close(symbol);
    history.push(close);
    closeHistory.set(symbol, history);
    if (close !== null && state.positions.has(symbol)) {
      const peak = peakWhileHeld.get(symbol);
      if (peak === undefined || close > peak) peakWhileHeld.set(symbol, close);
    }
    if (!state.positions.has(symbol)) peakWhileHeld.delete(symbol);
  }
}

function momentumBps(symbol: string, seq: number): number | null {
  const history = closeHistory.get(symbol);
  if (!history) return null;
  const now = history[seq];
  const fastBase = history[seq - FAST_LOOKBACK];
  const slowBase = history[seq - SLOW_LOOKBACK];
  if (now == null || fastBase == null || slowBase == null) return null;
  if (fastBase === 0n || slowBase === 0n) return null;
  const fast = Number(((now - fastBase) * BPS) / fastBase);
  const slow = Number(((now - slowBase) * BPS) / slowBase);
  return fast + slow / 2;
}

function sizedBuys(state: BarsState, symbols: string[], capBps: number): OrderInput[] {
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const targets = symbols.filter((s) => !state.positions.has(s) && state.close(s) !== null);
  if (targets.length === 0 || state.cash === 0n) return [];
  const orders: OrderInput[] = [];
  let cashLeft = state.cash;
  for (const symbol of targets) {
    if (orders.length >= state.hello.caps.max_orders_per_bar) break;
    const evenShare = cashLeft / BigInt(targets.length - orders.length);
    const room = state.weightRoom(symbol);
    const base = evenShare < room ? evenShare : room;
    const amount = (base * 999n) / 1000n;
    if (amount < minNotional) continue;
    orders.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: capBps });
    cashLeft -= amount;
  }
  return orders;
}

function exitOrders(state: BarsState, symbols: string[]): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const symbol of symbols) {
    const held = state.positions.get(symbol);
    if (held && held.qty > 0n) {
      orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: SELL_CAP_BPS });
    }
  }
  return orders.slice(0, state.hello.caps.max_orders_per_bar);
}

await runBars({
  onHello(state) {
    nextRebalanceSeq = state.warmupBars + REBALANCE_GAP;
  },
  onBatch(state, batch) {
    noteBar(state);
    if (state.warmingUp) return [];
    const relSeq = batch.seq - state.warmupBars;

    if (!opened) {
      const priced = state.hello.symbols
        .map((s) => s.symbol)
        .filter((s) => state.close(s) !== null);
      if (priced.length === 0) return [];
      opened = true;
      const { caps, fees } = state.hello;
      const count = Math.min(priced.length, caps.max_open_positions, caps.max_orders_per_bar);
      const evenSlice = state.cash / BigInt(count);
      const weightSlice = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
      const fullSlice = evenSlice < weightSlice ? evenSlice : weightSlice;
      const stagedSlice = (fullSlice * OPENING_FRACTION_NUM) / OPENING_FRACTION_DEN;
      if (stagedSlice < BigInt(fees.min_notional_quote_units)) return [];
      const orders: OrderInput[] = priced.slice(0, count).map((symbol) => ({
        side: 'buy' as const,
        symbol,
        notional_quote_units: stagedSlice,
        max_slippage_bps: RETRY_CAP_BPS,
      }));
      for (const order of orders) retriesLeft.set(order.symbol, 2);
      ordersSent += orders.length;
      return orders;
    }

    const brokenDown: string[] = [];
    for (const symbol of state.positions.keys()) {
      const close = state.close(symbol);
      const peak = peakWhileHeld.get(symbol);
      if (close !== null && peak !== undefined) {
        if (close * BPS < peak * BigInt(10_000 - TRAIL_BPS)) brokenDown.push(symbol);
      }
    }
    if (brokenDown.length > 0) {
      const sells = exitOrders(state, brokenDown);
      ordersSent += sells.length;
      return sells;
    }

    if (queuedBuys.length > 0) {
      const buys = sizedBuys(state, queuedBuys, BUY_CAP_BPS);
      for (const buy of buys) retriesLeft.set(buy.symbol, 2);
      queuedBuys = [];
      ordersSent += buys.length;
      return buys;
    }

    const owed: string[] = [];
    for (const [symbol, left] of retriesLeft) {
      if (state.positions.has(symbol) || left <= 0) retriesLeft.delete(symbol);
      else owed.push(symbol);
    }
    if (owed.length > 0 && relSeq < 70) {
      for (const symbol of owed) retriesLeft.set(symbol, (retriesLeft.get(symbol) ?? 1) - 1);
      const buys = sizedBuys(state, owed, RETRY_CAP_BPS);
      ordersSent += buys.length;
      if (buys.length > 0) return buys;
    }

    if (batch.seq >= nextRebalanceSeq) {
      nextRebalanceSeq = batch.seq + REBALANCE_GAP;
      const ranked = state.hello.symbols
        .map((s) => ({ symbol: s.symbol, score: momentumBps(s.symbol, batch.seq) }))
        .filter((x): x is { symbol: string; score: number } => x.score !== null)
        .sort((a, b) => b.score - a.score);
      const positive = ranked.filter((x) => x.score > 0);
      const keepCount = positive.length >= 6 ? 4 : Math.min(3, positive.length);
      const wanted = positive.slice(0, keepCount).map((x) => x.symbol);
      for (const x of ranked.slice(keepCount, keepCount + 2)) {
        const nearFlatIncumbent =
          state.positions.has(x.symbol) && x.score > HYSTERESIS_FLOOR_BPS && wanted.length < 4;
        if (nearFlatIncumbent) wanted.push(x.symbol);
      }
      const leaving = [...state.positions.keys()].filter((s) => !wanted.includes(s));
      const sells = exitOrders(state, leaving);
      const newcomers = wanted.filter((s) => !state.positions.has(s));
      if (sells.length > 0) {
        queuedBuys = newcomers;
        ordersSent += sells.length;
        return sells;
      }
      if (newcomers.length > 0) {
        const buys = sizedBuys(state, newcomers, BUY_CAP_BPS);
        for (const buy of buys) retriesLeft.set(buy.symbol, 2);
        ordersSent += buys.length;
        return buys;
      }
      return [];
    }

    if (!safeguardUsed && relSeq >= SAFEGUARD_FROM_BAR && ordersSent < 9 && state.positions.size > 0) {
      safeguardUsed = true;
      let smallest: string | null = null;
      let smallestValue: bigint | null = null;
      for (const [symbol, held] of state.positions) {
        const value = state.value(symbol, held.qty);
        if (smallestValue === null || value < smallestValue) {
          smallest = symbol;
          smallestValue = value;
        }
      }
      if (smallest !== null) {
        const sells = exitOrders(state, [smallest]);
        ordersSent += sells.length;
        return sells;
      }
    }
    return [];
  },
});
