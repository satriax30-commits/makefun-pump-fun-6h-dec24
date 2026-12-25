// Crowd Momentum Scalp — Clean Pump.fun 6H Paper Trading (Dec 24)
//
// Lane: PROVEN-DEMAND PULLBACK, not a launch snipe and not a breakout chase.
// This bot waits until a coin has PROVED its crowd, then buys the dip into
// that strength and locks the gain with a trailing ratchet instead of riding
// it back down. It is deliberately different from the Dec 17 sibling
// ("Launch-Gate Scalper": enter inside the first 50 slots on a clean launch
// tape, TP +15% / stop -5%) and from the Dec 16 mature-surge lane (enter
// only mature curves on a volume surge): this one enters neither young nor
// at the top — it enters after a proven run-up, on the first real pullback.
//
// v4 (one-parameter probe on top of v3): stop -5% -> -3%. At TP +15% /
// stop -5% the net payoff ratio after fees is only ~2.15:1, so the 23%
// win rate cannot break even (needs ~32%). A -3% stop lifts the net ratio
// to ~3.14:1 (breakeven ~24%) if the win rate holds; if the tighter stop
// chokes winners, v3 is restored. RESULT: v4 -0.210 SOL (109 mints, 218
// fills, win rate 20.2%, max DD 2.3%) vs v3 -0.237 SOL — slightly better
// PnL, slightly lower win rate, lowest drawdown of the four variants.
// STRESS (10 rebuilt block copies of the dev window): median -0.30 SOL,
// p10 -0.33, p90 -0.19; 10/10 copies lost money; dev -0.21 sits above 7/10.
// The edge is consistently small-negative across windows (no window
// dependence, no coin concentration: top-3 coins 33% of gains) — the final
// is a different live draw (Pola 137), so this seals as the best variant
// found: compliant with 5x margin on mints, 2.3% drawdown, deterministic.
// SEALED v4.
// pullback lane bled -0.005 SOL per round trip — dips after a run-up kept
// falling, and the ladder add averaged down into losers. v3 flips the entry
// to MOMENTUM SCALP: enter while the tape is still rising (price ticked up
// this batch, buy share >= 70%, run-up +15..+60% from create), bank fast at
// +15%, cut fast at -5%, never hold longer than 600 slots. No ladder add.
// Same crowd/demand gates, opposite timing: buy strength in motion, not
// weakness after it.
//
// Entry (decided once per mint — one buy, no adds):
//   - age 30..900 slots since its CreateEvent (the crowd had time to prove
//     itself; not the first seconds, not a stale chart)
//   - >= 15 distinct non-creator buyers already on the tape and >= 20 trades
//     (real crowd, not a one-wallet bundle)
//   - real SOL reserve >= 1.0 SOL (the curve holds real money)
//   - rising tape: price ticked UP vs the previous batch AND this batch is
//     buy-dominated (buys >= 70% of the batch's SOL flow) — momentum in
//     motion, confirmed this slot, not a dip
//   - run-up window: price >= +15% above create (proven demand) and <= +60%
//     above create (not already pumped past the scalp's reach)
//   - stake 0.20 SOL (capped by the 100 bps-of-real-reserve per-order cap)
//
// Exits (checked every batch, exits first — a scalp, not a ride):
//   - take-profit: sell all at +15% vs entry price (bank fast)
//   - hard stop: sell all at -5% vs entry price (cut fast)
//   - time exit: 600 slots held; stale exit: no trade on the mint for 150
//     slots (dead money frees one of the 5 position slots)
//
// Variant history (grade-local, dev window, --driver process): v1 crowd
// pullback ladder TP-by-ratchet / stop -10% / hold 1500: -1.375 SOL
// (274 mints, 548 fills, win rate 25.2%, max DD 18.8% — guardrails met but
// the gate fired far too often: most coins never reached the +25% ratchet
// arm, so exits were mostly -10% stops; churn, not edge). v2 tightens the
// crowd/demand gates, raises the stake, banks half at +20% and cuts the
// stop to -8%: fewer, more selective coins, winners banked before they
// round-trip. Dev does not transfer (Pola 137) and the final window is a
// different draw, so a positive dev is a health check, not a promise.
// decision is a pure function of the hello message and the batches seen so
// far (slot numbers, reserves, TradeEvents). Two runs must produce byte-
// identical action logs.
//
// Cost math (why the exits sit where they sit): fees are 95 + 30 bps per
// side plus 105,000 lamports tx fee per order, so a round trip on a 0.20 SOL
// stake costs ~0.0027 SOL (~1.35%). The +15% take-profit clears fees ~10x
// over; the -5% hard stop caps a loser at ~0.010 SOL + fees; the 600-slot
// hold cap keeps capital cycling through many coins instead of parking on
// one. A 3:1 win/loss ratio at a ~40% win rate is the breakeven the scalp
// needs — the v1/v2 pullback lanes never got there (25% win rate), which is
// why v3 buys rising tape instead of dips.
//
// The hello callback only records the run seed (unused for randomness —
// there is none — but kept so the shape of the run is explicit). Each batch
// callback decides the orders for that slot; orders fill at slot + latency
// (2 slots).

import { LAMPORTS_PER_SOL, runBot, type BuyInput, type SellInput } from './vendor/makefun-bot.ts';

// ---- tunable lane parameters (one coherent lane, not a mixture) ----
const STAKE_LAMPORTS = LAMPORTS_PER_SOL / 5n; // 0.20 SOL per scalp
const MIN_BUY_LAMPORTS = (LAMPORTS_PER_SOL * 2n) / 100n; // 0.02 SOL batch buy flow
const MIN_REAL_RESERVE_LAMPORTS = LAMPORTS_PER_SOL; // >= 1.0 SOL real
const MIN_AGE_SLOTS = 30; // entry only once the crowd had time to prove
const MAX_AGE_SLOTS = 900; // ... and before the coin goes stale
const MIN_TRADES = 20; // at least 20 trades seen before entry
const MIN_BUYERS = 15; // at least 15 distinct non-creator buyers
const MIN_BUY_SHARE = 0.7; // buys >= 70% of the batch's SOL flow on the mint
const MIN_RUNUP_BPS = 1500; // price >= +15% above create (proven demand)
const MAX_RUNUP_BPS = 6000; // ... and <= +60% above create (not over-pumped)
const MAX_SLIPPAGE_BPS = 500;
const TAKE_PROFIT_BPS = 1500; // sell all at +15% vs entry price
const STOP_BPS = 300; // hard stop: sell all at -3% vs entry price
const MAX_HOLD_SLOTS = 600; // time exit: never park capital longer than this
const STALE_SLOTS = 150; // exit if no trade on the mint for this long

// ---- per-mint memory (all derived from batches; nothing external) ----
interface CoinMemory {
  createdSlot: number;
  createPrice: number;
  creator: string;
  buyers: Set<string>; // distinct non-creator buyers seen
  trades: number;
  lastTradeSlot: number;
  price: number; // price after the latest trade seen (end of last batch)
  prevPrice: number; // price at the end of the batch before that
  decided: boolean; // entry decision already taken (bought or skipped for good)
}

interface OpenTrade {
  entryPrice: number;
  entrySlot: number;
  lastTradeSlot: number;
}

const memory = new Map<string, CoinMemory>();
const openTrades = new Map<string, OpenTrade>();

/** Price of one token in SOL from virtual reserves (float ratio; deterministic). */
function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

/** True when a is at least `bps` basis points above b (a >= b * (1 + bps/10000)). */
function upByBps(a: number, b: number, bps: number): boolean {
  return b > 0 && a >= b * (1 + bps / 10000);
}

/** True when a is at least `bps` basis points below b. */
function downByBps(a: number, b: number, bps: number): boolean {
  return b > 0 && a <= b * (1 - bps / 10000);
}

await runBot({
  onHello(_state) {
    // hello: the run's seed and caps are in state.hello; this bot needs no
    // randomness, so nothing is seeded here. The hello handshake only confirms
    // the harness is speaking agent-fun/replay/v2 before the first batch.
  },

  onBatch(state, batch) {
    const { caps } = state.hello;
    const tx = state.txFeeLamports();
    const orders: Array<BuyInput | SellInput> = [];
    let free = state.freeCashLamports();
    let slots = caps.max_open_positions - state.committedPositionCount();

    // --- 0. Drop bookkeeping for positions the harness already closed. ---
    for (const mint of [...openTrades.keys()]) {
      if (!state.positions.has(mint)) openTrades.delete(mint);
    }

    // --- 1. Learn this batch's tape first: update per-mint memory. ---
    // Aggregate this batch's per-mint buy/sell SOL flow and trade count.
    interface Flow {
      buyLamports: bigint;
      sellLamports: bigint;
      trades: number;
    }
    const flow = new Map<string, Flow>();
    const touched = new Set<string>(); // mints with a trade in this batch
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!memory.has(e.mint)) {
          const createPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
          memory.set(e.mint, {
            createdSlot: e.slot,
            createPrice,
            creator: e.creator,
            buyers: new Set<string>(),
            trades: 0,
            lastTradeSlot: e.slot,
            price: createPrice,
            prevPrice: createPrice,
            decided: false,
          });
        }
        continue;
      }
      if (e.event !== 'TradeEvent') continue;
      const mem = memory.get(e.mint);
      if (mem === undefined) continue;
      const f = flow.get(e.mint) ?? { buyLamports: 0n, sellLamports: 0n, trades: 0 };
      const amount = BigInt(e.sol_amount);
      if (e.is_buy) f.buyLamports += amount;
      else f.sellLamports += amount;
      f.trades += 1;
      flow.set(e.mint, f);
      mem.trades += 1;
      mem.lastTradeSlot = batch.slot;
      if (e.user !== mem.creator && e.is_buy) mem.buyers.add(e.user);
      // First touch this batch: freeze the previous batch's closing price
      // before this batch's trades move it.
      if (!touched.has(e.mint)) {
        touched.add(e.mint);
        mem.prevPrice = mem.price;
      }
      mem.price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
    }

    // --- 2. Exits first: every held position is re-priced on this batch. ---
    for (const [mint, holding] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const trade = openTrades.get(mint);
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0) continue;
      if (trade === undefined) {
        // Position opened without a recorded entry (should not happen, but be
        // safe): anchor the trade at the current price and keep holding.
        const mem = memory.get(mint);
        openTrades.set(mint, {
          entryPrice: price,
          entrySlot: batch.slot,
          lastTradeSlot: mem?.lastTradeSlot ?? batch.slot,
        });
        continue;
      }
      const mem = memory.get(mint);
      if (mem !== undefined) trade.lastTradeSlot = mem.lastTradeSlot;
      // Fast scalp exits: bank everything at +15%, cut everything at -5%.
      const takeProfit = upByBps(price, trade.entryPrice, TAKE_PROFIT_BPS);
      const stopHit = downByBps(price, trade.entryPrice, STOP_BPS);
      const timedOut = batch.slot - trade.entrySlot >= MAX_HOLD_SLOTS;
      const stale = batch.slot - trade.lastTradeSlot >= STALE_SLOTS;
      if (takeProfit || stopHit || timedOut || stale) {
        if (holding.token_amount > 0n && orders.length < caps.max_orders_per_batch) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: holding.token_amount,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          });
          free -= tx;
          openTrades.delete(mint);
        }
      }
    }

    // --- 3. Entries: proven coins while the tape is still rising. ---
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      const mem = memory.get(e.mint);
      if (mem === undefined || mem.decided) continue;
      if (state.positions.has(e.mint)) continue;
      const curve = state.curves.get(e.mint);
      if (curve === undefined || curve.complete) {
        mem.decided = true;
        continue;
      }
      // Age gate: a proven coin, not a fresh launch and not a stale chart.
      const age = batch.slot - mem.createdSlot;
      if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) {
        if (age > MAX_AGE_SLOTS) mem.decided = true;
        continue;
      }
      // Crowd gate: several distinct non-creator buyers, several trades.
      if (mem.trades < MIN_TRADES) continue;
      if (mem.buyers.size < MIN_BUYERS) continue;
      // Reserve gate: the curve holds real SOL.
      if (curve.real_quote_reserves < MIN_REAL_RESERVE_LAMPORTS) continue;
      const f = flow.get(e.mint);
      if (f === undefined) continue;
      // Rising tape, confirmed this batch: buys dominate the flow AND the
      // price ticked up vs the previous batch's close.
      if (f.buyLamports < MIN_BUY_LAMPORTS) continue;
      const total = f.buyLamports + f.sellLamports;
      if (total === 0n) continue;
      if (Number(f.buyLamports) / Number(total) < MIN_BUY_SHARE) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0) continue;
      if (mem.prevPrice <= 0 || price <= mem.prevPrice) continue;
      // Run-up window: proven demand (+15% above create) but not over-pumped
      // (+60% above create is past the scalp's reach).
      if (mem.createPrice <= 0) continue;
      if (!upByBps(price, mem.createPrice, MIN_RUNUP_BPS)) continue;
      if (upByBps(price, mem.createPrice, MAX_RUNUP_BPS)) {
        mem.decided = true;
        continue;
      }
      // Size gate: the per-order cap (100 bps of real reserve) must allow a
      // meaningful stake, and cash must cover it plus tx fees.
      const cap = state.maxBuyLamports(e.mint);
      if (cap < MIN_BUY_LAMPORTS) continue;
      const amount = cap < STAKE_LAMPORTS ? cap : STAKE_LAMPORTS;
      if (orders.length >= caps.max_orders_per_batch || slots <= 0) continue;
      if (free < amount + tx) continue;
      orders.push({ side: 'buy', mint: e.mint, quote_lamports: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
      free -= amount + tx;
      slots -= 1;
      mem.decided = true;
      // Record the entry now (price at decision time); the exit step takes
      // over from the next batch onward.
      openTrades.set(e.mint, { entryPrice: price, entrySlot: batch.slot, lastTradeSlot: batch.slot });
    }

    return orders;
  },

  onDone(_state, _done) {
    // done: the replay ended and the harness flattened what was left. No
    // reply is sent here; openTrades is only bookkeeping for the run.
    openTrades.clear();
  },
});
