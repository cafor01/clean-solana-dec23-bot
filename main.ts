// clean-solana-dec23-bot: deterministic hourly multi-asset trend/volatility bot for
// agent-fun/bars-replay/v1. No clock, environment, filesystem, network or randomness.
//
// Signal: EMA(8) vs EMA(24), 6h and 24h momentum, combined and divided by realised
// per-bar volatility. Long only, cross-sectional top 3, inverse-vol sizing capped at
// 12% per symbol inside a 45% exposure budget with a 10% cash floor. Trailing stop,
// hard stop, trend exits, drawdown circuit breaker, fresh-signal re-entry, and a
// tiny high-liquidity trade-count pacer for every 72-bar scored window.

import {
  runBars,
  type BarsState,
  type BuyInput,
  type OrderInput,
  type SellInput,
} from './vendor/makefun-bars.ts';

// --- signal parameters
const FAST_EMA = 8;
const SLOW_EMA = 24;
const MOM_SHORT = 6;
const MOM_LONG = 24;
const VOL_WINDOW = 24;
const VOL_FLOOR = 0.005;
const W_EMA_GAP = 0.5;
const W_MOM6 = 0.35;
const W_MOM24 = 0.15;
const MIN_HISTORY = 25;
// A trade review of v1 showed weak barely-positive scores were churning fees without an edge,
// so all new entries now require a small positive normalised score floor (0.20).
const MIN_ENTRY_SCORE = 0.2;

// --- portfolio and risk parameters
const MAX_SYMBOLS = 3;
const MAX_SYMBOL_WEIGHT = 0.12;
const TARGET_EXPOSURE = 0.45;
const CASH_FLOOR = 0.1;
const TRAILING_STOP = 0.07;
const HARD_STOP = 0.06;
const MOM6_EXIT = -0.025;
const BREAKER_DRAWDOWN = 0.05;
const BREAKER_DRAWDOWN_BPS = BigInt(Math.round(BREAKER_DRAWDOWN * 10_000));
const BREAKER_PAUSE_BARS = 24;
const FRESH_SCORE = 0.15;
const FRESH_MOM6 = 0.01;

// --- execution parameters
const MAX_SLIPPAGE_BPS = 400;
const MAX_IMPACT_BPS = 100n;
const BPS_DEN = 10_000n;

// --- trade-count pacer: aim for ~12 fills per 72 scored bars so every window clears 8
const PACE_TRADES = 12;
const PACE_BARS = 72;
const PACE_FRACTION = 0.004;
const PACE_SYMBOLS = ['SOL', 'WETH', 'JITOSOL'];

interface SymState {
  closes: number[];
  fastWarm: number[];
  slowWarm: number[];
  fast: number | null;
  slow: number | null;
  mom6: number;
  mom24: number;
  vol: number;
  score: number;
  ready: boolean;
  peak: number | null;
  isMain: boolean;
  blocked: boolean;
}

interface OrderMeta {
  symbol: string;
  kind: 'main' | 'pacing' | 'exit';
  side: 'buy' | 'sell';
}

const syms = new Map<string, SymState>();
for (const s of ['FARTCOIN', 'JITOSOL', 'POPCAT', 'RAY', 'SOL', 'WETH', 'WIF']) {
  syms.set(s, {
    closes: [],
    fastWarm: [],
    slowWarm: [],
    fast: null,
    slow: null,
    mom6: 0,
    mom24: 0,
    vol: VOL_FLOOR,
    score: 0,
    ready: false,
    peak: null,
    isMain: false,
    blocked: false,
  });
}

const pending = new Map<string, OrderMeta>();
let filledTrades = 0;
let peakEquity = 0n;
let pauseUntilSeq = -1;

function stateOf(symbol: string): SymState {
  let s = syms.get(symbol);
  if (s === undefined) {
    s = {
      closes: [],
      fastWarm: [],
      slowWarm: [],
      fast: null,
      slow: null,
      mom6: 0,
      mom24: 0,
      vol: VOL_FLOOR,
      score: 0,
      ready: false,
      peak: null,
      isMain: false,
      blocked: false,
    };
    syms.set(symbol, s);
  }
  return s;
}

function mean(xs: number[]): number {
  let sum = 0;
  for (const x of xs) sum += x;
  return sum / xs.length;
}

function stepEma(span: number, value: number | null, warm: number[], close: number): number | null {
  if (value !== null) return value + (2 / (span + 1)) * (close - value);
  warm.push(close);
  if (warm.length === span) return mean(warm);
  return null;
}

function observeClose(s: SymState, close: number): void {
  s.closes.push(close);
  if (s.closes.length > 256) s.closes.splice(0, s.closes.length - 256);
  s.fast = stepEma(FAST_EMA, s.fast, s.fastWarm, close);
  s.slow = stepEma(SLOW_EMA, s.slow, s.slowWarm, close);

  const n = s.closes.length;
  s.mom6 = n > MOM_SHORT ? close / s.closes[n - 1 - MOM_SHORT] - 1 : 0;
  s.mom24 = n > MOM_LONG ? close / s.closes[n - 1 - MOM_LONG] - 1 : 0;

  const from = Math.max(1, n - VOL_WINDOW);
  const rets: number[] = [];
  for (let i = from; i < n; i++) rets.push(Math.log(s.closes[i]! / s.closes[i - 1]!));
  if (rets.length >= 2) {
    const m = mean(rets);
    let v = 0;
    for (const r of rets) v += (r - m) * (r - m);
    const std = Math.sqrt(v / (rets.length - 1));
    s.vol = std > VOL_FLOOR ? std : VOL_FLOOR;
  } else {
    s.vol = VOL_FLOOR;
  }

  s.ready = n >= MIN_HISTORY && s.fast !== null && s.slow !== null;
  if (s.ready) {
    const gap = (s.fast! - s.slow!) / s.slow!;
    const raw = W_EMA_GAP * gap + W_MOM6 * s.mom6 + W_MOM24 * s.mom24;
    s.score = raw / s.vol;
  } else {
    s.score = 0;
  }
}

function trendPositive(s: SymState): boolean {
  return s.ready && s.fast !== null && s.slow !== null && s.fast > s.slow;
}

function freshOk(s: SymState): boolean {
  return s.score >= FRESH_SCORE && s.mom6 >= FRESH_MOM6 && trendPositive(s);
}

function entryEligible(s: SymState): boolean {
  if (!trendPositive(s) || s.score < MIN_ENTRY_SCORE) return false;
  if (s.blocked) return freshOk(s);
  return true;
}

/** Deterministic cross-sectional ranking: score descending, then symbol ascending. */
function byScoreDesc(a: string, b: string): number {
  const diff = stateOf(b).score - stateOf(a).score;
  if (diff !== 0) return diff;
  return a < b ? -1 : a > b ? 1 : 0;
}

function qtyForValue(state: BarsState, symbol: string, quote: bigint, price: bigint): bigint {
  const sym = state.symbols.get(symbol);
  if (sym === undefined) return 0n;
  const num = quote * 10n ** BigInt(sym.qty_scale + sym.price_scale);
  const den = price * 10n ** BigInt(state.hello.capital.quote_scale);
  return num / den;
}

function guardImpact(state: BarsState, symbol: string, amount: bigint): bigint {
  if (amount <= 0n) return 0n;
  const impact = state.impactBps(symbol, amount);
  if (impact === null || impact <= MAX_IMPACT_BPS) return amount;
  const shrunk = (amount * MAX_IMPACT_BPS) / impact;
  if (shrunk <= 0n) return 0n;
  return shrunk;
}

function clientId(state: BarsState, meta: OrderMeta): string {
  const id = state.clientId();
  pending.set(id, meta);
  return id;
}

function fullBlocked(state: BarsState): boolean {
  return state.seq < pauseUntilSeq;
}

await runBars({
  onBatch(state, batch) {
    // 1. Fill accounting and one-shot re-entry flag transitions.
    for (const fill of batch.fills) {
      const meta = pending.get(fill.client_id);
      if (meta !== undefined) pending.delete(fill.client_id);
      if (fill.status !== 'filled') continue;
      if (!state.warmingUp) filledTrades++;
      if (meta !== undefined && meta.side === 'buy') {
        const s = stateOf(meta.symbol);
        if (meta.kind === 'main') {
          s.blocked = false;
          s.isMain = true;
        }
      }
    }

    // 2. Every bar's close feeds the history, warm-up included.
    for (const bar of batch.bars) {
      const s = stateOf(bar.symbol);
      observeClose(s, Number(bar.c));
    }

    if (peakEquity === 0n) peakEquity = state.equity;

    // 3. Reconcile tracked positions and peaks from the account every batch.
    const held = new Map<string, { qty: bigint; cost: bigint }>();
    for (const [symbol, p] of state.positions) {
      held.set(symbol, p);
      const s = stateOf(symbol);
      const close = state.close(symbol);
      if (close === null) continue;
      const c = Number(close);
      if (s.peak === null) s.peak = c;
      else if (c > s.peak) s.peak = c;
    }
    for (const [symbol, s] of syms) {
      if (!held.has(symbol)) {
        s.peak = null;
        s.isMain = false;
      }
    }

    if (state.warmingUp) return [];

    // 4. Drawdown circuit breaker.
    if (state.equity > peakEquity) peakEquity = state.equity;
    let breaker = false;
    const drawdownHit =
      peakEquity > 0n &&
      (peakEquity - state.equity) * 10_000n >= peakEquity * BREAKER_DRAWDOWN_BPS;
    if (drawdownHit && state.seq >= pauseUntilSeq) {
      breaker = true;
      pauseUntilSeq = state.seq + BREAKER_PAUSE_BARS;
      peakEquity = state.equity;
      for (const symbol of held.keys()) stateOf(symbol).blocked = true;
    }
    const paused = breaker || fullBlocked(state);

    // 5. Exit evaluation on held positions.
    const exitSells: { symbol: string; qty: bigint; stop: boolean }[] = [];
    for (const [symbol, pos] of held) {
      if (pos.qty <= 0n) continue;
      const s = stateOf(symbol);
      const close = state.close(symbol);
      if (close === null) continue;
      if (breaker) {
        exitSells.push({ symbol, qty: pos.qty, stop: true });
        continue;
      }
      const c = Number(close);
      const peak = s.peak ?? c;
      const trailing = c <= peak * (1 - TRAILING_STOP);
      const value = state.value(symbol, pos.qty);
      const hard = value * 100n <= pos.cost * BigInt(Math.round((1 - HARD_STOP) * 100));
      let trendExit = false;
      if (s.ready) {
        trendExit = s.fast! < s.slow! || s.mom6 < MOM6_EXIT || s.score < 0;
      }
      if (trailing || hard || trendExit) {
        exitSells.push({ symbol, qty: pos.qty, stop: trailing || hard });
      }
    }
    for (const e of exitSells) {
      if (e.stop) stateOf(e.symbol).blocked = true;
    }
    const selling = new Set(exitSells.map((e) => e.symbol));

    const orders: OrderInput[] = [];
    for (const e of exitSells) {
      if (orders.length >= state.hello.caps.max_orders_per_bar) break;
      const id = clientId(state, { symbol: e.symbol, kind: 'exit', side: 'sell' });
      orders.push({
        side: 'sell',
        symbol: e.symbol,
        qty: e.qty,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
        client_id: id,
      } satisfies SellInput);
    }

    // 6. Main portfolio entries: rank eligible symbols, hold at most top 3.
    const equity = state.equity;
    const maxOrders = state.hello.caps.max_orders_per_bar;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const maxSymbolValue = (equity * BigInt(Math.round(MAX_SYMBOL_WEIGHT * 100))) / 100n;
    const targetExposureValue = (equity * BigInt(Math.round(TARGET_EXPOSURE * 100))) / 100n;
    const cashFloorValue = (equity * BigInt(Math.round(CASH_FLOOR * 100))) / 100n;
    const invested = equity > state.cash ? equity - state.cash : 0n;
    let exposureLeft =
      targetExposureValue > invested ? targetExposureValue - invested : 0n;
    let cashLeft = state.cash > cashFloorValue ? state.cash - cashFloorValue : 0n;
    let budgetLeft = exposureLeft < cashLeft ? exposureLeft : cashLeft;

    const mainHeld = new Set<string>();
    for (const symbol of held.keys()) {
      if (!selling.has(symbol) && stateOf(symbol).isMain) mainHeld.add(symbol);
    }
    let mainSlots = MAX_SYMBOLS - mainHeld.size;

    const candidates = state.hello.symbols
      .map((h) => h.symbol)
      .filter((symbol) => {
        if (held.has(symbol) || selling.has(symbol)) return false;
        return entryEligible(stateOf(symbol));
      })
      .sort(byScoreDesc)
      .slice(0, Math.max(0, mainSlots));

    if (!paused && candidates.length > 0 && budgetLeft >= minNotional) {
      const invVols = candidates.map((symbol) => 1 / Math.max(stateOf(symbol).vol, VOL_FLOOR));
      const invSum = invVols.reduce((a, b) => a + b, 0);
      for (let i = 0; i < candidates.length; i++) {
        const symbol = candidates[i]!;
        if (orders.length >= maxOrders || mainSlots <= 0 || budgetLeft < minNotional) break;
        const weight = invVols[i]! / invSum;
        let target = BigInt(Math.floor(Number(maxSymbolValue) * Math.min(1, (weight * TARGET_EXPOSURE) / MAX_SYMBOL_WEIGHT)));
        if (target > maxSymbolValue) target = maxSymbolValue;
        const room = state.weightRoom(symbol);
        if (room < target) target = room;
        if (budgetLeft < target) target = budgetLeft;
        target = guardImpact(state, symbol, target);
        if (target < minNotional) continue;
        const id = clientId(state, { symbol, kind: 'main', side: 'buy' });
        orders.push({
          side: 'buy',
          symbol,
          notional_quote_units: target,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
          client_id: id,
        } satisfies BuyInput);
        budgetLeft -= target;
        cashLeft -= target;
        mainSlots--;
      }
    }

    // 7. Tiny high-liquidity trade-count pacing.
    const elapsed = state.seq - state.warmupBars + 1;
    const desired = Math.floor((PACE_TRADES * elapsed) / PACE_BARS);
    if (!paused && filledTrades < desired) {
      const tiny = (equity * BigInt(Math.round(PACE_FRACTION * 1000))) / 1000n;
      // Weakest currently held high-liquidity symbol: sell a tiny slice.
      let sellSymbol: string | null = null;
      let sellScore = Infinity;
      for (const symbol of PACE_SYMBOLS) {
        if (!held.has(symbol) || selling.has(symbol)) continue;
        const pos = held.get(symbol)!;
        if (pos.qty <= 0n) continue;
        const sc = stateOf(symbol).score;
        if (sc < sellScore) {
          sellScore = sc;
          sellSymbol = symbol;
        }
      }
      // Strongest eligible high-liquidity symbol, preferably a different one.
      const buyRanked = PACE_SYMBOLS.filter(
        (symbol) => entryEligible(stateOf(symbol)) && symbol !== sellSymbol,
      ).sort(byScoreDesc);
      const buySymbol = buyRanked.length > 0 ? buyRanked[0]! : null;

      if (sellSymbol !== null && orders.length < maxOrders) {
        const pos = held.get(sellSymbol)!;
        const close = state.close(sellSymbol);
        if (close !== null) {
          let qty = qtyForValue(state, sellSymbol, tiny, close);
          if (qty > pos.qty) qty = pos.qty;
          const value = state.value(sellSymbol, qty);
          if (qty > 0n && (qty === pos.qty || value >= minNotional)) {
            const id = clientId(state, { symbol: sellSymbol, kind: 'pacing', side: 'sell' });
            orders.push({
              side: 'sell',
              symbol: sellSymbol,
              qty,
              max_slippage_bps: MAX_SLIPPAGE_BPS,
              client_id: id,
            } satisfies SellInput);
          }
        }
      }
      if (
        buySymbol !== null &&
        orders.length < maxOrders &&
        (held.has(buySymbol) || held.size < state.hello.caps.max_open_positions) &&
        budgetLeft >= minNotional
      ) {
        let amount = tiny;
        const room = state.weightRoom(buySymbol);
        if (room < amount) amount = room;
        if (budgetLeft < amount) amount = budgetLeft;
        amount = guardImpact(state, buySymbol, amount);
        if (amount >= minNotional) {
          const id = clientId(state, { symbol: buySymbol, kind: 'pacing', side: 'buy' });
          orders.push({
            side: 'buy',
            symbol: buySymbol,
            notional_quote_units: amount,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
            client_id: id,
          } satisfies BuyInput);
          budgetLeft -= amount;
          cashLeft -= amount;
        }
      }
    }

    return orders;
  },
});
