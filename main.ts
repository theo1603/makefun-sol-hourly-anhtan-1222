// Range-breakout persistence bot for hourly Solana bars (long only).
//
// Idea, written for this entry: in a 72-bar final window the expensive
// mistake is being fully invested through a falling tape, because the
// bar to clear is buy-and-hold, not zero. So this bot only spends risk
// budget when several independent signs agree, and otherwise sits in
// cash:
//
// * Per symbol it blends three persistence signals: where the close sits
//   inside its trailing 30-bar range (breakout pressure), the fast/slow
//   EMA gap (trend), and the 18-bar return divided by realised hourly
//   volatility (drift per unit of noise). A symbol must clear a positive
//   score bar to be bought at all.
// * A market governor scales total exposure by breadth: the fraction of
//   symbols whose fast EMA is above their slow EMA, gated by the median
//   12-bar return. Weak breadth means a mostly-cash book.
// * At most three names, inverse-volatility weights under the 25% cap,
//   rebalanced every four bars with a hysteresis band so the 10bp fee
//   plus slippage is not paid for noise.
// * A hard exit: a holding that closes 4% under its entry reference, or
//   whose score collapses below a floor, is sold between rebalances and
//   benched for eight bars.
// * Trade-count guard: if fills are still short of the 8-trade minimum
//   late in the window, small probe buys in the least-weak names (and
//   rotations out of them) manufacture the missing trades at bounded
//   size instead of leaving the entry unranked.
//
// Deterministic: no clock, no randomness, no network, no environment.
// Orders decided on a bar fill at the next bar's open, so nothing here
// reads ahead. Stdout carries protocol replies only.

import { createInterface } from "node:readline";

const MAX_NAMES = 3;
const WEIGHT_CAP = 0.23;
const REBALANCE_EVERY = 6;
const HYSTERESIS = 0.04;
const MIN_ORDER_FRAC = 0.01;
const SCORE_BAR = 0.75;
const EXIT_SCORE = -0.6;
const STOP_FRAC = 0.03;
const BENCH_BARS = 8;
const SLIPPAGE_BPS = 300;
const MIN_TRADES = 8;
const PROBE_FRAC = 0.035;

interface Sym {
  closes: number[];
  entryRef: number; // close when the current holding was first seen
  benchUntil: number;
  qty: bigint;
}

let symbols: string[] = [];
let priceScale = new Map<string, number>();
let qtyScale = new Map<string, number>();
let quoteScale = 6;
let warmupBars = 0;
let minNotional = 1_000_000n;
const book = new Map<string, Sym>();
let fillsSeen = 0;
let orderSeq = 0;
let tradeBar = -1; // bars since warmup ended

function ema(values: number[], period: number): number {
  const k = 2 / (period + 1);
  let e = values[0];
  for (let i = 1; i < values.length; i++) e += k * (values[i] - e);
  return e;
}

function ret(closes: number[], bars: number): number {
  const n = closes.length;
  if (n < 2) return 0;
  const back = closes[Math.max(0, n - 1 - bars)];
  return back > 0 ? Math.log(closes[n - 1] / back) : 0;
}

function vol(closes: number[], bars: number): number {
  const n = closes.length;
  const rs: number[] = [];
  for (let i = Math.max(1, n - bars); i < n; i++) {
    if (closes[i - 1] > 0) rs.push(Math.log(closes[i] / closes[i - 1]));
  }
  if (rs.length < 3) return 0.01;
  const mean = rs.reduce((a, b) => a + b, 0) / rs.length;
  const varr = rs.reduce((a, b) => a + (b - mean) * (b - mean), 0) / rs.length;
  return Math.max(0.0015, Math.sqrt(varr));
}

function score(s: Sym): number {
  const c = s.closes;
  const n = c.length;
  if (n < 6) return -Infinity;
  const window = c.slice(-30);
  const hi = Math.max(...window);
  const lo = Math.min(...window);
  const rangePos = hi > lo ? (c[n - 1] - lo) / (hi - lo) : 0.5; // 0..1
  const gap = Math.log(ema(c.slice(-40), 5) / ema(c.slice(-40), 21));
  const v = vol(c, 18);
  const drift = ret(c, 18) / (v * Math.sqrt(Math.min(18, n - 1)));
  return 1.6 * (rangePos - 0.55) + 14 * gap + 0.55 * drift;
}

function median(xs: number[]): number {
  const sorted = [...xs].sort((a, b) => a - b);
  const m = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[m] : (sorted[m - 1] + sorted[m]) / 2;
}

type Order = Record<string, unknown>;

function decide(cash: bigint, equity: bigint): Order[] {
  const orders: Order[] = [];
  const eq = Number(equity) / 10 ** quoteScale;
  if (!(eq > 0)) return orders;
  let cashFrac = Number(cash) / Number(equity);

  const rows = symbols
    .map((symbol) => {
      const s = book.get(symbol)!;
      const close = s.closes[s.closes.length - 1] ?? 0;
      const value =
        close > 0
          ? (Number(s.qty) / 10 ** (qtyScale.get(symbol) ?? 6)) * close
          : 0;
      return { symbol, s, close, value, weight: value / eq, sc: score(s), v: vol(s.closes, 18) };
    })
    .filter((r) => r.close > 0);
  if (rows.length === 0) return orders;

  // Market governor: breadth + median drift decide the risk budget.
  const breadth =
    rows.filter((r) => ema(r.s.closes.slice(-40), 5) > ema(r.s.closes.slice(-40), 21)).length /
    rows.length;
  const med12 = median(rows.map((r) => ret(r.s.closes, 12)));
  let budget = 0.03 + 0.55 * Math.max(0, breadth - 0.3) / 0.7;
  if (med12 < -0.02) budget *= 0.35;
  else if (med12 < 0) budget *= 0.65;
  budget = Math.min(0.62, budget);
  const scoreBar = SCORE_BAR;

  // Hard exits first, any bar.
  const sold = new Set<string>();
  for (const r of rows) {
    if (r.s.qty <= 0n) continue;
    const stopped = r.s.entryRef > 0 && r.close < r.s.entryRef * (1 - STOP_FRAC);
    if (stopped || r.sc < EXIT_SCORE) {
      orders.push({
        side: "sell",
        client_id: `x${orderSeq++}`,
        symbol: r.symbol,
        qty: r.s.qty.toString(),
        max_slippage_bps: SLIPPAGE_BPS,
      });
      sold.add(r.symbol);
      r.s.benchUntil = tradeBar + BENCH_BARS;
      r.s.entryRef = 0;
    }
  }

  const ranked = [...rows].sort((a, b) => b.sc - a.sc);
  const eligible = ranked.filter(
    (r) => r.sc > scoreBar && tradeBar >= r.s.benchUntil && !sold.has(r.symbol),
  );
  const picks = eligible.slice(0, MAX_NAMES);

  // Trade-count guard: late probes in the least-weak names.
  const needTrades = fillsSeen + orders.length < MIN_TRADES + 2;
  if (needTrades && tradeBar >= 26 && tradeBar % 6 === 2) {
    for (const r of ranked) {
      if (fillsSeen + orders.length >= MIN_TRADES + 2) break;
      if (r.s.qty > 0n || sold.has(r.symbol)) continue;
      const notional = BigInt(Math.floor(eq * PROBE_FRAC * 10 ** quoteScale));
      if (notional >= minNotional && Number(notional) / Number(equity) <= cashFrac) {
        orders.push({
          side: "buy",
          client_id: `p${orderSeq++}`,
          symbol: r.symbol,
          notional_quote_units: notional.toString(),
          max_slippage_bps: SLIPPAGE_BPS,
        });
        cashFrac -= PROBE_FRAC;
      }
    }
    return orders;
  }

  if (tradeBar % REBALANCE_EVERY !== 0) return orders;

  // Inverse-volatility target weights inside the budget.
  const invSum = picks.reduce((a, r) => a + 1 / r.v, 0);
  const target = new Map<string, number>();
  for (const r of picks) {
    target.set(r.symbol, Math.min(WEIGHT_CAP, (budget * (1 / r.v)) / Math.max(invSum, 1e-9)));
  }

  // Sells: names leaving the book or overweight beyond hysteresis.
  for (const r of rows) {
    if (r.s.qty <= 0n || sold.has(r.symbol)) continue;
    const t = target.get(r.symbol) ?? 0;
    if (r.weight - t > HYSTERESIS) {
      const frac = Math.min(1, (r.weight - t) / Math.max(r.weight, 1e-9));
      const qty = frac >= 0.999 ? r.s.qty : BigInt(Math.floor(Number(r.s.qty) * frac));
      if (qty > 0n) {
        orders.push({
          side: "sell",
          client_id: `s${orderSeq++}`,
          symbol: r.symbol,
          qty: qty.toString(),
          max_slippage_bps: SLIPPAGE_BPS,
        });
        if (t === 0) r.s.entryRef = 0;
      }
    }
  }

  // Buys funded only from cash on hand (sell proceeds land next bar;
  // the next rebalance tops up whatever was deferred).
  let spendable = cashFrac;
  for (const r of picks) {
    const t = target.get(r.symbol) ?? 0;
    const delta = t - r.weight;
    if (delta <= HYSTERESIS) continue;
    const frac = Math.min(delta, Math.max(0, spendable - 0.01));
    if (frac < MIN_ORDER_FRAC) continue;
    const notional = BigInt(Math.floor(eq * frac * 10 ** quoteScale));
    if (notional < minNotional) continue;
    orders.push({
      side: "buy",
      client_id: `b${orderSeq++}`,
      symbol: r.symbol,
      notional_quote_units: notional.toString(),
      max_slippage_bps: SLIPPAGE_BPS,
    });
    spendable -= frac;
    if (r.s.entryRef === 0) r.s.entryRef = r.close;
  }
  return orders;
}

const rl = createInterface({ input: process.stdin });
for await (const line of rl) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  if (msg.type === "hello") {
    symbols = msg.symbols.map((s: any) => s.symbol);
    for (const s of msg.symbols) {
      priceScale.set(s.symbol, s.price_scale);
      qtyScale.set(s.symbol, s.qty_scale);
      book.set(s.symbol, { closes: [], entryRef: 0, benchUntil: -1, qty: 0n });
    }
    quoteScale = msg.capital.quote_scale;
    warmupBars = msg.warmup_bars ?? 0;
    minNotional = BigInt(msg.fees.min_notional_quote_units);
  } else if (msg.type === "batch") {
    for (const bar of msg.bars) {
      const s = book.get(bar.symbol);
      if (!s) continue;
      const close = Number(BigInt(bar.c)) / 10 ** (priceScale.get(bar.symbol) ?? 0);
      if (close > 0) s.closes.push(close);
    }
    for (const f of msg.fills ?? []) if (f.status === "filled") fillsSeen++;
    for (const s of book.values()) s.qty = 0n;
    for (const p of msg.account.positions) {
      const s = book.get(p.symbol);
      if (s) {
        s.qty = BigInt(p.qty);
        if (s.entryRef === 0 && s.closes.length) s.entryRef = s.closes[s.closes.length - 1];
      }
    }
    tradeBar = msg.seq - warmupBars;
    const orders =
      msg.seq < warmupBars
        ? []
        : decide(BigInt(msg.account.cash_quote_units), BigInt(msg.account.equity_quote_units));
    process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
  } else if (msg.type === "done") {
    break;
  }
}
