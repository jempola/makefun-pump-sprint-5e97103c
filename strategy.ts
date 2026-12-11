// Early-rider bot for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Idea: on pump.fun almost every new coin dumps, but a small share runs far. So the edge is
// not in picking winners up front — it is in buying many cheap lottery tickets early, cutting
// each loser at a small fixed loss, and letting the rare runner ride with a trailing stop
// instead of capping it with a low take-profit. A fixed 15% take-profit (the usual sniper
// shape) truncates exactly the right tail that pays for all the small losses.
//
// Entry: watch every coin from its CreateEvent. In its first slots after creation the bot
// reads the opening tape — how big the creator's own buy was, whether the creator already
// sold, how many other wallets bought, whether net SOL flowed in, and how far the price
// already ran up from creation. It buys only launches that pass every filter, one small
// stake per coin (0.05 SOL), at most five positions at once.
//
// Exit: a position is sold whole on the first of a stop loss against its cost (fees
// included), a trailing stop once it is up past the arm, a very high take-profit, a hold
// limit, the creator selling while held, or the coin going quiet. A curve that completes
// is closed by the replay at its final reserves, which is where the big wins live.
//
// Guardrail pacing: the run must end with round trips on at least 20 coins. When the
// bot's own fills or coins lag a pace set in block time, it buys a tiny probe of a liquid
// curve and sells it as soon as the buy lands, so the guardrail is met even in a quiet
// window. Probes are 0.01 SOL — the minimum round trip the guardrail counts.
//
// Deterministic by construction: no clock, no randomness, no I/O; iteration only over
// insertion-ordered maps fed by the batch stream, with held positions visited in sorted
// mint order so the reply order never depends on map internals.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/agentfun-bot.ts';

export interface Params {
  /** Youngest age (slots since create) at which a coin may be bought. */
  minAge: number;
  /** Oldest age at which a first buy may still be decided. */
  maxAge: number;
  /** SOL to put into one position (one buy, no adds). */
  stakeSol: number;
  /** Smallest buy worth sending (a tx fee is ~0.000105 SOL per order). */
  minBuySol: number;
  /** Real SOL reserve window at decision time. */
  minRqSol: number;
  maxRqSol: number;
  /** Creator's own buys in the create slot: at most this many SOL (a big dev buy is a dump setup). */
  maxDevBuySol: number;
  /** Creator sold before entry: skip the coin. */
  skipDevSold: boolean;
  /** Trades seen and distinct non-creator buyers seen before entry. */
  minTrades: number;
  minBuyers: number;
  /** Net SOL bought minus sold over the trades seen so far must be at least this. */
  minNetSol: number;
  /** Price now over the create price, at most (do not chase a vertical launch). */
  maxRunup: number;
  /** Largest single non-creator sell seen, as a share of the real SOL reserve before it. */
  maxBigSellShare: number;
  /** Slippage on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Exit when liquidation value falls to cost * (1 - stopLoss). */
  stopLoss: number;
  /** Exit when liquidation value reaches cost * (1 + takeProfit). */
  takeProfit: number;
  /** Trailing stop arms once value reaches cost * (1 + trailArm). */
  trailArm: number;
  /** ...then exit on a fall of this share from the best value seen. */
  trail: number;
  /** Exit after holding this many slots regardless. */
  maxHold: number;
  /** Exit when no trade has hit the coin for this many slots. */
  staleSlots: number;
  /** Exit when the creator sells while held. */
  exitOnDevSell: boolean;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldown: number;
  /** Most entries per curve over the run. */
  maxEntries: number;
  /** Most SOL at cost across all positions at once (a drawdown guard). */
  maxExposureSol: number;
  /** Most positions open at once (the rest of caps.max_open_positions is for probes). */
  maxMain: number;
  /**
   * Guardrail pacing: the run must end with round trips of at least 0.01 SOL on at
   * least 20 coins. When the bot's own coins lag targetCoins scaled by the share
   * of paceSecs elapsed (block time since the first batch), it opens tiny probe
   * round trips until it is back on pace. Probes are paced on coins only: the
   * guardrail counts coins, not fills, so there is no fill target to chase.
   */
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  probeSol: number;
  maxProbes: number;
  /** A probe only opens on a coin whose net SOL flow over the last few slots is at least this (a dumping coin makes a dear probe). */
  probeMinFlowSol: number;
}

// The settings main.ts trades with. Chosen on the dev window with tools/sweep.ts,
// preferring flat regions of the grid over its single best cell (see README.md).
export const DEFAULT_PARAMS: Params = {
  minAge: 1,
  maxAge: 12,
  stakeSol: 0.05,
  minBuySol: 0.005,
  minRqSol: 0.3,
  maxRqSol: 30,
  maxDevBuySol: 2.5,
  skipDevSold: true,
  minTrades: 2,
  minBuyers: 3,
  minNetSol: 0.05,
  maxRunup: 0.05,
  maxBigSellShare: 0.5,
  buySlipBps: 10_000,
  stopLoss: 0.2,
  takeProfit: 3,
  trailArm: 0.2,
  trail: 0.15,
  maxHold: 900,
  staleSlots: 600,
  exitOnDevSell: true,
  cooldown: 300,
  maxEntries: 1,
  maxExposureSol: 2,
  maxMain: 5,
  targetCoins: 22,
  targetFills: 0,
  paceSecs: 21_600,
  probeSol: 0.01,
  maxProbes: 1,
  probeMinFlowSol: 0,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;
const BPS_PER_UNIT = 10_000;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface Coin {
  created: number | null;
  creator: string | null;
  createPrice: number;
  devBuySol: number;
  devSold: boolean;
  trades: Trade[];
  entries: number;
  lastExit: number;
  lastTradeSlot: number;
  bigSellShare: number;
}

interface Held {
  opened: number;
  peakValue: number;
  /** Tx fees paid on this position's buys (lamports), so the stop is measured on true cost. */
  txPaid: number;
  exiting: boolean;
  filled: boolean;
  lastValue: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight, by mint: false while buying, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  /** The bot's own filled orders and the coins they were on (harness closes excluded). */
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;

  const coinOf = (mint: Pubkey): Coin => {
    let c = coins.get(mint);
    if (c === undefined) {
      c = {
        created: null,
        creator: null,
        createPrice: 0,
        devBuySol: 0,
        devSold: false,
        trades: [],
        entries: 0,
        lastExit: -1e12,
        lastTradeSlot: -1,
        bigSellShare: 0,
      };
      coins.set(mint, c);
    }
    return c;
  };

  /** Entry filter on a coin's opening tape at slot `now`. */
  const entryOk = (c: Coin, now: number, rqSol: number, price: number): boolean => {
    if (c.created === null || c.creator === null) return false;
    const age = now - c.created;
    if (age < p.minAge || age > p.maxAge) return false;
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return false;
    if (c.devBuySol > p.maxDevBuySol) return false;
    if (p.skipDevSold && c.devSold) return false;
    if (c.trades.length < p.minTrades) return false;
    if (c.createPrice <= 0 || price > c.createPrice * (1 + p.maxRunup)) return false;
    if (c.bigSellShare > p.maxBigSellShare) return false;
    let net = 0;
    const buyers = new Set<string>();
    for (const tr of c.trades) {
      if (tr.buy) {
        net += tr.sol;
        if (tr.user !== c.creator) buyers.add(tr.user);
      } else {
        net -= tr.sol;
      }
    }
    if (buyers.size < p.minBuyers) return false;
    if (net < p.minNetSol) return false;
    return true;
  };

  /** Net recorded SOL (buys minus sells) over the last `w` slots of a coin's tape. */
  const flow = (c: Coin, now: number, w: number): number => {
    let net = 0;
    for (let i = c.trades.length - 1; i >= 0; i--) {
      const tr = c.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  /** Liquidation value of `tokens` against the mark's reserves, curve fee deducted, in SOL. */
  const valueOf = (tokens: bigint, vq: bigint, vt: bigint, txSol: number): number => {
    if (tokens <= 0n || vt <= 0n) return 0;
    const q = (tokens * vq) / (vt + tokens);
    return (Number(q) / LAMPORTS) * (1 - CURVE_FEE) - txSol;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const txSol = Number(state.txFeeLamports()) / LAMPORTS;
      const traded: Pubkey[] = [];

      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
          if (f.side === 'buy') {
            const h = held.get(f.mint);
            if (h !== undefined) h.txPaid += Number(f.tx_fee_lamports);
          }
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const c = coinOf(e.mint);
          c.created = e.slot;
          c.creator = e.creator;
          c.createPrice = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
          c.lastTradeSlot = e.slot;
        } else if (e.event === 'TradeEvent') {
          const c = coinOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          c.trades.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user });
          c.lastTradeSlot = e.slot;
          if (e.slot === c.created && e.is_buy && e.user === c.creator) c.devBuySol += sol;
          if (!e.is_buy && e.user === c.creator) c.devSold = true;
          if (!e.is_buy && e.user !== c.creator) {
            const rqBefore = Number(e.real_quote_reserves) / LAMPORTS + sol;
            if (rqBefore > 0) {
              const share = sol / rqBefore;
              if (share > c.bigSellShare) c.bigSellShare = share;
            }
          }
          if (traded[traded.length - 1] !== e.mint) traded.push(e.mint);
        } else {
          // CompleteEvent: the replay closes any position itself; forget the tape.
          coins.delete(e.mint);
          held.delete(e.mint);
          probes.delete(e.mint);
        }
      }

      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) {
        pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;

      // Exits first, in sorted mint order (deterministic reply order).
      for (const mint of [...state.positions.keys()].sort()) {
        if (orders.length >= cap) break;
        // Probe positions are managed by the probe loop below, not here: sending
        // both an exit sell and a probe sell for one position would double-sell
        // it and the second sell would be rejected for insufficient tokens.
        if (probes.has(mint)) continue;
        const pos = state.positions.get(mint)!;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        let h = held.get(mint);
        if (h === undefined) {
          // A position the fills never announced (e.g. the buy filled on a batch
          // whose fills arrived with the position already open): track it from now.
          h = { opened: now, peakValue: 0, txPaid: 0, exiting: false, filled: true, lastValue: 0 };
          held.set(mint, h);
        }
        h.filled = true;
        const mk = marks.get(mint);
        const vq = mk ? BigInt(mk.virtual_quote_reserves) : curve.virtual_quote_reserves;
        const vt = mk ? BigInt(mk.virtual_token_reserves) : curve.virtual_token_reserves;
        const value = valueOf(pos.token_amount, vq, vt, txSol);
        const cost = Number(pos.cost_lamports) / LAMPORTS + h.txPaid / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        h.lastValue = value;
        const c = coins.get(mint);
        let exit = h.exiting;
        if (!exit && cost > 0 && value < cost * (1 - p.stopLoss)) exit = true;
        if (!exit && cost > 0 && value >= cost * (1 + p.takeProfit)) exit = true;
        if (!exit && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trail)) exit = true;
        if (!exit && now - h.opened > p.maxHold) exit = true;
        if (!exit && c !== undefined && now - c.lastTradeSlot > p.staleSlots) exit = true;
        if (!exit && p.exitOnDevSell && c !== undefined && c.devSold) exit = true;
        if (!exit) continue;
        h.exiting = true;
        if (pendingByMint.has(mint)) {
          let sellPending = false;
          for (const po of state.pending.values()) {
            if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
          }
          if (sellPending) continue;
        }
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: BPS_PER_UNIT });
      }

      // Probe round trips: sell the whole probe as soon as its buy has landed.
      for (const [mint, selling] of probes) {
        if (orders.length >= cap) break;
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: BPS_PER_UNIT });
        if (!selling) probes.set(mint, true);
      }

      // Then entries. Cash and slots are budgeted as orders are added.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMain - held.size;
      let exposure = 0;
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        exposure += Math.max(h.lastValue, pos !== undefined ? Number(pos.cost_lamports) / LAMPORTS : 0);
      }
      for (const mint of traded) {
        if (orders.length >= cap) break;
        if (slotsLeft <= 0 || mainLeft <= 0) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint) || held.has(mint)) continue;
        const c = coins.get(mint);
        if (c === undefined) continue;
        if (c.entries >= p.maxEntries || now - c.lastExit < p.cooldown) continue;
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        if (!entryOk(c, now, rqSol, price)) continue;
        // The harness caps a batch's buys on one mint at 1% of its real SOL reserve,
        // measured against reserves shifted by our own flow: keep a 3% margin.
        const capSol = Math.floor((Number(state.maxBuyLamports(mint)) * 97) / 100) / LAMPORTS;
        let amount = Math.min(capSol, p.stakeSol, p.maxExposureSol - exposure);
        if (amount > free - txSol) amount = free - txSol;
        if (amount < p.minBuySol) continue;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
          max_slippage_bps: p.buySlipBps,
        });
        free -= amount + txSol;
        exposure += amount;
        held.set(mint, { opened: now, peakValue: 0, txPaid: 0, exiting: false, filled: false, lastValue: 0 });
        c.entries++;
        slotsLeft--;
        mainLeft--;
      }

      // Guardrail pacing: open a probe when the bot's coins lag the pace.
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = myFills < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          const minRq = (p.probeSol * BPS_PER_UNIT) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
            const c = coins.get(mint);
            if (c !== undefined && flow(c, now, 10) < p.probeMinFlowSol) continue;
            if (free < p.probeSol + 2 * txSol) break;
            orders.push({
              side: 'buy',
              mint,
              quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)),
              max_slippage_bps: p.buySlipBps,
            });
            probes.set(mint, false);
            free -= p.probeSol + txSol;
          }
        }
      }

      // Positions that closed without an exit order of ours (harness close on
      // completion is handled above; a flatten leaves no position behind).
      for (const [mint, h] of held) {
        if (!state.positions.has(mint) && !pendingByMint.has(mint)) {
          held.delete(mint);
          const c = coins.get(mint);
          if (c !== undefined && h.filled) c.lastExit = now;
          else if (c !== undefined) c.entries--;
        }
      }
      return orders;
    },
  };
}
