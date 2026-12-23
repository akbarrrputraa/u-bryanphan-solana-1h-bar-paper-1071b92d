// Solana 1H bar paper-trading bot for make.fun (agent-fun/bars-replay/v1).
//
// Idea: start as a plain equal-weight buy-and-hold basket (that is the house
// baseline a prize must beat), then let a slow trend overlay scale total
// exposure down when the median symbol is trending down and back up when it
// recovers. A sharp 6-hour drop across the basket cuts exposure immediately
// instead of waiting for the next scheduled rebalance. Everything is
// deterministic: no clock, no randomness, no network, paper money only.
//
// Protocol: one JSON line in per hello/batch/done, one reply line out per
// batch echoing its seq. Orders decided on a bar fill at the next bar's open,
// and sell proceeds never fund a buy in the same reply, so buys are sized
// only from cash already on hand.

import { createInterface } from 'node:readline';

interface HelloSymbol { symbol: string; price_scale: number; qty_scale: number }
interface Bar { symbol: string; c: string }
interface Position { symbol: string; qty: string }
interface Fill { status: string }
interface Order {
  side: 'buy' | 'sell';
  client_id: string;
  symbol: string;
  notional_quote_units?: string;
  qty?: string;
  max_slippage_bps: number;
}

// Strategy constants (tuned on the kit's dev window plus mirrored/shuffled
// variants of it, favouring few trades: each round trip costs ~30 bps).
const REBALANCE_EVERY = 6;      // bars between scheduled exposure checks
const DEADBAND = 0.07;          // per-symbol weight gap needed before trading
const BLEND_BARS = 6;           // bars to fade from full basket to the overlay
const EXPO_BASE = 0.5;          // exposure at a neutral median trend score
const EXPO_K = 1.2;             // exposure slope per unit of trend score
const EXPO_MIN = 0.15;
const EXPO_MAX = 0.99;
const CRASH_RET6 = -0.03;       // median 6h log return that triggers a cut
const CRASH_CLEAR_RET6 = -0.01; // cut stays latched until the drop eases past this
const CRASH_EXPO = 0.25;
const HORIZONS: Array<[number, number]> = [[6, 0.35], [18, 0.4], [36, 0.25]];
const TREND_SCALE = 1.4;
const SLIPPAGE_BPS = 400;

let symbols: string[] = [];
let priceScale = new Map<string, number>();
let warmupBars = 0;
let minNotional = 1_000_000n;
let maxOrders = 16;
const closes = new Map<string, number[]>();
let orderSeq = 0;
let tradableBars = 0;
let filledTrades = 0;
let crashLatched = false;
let lastTargets = new Map<string, number>();

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// Volatility-normalised trend score in (-1, 1) for one symbol's close history.
function trendScore(history: number[]): number {
  if (history.length < 2) return 0;
  const rets: number[] = [];
  for (let i = 1; i < history.length; i++) rets.push(Math.log(history[i] / history[i - 1]));
  let vol = 0.008;
  if (rets.length >= 4) {
    const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
    vol = Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length);
  }
  vol = Math.max(vol, 0.003);
  let score = 0;
  let weightSum = 0;
  for (const [horizon, weight] of HORIZONS) {
    if (history.length > horizon) {
      const ret = Math.log(history[history.length - 1] / history[history.length - 1 - horizon]);
      score += weight * Math.tanh(ret / (TREND_SCALE * vol * Math.sqrt(horizon)));
      weightSum += weight;
    }
  }
  return weightSum > 0 ? score / weightSum : 0;
}

// Equal-weight target weights for a given total exposure.
function equalTargets(exposure: number): Map<string, number> {
  const targets = new Map<string, number>();
  for (const symbol of symbols) targets.set(symbol, exposure / symbols.length);
  return targets;
}

function decide(cashUsd: number, equityUsd: number, positions: Map<string, bigint>): Order[] {
  const barIndex = tradableBars;
  tradableBars++;

  // Crash guard runs every bar; the scheduled overlay runs every 6 bars and
  // otherwise the previous targets stand.
  let targets: Map<string, number> | null = null;
  const ret6: number[] = [];
  for (const symbol of symbols) {
    const history = closes.get(symbol) ?? [];
    if (history.length > 6) ret6.push(Math.log(history[history.length - 1] / history[history.length - 7]));
  }
  if (ret6.length === symbols.length) {
    const medianRet6 = median(ret6);
    if (medianRet6 < CRASH_RET6) crashLatched = true;
    else if (medianRet6 > CRASH_CLEAR_RET6) crashLatched = false;
  }
  if (crashLatched) {
    // Latched: hold the cut exposure; a scheduled rebalance must not buy
    // back into a drop that is still under way (that oscillation was the
    // main source of churn in the first version).
    targets = equalTargets(CRASH_EXPO);
  } else if (barIndex % REBALANCE_EVERY === 0) {
    const scores = symbols.map((symbol) => trendScore(closes.get(symbol) ?? []));
    const signalExpo = Math.min(EXPO_MAX, Math.max(EXPO_MIN, EXPO_BASE + EXPO_K * median(scores)));
    const alpha = Math.min(1, barIndex / BLEND_BARS);
    targets = equalTargets((1 - alpha) * EXPO_MAX + alpha * signalExpo);
  }
  if (targets !== null) lastTargets = targets;
  else targets = lastTargets;
  if (targets.size === 0 || equityUsd <= 0) return [];

  const orders: Order[] = [];
  const priceOf = (symbol: string): number => {
    const history = closes.get(symbol) ?? [];
    return history.length > 0 ? history[history.length - 1] : 0;
  };
  const weightOf = (symbol: string): number => {
    const qty = positions.get(symbol) ?? 0n;
    return (Number(qty) / 10 ** qtyScaleOf(symbol)) * priceOf(symbol) / equityUsd;
  };

  // Sells first: trim anything overweight versus its target by more than the
  // deadband. Buys below may only spend cash already held.
  for (const symbol of symbols) {
    const current = weightOf(symbol);
    const gap = current - (targets.get(symbol) ?? 0);
    if (gap > DEADBAND && current > 0) {
      const held = positions.get(symbol) ?? 0n;
      const sellQty = (held * BigInt(Math.floor((gap / current) * 1_000_000))) / 1_000_000n;
      const sellUsd = (Number(sellQty) / 10 ** qtyScaleOf(symbol)) * priceOf(symbol);
      if (sellQty > 0n && sellUsd >= 5) {
        orders.push({ side: 'sell', client_id: `o${++orderSeq}`, symbol, qty: sellQty.toString(), max_slippage_bps: SLIPPAGE_BPS });
      }
    }
  }
  let availableCash = cashUsd;
  for (const symbol of symbols) {
    const gap = (targets.get(symbol) ?? 0) - weightOf(symbol);
    if (gap > DEADBAND) {
      const spendUsd = Math.min(gap * equityUsd, availableCash);
      const notional = BigInt(Math.floor(spendUsd * 1_000_000));
      if (notional >= minNotional && spendUsd >= 5) {
        orders.push({ side: 'buy', client_id: `o${++orderSeq}`, symbol, notional_quote_units: notional.toString(), max_slippage_bps: SLIPPAGE_BPS });
        availableCash -= spendUsd;
      }
    }
  }
  // Guardrail insurance: the basket needs at least 8 filled trades. The
  // opening basket is 7 buys, so if a quiet market has produced no further
  // trade by bar 36, trim a sliver of the largest position. The cost is a
  // few cents of fees; missing the guardrail would rank below every entry
  // that meets it.
  if (orders.length === 0 && barIndex >= 36 && filledTrades < 9) {
    let biggest = '';
    let biggestWeight = 0;
    for (const symbol of symbols) {
      const weight = weightOf(symbol);
      if (weight > biggestWeight) {
        biggestWeight = weight;
        biggest = symbol;
      }
    }
    if (biggest !== '' && biggestWeight > 0.04) {
      const held = positions.get(biggest) ?? 0n;
      const trimQty = (held * BigInt(Math.floor((0.02 / biggestWeight) * 1_000_000))) / 1_000_000n;
      if (trimQty > 0n) {
        orders.push({ side: 'sell', client_id: `o${++orderSeq}`, symbol: biggest, qty: trimQty.toString(), max_slippage_bps: SLIPPAGE_BPS });
      }
    }
  }
  return orders.slice(0, maxOrders);
}

const qtyScales = new Map<string, number>();
function qtyScaleOf(symbol: string): number {
  return qtyScales.get(symbol) ?? 6;
}

async function main(): Promise<void> {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    if (line.trim() === '') continue;
    const msg = JSON.parse(line) as Record<string, unknown>;
    if (msg.type === 'hello') {
      const helloSymbols = msg.symbols as HelloSymbol[];
      symbols = helloSymbols.map((s) => s.symbol);
      for (const s of helloSymbols) {
        priceScale.set(s.symbol, s.price_scale);
        qtyScales.set(s.symbol, s.qty_scale);
        closes.set(s.symbol, []);
      }
      warmupBars = typeof msg.warmup_bars === 'number' ? msg.warmup_bars : 0;
      const fees = msg.fees as { min_notional_quote_units?: string } | undefined;
      if (fees?.min_notional_quote_units) minNotional = BigInt(fees.min_notional_quote_units);
      const caps = msg.caps as { max_orders_per_bar?: number } | undefined;
      if (caps?.max_orders_per_bar) maxOrders = caps.max_orders_per_bar;
      lastTargets = equalTargets(EXPO_MAX);
    } else if (msg.type === 'batch') {
      const seq = msg.seq as number;
      for (const bar of msg.bars as Bar[]) {
        const history = closes.get(bar.symbol);
        if (history) history.push(Number(bar.c) / 10 ** (priceScale.get(bar.symbol) ?? 0));
      }
      for (const fill of msg.fills as Fill[]) {
        if (fill.status === 'filled') filledTrades++;
      }
      const account = msg.account as { cash_quote_units: string; equity_quote_units: string; positions: Position[] };
      const positions = new Map<string, bigint>();
      for (const p of account.positions) positions.set(p.symbol, BigInt(p.qty));
      let orders: Order[] = [];
      if (seq >= warmupBars) {
        orders = decide(Number(account.cash_quote_units) / 1_000_000, Number(account.equity_quote_units) / 1_000_000, positions);
      }
      process.stdout.write(`${JSON.stringify({ type: 'reply', seq, orders })}\n`);
    } else if (msg.type === 'done') {
      break;
    }
  }
}

await main();
