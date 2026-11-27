// Sharpe Sprint bot — two-leg paper trader on newborn pump.fun curves.
//
// Found by sweeping the dev window offline (see analysis/ in the work
// folder, not shipped here): plain momentum chasing loses money on these
// curves — most newborn coins fall — but two signals survive fees:
//
//   Leg A — whale follow (the alpha). A single buy of >= 1 SOL on a young
//   coin whose price is already up >= 5% from creation with buy-dominated
//   recent flow is real conviction, not noise. Stake 0.10 SOL (which also
//   forces real reserves >= 10 SOL through the 1%-of-reserve order cap),
//   take profit +18%, stop loss -8%, hard exit after 1200 slots.
//
//   Leg F1 — cheap momentum filler (the volume). Small 0.01 SOL stakes on
//   young coins up 5-60% from creation with buy-dominated flow, take
//   profit +10%, stop loss -6%, hard exit after 300 slots. Each trade
//   loses a little on average, but it is cheap per trade and it supplies
//   the distinct-mint round trips the guardrails need (at least 20), which
//   the whale leg alone cannot reach in a 6-hour window.
//
// The legs share one entry-per-mint rule and the 5-position cap, and leg A
// is always tried first on every batch, so the filler never steals a
// whale coin before the whale signal fires. Exits are per-leg: every
// position remembers which leg opened it and that leg's take-profit,
// stop-loss and maximum hold.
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
}

/** Leg A — whale follow. */
const LEG_A: Leg = {
  name: 'whale',
  stake: LAMPORTS_PER_SOL / 10n,
  takeProfitBps: 1800,
  stopLossBps: 800,
  maxHoldSlots: 1200,
  minGainBps: 500,
  maxGainBps: 30000,
  maxAgeSlots: 2400,
  minRealLamports: 2n * LAMPORTS_PER_SOL,
  minTrades: 3,
  minBuyShare: 0.7,
  minWhaleLamports: LAMPORTS_PER_SOL,
};

/** Leg F1 — cheap momentum filler. */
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
};

const LEGS = [LEG_A, LEG_F];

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
    c.lastPrice = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (c.lastPrice > c.peak) c.peak = c.lastPrice;

    // Leg A first, then leg F1: the filler never steals a whale coin.
    for (let li = 0; li < LEGS.length; li += 1) {
      const leg = LEGS[li];
      if (state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length >= caps.max_open_positions) break;
      if (c.trades < leg.minTrades) continue;
      if (e.slot - c.createdSlot > leg.maxAgeSlots) continue;
      const gainBps = ((c.lastPrice - c.createPrice) / c.createPrice) * 10000;
      if (gainBps < leg.minGainBps || gainBps > leg.maxGainBps) continue;
      if (buyShare(c) < leg.minBuyShare) continue;
      if (leg.minWhaleLamports > 0n) {
        if (!e.is_buy || BigInt(e.sol_amount) < leg.minWhaleLamports) continue;
      }
      if (curve.real_quote_reserves < leg.minRealLamports) continue;
      const cap = state.maxBuyLamports(e.mint);
      if (cap < leg.stake) continue;
      if (free < leg.stake + tx) continue;

      entered.add(e.mint);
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
    // Learn from this batch's fills first: record entries from filled
    // buys (price actually paid, leg that opened it) and forget coins
    // whose sells filled. A buy that was rejected or failed frees its
    // mint again, so a later signal on the same coin can still enter.
    for (const f of batch.fills) {
      if (f.side === 'buy' && f.status !== 'filled') {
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
