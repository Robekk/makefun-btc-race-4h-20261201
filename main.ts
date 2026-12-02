// TrailCore: a regime-gated cbBTC scalper for agent-fun/bars-replay/v1.
//
// Design, from the dev window's own statistics: 1-minute returns on this pool are tiny
// (mean |r| about 5 bps, stdev about 7.5 bps) next to a round trip's cost (4 bps fee +
// 2 bps slippage per side, plus price impact), so fast signals (EMA crosses, fixed-hold
// momentum) pay the spread far more often than they catch a move and lose steadily.
// What the window does reward is patience: a slow regime filter that is long only while
// the price sits above its long trailing mean, and in cash while it sits below, captures
// the multi-hour trends and sidesteps the chop. The rest of the design serves that core:
//
//   - Core: once at least ENTRY_FROM bars of context exist, buy 97% of cash when the
//     close rises above the trailing mean (window MEAN_CAP, expanding until the cap) by
//     ENTER_BPS; sell everything when the close falls below it by EXIT_BPS. The
//     asymmetric band is hysteresis: entering is easy, leaving is slower, so the line
//     itself is not whipsawed. In a bare 240-bar race window the core deliberately
//     stands aside (its context never matures) and the pace engine below carries the
//     entry's activity at minimum size.
//   - Pace: while the core is long, alternate selling a minimum-size slice and buying
//     it back, so the entry keeps trading (the race wants at least 20 trades) without
//     giving up the position. Sells prefer up bars or closes stretched above the fast
//     EMA (sell into strength); buy-backs prefer down bars or closes dipped below it
//     (buy back cheaper). The gap between pace trades adapts to the bot's own trailing
//     240-bar fill count: it trades just often enough to stay clearly over the bar.
//   - Probes: while flat, the same minimum-size rhythm runs as short probes (buy, sell
//     PROBE_HOLD bars later), so a flat or falling window still produces trades at a
//     cost of a few cents each instead of a forced core entry into a falling market.
//
// Everything is a deterministic function of the bars and fills: float64 + - * / on the
// closes in arrival order for the indicators (the same order every run), bigint for
// money, no clock, no randomness, at most one order per batch.

import { runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
/** Trailing-mean window for the regime gate (expanding until this many closes). */
const MEAN_CAP = 360;
/** The core may not enter before this many batches: it wants a mature average. */
const ENTRY_FROM = 240;
/** Enter when the close is this far above the trailing mean. */
const ENTER_BPS = 10;
/** Exit when the close is this far below it (wider than entry: hysteresis). */
const EXIT_BPS = 35;
/** The fast EMA that times pace sells and buy-backs. */
const FAST_SPAN = 20;
/** A pace stretch: sell a slice this far above the fast EMA, buy back this far below. */
const POP_BPS = 18;
const DIP_BPS = 12;
/** Bars a probe is held (its exit is decided this many bars after its fill's batch). */
const PROBE_HOLD = 8;
/** Every order caps its fill this far past the close it was decided on. */
const MAX_SLIPPAGE_BPS = 300;

// ---------------------------------------------------------------- indicators

/** Trailing mean of the closes, over the last MEAN_CAP of them (all of them before that). */
class TrailingMean {
  #window: number[] = [];
  #sum = 0;
  push(close: number): number {
    this.#window.push(close);
    this.#sum += close;
    if (this.#window.length > MEAN_CAP) this.#sum -= this.#window.shift()!;
    return this.#sum / this.#window.length;
  }
}

/** An EMA seeded as the mean of its first FAST_SPAN closes, like the kit baselines seed theirs. */
class Ema {
  #warm: number[] = [];
  value: number | null = null;
  push(close: number): number | null {
    if (this.value !== null) {
      this.value += (2 / (FAST_SPAN + 1)) * (close - this.value);
    } else {
      this.#warm.push(close);
      if (this.#warm.length === FAST_SPAN) this.value = this.#warm.reduce((a, x) => a + x, 0) / FAST_SPAN;
    }
    return this.value;
  }
}

// ---------------------------------------------------------------- bot state

type Mode = 'flat' | 'core' | 'probe';
type AwaitKind = 'coreBuy' | 'coreSell' | 'paceSell' | 'paceBuy' | 'probeBuy' | 'probeSell';

const mean = new TrailingMean();
const ema = new Ema();
let prevClose: number | null = null;
let mode: Mode = 'flat';
/** While long: 1 when the next pace trade sells a slice, -1 when it buys the slice back. */
let paceDir = 1;
/** Seq of the batch on which the last order was decided (pace timing runs off it). */
let lastActionSeq = -1_000_000_000;
/** The seq on which to decide an open probe's exit, or null when no probe is open. */
let probeSellSeq: number | null = null;
/** fill_bar of every filled order of ours (the adaptive pace gap counts them). */
const fillBars: number[] = [];
/** The one order in flight (we send at most one per batch), or null. */
let awaiting: { id: string; kind: AwaitKind } | null = null;
let orderSeq = 0;

/** The pace gap for this seq: shorter while the trailing 240-bar fill count is under target. */
function paceGap(seq: number): number {
  let recent = 0;
  for (const b of fillBars) if (seq - b < 240) recent++;
  if (recent < 14) return 6;
  if (recent < 19) return 9;
  if (recent < 23) return 12;
  return 15;
}

await runBars({
  onBatch(state: BarsState, batch) {
    // 1. Fold in the fills of the order sent on the previous batch.
    for (const fill of batch.fills) {
      if (!fill.client_id.startsWith('x')) continue;
      if (fill.status === 'filled') {
        fillBars.push(fill.fill_bar);
        if (awaiting !== null && fill.client_id === awaiting.id) {
          if (awaiting.kind === 'coreBuy') { mode = 'core'; paceDir = 1; }
          else if (awaiting.kind === 'coreSell') { mode = 'flat'; paceDir = 1; }
          else if (awaiting.kind === 'paceSell') paceDir = -1;
          else if (awaiting.kind === 'paceBuy') paceDir = 1;
          else if (awaiting.kind === 'probeBuy') { mode = 'probe'; probeSellSeq = batch.seq + PROBE_HOLD - 1; }
          else if (awaiting.kind === 'probeSell') { mode = 'flat'; probeSellSeq = null; }
        }
      }
      if (awaiting !== null && fill.client_id === awaiting.id) awaiting = null;
    }

    // 2. This batch's bar for the one symbol; absent minutes carry no information.
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    const close = Number(bar.c);
    const meanNow = mean.push(close);
    const emaNow = ema.push(close);
    const upBar = prevClose !== null && close >= prevClose;
    const downBar = prevClose !== null && close <= prevClose;
    prevClose = close;
    if (state.warmingUp || awaiting !== null) return [];

    const seq = state.seq;
    const held = state.positions.get(SYMBOL);
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const sliceUnits = 101n * 10n ** BigInt(state.hello.capital.quote_scale);
    const send = (kind: AwaitKind, order: BuyInput | SellInput) => {
      orderSeq++;
      awaiting = { id: `x${orderSeq}`, kind };
      lastActionSeq = seq;
      return [{ ...order, client_id: awaiting.id }];
    };

    // 3. An open probe exits on schedule, whatever the regime says.
    if (mode === 'probe') {
      if (held === undefined) { mode = 'flat'; probeSellSeq = null; }
      else if (probeSellSeq !== null && seq >= probeSellSeq) {
        return send('probeSell', { side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
      return [];
    }

    // 4. The core leaves when the regime turns down.
    if (mode === 'core' && held !== undefined && close < meanNow * (1 - EXIT_BPS / 10_000)) {
      return send('coreSell', { side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
    }

    // 5. The core enters when the regime is up and its average is mature.
    if (mode === 'flat' && held === undefined && seq >= ENTRY_FROM && close > meanNow * (1 + ENTER_BPS / 10_000)) {
      const notional = (state.cash * 97n) / 100n;
      if (notional >= minNotional) {
        return send('coreBuy', { side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
      return [];
    }

    // 6. Pace: while the core is long, alternate a minimum-size slice out and back in.
    if (mode === 'core' && held !== undefined) {
      const gap = paceGap(seq);
      const rested = seq - lastActionSeq;
      if (paceDir === 1) {
        const value = state.value(SYMBOL, held.qty);
        const timed = (rested >= gap && upBar) || (rested >= 4 && emaNow !== null && close >= emaNow * (1 + POP_BPS / 10_000));
        if (value > sliceUnits + 250n * 10n ** BigInt(state.hello.capital.quote_scale) && timed) {
          const meta = state.symbols.get(SYMBOL)!;
          let qty = (sliceUnits * 10n ** BigInt(meta.qty_scale + meta.price_scale)) / (BigInt(bar.c) * 10n ** BigInt(state.hello.capital.quote_scale));
          if (qty > held.qty) qty = held.qty;
          if (qty > 0n) return send('paceSell', { side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      } else {
        const timed = (rested >= gap && downBar) || (rested >= 4 && emaNow !== null && close <= emaNow * (1 - DIP_BPS / 10_000));
        if (timed) {
          const notional = sliceUnits < state.cash ? sliceUnits : state.cash;
          if (notional >= minNotional) {
            return send('paceBuy', { side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
          }
          paceDir = 1; // the slice cannot be restored for $100; stop waiting on it
          lastActionSeq = seq;
        }
      }
      return [];
    }

    // 7. Probes: while flat, keep a minimum-size rhythm so the entry is never idle.
    if (mode === 'flat' && held === undefined && emaNow !== null && seq - lastActionSeq >= paceGap(seq)) {
      const notional = sliceUnits < state.cash ? sliceUnits : state.cash;
      if (notional >= minNotional) {
        return send('probeBuy', { side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    }
    return [];
  },
});
