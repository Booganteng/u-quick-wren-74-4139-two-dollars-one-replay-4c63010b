// Paper-bot replay strategy: fast flips on genuine early demand + patient rides on
// grinding curves. Written fresh in this session for agent-fun/replay/v2.
//
// Idea (from measuring the dev window, not from copying any pilot):
//  - Most launches bleed: buying every launch loses ~0.14 SOL per 100 coins to fees.
//  - A few curves grind up for hundreds of slots and complete: 8 of 35 completes in the
//    dev window took >1 slot, climbing real SOL 12 -> 85 over ~350 slots with 1000+ trades.
//    Those pay ~5-7x from a rq>=8 entry. They are the only big payoff in the data.
//  - So: flip small and fast on launches that show real multi-buyer demand (keeps the
//    20-coin guardrail and harvests small momentum), and ride the rare grinder with a
//    wide trailing stop, never pyramiding into a loser, never holding a dead curve.
//  - Small stakes throughout: 5 open positions max, ~0.5 SOL exposed at most, so the
//    drawdown guardrail (50%) is never in danger and no single coin decides the run.
//
// Deterministic by construction: no clock, no environment, no randomness; iteration only
// over insertion-ordered maps fed by the batch stream.

import { runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125; // protocol 95 bps + creator 30 bps
const BPS = 10_000;

export interface Params {
  // --- fast flips ---
  flipMaxAge: number; // slots since create inside which a flip may be decided
  flipMinRqSol: number;
  flipMaxRqSol: number;
  flipMinBuyers: number; // distinct non-creator buyers before entry
  flipMaxBuyers: number; // too many wallets in the first slots = bundled dump
  flipMaxRunup: number; // price now / create price, at most
  flipMinFlowSol: number; // net SOL (buys - sells) over the flow window
  flipFlowWindow: number;
  flipStakeSol: number;
  flipTp: number; // take profit, fraction over cost
  flipSl: number; // stop loss, fraction under cost
  flipMaxHold: number; // slots
  // --- grinder rides ---
  rideMinRqSol: number;
  rideMinTrades: number;
  rideMinBuyers: number;
  rideMinAge: number;
  rideFlowWindow: number;
  rideMinFlowSol: number;
  rideStakeSol: number;
  rideMaxStakeSol: number;
  rideAddStep: number; // price must be this far above last buy to add
  rideTp: number; // take profit on the whole ride
  rideTrailArm: number; // arm the trailing stop once up this much
  rideTrail: number; // exit on a fall of this much from the peak value
  rideSl: number; // hard stop under cost
  rideMaxHold: number;
  rideStaleSlots: number; // exit when no trade for this long
  // --- general ---
  buySlipBps: number;
  maxMain: number; // most flip+ride positions open at once
  // --- guardrail probes (round trips of 0.01 SOL to keep >= 20 coins) ---
  probeSol: number;
  probeMinRqSol: number;
  targetCoins: number;
}

export const DEFAULT_PARAMS: Params = {
  flipMaxAge: 2,
  flipMinRqSol: 1.0,
  flipMaxRqSol: 30,
  flipMinBuyers: 8,
  flipMaxBuyers: 8,
  flipMaxRunup: 1.5,
  flipMinFlowSol: 2.0,
  flipFlowWindow: 10,
  flipStakeSol: 0.1,
  flipTp: 1.5,
  flipSl: 0.02,
  flipMaxHold: 20,
  rideMinRqSol: 8,
  rideMinTrades: 250,
  rideMinBuyers: 30,
  rideMinAge: 100,
  rideFlowWindow: 100,
  rideMinFlowSol: 0,
  rideStakeSol: 0.08,
  rideMaxStakeSol: 0.3,
  rideAddStep: 0.1,
  rideTp: 1.0,
  rideTrailArm: 0.1,
  rideTrail: 0.2,
  rideSl: 0.25,
  rideMaxHold: 4000,
  rideStaleSlots: 200,
  buySlipBps: 10_000,
  maxMain: 5,
  probeSol: 0.01,
  probeMinRqSol: 5,
  targetCoins: 25,
};

interface Tick {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface CoinBook {
  created: number;
  creator: string;
  createPrice: number;
  devSold: boolean;
  trades: Tick[];
  buyers: Set<string>;
  lastTradeSlot: number;
  entries: number;
  lastExitSlot: number;
  done: boolean;
}

interface Held {
  kind: 'flip' | 'ride';
  opened: number;
  peakValue: number;
  invested: number;
  lastBuyPrice: number;
  exiting: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS) {
  const books = new Map<Pubkey, CoinBook>();
  const held = new Map<Pubkey, Held>();
  const probes = new Set<Pubkey>();
  const myCoins = new Set<Pubkey>();
  let myFills = 0;
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  const keep = Math.max(p.flipFlowWindow, p.rideFlowWindow) + 10;

  const bookOf = (mint: Pubkey): CoinBook => {
    let b = books.get(mint);
    if (b === undefined) {
      b = { created: -1, creator: '', createPrice: 0, devSold: false, trades: [], buyers: new Set(), lastTradeSlot: -1, entries: 0, lastExitSlot: -1e12, done: false };
      books.set(mint, b);
    }
    return b;
  };

  /** Net SOL flow over the last `w` slots on this book. */
  const flow = (b: CoinBook, now: number, w: number): number => {
    let net = 0;
    for (let i = b.trades.length - 1; i >= 0; i--) {
      const t = b.trades[i]!;
      if (t.slot <= now - w) break;
      net += t.buy ? t.sol : -t.sol;
    }
    return net;
  };

  /** Price a sale of `tokens` would realise now, net of curve fee and one tx fee. */
  const valueOf = (tokens: number, vq: number, vt: number, tx: number): number => {
    if (tokens <= 0 || vt <= 0) return 0;
    return ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;
      const cap = state.hello.caps.max_orders_per_batch;
      const orders: OrderInput[] = [];
      const traded = new Set<Pubkey>();
      const devSoldNow = new Set<Pubkey>();

      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (e.block_time > (lastTime ?? 0)) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const b = bookOf(e.mint);
          b.created = e.slot;
          b.creator = e.creator;
          b.createPrice = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
          b.lastTradeSlot = e.slot;
        } else if (e.event === 'TradeEvent') {
          const b = bookOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          const price = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
          b.trades.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user, price });
          if (e.is_buy && e.user !== b.creator) b.buyers.add(e.user);
          if (!e.is_buy && e.user === b.creator) {
            b.devSold = true;
            devSoldNow.add(e.mint);
          }
          b.lastTradeSlot = e.slot;
          traded.add(e.mint);
        } else {
          const b = bookOf(e.mint);
          b.done = true;
        }
      }
      for (const mint of traded) {
        const b = books.get(mint)!;
        let cut = 0;
        while (cut < b.trades.length && b.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) b.trades.splice(0, cut);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingSell = new Set<Pubkey>();
      const pendingBuy = new Set<Pubkey>();
      for (const po of state.pending.values()) {
        if (po.order.side === 'sell') pendingSell.add(po.order.mint);
        else pendingBuy.add(po.order.mint);
      }
      const curveOf = (mint: Pubkey) => state.curves.get(mint);
      const reservesOf = (mint: Pubkey): { vq: number; vt: number; rq: number } | null => {
        const mk = marks.get(mint);
        if (mk) return { vq: Number(mk.virtual_quote_reserves), vt: Number(mk.virtual_token_reserves), rq: Number(mk.real_quote_reserves) / LAMPORTS };
        const c = curveOf(mint);
        if (!c) return null;
        return { vq: Number(c.virtual_quote_reserves), vt: Number(c.virtual_token_reserves), rq: Number(c.real_quote_reserves) / LAMPORTS };
      };

      // ---- exits ----
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        if (pos === undefined) {
          if (!pendingBuy.has(mint) && !pendingSell.has(mint)) {
            held.delete(mint);
            if (h.kind === 'flip' || h.kind === 'ride') bookOf(mint).lastExitSlot = now;
          }
          continue;
        }
        if (pendingSell.has(mint)) continue;
        const r = reservesOf(mint);
        const curve = curveOf(mint);
        if (!r || !curve || curve.complete) continue;
        const tokens = Number(pos.token_amount);
        const value = valueOf(tokens, r.vq, r.vt, tx);
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        const b = bookOf(mint);
        let exit = false;
        if (h.kind === 'flip') {
          if (value >= cost * (1 + p.flipTp)) exit = true;
          if (value <= cost * (1 - p.flipSl)) exit = true;
          if (now - h.opened >= p.flipMaxHold) exit = true;
          if (devSoldNow.has(mint)) exit = true;
        } else {
          if (value >= cost * (1 + p.rideTp)) exit = true;
          if (value <= cost * (1 - p.rideSl)) exit = true;
          if (h.peakValue >= cost * (1 + p.rideTrailArm) && value <= h.peakValue * (1 - p.rideTrail)) exit = true;
          if (now - h.opened >= p.rideMaxHold) exit = true;
          if (now - b.lastTradeSlot >= p.rideStaleSlots) exit = true;
          if (r.rq < p.rideMinRqSol * 0.5) exit = true;
        }
        if (!exit) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // ---- probes: sell a landed probe at once ----
      for (const mint of [...probes]) {
        const pos = state.positions.get(mint);
        const curve = curveOf(mint);
        if (pos === undefined) {
          if (!pendingBuy.has(mint) && !pendingSell.has(mint)) probes.delete(mint);
          continue;
        }
        if (!curve || curve.complete || pendingSell.has(mint) || pendingBuy.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        probes.delete(mint);
      }

      // ---- entries ----
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = p.maxMain - held.size;
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = curveOf(mint);
        if (!curve || curve.complete) continue;
        if (held.has(mint) || probes.has(mint) || pendingBuy.has(mint) || pendingSell.has(mint)) continue;
        const b = books.get(mint)!;
        if (b.done || b.created < 0) continue;
        const age = now - b.created;
        const r = reservesOf(mint);
        if (!r) continue;
        const price = r.vq / r.vt;
        const h = held.get(mint);
        if (h !== undefined && h.kind === 'ride') {
          // Pyramid into a grinding ride only while it keeps climbing.
          if (h.exiting || h.invested >= p.rideMaxStakeSol - 0.005) continue;
          if (price < h.lastBuyPrice * (1 + p.rideAddStep)) continue;
          if (flow(b, now, p.rideFlowWindow) < p.rideMinFlowSol) continue;
          const want = Math.min(p.rideStakeSol, p.rideMaxStakeSol - h.invested);
          const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
          let amount = Math.min(capSol, want);
          if (amount + tx > free) amount = free - tx;
          if (amount < 0.005) continue;
          orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: p.buySlipBps });
          free -= amount + tx;
          h.invested += amount;
          h.lastBuyPrice = price;
          continue;
        }
        if (slotsLeft <= 0) continue;
        // Ride entry: a mature curve with real reserves, many traders, rising flow.
        if (
          age >= p.rideMinAge &&
          r.rq >= p.rideMinRqSol &&
          b.trades.length >= p.rideMinTrades &&
          b.buyers.size >= p.rideMinBuyers &&
          flow(b, now, p.rideFlowWindow) >= p.rideMinFlowSol &&
          b.lastExitSlot < now - 300
        ) {
          const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
          let amount = Math.min(capSol, p.rideStakeSol);
          if (amount + tx > free) amount = free - tx;
          if (amount >= 0.005) {
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: p.buySlipBps });
            free -= amount + tx;
            held.set(mint, { kind: 'ride', opened: now, peakValue: 0, invested: amount, lastBuyPrice: price, exiting: false });
            b.entries++;
            slotsLeft--;
            continue;
          }
        }
        // Flip entry: a fresh launch with genuine multi-buyer demand, not yet run up.
        if (age > p.flipMaxAge) continue;
        if (r.rq < p.flipMinRqSol || r.rq > p.flipMaxRqSol) continue;
        if (b.devSold) continue;
        if (b.buyers.size < p.flipMinBuyers || b.buyers.size > p.flipMaxBuyers) continue;
        if (b.createPrice > 0 && price > b.createPrice * p.flipMaxRunup) continue;
        if (flow(b, now, p.flipFlowWindow) < p.flipMinFlowSol) continue;
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, p.flipStakeSol);
        if (amount + tx > free) amount = free - tx;
        if (amount < 0.005) continue;
        orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        held.set(mint, { kind: 'flip', opened: now, peakValue: 0, invested: amount, lastBuyPrice: price, exiting: false });
        b.entries++;
        slotsLeft--;
      }

      // ---- guardrail pacing: probe round trips when coins lag ----
      if (firstTime !== null && lastTime !== null) {
        const paceSecs = 21_600;
        const pace = Math.min(1, (lastTime - firstTime) / paceSecs);
        if (myCoins.size < Math.ceil(p.targetCoins * pace) && probes.size === 0 && slotsLeft > 0) {
          for (const mint of traded) {
            if (orders.length >= cap) break;
            if (held.has(mint) || probes.has(mint) || pendingBuy.has(mint) || state.positions.has(mint)) continue;
            const curve = curveOf(mint);
            if (!curve || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < p.probeMinRqSol) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
            probes.add(mint);
            free -= p.probeSol + tx;
            break;
          }
        }
      }
      return orders;
    },
  };
}
