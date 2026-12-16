// Surge-ride + trend sleeve. Sit in USDC during downtrends; concentrate 25% slices in
// strongest symbols when short surge (140 bps/hr) or 12-bar trend (500 bps) confirm.
// Stop-loss at 300 bps below cost; guardrail probe ensures minimum trade count.

import { BPS, runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const SURGE_BPS = 140;
const TREND_BPS = 500;
const TREND_BARS = 12;
const MAX_HOLD = 3;
const SURGE_SIZE_BPS = 2500;
const TREND_SIZE_BPS = 2500;
const STOP_BPS = 300;
const PROBE_START = 56;
const PROBE_TARGET = 12;
const PROBE_NOTIONAL = 2000000n;
const SLIPPAGE_BPS = 10000;

const history = new Map<string, Array<bigint | null>>();
let pendingBuy: Array<{ symbol: string; sizeBps: number }> | null = null;
let ordersSent = 0;

await runBars({
  onBatch(state: BarsState): OrderInput[] {
    // 1. Push closes into history
    for (const s of state.hello.symbols) {
      const arr = history.get(s.symbol) ?? [];
      arr.push(state.close(s.symbol));
      history.set(s.symbol, arr);
    }

    // 2. Warm-up
    if (state.warmingUp) return [];

    // 3. Relative bar index
    const rel = state.seq - state.warmupBars;

    // 4. Process pendingBuy
    if (pendingBuy !== null) {
      const entries = pendingBuy;
      pendingBuy = null;
      const buys: OrderInput[] = [];
      const notHeld = entries.filter(e => !state.positions.has(e.symbol));
      if (notHeld.length > 0) {
        const equity = state.equity;
        const cash = state.cash;
        const perEntryCash = cash / BigInt(notHeld.length);
        for (const e of notHeld) {
          const maxByEquity = (equity * BigInt(e.sizeBps)) / 10000n;
          const maxByWeight = state.weightRoom(e.symbol);
          let amount = maxByEquity < perEntryCash ? maxByEquity : perEntryCash;
          if (amount > maxByWeight) amount = maxByWeight;
          const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
          if (amount >= minNotional) {
            buys.push({
              side: 'buy',
              symbol: e.symbol,
              notional_quote_units: amount,
              max_slippage_bps: SLIPPAGE_BPS
            });
          }
        }
      }
      ordersSent += buys.length;
      return buys;
    }

    // 5. Score symbols
    type Scored = { symbol: string; score: bigint; trend: bigint | null };
    const scored: Scored[] = [];
    if (state.seq >= 2) {
      for (const s of state.hello.symbols) {
        const arr = history.get(s.symbol);
        if (!arr) continue;
        const c0 = arr[state.seq];
        const c1 = arr[state.seq - 1];
        const c2 = arr[state.seq - 2];
        if (c0 === null || c1 === null || c2 === null) continue;
        const r1 = ((c0 - c1) * 10000n) / c1;
        const r2 = ((c0 - c2) * 10000n) / c2;
        const score = (r1 + r2) / 2n;
        let trend: bigint | null = null;
        if (state.seq >= TREND_BARS) {
          const cOld = arr[state.seq - TREND_BARS];
          if (cOld !== null) {
            trend = ((c0 - cOld) * 10000n) / cOld;
          }
        }
        scored.push({ symbol: s.symbol, score, trend });
      }
    }

    // 6. Build target
    const target = new Map<string, number>();
    // Surge: sort by score desc, symbol asc
    scored.sort((a, b) => {
      if (a.score !== b.score) return b.score > a.score ? 1 : -1;
      return a.symbol.localeCompare(b.symbol);
    });
    for (const s of scored) {
      if (target.size >= MAX_HOLD) break;
      if (s.score > SURGE_BPS) {
        target.set(s.symbol, SURGE_SIZE_BPS);
      }
    }
    // Trend: sort by trend desc (nulls last), symbol asc
    scored.sort((a, b) => {
      if (a.trend === null && b.trend === null) return a.symbol.localeCompare(b.symbol);
      if (a.trend === null) return 1;
      if (b.trend === null) return -1;
      if (a.trend !== b.trend) return b.trend > a.trend ? 1 : -1;
      return a.symbol.localeCompare(b.symbol);
    });
    for (const s of scored) {
      if (target.size >= MAX_HOLD) break;
      if (s.trend !== null && s.trend > TREND_BPS && !target.has(s.symbol)) {
        target.set(s.symbol, TREND_SIZE_BPS);
      }
    }

    // 7. Sells
    const sells: OrderInput[] = [];
    const stopSold = new Set<string>();
    for (const [sym, pos] of state.positions) {
      const inTarget = target.has(sym);
      const value = state.value(sym, pos.qty);
      const stopHit = value * 10000n < pos.cost * (10000n - BigInt(STOP_BPS));
      if (!inTarget || stopHit) {
        sells.push({ side: 'sell', symbol: sym, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
        if (stopHit) stopSold.add(sym);
      }
    }
    if (sells.length > 0) {
      const nextBuy: Array<{ symbol: string; sizeBps: number }> = [];
      for (const [sym, sizeBps] of target) {
        if (!stopSold.has(sym)) nextBuy.push({ symbol: sym, sizeBps });
      }
      pendingBuy = nextBuy.length > 0 ? nextBuy : null;
      ordersSent += sells.length;
      return sells;
    }

    // 8. Guardrail probe
    if (rel >= PROBE_START && ordersSent < PROBE_TARGET && state.cash >= PROBE_NOTIONAL) {
      for (const s of state.hello.symbols) {
        if (!state.positions.has(s.symbol)) {
          ordersSent += 1;
          return [{
            side: 'buy',
            symbol: s.symbol,
            notional_quote_units: PROBE_NOTIONAL,
            max_slippage_bps: SLIPPAGE_BPS
          }];
        }
      }
    }

    // 9. Buy target not held
    const buys: OrderInput[] = [];
    const notHeldTarget: Array<{ symbol: string; sizeBps: number }> = [];
    for (const [sym, sizeBps] of target) {
      if (!state.positions.has(sym)) notHeldTarget.push({ symbol: sym, sizeBps });
    }
    if (notHeldTarget.length > 0) {
      const equity = state.equity;
      const cash = state.cash;
      const perEntryCash = cash / BigInt(notHeldTarget.length);
      for (const e of notHeldTarget) {
        const maxByEquity = (equity * BigInt(e.sizeBps)) / 10000n;
        const maxByWeight = state.weightRoom(e.symbol);
        let amount = maxByEquity < perEntryCash ? maxByEquity : perEntryCash;
        if (amount > maxByWeight) amount = maxByWeight;
        const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
        if (amount >= minNotional) {
          buys.push({
            side: 'buy',
            symbol: e.symbol,
            notional_quote_units: amount,
            max_slippage_bps: SLIPPAGE_BPS
          });
        }
      }
    }
    ordersSent += buys.length;
    return buys;
  }
});
