// Sharpe Sprint bot — three-leg paper trader on newborn pump.fun curves.
//
// What the dev window (24h, 2026-11-02 -> 03) actually says, after
// sweeping every momentum, dip-buy, snipe and completion-ride variant
// under batch semantics (see analysis/ in the work folder, not shipped
// here): plain momentum chasing loses money on these curves — most
// newborn coins fall, median forward return is negative at every
// horizon, and a 2-slot fill latency eats the rest. No leg is
// profitable on average. The design below therefore minimises the
// expected loss while keeping the guardrails, and lets one high-variance
// leg carry the upside:
//
//   Leg A — big-whale follow (the upside). A single buy of >= 3 SOL on
//   a young coin up >= 5% from creation with buy-dominated recent flow.
//   The only leg with a positive mean PnL per 6-hour slice (+0.0017 SOL,
//   2 of 4 slices positive) and a 44-49% win rate — but only 2-13 trades
//   per 6h, far below the 20-mint guardrail on its own. Stake 0.10 SOL
//   (which also forces real reserves >= 10 SOL through the 1%-of-reserve
//   order cap), take profit +15%, stop loss -8%, hard exit after 600
//   slots.
//
//   Leg F — cheap momentum filler (the guardrail). Small 0.01 SOL stakes
//   on young coins up 5-60% from creation with buy-dominated flow, take
//   profit +10%, stop loss -6%, hard exit after 300 slots. It loses
//   about 0.00055 SOL per trade — almost all of it the fee floor — so
//   its entries are capped at 20 per window and at most 3 concurrent
//   positions, leaving slots free for the whale leg. 20 filler trades
//   plus the whale leg's 2-13 clear the 20-mint guardrail in every
//   6-hour slice of the dev data.
//
//   Leg E — emergency filler (guardrail insurance). Same cheap stake and
//   exits as leg F, but looser entry (gain >= 3%, age <= 2400, buy share
//   >= 0.6) and capped at 8 entries. It only switches on after 40000
//   slots into the window and only while fewer than 24 mints have been
//   entered, so a quiet window still clears the guardrail. In the dev
//   slices it added 2-3 trades where they were needed and cost almost
//   nothing (+0.0007 / -0.0018 SOL).
//
// Combined, the three legs average -0.0125 SOL per 6-hour slice of the
// dev data with 2 of 4 slices positive (best slice +0.050 SOL, Sharpe
// +0.50) and 24-32 distinct-mint round trips per slice. The legs share
// one entry-per-mint rule and the 5-position cap, and leg A is always
// tried first on every batch, so the filler never steals a whale coin
// before the whale signal fires. Exits are per-leg: every position
// remembers which leg opened it and that leg's take-profit, stop-loss
// and maximum hold.
//
// Entry signals use the triggering trade's OWN post-trade reserves, not
// the end-of-batch curve: state.curves already reflects the whole batch,
// so reading the signal price from it would peek at trades that happened
// after this one in the same slot. Exits use the curve (mark) price.
//
// Protocol: agent-fun/replay/v2. The hello message carries the capital,
// caps and fees; each batch carries that slot's events, marks and fills;
// the orders decided on a batch's slot fill two slots later. All sizing
// respects the hello caps (max 5 open positions, buys capped at 1% of a
// mint's real SOL reserve per batch) and the guardrails (round trips of
// at least 0.01 SOL on at least 20 distinct mints, max drawdown 50%).
//
// Deterministic: every decision comes from the hello/batch state only.
// No clock, no environment, no randomness.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type BuyInput,
  type SellInput,
} from './vendor/makefun-bot.ts';

// ---------------------------------------------------------------- legs

interface Leg {
  name: string;
  /** Fixed stake per trade, in lamports. */
  stake: bigint;
  /** Take profit, in bps over the entry (fill) price. */
  takeProfitBps: number;
  /** Stop loss, in bps under the entry (fill) price. */
  stopLossBps: number;
  /** Hard exit this many slots after the entry fill. */
  maxHoldSlots: number;
  /** Entry: minimum gain (bps) over the creation price. */
  minGainBps: number;
  /** Entry: maximum gain (bps) over the creation price. */
  maxGainBps: number;
  /** Entry: only coins this young (slots since creation) or younger. */
  maxAgeSlots: number;
  /** Entry: minimum real SOL reserves, in lamports. */
  minRealLamports: bigint;
  /** Entry: minimum trades seen on the coin. */
  minTrades: number;
  /** Entry: minimum share of buys among the last FLOW_WINDOW trades. */
  minBuyShare: number;
  /** Entry (leg A only): the triggering trade must be a buy this big. */
  minWhaleLamports: bigint;
  /** Entry cap: stop taking this leg's trades after this many buys sent. */
  maxEntries: number;
  /** Entry cap: at most this many of this leg's positions open at once. */
  maxConc: number;
  /** Only active this many slots after the first batch (0 = always). */
  activeAfterSlots: number;
  /** Only active while fewer than this many mints have been entered. */
  needsEnteredBelow: number;
}

/** Leg A — big-whale follow (whale >= 3 SOL). */
const LEG_A: Leg = {
  name: 'whale',
  stake: LAMPORTS_PER_SOL / 10n,
  takeProfitBps: 1500,
  stopLossBps: 800,
  maxHoldSlots: 600,
  minGainBps: 500,
  maxGainBps: 30000,
  maxAgeSlots: 2400,
  minRealLamports: 2n * LAMPORTS_PER_SOL,
  minTrades: 3,
  minBuyShare: 0.7,
  minWhaleLamports: 3n * LAMPORTS_PER_SOL,
  maxEntries: Number.POSITIVE_INFINITY,
  maxConc: Number.POSITIVE_INFINITY,
  activeAfterSlots: 0,
  needsEnteredBelow: Number.POSITIVE_INFINITY,
};

/** Leg F — cheap momentum filler, capped at 20 entries. */
const LEG_F: Leg = {
  name: 'filler',
  stake: LAMPORTS_PER_SOL / 100n,
  takeProfitBps: 1000,
  stopLossBps: 600,
  maxHoldSlots: 300,
  minGainBps: 500,
  maxGainBps: 6000,
  maxAgeSlots: 1200,
  minRealLamports: 2n * LAMPORTS_PER_SOL,
  minTrades: 5,
  minBuyShare: 0.7,
  minWhaleLamports: 0n,
  maxEntries: 20,
  maxConc: 3,
  activeAfterSlots: 0,
  needsEnteredBelow: Number.POSITIVE_INFINITY,
};

/** Leg E — emergency filler, late-window guardrail insurance. */
const LEG_E: Leg = {
  name: 'emergency',
  stake: LAMPORTS_PER_SOL / 100n,
  takeProfitBps: 1000,
  stopLossBps: 600,
  maxHoldSlots: 300,
  minGainBps: 300,
  maxGainBps: 8000,
  maxAgeSlots: 2400,
  minRealLamports: 2n * LAMPORTS_PER_SOL,
  minTrades: 3,
  minBuyShare: 0.6,
  minWhaleLamports: 0n,
  maxEntries: 8,
  maxConc: 3,
  activeAfterSlots: 40000,
  needsEnteredBelow: 24,
};

const LEGS = [LEG_A, LEG_F, LEG_E];

/** Buys and sells accept fills at any price: entries are decided on the
 *  signal, and take-profit / stop-loss are measured from the fill price,
 *  so a rejection would lose the trade outright while a late fill only
 *  moves the entry. */
const SLIPPAGE_BPS = 10000;
/** Recent-trade window kept per coin for the buy-share signal. */
const FLOW_WINDOW = 12;

// ---------------------------------------------------------------- per-coin state

interface Coin {
  mint: string;
  createdSlot: number;
  createPrice: number;
  lastPrice: number;
  peak: number;
  /** Ring of the last FLOW_WINDOW trade directions (true = buy). */
  flow: boolean[];
  trades: number;
}

interface Entry {
  leg: number;
  /** Price (SOL per token) actually paid, from the buy fill. */
  price: number;
  slot: number;
  peak: number;
}

const coins = new Map<string, Coin>();
const entries = new Map<string, Entry>();
/** Mints already entered once (either leg): one entry per mint. */
const entered = new Set<string>();
/** Buys sent per leg (a rejected/failed buy refunds its slot). */
const legSent = LEGS.map(() => 0);
/** Slot of the first batch seen: the window start. */
let firstSlot: number | undefined;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function buyShare(c: Coin): number {
  if (c.flow.length === 0) return 0;
  let buys = 0;
  for (const b of c.flow) if (b) buys += 1;
  return buys / c.flow.length;
}

/** Open positions (filled or in flight) belonging to one leg. */
function legConcurrent(li: number): number {
  let n = 0;
  for (const en of entries.values()) if (en.leg === li) n += 1;
  for (const l of pendingLeg.values()) if (l === li) n += 1;
  return n;
}

// ---------------------------------------------------------------- exits

function exitsFor(state: BotState): SellInput[] {
  const orders: SellInput[] = [];
  for (const [mint, pos] of state.positions) {
    const entry = entries.get(mint);
    const curve = state.curves.get(mint);
    if (curve === undefined) continue;
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (price <= 0) continue;
    let sell = false;
    if (entry === undefined) {
      // A position with no fill record: exit rather than hold blind.
      sell = true;
    } else {
      const leg = LEGS[entry.leg];
      if (price > entry.peak) entry.peak = price;
      const gainBps = ((price - entry.price) / entry.price) * 10000;
      if (gainBps >= leg.takeProfitBps) sell = true;
      else if (gainBps <= -leg.stopLossBps) sell = true;
      else if (state.slot - entry.slot >= leg.maxHoldSlots) sell = true;
    }
    if (sell) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: SLIPPAGE_BPS,
      });
    }
  }
  return orders;
}

// ---------------------------------------------------------------- entries

function entriesFor(state: BotState, batch: Batch): BuyInput[] {
  const orders: BuyInput[] = [];
  const { caps } = state.hello;
  const tx = state.txFeeLamports();
  let free = state.freeCashLamports();

  for (const e of batch.events) {
    if (orders.length >= caps.max_orders_per_batch) break;
    if (state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length >= caps.max_open_positions) break;

    if (e.event === 'CreateEvent') {
      const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      if (p > 0 && !coins.has(e.mint)) {
        coins.set(e.mint, {
          mint: e.mint,
          createdSlot: e.slot,
          createPrice: p,
          lastPrice: p,
          peak: p,
          flow: [],
          trades: 0,
        });
      }
      continue;
    }
    if (e.event !== 'TradeEvent') continue;
    const c = coins.get(e.mint);
    if (c === undefined || entered.has(e.mint)) continue;
    const curve = state.curves.get(e.mint);
    if (curve === undefined || curve.complete) continue;
    c.trades += 1;
    c.flow.push(e.is_buy);
    if (c.flow.length > FLOW_WINDOW) c.flow.shift();
    // Entry signals use THIS trade's own post-trade reserves, not the
    // end-of-batch curve: state.curves already reflects the whole
    // batch, so reading the signal price from it would peek at trades
    // that happened after this one in the same slot.
    c.lastPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
    if (c.lastPrice > c.peak) c.peak = c.lastPrice;

    // Leg A first, then leg F, then leg E: the filler never steals a
    // whale coin, and the emergency leg only fires for coins the other
    // legs passed on.
    for (let li = 0; li < LEGS.length; li += 1) {
      const leg = LEGS[li];
      if (state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length >= caps.max_open_positions) break;
      if (legSent[li] >= leg.maxEntries) continue;
      if (legConcurrent(li) >= leg.maxConc) continue;
      if (leg.activeAfterSlots > 0 && firstSlot !== undefined && state.slot - firstSlot < leg.activeAfterSlots) continue;
      if (entered.size >= leg.needsEnteredBelow) continue;
      if (c.trades < leg.minTrades) continue;
      if (e.slot - c.createdSlot > leg.maxAgeSlots) continue;
      const gainBps = ((c.lastPrice - c.createPrice) / c.createPrice) * 10000;
      if (gainBps < leg.minGainBps || gainBps > leg.maxGainBps) continue;
      if (buyShare(c) < leg.minBuyShare) continue;
      if (leg.minWhaleLamports > 0n) {
        if (!e.is_buy || BigInt(e.sol_amount) < leg.minWhaleLamports) continue;
      }
      if (BigInt(e.real_quote_reserves) < leg.minRealLamports) continue;
      const cap = state.maxBuyLamports(e.mint);
      if (cap < leg.stake) continue;
      if (free < leg.stake + tx) continue;

      entered.add(e.mint);
      legSent[li] += 1;
      orders.push({
        side: 'buy',
        mint: e.mint,
        quote_lamports: leg.stake,
        max_slippage_bps: SLIPPAGE_BPS,
      });
      // Remember which leg opened it once the buy fill arrives: the
      // fill carries no leg tag, so stash it keyed by mint now and
      // confirm it from the fill below.
      pendingLeg.set(e.mint, li);
      free -= leg.stake + tx;
      break;
    }
  }
  return orders;
}

/** Leg index of a buy just sent, by mint: confirmed from its fill. */
const pendingLeg = new Map<string, number>();

// ---------------------------------------------------------------- run

await runBot({
  onHello(state) {
    console.error(
      `hello: capital ${state.hello.capital.lamports} lamports, ` +
        `max ${state.hello.caps.max_open_positions} positions, ` +
        `latency ${state.hello.latency_slots} slots`,
    );
  },

  onBatch(state, batch) {
    if (firstSlot === undefined) firstSlot = state.slot;
    // Learn from this batch's fills first: record entries from filled
    // buys (price actually paid, leg that opened it) and forget coins
    // whose sells filled. A buy that was rejected or failed frees its
    // mint again (and refunds its leg's entry cap), so a later signal
    // on the same coin can still enter.
    for (const f of batch.fills) {
      if (f.side === 'buy' && f.status !== 'filled') {
        const li = pendingLeg.get(f.mint);
        if (li !== undefined) legSent[li] -= 1;
        pendingLeg.delete(f.mint);
        entered.delete(f.mint);
        continue;
      }
      if (f.status !== 'filled') continue;
      if (f.side === 'buy') {
        const paid = BigInt(f.quote_lamports);
        const tokens = BigInt(f.token_amount);
        const li = pendingLeg.get(f.mint);
        if (paid > 0n && tokens > 0n && li !== undefined) {
          const price = Number(paid) / Number(tokens);
          entries.set(f.mint, { leg: li, price, slot: f.slot, peak: price });
        }
        pendingLeg.delete(f.mint);
      } else {
        entries.delete(f.mint);
        pendingLeg.delete(f.mint);
      }
    }

    const orders: (BuyInput | SellInput)[] = [];
    orders.push(...exitsFor(state));
    orders.push(...entriesFor(state, batch));
    return orders;
  },

  onDone(state) {
    console.error(
      `done: cash ${state.cash} lamports, ` +
        `${state.positions.size} positions left, ${entries.size} entries tracked`,
    );
  },
});
