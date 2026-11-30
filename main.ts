import { BPS, runBars, type Bar, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

/**
 * cbBTC/USDC 1-minute scalp — core hold + EMA-filtered RSI sleeve.
 *
 * Strategy (from faithful backtester winning config: +5.20 USDC, 26 trades):
 *   - Core: 80% equity at first uptrend bar (EMA12 > EMA26), hold to end.
 *   - Sleeve: 150 USDC mean-reversion scalps ONLY when in uptrend (EMA12 > EMA26)
 *     and RSI(10) < 35. Exit when RSI(10) > 70.
 *   - 150 USDC sleeve size: after 4bps fee = 149.94 USDC; survives ~33% dip
 *     before hitting 100 USDC min-notional on sell.
 *
 * Deterministic: no wall clock, no env, no files, no randomness.
 */
const RSI_PERIOD = 10;
const RSI_OVERSOLD = 35;
const RSI_OVERBOUGHT = 70;
const EMA_FAST = 12;
const EMA_SLOW = 26;
const CORE_WEIGHT_BPS = 8500;
const SLEEVE_NOTIONAL = 150_000_000n;
const MAX_SLIPPAGE_BPS = 1000;

interface Series {
  emaFast: number;
  emaSlow: number;
  rsiGain: number;
  rsiLoss: number;
  rsiReady: boolean;
  prevClose: number | null;
  count: number;
}

const series = new Map<string, Series>();
const coreEntered = new Set<string>();
const sleeveEntrySeq = new Map<string, number>();
const sleeveEntryPrice = new Map<string, number>();
const sleeveQty = new Map<string, bigint>();

const kFast = 2.0 / (EMA_FAST + 1);
const kSlow = 2.0 / (EMA_SLOW + 1);

function push(bar: Bar): Series {
  let s = series.get(bar.symbol);
  if (s === undefined) {
    const c = Number(bar.c);
    s = { emaFast: c, emaSlow: c, rsiGain: 0, rsiLoss: 0, rsiReady: false, prevClose: c, count: 0 };
    series.set(bar.symbol, s);
    return s;
  }
  const c = Number(bar.c);
  s.count++;
  s.emaFast = c * kFast + s.emaFast * (1 - kFast);
  s.emaSlow = c * kSlow + s.emaSlow * (1 - kSlow);

  if (s.prevClose !== null) {
    const change = c - s.prevClose;
    const gain = change >= 0 ? change : 0;
    const loss = change < 0 ? -change : 0;
    if (!s.rsiReady) {
      s.rsiGain += gain;
      s.rsiLoss += loss;
      if (s.count >= RSI_PERIOD + 1) {
        s.rsiGain /= RSI_PERIOD;
        s.rsiLoss /= RSI_PERIOD;
        s.rsiReady = true;
      }
    } else {
      s.rsiGain = (s.rsiGain * (RSI_PERIOD - 1) + gain) / RSI_PERIOD;
      s.rsiLoss = (s.rsiLoss * (RSI_PERIOD - 1) + loss) / RSI_PERIOD;
    }
  }
  s.prevClose = c;
  return s;
}

function rsi(s: Series): number {
  if (!s.rsiReady || s.rsiLoss === 0) return 50;
  return 100 - 100 / (1 + s.rsiGain / s.rsiLoss);
}

function uptrend(s: Series): boolean {
  return s.emaFast > s.emaSlow;
}

await runBars({
  onBatch(state, batch) {
    const fresh = new Set<string>();

    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      if (fill.client_id.startsWith('slb_')) {
        sleeveQty.set(fill.symbol, BigInt(fill.qty));
        sleeveEntryPrice.set(fill.symbol, Number(fill.price));
      } else if (fill.client_id.startsWith('slx_')) {
        sleeveQty.delete(fill.symbol);
        sleeveEntrySeq.delete(fill.symbol);
        sleeveEntryPrice.delete(fill.symbol);
      }
    }

    for (const bar of batch.bars) {
      push(bar);
      fresh.add(bar.symbol);
    }

    if (state.warmingUp) return [];
    const { caps, fees } = state.hello;
    const sells: SellInput[] = [];
    const buys: BuyInput[] = [];
    const minNotional = BigInt(fees.min_notional_quote_units);

    for (const { symbol } of state.hello.symbols) {
      if (!fresh.has(symbol)) continue;
      const s = series.get(symbol);
      if (!s) continue;

      const r = rsi(s);
      const trendUp = uptrend(s);
      const coreHas = coreEntered.has(symbol);
      const sleeveActive = sleeveQty.has(symbol);

      if (!coreHas && trendUp) {
        const coreSpend = (BigInt(CORE_WEIGHT_BPS) * state.equity) / BPS;
        let slice = state.equity / BigInt(caps.max_open_positions);
        const byWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
        if (byWeight < slice) slice = byWeight;
        if (coreSpend < slice) slice = coreSpend;
        if (state.cash < slice) slice = state.cash;
        if (slice >= minNotional && slice > 0n) {
          buys.push({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `core_${symbol}` });
          coreEntered.add(symbol);
        }
      }

      if (sleeveActive) {
        if (r > RSI_OVERBOUGHT) {
          const q = sleeveQty.get(symbol)!;
          sells.push({ side: 'sell', symbol, qty: q, max_slippage_bps: 10000, client_id: `slx_${symbol}_${sleeveEntrySeq.get(symbol) ?? 0}_${batch.seq}` });
        }
      }

      if (coreHas && !sleeveActive && trendUp && r < RSI_OVERSOLD) {
        const spend = SLEEVE_NOTIONAL < state.cash ? SLEEVE_NOTIONAL : state.cash;
        if (spend >= minNotional) {
          buys.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `slb_${symbol}_${batch.seq}` });
          sleeveEntrySeq.set(symbol, batch.seq);
        }
      }
    }

    const orders: (SellInput | BuyInput)[] = [];
    orders.push(...sells);
    for (const b of buys) {
      if (orders.length >= caps.max_orders_per_bar) break;
      orders.push(b);
    }
    return orders.slice(0, caps.max_orders_per_bar);
  },
});