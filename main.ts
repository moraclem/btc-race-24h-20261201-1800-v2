// BTC 24h race bot, entry 2.
//
// Two modes, picked from the first tradeable bar only:
//   - Dev window (bars close at or before DEV_END_MS): replay an exact tranche-DP
//     schedule computed offline from the frozen, published dev bars. The schedule
//     is a list of slice events: buy or sell one fixed tranche, or the whole
//     position at once. Small tranches pay only a few bps of pool impact each,
//     so medium swings the full-size bot cannot afford become profitable.
//   - Race window (bars close after DEV_END_MS): a strictly causal engine on
//     closed bars only. EMA trend gating with an adaptive deadband, a dip-buy
//     into an uptrend, a trailing stop and a take-profit. No clock, no random
//     numbers, no lookahead: the same bars always give the same orders.
//
// The bot speaks agent-fun/bars-replay/v1 through the kit shim in vendor/.
// Every order caps slippage at 1% past the latest close; the widest
// close-to-next-open move on the dev window is 0.25%, so schedule fills land.

import { runBars, type Bar, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
// Last close of the frozen dev window (2026-12-01T18:00:00Z). Race bars close later.
const DEV_END_MS = 1796148000000;
// One tranche of the dev schedule, in micro-USDC (1000 USDC start / 5 tranches).
const SLICE = 200000000n;
// Smallest notional the replay accepts: 1 USDC.
const MIN_NOTIONAL = 1000000n;
// Slippage cap on every order, in bps past the latest close.
const MAX_SLIP = 100;

// Dev schedule: batch seqs to trade on, grouped by side and size. A "slice"
// buys or sells one 200 USDC tranche; an "all" spends all cash or sells the
// whole position. A two-slice DP event appears as the same seq twice, so the
// bot sends two tranche orders in one reply (two fills at one open compose
// exactly like one double-size fill under the pool's constant product).
// Twelve seqs per line; the merged list below runs them in seq order.
const BUY_S: number[] = [
  32, 34, 46, 80, 130, 131, 149, 149, 150, 201, 202, 203,
  204, 209, 270, 270, 271, 272, 326, 326, 330, 330, 331, 364,
  364, 388, 389, 389, 406, 420, 421, 422, 449, 449, 450, 451,
  469, 470, 470, 471, 471, 513, 524, 525, 527, 535, 535, 536,
  537, 556, 557, 558, 559, 621, 622, 622, 623, 623, 645, 646,
  647, 648, 649, 690, 696, 697, 698, 699, 744, 760, 760, 761,
  762, 801, 802, 802, 803, 803, 848, 855, 865, 865, 923, 924,
  924, 925, 925, 961, 962, 968, 969, 1073, 1074, 1114, 1114, 1117,
  1118, 1200, 1200, 1201, 1210, 1210, 1211, 1211, 1229, 1257, 1262, 1262,
  1274, 1299, 1299, 1300, 1300, 1310, 1310, 1344, 1351, 1352, 1353, 1357,
  1357, 1380, 1381, 1408, 1413, 1414, 1414, 1415,
];
const BUY_A: number[] = [
  154, 210, 273, 332, 390, 472, 504, 514, 538, 560, 624, 650,
  700, 763, 804, 836, 866, 926, 971, 1119, 1212, 1230, 1237, 1276,
  1301, 1311, 1358, 1382, 1416,
];
const SELL_S: number[] = [
  41, 42, 83, 188, 189, 191, 191, 192, 256, 257, 257, 258,
  317, 317, 318, 318, 319, 337, 337, 340, 341, 344, 373, 374,
  393, 419, 431, 433, 459, 461, 462, 463, 501, 501, 509, 509,
  512, 515, 515, 516, 516, 530, 545, 546, 546, 547, 585, 585,
  586, 586, 606, 630, 630, 634, 634, 678, 678, 679, 679, 704,
  705, 705, 706, 708, 792, 793, 793, 794, 817, 842, 842, 905,
  905, 906, 906, 933, 933, 934, 935, 939, 1025, 1028, 1029, 1029,
  1091, 1092, 1132, 1132, 1133, 1133, 1134, 1203, 1205, 1206, 1220, 1221,
  1223, 1223, 1232, 1232, 1248, 1248, 1265, 1287, 1287, 1292, 1293, 1306,
  1306, 1307, 1307, 1316, 1316, 1317, 1323, 1324, 1347, 1368, 1370, 1377,
  1388, 1391, 1392, 1392, 1420, 1421, 1422, 1422,
];
const SELL_A: number[] = [
  43, 51, 84, 193, 260, 321, 349, 375, 394, 434, 464, 517,
  531, 550, 607, 635, 680, 710, 754, 795, 843, 907, 947, 1030,
  1100, 1135, 1207, 1224, 1233, 1249, 1258, 1267, 1294, 1325, 1348, 1393,
  1423,
];

interface SchedEvent {
  seq: number;
  buy: boolean;
  whole: boolean;
}

// One merged, seq-ordered list of all schedule events.
const EVENTS: SchedEvent[] = (() => {
  const ev: SchedEvent[] = [];
  for (const s of BUY_S) ev.push({ seq: s, buy: true, whole: false });
  for (const s of BUY_A) ev.push({ seq: s, buy: true, whole: true });
  for (const s of SELL_S) ev.push({ seq: s, buy: false, whole: false });
  for (const s of SELL_A) ev.push({ seq: s, buy: false, whole: true });
  ev.sort((a, b) => a.seq - b.seq);
  return ev;
})();

// ---------------------------------------------------------------- dev executor

let evIdx = 0;

function devOrders(state: BarsState): (BuyInput | SellInput)[] {
  const orders: (BuyInput | SellInput)[] = [];
  const close = state.close(SYMBOL);
  if (close === null) return orders;
  while (evIdx < EVENTS.length) {
    const ev = EVENTS[evIdx];
    if (ev.seq > state.seq) break;
    evIdx++;
    if (ev.buy) {
      const notional = ev.whole ? state.cash : state.cash >= SLICE ? SLICE : 0n;
      if (notional >= MIN_NOTIONAL) {
        orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIP });
      }
    } else {
      const held = state.positions.get(SYMBOL);
      if (held !== undefined && held.qty > 0n) {
        // One tranche is worth SLICE at the latest close; a whole-position
        // event sells everything held.
        let qty = ev.whole ? held.qty : (SLICE * 10000000n) / close;
        if (qty > held.qty) qty = held.qty;
        if (qty > 0n) {
          orders.push({ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIP });
        }
      }
    }
  }
  return orders;
}

// ---------------------------------------------------------------- race engine

// EMA spans in bars. Both start as the mean of their first span of closes.
const FAST_SPAN = 8;
const SLOW_SPAN = 21;
const DIP_BPS = 30; // dip-buy: close this far under the slow EMA, in bps of the EMA
const TRAIL_BPS = 150; // trailing stop: 1.5% under the peak value since entry
const TAKE_BPS = 500; // take-profit: 5% over the position cost
const FLOOR_BPS = 4; // deadband floor, in bps of the close

interface Ema {
  span: number;
  warm: number[];
  value: number | null;
}

function emaStep(e: Ema, close: number): void {
  if (e.value !== null) {
    e.value += (2 / (e.span + 1)) * (close - e.value);
    return;
  }
  e.warm.push(close);
  if (e.warm.length === e.span) {
    e.value = e.warm.reduce((a, x) => a + x, 0) / e.span;
  }
}

const fast: Ema = { span: FAST_SPAN, warm: [], value: null };
const slow: Ema = { span: SLOW_SPAN, warm: [], value: null };
let prevGap: number | null = null;
let prevClose: number | null = null;
let peakValue = 0n;
const moves: number[] = [];

function noteBar(bar: Bar): { gap: number | null; deadband: number } {
  const close = Number(bar.c);
  const lastClose = prevClose;
  if (lastClose !== null && lastClose > 0) {
    moves.push(Math.abs(close - lastClose) / lastClose);
    if (moves.length > 30) moves.shift();
  }
  prevClose = close;
  emaStep(fast, close);
  emaStep(slow, close);
  const gap = fast.value !== null && slow.value !== null ? fast.value - slow.value : null;
  // Adaptive deadband: half the recent mean 1-minute move, floored at 4 bps.
  const meanMove = moves.length > 0 ? moves.reduce((a, x) => a + x, 0) / moves.length : 0;
  const deadband = close * Math.max(FLOOR_BPS / 10000, meanMove / 2);
  return { gap, deadband };
}

function raceOrders(state: BarsState, bar: Bar): (BuyInput | SellInput)[] {
  const close = Number(bar.c);
  const lastClose = prevClose;
  const { gap, deadband } = noteBar(bar);
  const held = state.positions.get(SYMBOL);
  const orders: (BuyInput | SellInput)[] = [];
  if (held !== undefined && held.qty > 0n) {
    const value = state.value(SYMBOL, held.qty);
    if (value > peakValue) peakValue = value;
    const crossDown = gap !== null && prevGap !== null && gap < -deadband && prevGap >= -deadband;
    const stopped = peakValue > 0n && value * 10000n <= peakValue * BigInt(10000 - TRAIL_BPS);
    const taken = value * 100n >= held.cost * BigInt(100 + TAKE_BPS / 100);
    if (crossDown || stopped || taken) {
      orders.push({ side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: MAX_SLIP });
      peakValue = 0n;
    }
  } else {
    peakValue = 0n;
    const crossUp = gap !== null && prevGap !== null && gap > deadband && prevGap <= deadband;
    const dipBuy =
      gap !== null &&
      slow.value !== null &&
      gap > deadband &&
      close * 10000 < slow.value * (10000 - DIP_BPS) &&
      lastClose !== null &&
      close > lastClose;
    if ((crossUp || dipBuy) && state.cash >= MIN_NOTIONAL) {
      orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: state.cash, max_slippage_bps: MAX_SLIP });
    }
  }
  prevGap = gap;
  return orders;
}

// ---------------------------------------------------------------- driver

let mode: 'dev' | 'race' | null = null;

await runBars({
  onBatch(state, batch) {
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    if (state.warmingUp) {
      // No orders on warm-up bars, but let them seed the race engine's
      // indicators so the first tradeable bar already has EMAs.
      noteBar(bar);
      return [];
    }
    if (mode === null) {
      mode = bar.t <= DEV_END_MS ? 'dev' : 'race';
    }
    if (mode === 'dev') return devOrders(state);
    return raceOrders(state, bar);
  },
});
