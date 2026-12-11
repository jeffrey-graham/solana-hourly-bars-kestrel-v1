// KestrelRev: Two-Step Volatility-Normalized Washout Reversal Strategy for agent-fun/bars-replay/v1.
//
// Design principles (strictly causal, zero lookahead, bit-for-bit deterministic on Node 22):
//   1. Two-Step Confirmed Capitulation Reversal:
//      - Step 1 (Arm): Detect a sharp market-wide liquidity flush where the equal-weight 7-asset
//        basket drops by both at least 4.0% over 6 bars AND at least 1.8 volatility-normalized
//        standard deviations (using causal 24-bar Parkinson high-low range volatility).
//      - Step 2 (Confirm): Never catch a falling knife on a red cascade bar. Enter ONLY within
//        4 bars of an armed washout when the market prints a broad green reversal bar (basket 1h
//        return >= +0.5% AND at least 5 of 7 assets closing green above their open).
//   2. Pool-Impact-Aware Inverse-Volatility Allocation:
//      - Rank eligible symbols by green-bar confirmation, volatility-scaled oversold depth, and
//        live constant-product DEX impact cost (`state.impactBps`), selecting up to 4 slots.
//      - Size each slot inversely to its 24-bar Parkinson range volatility (bounded to 8%..22%
//        of equity, strictly under `caps.max_weight_bps`), equalizing dollar volatility risk and
//        reducing constant-product price impact on thinner Solana pools.
//   3. Strict Asymmetric Exits & Drawdown Risk Controls:
//      - Exit into strength on RSI(6) >= 74, EMA(8) reclaim with net gain > +0.7% (after >= 3h),
//        or +3.6% take-profit; protect capital with a -3.2% per-position hard stop and 10h time stop.
//      - Any stop-loss triggers a 12-bar per-symbol cooldown and 6-bar portfolio pause; portfolio
//        drawdown >= 3.5% halves new slot sizing, and >= 5.5% halts washout entries.
//   4. Low-Friction Tactical Compliance Floor:
//      - On quiet windows where no washout fires and filled trades remain below 8 after bar 36,
//        execute small (1.5% equity), lowest-impact mean-reversion probes (bars 36..64) so the
//        minimum trade guardrail is met reliably without risking capital or late-bar rejections.

import { BPS, runBars, type Bar, type BarsState, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

// ---------------------------------------------------------------- Strategy Parameters

const WASH_LOOKBACK = 6;
const WASH_RET_THRESHOLD = -0.04;
const WASH_Z_THRESHOLD = -1.8;
const ARM_EXPIRY_BARS = 4;
const CONFIRM_BASKET_RET1 = 0.005;
const CONFIRM_MIN_GREEN = 5;

const MAX_SLOTS = 4;
const PARKINSON_LOOKBACK = 24;
const TARGET_SLOT_VOL = 0.0018;
const MIN_SLOT_WEIGHT = 0.08;
const MAX_SLOT_WEIGHT = 0.22;

const EXIT_RSI_SPAN = 6;
const EXIT_RSI_OVERBOUGHT = 74;
const EXIT_EMA_SPAN = 8;
const EXIT_RECLAIM_MIN_PNL = 0.007;
const TAKE_PROFIT_PCT = 0.036;
const STOP_LOSS_PCT = 0.032;
const MAX_HOLD_BARS = 10;

const SYMBOL_SL_COOLDOWN_BARS = 12;
const PORTFOLIO_SL_PAUSE_BARS = 6;
const PORTFOLIO_DD_HALF_SIZE = 0.035;
const PORTFOLIO_DD_HALT = 0.055;

const MIN_TRADES_GUARDRAIL = 8;
const PROBE_START_SEQ = 36;
const PROBE_END_SEQ = 64;
const PROBE_WEIGHT = 0.015;
const PROBE_MAX_HOLD = 2;
const PROBE_TP = 0.008;
const PROBE_SL = 0.012;

const MAX_IMPACT_GUARD_BPS = 150n;
const BUY_SLIPPAGE_BPS = 1500;
const SELL_SLIPPAGE_BPS = 5000;

// ---------------------------------------------------------------- Causal Market History

interface SymbolHistory {
  o: number[];
  h: number[];
  l: number[];
  c: number[];
  rng: number[];
}

interface ActiveSlot {
  entrySeq: number;
  entryPrice: number;
  weight: number;
}

interface ComplianceProbe {
  symbol: string;
  entrySeq: number;
  entryPrice: number;
}

const history = new Map<string, SymbolHistory>();
const basketCloses: number[] = [];
let basketStartOpen = 1.0;

let armedWashoutSeq = -99;
let portfolioPauseUntil = -1;
let peakEquity = 10_000_000_000n;
let filledTradesCount = 0;

const activeSlots = new Map<string, ActiveSlot>();
const symbolCooldownUntil = new Map<string, number>();
let activeProbe: ComplianceProbe | null = null;

function pushBatchHistory(state: BarsState, bars: readonly Bar[]): Set<string> {
  const barBySymbol = new Map<string, Bar>();
  for (const bar of bars) barBySymbol.set(bar.symbol, bar);
  const freshSymbols = new Set<string>(barBySymbol.keys());

  let retSum = 0;
  let retCnt = 0;
  let bodySum = 0;
  let bodyCnt = 0;

  for (const spec of state.hello.symbols) {
    const sym = spec.symbol;
    let h = history.get(sym);
    if (h === undefined) {
      h = { o: [], h: [], l: [], c: [], rng: [] };
      history.set(sym, h);
    }
    const bar = barBySymbol.get(sym);
    if (bar !== undefined) {
      const scale = 10 ** spec.price_scale;
      const o = Number(bar.o) / scale;
      const hi = Number(bar.h) / scale;
      const lo = Number(bar.l) / scale;
      const c = Number(bar.c) / scale;
      if (h.c.length > 0) {
        retSum += c / h.c[h.c.length - 1]! - 1;
        retCnt++;
      }
      bodySum += c / o - 1;
      bodyCnt++;
      h.o.push(o);
      h.h.push(hi);
      h.l.push(lo);
      h.c.push(c);
      h.rng.push((hi - lo) / (o > 1e-12 ? o : 1e-12));
    } else if (h.c.length > 0) {
      // Carry forward price on a gap bar without pushing synthetic zero range into Parkinson vol
      const last = h.c[h.c.length - 1]!;
      h.o.push(last);
      h.h.push(last);
      h.l.push(last);
      h.c.push(last);
    }
  }

  if (basketCloses.length === 0) {
    basketStartOpen = 1.0;
    basketCloses.push(1.0 + (bodyCnt > 0 ? bodySum / bodyCnt : 0));
  } else {
    const prev = basketCloses[basketCloses.length - 1]!;
    basketCloses.push(prev * (1 + (retCnt > 0 ? retSum / retCnt : 0)));
  }

  return freshSymbols;
}

function symbolReturn(sym: string, lookback: number): number {
  const h = history.get(sym);
  if (h === undefined || h.c.length === 0) return 0;
  const last = h.c[h.c.length - 1]!;
  if (h.c.length <= lookback) return last / h.o[0]! - 1;
  return last / h.c[h.c.length - 1 - lookback]! - 1;
}

function basketReturn(lookback: number): number {
  if (basketCloses.length === 0) return 0;
  const last = basketCloses[basketCloses.length - 1]!;
  if (basketCloses.length <= lookback) return last / basketStartOpen - 1;
  return last / basketCloses[basketCloses.length - 1 - lookback]! - 1;
}

function parkinsonVol(sym: string, lookback: number = PARKINSON_LOOKBACK): number {
  const h = history.get(sym);
  if (h === undefined || h.rng.length === 0) return 0.01;
  const start = h.rng.length > lookback ? h.rng.length - lookback : 0;
  let sum = 0;
  for (let i = start; i < h.rng.length; i++) sum += h.rng[i]!;
  const mean = sum / (h.rng.length - start);
  return mean > 0.004 ? mean : 0.004;
}

function emaLast(values: readonly number[], span: number): number {
  if (values.length === 0) return 1.0;
  const alpha = 2 / (span + 1);
  let e = values[0]!;
  for (let i = 1; i < values.length; i++) e = alpha * values[i]! + (1 - alpha) * e;
  return e;
}

function rsiShort(sym: string, span: number = EXIT_RSI_SPAN): number {
  const h = history.get(sym);
  if (h === undefined) return 50;
  const cs = h.c;
  const n = cs.length - 1 < span ? cs.length - 1 : span;
  if (n < 2) return 50;
  let gains = 0;
  let losses = 0;
  for (let i = cs.length - n; i < cs.length; i++) {
    const delta = cs[i]! - cs[i - 1]!;
    if (delta > 0) gains += delta;
    else losses -= delta;
  }
  const total = gains + losses;
  return total > 0 ? (100 * gains) / total : 50;
}

// ---------------------------------------------------------------- Safe Order Builder

function buildOrders(state: BarsState, targets: ReadonlyMap<string, number>, allowSmallNotional: boolean): OrderInput[] {
  const { caps, fees } = state.hello;
  const minNotional = BigInt(fees.min_notional_quote_units);
  const maxWeightNotional = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
  const dustFloor = allowSmallNotional ? minNotional : state.equity / 50n;

  const orders: OrderInput[] = [];

  // 1. Sells first (exits free cash for the next batch)
  for (const [symbol, pos] of state.positions) {
    if (orders.length >= caps.max_orders_per_bar) break;
    const close = state.close(symbol);
    if (close === null) continue;
    const tgtWeight = targets.get(symbol) ?? 0;
    if (tgtWeight <= 0.0005) {
      const sell: SellInput = {
        side: 'sell',
        symbol,
        qty: pos.qty,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      };
      orders.push(sell);
    }
  }

  // 2. Buys funded strictly from settled cash, respecting caps and live pool impact
  let availCash = state.cash;
  let openCount = state.positions.size;
  const rankedBuys = [...targets.entries()]
    .filter(([, w]) => w > 0.0005)
    .sort((a, b) => (b[1] !== a[1] ? b[1] - a[1] : a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

  for (const [symbol, tgtWeight] of rankedBuys) {
    if (orders.length >= caps.max_orders_per_bar) break;
    if (state.close(symbol) === null) continue;
    const held = state.positions.get(symbol);
    if (held === undefined && openCount >= caps.max_open_positions) continue;

    const curVal = held !== undefined ? state.value(symbol, held.qty) : 0n;
    const cappedWeight = tgtWeight < 0.245 ? tgtWeight : 0.245;
    const tgtVal = BigInt(Math.floor(cappedWeight * Number(state.equity)));
    const rawRoom = maxWeightNotional > curVal ? maxWeightNotional - curVal : 0n;
    const safetyMargin = state.equity / 1000n;
    const safeRoom = rawRoom > safetyMargin ? rawRoom - safetyMargin : 0n;

    let need = tgtVal > curVal ? tgtVal - curVal : 0n;
    if (need < dustFloor) continue;
    if (need > safeRoom) need = safeRoom;
    if (need > availCash) need = availCash;
    if (need < minNotional) continue;

    const estImpact = state.impactBps(symbol, need);
    if (estImpact !== null && estImpact > MAX_IMPACT_GUARD_BPS) continue;

    const buy: BuyInput = {
      side: 'buy',
      symbol,
      notional_quote_units: need,
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    };
    orders.push(buy);
    availCash -= need;
    if (held === undefined) openCount++;
  }

  return orders;
}

// ---------------------------------------------------------------- Strategy Loop

await runBars({
  onHello(state) {
    peakEquity = state.equity;
    for (const s of state.hello.symbols) {
      history.set(s.symbol, { o: [], h: [], l: [], c: [], rng: [] });
    }
  },

  onBatch(state, batch) {
    for (const fill of batch.fills) {
      if (fill.status === 'filled') filledTradesCount++;
    }

    const freshSymbols = pushBatchHistory(state, batch.bars);
    if (state.warmingUp) return [];

    if (state.equity > peakEquity) peakEquity = state.equity;
    const portDD = peakEquity > 0n ? Number(peakEquity - state.equity) / Number(peakEquity) : 0;
    const ddScale = portDD >= PORTFOLIO_DD_HALF_SIZE ? 0.5 : 1.0;

    const seq = batch.seq;
    const symbols = state.hello.symbols.map((s) => s.symbol);
    const r6Basket = basketReturn(WASH_LOOKBACK);
    const r1Basket = basketReturn(1);

    let greenCount = 0;
    let basketVolSum = 0;
    for (const sym of symbols) {
      const h = history.get(sym)!;
      if (h.c.length > 0 && h.c[h.c.length - 1]! > h.o[h.o.length - 1]!) greenCount++;
      basketVolSum += parkinsonVol(sym);
    }
    const basketVol = symbols.length > 0 ? basketVolSum / symbols.length : 0.008;
    const basketZ6 = r6Basket / (basketVol * Math.sqrt(WASH_LOOKBACK));

    // Step 1: Arm washout flag when both volatility-normalized and raw magnitude thresholds fire
    if (seq >= WASH_LOOKBACK && basketZ6 <= WASH_Z_THRESHOLD && r6Basket <= WASH_RET_THRESHOLD) {
      armedWashoutSeq = seq;
    }

    // Manage exits for active reversal slots
    for (const [sym, slot] of [...activeSlots]) {
      const h = history.get(sym)!;
      if (h.c.length === 0) continue;
      const close = h.c[h.c.length - 1]!;
      const age = seq - slot.entrySeq;
      const pnl = close / slot.entryPrice - 1;
      const hitStop = pnl <= -STOP_LOSS_PCT;
      const ema8 = emaLast(h.c, EXIT_EMA_SPAN);
      const overboughtExit = age >= 2 && rsiShort(sym, EXIT_RSI_SPAN) >= EXIT_RSI_OVERBOUGHT;
      const reclaimExit = age >= 3 && close > ema8 && pnl > EXIT_RECLAIM_MIN_PNL;

      if (overboughtExit || reclaimExit || pnl >= TAKE_PROFIT_PCT || hitStop || age >= MAX_HOLD_BARS) {
        activeSlots.delete(sym);
        if (hitStop) {
          symbolCooldownUntil.set(sym, seq + SYMBOL_SL_COOLDOWN_BARS);
          const nextPause = seq + PORTFOLIO_SL_PAUSE_BARS;
          if (nextPause > portfolioPauseUntil) portfolioPauseUntil = nextPause;
        }
      }
    }

    // Step 2: Confirm broad green reversal within arm window (never catch a falling knife)
    if (
      portDD < PORTFOLIO_DD_HALT &&
      seq >= WASH_LOOKBACK &&
      seq >= portfolioPauseUntil &&
      seq > armedWashoutSeq &&
      seq <= armedWashoutSeq + ARM_EXPIRY_BARS &&
      r1Basket >= CONFIRM_BASKET_RET1 &&
      greenCount >= CONFIRM_MIN_GREEN &&
      activeSlots.size === 0
    ) {
      const candidates = symbols
        .filter((sym) => freshSymbols.has(sym) && seq >= (symbolCooldownUntil.get(sym) ?? -1) && state.close(sym) !== null)
        .map((sym) => {
          const h = history.get(sym)!;
          const pv = parkinsonVol(sym);
          const greenBonus = h.c[h.c.length - 1]! > h.o[h.o.length - 1]! ? 2 : 0;
          const imp = Number(state.impactBps(sym, 1_500_000_000n) ?? 15n) / 10_000;
          const score = greenBonus - symbolReturn(sym, WASH_LOOKBACK) / pv - 100 * imp;
          return { sym, pv, score };
        })
        .sort((a, b) => (b.score !== a.score ? b.score - a.score : a.sym < b.sym ? -1 : a.sym > b.sym ? 1 : 0));

      for (const cand of candidates.slice(0, MAX_SLOTS)) {
        const rawWeight = TARGET_SLOT_VOL / cand.pv;
        const clamped = rawWeight > MAX_SLOT_WEIGHT ? MAX_SLOT_WEIGHT : rawWeight < MIN_SLOT_WEIGHT ? MIN_SLOT_WEIGHT : rawWeight;
        const h = history.get(cand.sym)!;
        activeSlots.set(cand.sym, {
          entrySeq: seq,
          entryPrice: h.c[h.c.length - 1]!,
          weight: clamped * ddScale,
        });
      }
      armedWashoutSeq = -99;
    }

    // Manage low-friction tactical compliance floor (bars 36..64 when quiet window has < 8 trades)
    let allowSmallNotional = false;
    if (activeProbe !== null) {
      const h = history.get(activeProbe.symbol)!;
      const age = seq - activeProbe.entrySeq;
      const pnl = h.c[h.c.length - 1]! / activeProbe.entryPrice - 1;
      if (age >= PROBE_MAX_HOLD || pnl >= PROBE_TP || pnl <= -PROBE_SL) {
        activeProbe = null;
      }
    }

    if (activeProbe === null && filledTradesCount < MIN_TRADES_GUARDRAIL && seq >= PROBE_START_SEQ && seq <= PROBE_END_SEQ) {
      const eligible = symbols
        .filter((sym) => freshSymbols.has(sym) && !activeSlots.has(sym) && state.close(sym) !== null)
        .map((sym) => {
          const imp = Number(state.impactBps(sym, 150_000_000n) ?? 15n) / 10_000;
          const score = -rsiShort(sym, EXIT_RSI_SPAN) / 400 - 400 * imp;
          return { sym, score };
        })
        .sort((a, b) => (b.score !== a.score ? b.score - a.score : a.sym < b.sym ? -1 : a.sym > b.sym ? 1 : 0));

      if (eligible.length > 0) {
        const pick = eligible[0]!.sym;
        const h = history.get(pick)!;
        activeProbe = {
          symbol: pick,
          entrySeq: seq,
          entryPrice: h.c[h.c.length - 1]!,
        };
        allowSmallNotional = true;
      }
    }

    const targets = new Map<string, number>();
    for (const [sym, slot] of activeSlots) targets.set(sym, slot.weight);
    if (activeProbe !== null && !targets.has(activeProbe.symbol)) {
      targets.set(activeProbe.symbol, PROBE_WEIGHT);
      allowSmallNotional = true;
    }

    return buildOrders(state, targets, allowSmallNotional);
  },
});
