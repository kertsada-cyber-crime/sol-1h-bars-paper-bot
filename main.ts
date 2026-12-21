// Washout + Breakout — dual-sleeve hourly paper-trading bot for
// make.fun's `solana-bars-1h` template (agent-fun/bars-replay/v1).
//
// Thesis: on hourly Solana DEX bars the durable edge is buying washed-out
// dips and banking the snap-back, while a momentum sleeve keeps the bot
// invested when the window rallies instead of sitting in cash. A breadth
// gate picks which sleeve leads on each bar.
//
//   Dip sleeve (mean reversion, the core): buy an asset whose close fell
//     at least 5% over the last 24 bars (or 4.5% over 8 bars while still
//     2% down over 24). Exit staged: bank half at +4% take profit, let
//     the rest ride to +8% with a -3% trailing stop; stop loss -5.5%;
//     time stop 10 bars (14 for runners). Entries fire on the dip bar
//     itself — hourly bounces are fast and the fill lag already costs a
//     bar, so waiting for a reclaim bar throws away the best of the move.
//   Trend-dip (rally-regime dip): an asset trending up over 24 bars
//     (+2% or more) that just pulled back 2% over 8 bars is bought as a
//     dip too, so the bot is not stranded in cash when the window rallies.
//   Momentum sleeve (rally insurance): when at least 5 of 7 assets are
//     up over 24 bars, buy the strongest names (+5% over 24 bars, still
//     rising over 8 bars, close above its 12-bar average). Exit when the
//     trend breaks (24-bar return turns negative or the close falls under
//     its 12-bar average) or on a -4% trailing stop from the peak.
//   Breadth gate: breadth <= 1 (broad selloff) disables momentum entries;
//     breadth >= 5 prefers momentum over dip entries for free slots.
//
// Execution: sells are decided on one bar, buys on the next (a sell's
// proceeds never fund a buy in the same reply). Entry prices are taken
// from the harness fills, so take-profit / stop-loss / trailing stops are
// measured against real fill prices. All comparisons are exact BigInt
// cross-products, so ranking is deterministic; no clock, environment or
// randomness is read, and the same bars always produce the same replies.
//
//   node main.ts  (run by the grader as `node /bot/main.ts`)

import { runBars, type BarsState, type Batch, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

// --- tuned parameters (from the leaderboard pattern + sweep on the dev window) ---
const CFG = {
  dipR24Bps: -500, // 24-bar return at or below -5% ...
  dipR8FastBps: -250, // ... while the last 8 bars fell at least 2.5% (a washout, not a slow bleed)
  dipR8Bps: -450, // 8-bar return at or below -4.5% ...
  dipR24ConfirmBps: -200, // ... while still 2% down over 24 bars
  trendR24Bps: 200, // trend-dip: the asset trends up over 24 bars ...
  trendR8Bps: -200, // ... and just pulled back at least 2% over 8 bars
  momR24Bps: 500, // momentum entry: 24-bar return at or above +5%
  breadthMom: 5, // breadth >= 5 enables momentum entries
  breadthDipOnly: 1, // breadth <= 1 disables momentum entries
  maxPositions: 4, // slots; 4 x 25% = fully invested
  targetWeightBps: 2500, // 25% of equity per position (the cap)
  dipTpBps: 400, // dip take profit +4% from fill: bank half here ...
  dipTp2Bps: 800, // ... and let the other half ride to +8%
  dipTrailBps: -300, // runner trailing stop -3% from its peak
  dipMaxHoldRunner: 14, // runner time stop, bars
  dipSlBps: -550, // dip stop loss -5.5% from fill
  dipMaxHold: 10, // dip time stop, bars
  momTrailBps: -400, // momentum trailing stop -4% from peak
  smaBars: 12, // short average for the trend filter
  maxSlippageBps: 1000, // 10%: hourly gaps (~1%) never reject us
  minHistoryBars: 24, // no entries before 24 bars of history exist
  cooldownBars: 6, // no re-entry for 6 bars after an exit
} as const;

type Sleeve = 'dip' | 'mom';

interface OpenTrade {
  kind: Sleeve;
  entry: bigint;
  peak: bigint;
  seq: number;
  staged: boolean;
}

interface Pick {
  symbol: string;
  kind: Sleeve;
}

/** Everything the desk remembers: close history, live trades, cooldowns. */
class Desk {
  readonly closes = new Map<string, (bigint | null)[]>();
  readonly trades = new Map<string, OpenTrade>();
  readonly cooldown = new Map<string, number>();
  /** Buys chosen on a sell bar, to send on the next batch (proceeds in cash). */
  pendingBuys: Pick[] | null = null;

  symbols(state: BarsState): string[] {
    return state.hello.symbols.map((s) => s.symbol);
  }

  recordCloses(state: BarsState): void {
    for (const s of this.symbols(state)) {
      const h = this.closes.get(s) ?? [];
      h.push(state.close(s));
      this.closes.set(s, h);
    }
  }

  /** Record fills: entry price / sleeve / peak for every buy that landed. */
  recordFills(state: BarsState, batch: Batch): void {
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      const price = BigInt(f.price);
      if (price <= 0n) continue; // guard: a fill without a real price carries no entry
      if (!this.closes.has(f.symbol)) continue; // guard: only track fills for symbols we follow
      if (f.side === 'buy') {
        const kind: Sleeve = f.client_id.startsWith('mom-') ? 'mom' : 'dip';
        this.trades.set(f.symbol, {
          kind,
          entry: price,
          peak: price,
          seq: batch.seq,
          staged: false,
        });
      } else if (!state.positions.has(f.symbol)) {
        // Fully closed (a staged partial sell still holds the rest).
        this.trades.delete(f.symbol);
        this.cooldown.set(f.symbol, batch.seq);
      }
    }
  }

  /** Return of `symbol` over `bars` bars ending at `seq`, in bps (truncated), or null without the history. */
  retBps(symbol: string, seq: number, bars: number): bigint | null {
    const h = this.closes.get(symbol);
    if (!h) return null;
    const now = h[seq];
    const then = h[seq - bars];
    if (now === undefined || now === null || then === undefined || then === null || then === 0n) return null;
    return ((now - then) * 10000n) / then;
  }

  /** 12-bar simple average of closes ending at `seq`, or null without the history. */
  sma(symbol: string, seq: number): bigint | null {
    const h = this.closes.get(symbol);
    if (!h) return null;
    let sum = 0n;
    for (let i = 0; i < CFG.smaBars; i++) {
      const c = h[seq - i];
      if (c === undefined || c === null) return null;
      sum += c;
    }
    return sum / BigInt(CFG.smaBars);
  }

  /** How many assets are up over 24 bars (8 bars while 24 are unavailable). */
  breadth(state: BarsState, seq: number): number {
    let n = 0;
    for (const s of this.symbols(state)) {
      const r = this.retBps(s, seq, 24) ?? this.retBps(s, seq, 8);
      if (r !== null && r > 0n) n++;
    }
    return n;
  }

  dipSignal(state: BarsState, seq: number, symbol: string): boolean {
    if (seq < CFG.minHistoryBars) return false;
    const r24 = this.retBps(symbol, seq, 24);
    const r8 = this.retBps(symbol, seq, 8);
    // Plain washout: deeply down over 24 bars (no velocity or reclaim filter).
    if (r24 !== null && r24 <= BigInt(CFG.dipR24Bps)) return true;
    if (r8 !== null && r8 <= BigInt(CFG.dipR8Bps) && r24 !== null && r24 <= BigInt(CFG.dipR24ConfirmBps)) return true;
    // Trend-dip: the asset trends up over 24 bars but just pulled back —
    // buying the pullback inside an uptrend is the rally-regime entry, so
    // the bot is not stranded in cash when the final window rallies.
    if (r24 !== null && r24 >= BigInt(CFG.trendR24Bps) && r8 !== null && r8 <= BigInt(CFG.trendR8Bps)) return true;
    return false;
  }

  momSignal(state: BarsState, seq: number, symbol: string): boolean {
    if (seq < CFG.minHistoryBars) return false;
    const r24 = this.retBps(symbol, seq, 24);
    if (r24 === null || r24 < BigInt(CFG.momR24Bps)) return false;
    const r8 = this.retBps(symbol, seq, 8);
    if (r8 === null || r8 <= 0n) return false; // still rising short-term, not rolling over
    const avg = this.sma(symbol, seq);
    const now = state.close(symbol);
    if (avg === null || now === null) return false;
    return now > avg;
  }

  /** Exit orders for every held position whose rule fired. */
  exits(state: BarsState, seq: number): SellInput[] {
    const out: SellInput[] = [];
    // Price thresholds as exact BigInt cross-products: now*10000 against
    // base*(10000+bps), so a +4% take-profit is `atOrAbove(now, entry, 400)`.
    const atOrAbove = (now: bigint, base: bigint, bps: number): boolean =>
      now * 10000n >= base * BigInt(10000 + bps);
    const atOrBelow = (now: bigint, base: bigint, bps: number): boolean =>
      now * 10000n <= base * BigInt(10000 + bps);
    for (const [symbol, p] of state.positions) {
      const t = this.trades.get(symbol);
      const now = state.close(symbol);
      if (now === null) continue;
      let sell = false;
      let partial = false;
      if (t !== undefined) {
        if (t.kind === 'dip') {
          if (t.staged) {
            // Runner: ride to +8%, trail -3% from the peak, or time-stop.
            if (atOrAbove(now, t.entry, CFG.dipTp2Bps)) sell = true;
            else if (atOrBelow(now, t.peak, CFG.dipTrailBps)) sell = true;
            else if (atOrBelow(now, t.entry, CFG.dipSlBps)) sell = true;
            else if (seq - t.seq >= CFG.dipMaxHoldRunner) sell = true;
          } else if (atOrAbove(now, t.entry, CFG.dipTpBps)) {
            // First take-profit: bank half, let half ride.
            partial = true;
            sell = true;
          } else if (atOrBelow(now, t.entry, CFG.dipSlBps)) sell = true; // stop loss
          else if (seq - t.seq >= CFG.dipMaxHold) sell = true; // time stop
        } else {
          const r24 = this.retBps(symbol, seq, 24);
          const avg = this.sma(symbol, seq);
          if (r24 !== null && r24 < 0n) sell = true; // trend broke
          else if (avg !== null && now < avg) sell = true; // under the average
          else if (atOrBelow(now, t.peak, CFG.momTrailBps)) sell = true; // trailing stop
        }
        if (now > t.peak) t.peak = now;
      }
      // No fill recorded for this position (should not happen): hold it.
      if (sell) {
        if (partial) {
          // Bank half now; the rest keeps running under the staged rules.
          t!.staged = true;
          t!.peak = now;
          out.push({ side: 'sell', symbol, qty: p.qty / 2n, max_slippage_bps: CFG.maxSlippageBps });
        } else {
          out.push({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: CFG.maxSlippageBps });
        }
      }
    }
    return out;
  }

  /** Ranked entry candidates for the free slots, best first. `extraFree`
   *  counts positions being sold on this very bar, whose slots open up
   *  next bar. */
  candidates(state: BarsState, seq: number, extraFree = 0): Pick[] {
    const b = this.breadth(state, seq);
    const free = CFG.maxPositions - state.positions.size + extraFree;
    if (free <= 0) return [];
    const held = new Set(state.positions.keys());
    const dip: { symbol: string; score: bigint }[] = [];
    const mom: { symbol: string; score: bigint }[] = [];
    for (const s of this.symbols(state)) {
      if (held.has(s) || state.close(s) === null) continue;
      const cooled = this.cooldown.get(s);
      if (cooled !== undefined && seq - cooled < CFG.cooldownBars) continue;
      if (this.dipSignal(state, seq, s)) {
        const r24 = this.retBps(s, seq, 24) ?? 0n;
        const r8 = this.retBps(s, seq, 8) ?? 0n;
        dip.push({ symbol: s, score: r24 < r8 ? r24 : r8 }); // deepest dip first
      }
      if (b > CFG.breadthDipOnly && this.momSignal(state, seq, s)) {
        mom.push({ symbol: s, score: this.retBps(s, seq, 24) ?? 0n }); // strongest first
      }
    }
    dip.sort((x, y) => (x.score < y.score ? -1 : x.score > y.score ? 1 : 0));
    mom.sort((x, y) => (x.score > y.score ? -1 : x.score < y.score ? 1 : 0));
    // In a broad rally momentum leads; otherwise the dip sleeve leads.
    const ordered: Pick[] =
      b >= CFG.breadthMom
        ? [...mom.map((m) => ({ symbol: m.symbol, kind: 'mom' as const })), ...dip.map((d) => ({ symbol: d.symbol, kind: 'dip' as const }))]
        : [...dip.map((d) => ({ symbol: d.symbol, kind: 'dip' as const })), ...mom.map((m) => ({ symbol: m.symbol, kind: 'mom' as const }))];
    return ordered.slice(0, free);
  }

  /** Size the buys: split the cash evenly over the incoming symbols, capped at 25% of equity each. */
  buys(state: BarsState, picks: Pick[]): BuyInput[] {
    const room = CFG.maxPositions - state.positions.size;
    const coming = picks.filter((p) => !state.positions.has(p.symbol) && state.close(p.symbol) !== null).slice(0, room > 0 ? room : 0);
    if (coming.length === 0) return [];
    const even = state.cash / BigInt(coming.length);
    const byWeight = (BigInt(CFG.targetWeightBps) * state.equity) / 10000n;
    const slice = even < byWeight ? even : byWeight;
    if (slice === 0n || slice < BigInt(state.hello.fees.min_notional_quote_units)) return [];
    return coming.map((p) => ({
      side: 'buy',
      symbol: p.symbol,
      notional_quote_units: slice,
      max_slippage_bps: CFG.maxSlippageBps,
      client_id: `${p.kind}-${p.symbol}-${state.seq}`,
    }));
  }

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    this.recordCloses(state);
    this.recordFills(state, batch);
    if (state.warmingUp) return [];
    // Buys chosen on the previous (sell) bar go out now, re-validated.
    if (this.pendingBuys !== null) {
      const picks = this.pendingBuys;
      this.pendingBuys = null;
      const fresh = this.candidates(state, batch.seq);
      const keep = picks.filter((p) => fresh.some((c) => c.symbol === p.symbol));
      return this.buys(state, keep);
    }
    const sells: OrderInput[] = this.exits(state, batch.seq);
    if (sells.length === 0) return this.buys(state, this.candidates(state, batch.seq));
    // Sells today, buys tomorrow: the proceeds land at the next open.
    this.pendingBuys = this.candidates(state, batch.seq, sells.length);
    return sells;
  }
}

const desk = new Desk();

await runBars({
  onBatch(state, batch) {
    return desk.onBatch(state, batch);
  },
});
