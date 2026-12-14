// Dec-14 sprint bot: crowd-confirmed shelf entry with a paced pyramid.
//
// Design notes (from earlier sprints on this template, re-derived here):
// tiny fixed stakes cap upside at hundredths of a SOL, while chasing every
// launch churns the bankroll in fees and rug exits. The middle path:
//   1. Crowd proof: many distinct non-creator buyers, buy volume dominating
//      sell volume, mid-range real reserves, no recent creator/shock dump.
//   2. Shelf entry: price sagged a band below its peak but still lifted over
//      the first trade, with short-window flow already turning back up.
//   3. Paced pyramid: equity-scaled probe, then reloads on dips or strength,
//      capped per coin and across the book; every buy also respects the
//      harness cap of 1% of real reserves, so size grows with the curve.
//   4. Layered exits: hard stop, armed trailing stop, bank-half in profit,
//      creator/shock liquidation, stale-tape eviction, max-hold for losers.
//   5. Drawdown brake plus guardrail pacing sized for a 6-hour final window:
//      probe round trips keep the distinct-coin count ahead of the
//      20-coin minimum bar early, not at the deadline.
//
// Deterministic: a pure function of the hello/batch stream. No clock, no
// randomness, no network, no I/O. Iteration is insertion-ordered only.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1e9;
const FEE_SHARE = 0.0125; // curve fees, for close-value marks

// Crowd gate
const MIN_BUYERS = 12;
const BUY_SELL_RATIO = 2.5;
const BUY_SELL_ADD = 1.5; // SOL
const MIN_RQ = 4; // real SOL reserves band at entry
const MAX_RQ = 45;
const MIN_AGE = 8; // slots since create
const MAX_AGE = 3000;
const MIN_LIFT = 0.15; // price >= first price * 1.15
const DIP_MIN = 0.16; // price <= peak * 0.84
const DIP_MAX = 0.55; // price >= peak * 0.45
const RECENT_WINDOW = 45; // slots, rebound confirmation
const RECENT_MIN_BUYS = 2;
const SHOCK_FRAC = 0.15; // single sell >= 15% of real reserves
const SHOCK_WINDOW = 300; // slots a shock/creator sell poisons entry

// Sizing
const INITIAL_FRAC = 0.02; // probe as share of equity
const INITIAL_MAX = 0.35; // SOL
const RELOAD_FRAC = 0.04;
const RELOAD_MAX = 0.6; // SOL per reload
const STAKE_FRAC = 0.35; // per-coin cost cap, share of equity
const STAKE_MAX = 3.5; // SOL per coin
const MAX_RELOADS = 16;
const RELOAD_DIP = 0.12; // reload at -12% vs last buy
const RELOAD_UP = 0.2; // ...or +20% vs last buy
const RELOAD_GAP = 6; // min slots between buys on one coin
const RELOAD_MIN_NET = -0.5; // recent net flow floor for reloads
const MAX_EXPOSURE_FRAC = 0.85;
const MAX_MAIN = 4;
const MAX_ENTRIES = 2; // entries per coin over the run
const COOLDOWN = 400; // slots after exit before re-entry
const BUY_SLIP_BPS = 2500;

// Exits
const STOP_LOSS = 0.14;
const TRAIL_ARM = 0.4;
const TRAIL = 0.32;
const BANK_GAIN = 2; // bank half at +200%
const BANK_FRAC = 0.5;
const MAX_HOLD = 2500; // slots, only while not up HOLD_IF_UP
const HOLD_IF_UP = 0.25;
const STALE_SLOTS = 700;

// Risk / guardrail pacing (6h final window: reach the coin bar early)
const DD_HALVE = 0.06;
const DD_BLOCK = 0.14;
const TARGET_COINS = 30;
const PACE_SLOTS = 30000;
const PROBE_SOL = 0.02;

interface Tape {
  created: number | null;
  creator: string;
  buyers: Set<string>;
  buyVol: number;
  sellVol: number;
  firstPrice: number;
  peakPrice: number;
  lastPrice: number;
  lastTradeSlot: number;
  poisonSlot: number;
  recent: { slot: number; net: number; buy: boolean }[];
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  buys: number;
  lastBuySlot: number;
  lastBuyPrice: number;
  peakValue: number;
  banked: boolean;
  exiting: boolean;
  probe: boolean;
}

export function createStrategy(): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const tradedCoins = new Set<Pubkey>();
  let startSlot: number | null = null;
  let peakEquity = 0;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = {
        created: null, creator: '', buyers: new Set(), buyVol: 0, sellVol: 0,
        firstPrice: 0, peakPrice: 0, lastPrice: 0, lastTradeSlot: -1,
        poisonSlot: -1e12, recent: [], entries: 0, lastExit: -1e12,
      };
      tapes.set(mint, t);
    }
    return t;
  };

  const priceOf = (state: BotState, mint: Pubkey): number => {
    const c = state.curves.get(mint);
    if (c === undefined || c.virtual_token_reserves === 0n) return 0;
    return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
  };

  const rqOf = (state: BotState, mint: Pubkey): number => {
    const c = state.curves.get(mint);
    return c === undefined ? 0 : Number(c.real_quote_reserves) / LAMPORTS;
  };

  // SOL a full sell would roughly return now, curve fees deducted.
  const closeValue = (state: BotState, mint: Pubkey): number => {
    const pos = state.positions.get(mint);
    const c = state.curves.get(mint);
    if (pos === undefined || c === undefined) return 0;
    const tokens = Number(pos.token_amount);
    const vt = Number(c.virtual_token_reserves);
    const vq = Number(c.virtual_quote_reserves) / LAMPORTS;
    if (tokens <= 0 || vt <= 0) return 0;
    return ((tokens * vq) / (vt + tokens)) * (1 - FEE_SHARE);
  };

  const equityOf = (state: BotState): number => {
    let eq = Number(state.cash) / LAMPORTS;
    for (const mint of state.positions.keys()) eq += closeValue(state, mint);
    return eq;
  };

  const recentStats = (t: Tape, now: number): { net: number; buys: number } => {
    let net = 0;
    let buys = 0;
    for (const r of t.recent) {
      if (now - r.slot <= RECENT_WINDOW) {
        net += r.net;
        if (r.buy) buys += 1;
      }
    }
    return { net, buys };
  };

  const crowdOk = (t: Tape, now: number, rq: number): boolean => {
    if (t.created === null) return false;
    const age = now - t.created;
    if (age < MIN_AGE || age > MAX_AGE) return false;
    if (rq < MIN_RQ || rq > MAX_RQ) return false;
    if (t.buyers.size < MIN_BUYERS) return false;
    if (t.buyVol < BUY_SELL_RATIO * t.sellVol + BUY_SELL_ADD) return false;
    if (now - t.poisonSlot <= SHOCK_WINDOW) return false;
    if (t.firstPrice <= 0 || t.lastPrice < t.firstPrice * (1 + MIN_LIFT)) return false;
    if (t.lastPrice > t.peakPrice * (1 - DIP_MIN)) return false;
    if (t.lastPrice < t.peakPrice * (1 - DIP_MAX)) return false;
    const r = recentStats(t, now);
    return r.net > 0 && r.buys >= RECENT_MIN_BUYS;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      if (startSlot === null) startSlot = now;

      // Fold this batch's events into the tapes.
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          const t = tapeOf(e.mint);
          t.created = e.slot;
          t.creator = e.creator;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          if (t.creator === '') t.creator = e.creator;
          const sol = Number(e.sol_amount) / LAMPORTS;
          const vt = Number(e.virtual_token_reserves);
          const price = vt > 0 ? Number(e.virtual_quote_reserves) / vt : 0;
          if (price > 0) {
            if (t.firstPrice === 0) t.firstPrice = price;
            if (price > t.peakPrice) t.peakPrice = price;
            t.lastPrice = price;
          }
          t.lastTradeSlot = e.slot;
          const rqBefore = Number(e.real_quote_reserves) / LAMPORTS + (e.is_buy ? -sol : sol);
          if (e.is_buy) {
            t.buyVol += sol;
            if (e.user !== t.creator) t.buyers.add(e.user);
          } else {
            t.sellVol += sol;
            if (e.user === t.creator || (rqBefore > 0 && sol >= SHOCK_FRAC * rqBefore)) {
              t.poisonSlot = e.slot;
            }
          }
          t.recent.push({ slot: e.slot, net: e.is_buy ? sol : -sol, buy: e.is_buy });
          if (t.recent.length > 400) t.recent.splice(0, t.recent.length - 400);
        }
      }

      // Reconcile held bookkeeping with fills and the account.
      for (const f of batch.fills) {
        if (f.status === 'filled') tradedCoins.add(f.mint);
      }
      for (const mint of [...held.keys()]) {
        const h = held.get(mint)!;
        const pos = state.positions.get(mint);
        const pending = [...state.pending.values()].some((o) => o.order.mint === mint);
        if (pos === undefined && !pending) {
          tapeOf(mint).lastExit = now;
          held.delete(mint);
        } else if (pos !== undefined && h.exiting && !pending) {
          h.exiting = false; // sell failed/rejected; retry below
        }
      }

      const equity = equityOf(state);
      if (equity > peakEquity) peakEquity = equity;
      const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;
      const freeCash = Number(state.freeCashLamports()) / LAMPORTS;
      const orders: OrderInput[] = [];
      const orderCap = state.hello.caps.max_orders_per_batch;
      const pendingMints = new Set<Pubkey>();
      for (const o of state.pending.values()) pendingMints.add(o.order.mint);

      let exposure = 0;
      for (const pos of state.positions.values()) {
        exposure += Number(pos.cost_lamports) / LAMPORTS;
      }

      const sendBuy = (mint: Pubkey, solWanted: number): boolean => {
        if (orders.length >= orderCap || solWanted <= 0) return false;
        const cap = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        const sol = Math.min(solWanted, cap * 0.98, freeCash - 0.001);
        if (sol < 0.011) return false;
        orders.push({
          side: 'buy', mint,
          quote_lamports: BigInt(Math.floor(sol * LAMPORTS)),
          max_slippage_bps: BUY_SLIP_BPS,
        });
        return true;
      };

      const sendSell = (mint: Pubkey, frac: number): boolean => {
        if (orders.length >= orderCap) return false;
        const pos = state.positions.get(mint);
        if (pos === undefined || pos.token_amount === 0n) return false;
        const amount = frac >= 1
          ? pos.token_amount
          : (pos.token_amount * BigInt(Math.round(frac * 1000))) / 1000n;
        if (amount === 0n) return false;
        orders.push({ side: 'sell', mint, token_amount: amount, max_slippage_bps: 10000 });
        return true;
      };

      // Exits and reloads on held positions.
      for (const [mint, h] of held) {
        if (orders.length >= orderCap) break;
        const pos = state.positions.get(mint);
        if (pos === undefined || pendingMints.has(mint)) continue;
        const t = tapeOf(mint);
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        const value = closeValue(state, mint);
        if (value > h.peakValue) h.peakValue = value;
        const price = priceOf(state, mint);

        if (h.probe) {
          if (sendSell(mint, 1)) h.exiting = true;
          continue;
        }

        const gain = cost > 0 ? value / cost - 1 : 0;
        const poisoned = now - t.poisonSlot <= 2 && t.poisonSlot >= h.opened;
        const stale = now - t.lastTradeSlot > STALE_SLOTS;
        const tooLong = now - h.opened > MAX_HOLD && gain < HOLD_IF_UP;
        const stopped = cost > 0 && value <= cost * (1 - STOP_LOSS);
        const trailed = cost > 0 && h.peakValue >= cost * (1 + TRAIL_ARM)
          && value <= h.peakValue * (1 - TRAIL);

        if (poisoned || stale || tooLong || stopped || trailed) {
          if (sendSell(mint, 1)) h.exiting = true;
          continue;
        }

        if (!h.banked && gain >= BANK_GAIN) {
          if (sendSell(mint, BANK_FRAC)) {
            h.banked = true;
            h.peakValue = value * (1 - BANK_FRAC);
          }
          continue;
        }

        // Reload into a proven crowd on a dip, or press strength, while
        // short-window flow has not turned hostile.
        const dipped = price > 0 && h.lastBuyPrice > 0
          && price <= h.lastBuyPrice * (1 - RELOAD_DIP);
        const strong = price > 0 && h.lastBuyPrice > 0
          && price >= h.lastBuyPrice * (1 + RELOAD_UP);
        if ((dipped || strong)
          && h.buys <= MAX_RELOADS
          && now - h.lastBuySlot >= RELOAD_GAP
          && now - t.poisonSlot > SHOCK_WINDOW
          && recentStats(t, now).net >= RELOAD_MIN_NET
          && exposure < MAX_EXPOSURE_FRAC * equity) {
          const room = Math.min(STAKE_MAX, STAKE_FRAC * equity) - cost;
          const chunk = Math.min(RELOAD_MAX, RELOAD_FRAC * equity, room);
          if (chunk >= 0.011 && sendBuy(mint, chunk)) {
            h.buys += 1;
            h.lastBuySlot = now;
            h.lastBuyPrice = price;
            exposure += chunk;
          }
        }
      }

      // New entries: strongest crowd proof first.
      const mainCount = [...held.values()].filter((h) => !h.probe).length;
      if (drawdown < DD_BLOCK && mainCount < MAX_MAIN
        && state.committedPositionCount() < state.hello.caps.max_open_positions
        && exposure < MAX_EXPOSURE_FRAC * equity) {
        const sizeScale = drawdown >= DD_HALVE ? 0.5 : 1;
        const candidates: { mint: Pubkey; score: number }[] = [];
        for (const [mint, t] of tapes) {
          if (held.has(mint) || pendingMints.has(mint)) continue;
          if (t.entries >= MAX_ENTRIES || now - t.lastExit < COOLDOWN) continue;
          if (now - t.lastTradeSlot > RECENT_WINDOW) continue;
          if (!crowdOk(t, now, rqOf(state, mint))) continue;
          candidates.push({ mint, score: t.buyers.size + t.buyVol / (t.sellVol + 1) });
        }
        candidates.sort((a, b) => b.score - a.score);
        let slotsLeft = Math.min(
          MAX_MAIN - mainCount,
          state.hello.caps.max_open_positions - state.committedPositionCount(),
        );
        for (const c of candidates) {
          if (slotsLeft <= 0 || orders.length >= orderCap) break;
          const chunk = Math.min(INITIAL_MAX, INITIAL_FRAC * equity) * sizeScale;
          if (sendBuy(c.mint, chunk)) {
            const t = tapeOf(c.mint);
            t.entries += 1;
            held.set(c.mint, {
              opened: now, buys: 1, lastBuySlot: now,
              lastBuyPrice: priceOf(state, c.mint), peakValue: 0,
              banked: false, exiting: false, probe: false,
            });
            exposure += chunk;
            slotsLeft -= 1;
            if (exposure >= MAX_EXPOSURE_FRAC * equity) break;
          }
        }
      }

      // Guardrail pacing probes on the most liquid untouched curve.
      const elapsed = now - (startSlot ?? now);
      const paceTarget = Math.min(TARGET_COINS, (elapsed / PACE_SLOTS) * TARGET_COINS);
      const coinsSoFar = new Set([...tradedCoins, ...held.keys()]).size;
      if (coinsSoFar < paceTarget && elapsed > 2000
        && state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length
          < state.hello.caps.max_open_positions
        && orders.length < orderCap && freeCash > 0.1) {
        let best: Pubkey | null = null;
        let bestRq = 8;
        for (const [mint, t] of tapes) {
          if (held.has(mint) || pendingMints.has(mint) || tradedCoins.has(mint)) continue;
          if (now - t.lastTradeSlot > 120 || now - t.poisonSlot <= SHOCK_WINDOW) continue;
          const rq = rqOf(state, mint);
          if (rq > bestRq && rq < 70) { bestRq = rq; best = mint; }
        }
        if (best !== null && sendBuy(best, PROBE_SOL)) {
          held.set(best, {
            opened: now, buys: 1, lastBuySlot: now, lastBuyPrice: priceOf(state, best),
            peakValue: 0, banked: true, exiting: false, probe: true,
          });
        }
      }

      return orders;
    },
  };
}
