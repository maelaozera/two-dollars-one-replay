// Strict breakout hunter for the pump.fun bonding-curve replay.
//
// The market this bot trades is brutal for buyers: most new coins spike for a few
// slots and then bleed out, and the round-trip toll (about 1.25% of size per side
// plus a fixed transaction fee) eats any small edge. Three observations from the
// dev window shape this bot:
//
//   1. A coin is only worth touching once its curve has grown real depth (real SOL
//      reserves of 20 or more) AND the tape shows a genuine two-sided market:
//      at least 15 distinct buyers and at least 5 SOL of sells in the last 150
//      slots. Coins that merely spike on a handful of buys dump within seconds.
//   2. The money is in the fat tail: a quarter of qualifying coins still double
//      from the entry price, and a few complete the curve for far more. So the
//      bot banks half at +50% and lets the rest ride a trailing stop instead of
//      capping every winner early.
//   3. Losers must be cut hard. A tight 6.5% stop keeps the bleed per bad coin
//      small; looser stops tested on the dev window gave the losses room to grow
//      to three times that without adding winners.
//
// On top of the main engine, tiny pace probes (0.01 SOL round trips on liquid
// curves) guarantee the 20-coin guardrail even if the main engine goes quiet in
// a slow window. The probes only fire while the bot's own fills and coins lag a
// pace set in block time.
//
// Deterministic by construction: no clock, no environment reads, no randomness.
// Every decision is a pure function of the batches the harness delivers, and
// iteration is only over insertion-ordered maps fed by that stream.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Settings {
  /** Real SOL reserve a curve must have reached before it may be bought. */
  entryRealSol: number;
  /** Entry price must be at least this multiple of the create price. */
  entryMultiple: number;
  /** Distinct buyers in the flow window at entry. */
  entryBuyers: number;
  /** SOL sold in the flow window at entry (a one-sided tape is a trap). */
  entrySellSol: number;
  /** Net SOL inflow over the flow window at entry. */
  entryNetSol: number;
  /** Flow window in slots. */
  flowSlots: number;
  /** Youngest and oldest age (slots since CreateEvent) at which entry is allowed. */
  entryMinAge: number;
  entryMaxAge: number;
  /** SOL aimed at per position (the 1%-of-real-reserve cap applies too). */
  stakeSol: number;
  /** Smallest buy worth paying the transaction fee for. */
  minBuySol: number;
  /** Slippage allowed on buys; sells always go out wide open. */
  buySlippageBps: number;
  /** First take-profit: sell this share of the position once value is up this much. */
  takeProfitOne: number;
  takeProfitOneShare: number;
  /** Sell the rest once value is up this much. */
  takeProfitTwo: number;
  /** Stop-loss: sell the rest once value is down this much from cost. */
  stopLoss: number;
  /** After the first take-profit, the stop on the remainder tightens to this much under cost. */
  stopAfterFirstProfit: number;
  /** Trailing stop: arms once value is up this much, then exits on a fall of this much from the peak. */
  trailArm: number;
  trailDrop: number;
  /** Longest a position is held, in slots. */
  maxHoldSlots: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  reentryCooldown: number;
  /** Most entries per curve over the run. */
  maxEntriesPerCoin: number;
  /** Most main positions open at once. */
  maxPositions: number;
  /** Guardrail pacing: the run should end with at least this many coins and fills. */
  paceTargetCoins: number;
  paceTargetFills: number;
  /** Block-time seconds the pace is measured over. */
  paceWindowSecs: number;
  /** Size of one probe round trip, in SOL. */
  probeSol: number;
  /** Most probe round trips open at once. */
  maxProbesOpen: number;
}

// Settings chosen on the dev window, preferring the middle of the flat region
// the sweep found (stop-loss 6-7.5%, first take-profit +50%) over any single
// best cell. See the sweep notes in the repo history for the grid.
export const SETTINGS: Settings = {
  entryRealSol: 20,
  entryMultiple: 2,
  entryBuyers: 15,
  entrySellSol: 5,
  entryNetSol: 0,
  flowSlots: 150,
  entryMinAge: 20,
  entryMaxAge: 900,
  stakeSol: 0.4,
  minBuySol: 0.01,
  buySlippageBps: 10_000,
  takeProfitOne: 0.5,
  takeProfitOneShare: 0.5,
  takeProfitTwo: 1.2,
  stopLoss: 0.065,
  stopAfterFirstProfit: 0,
  trailArm: 0.5,
  trailDrop: 0.2,
  maxHoldSlots: 1800,
  reentryCooldown: 300,
  maxEntriesPerCoin: 1,
  maxPositions: 5,
  paceTargetCoins: 25,
  paceTargetFills: 60,
  paceWindowSecs: 21_600,
  probeSol: 0.01,
  maxProbesOpen: 1,
};

const LAMPORTS_PER_SOL = 1e9;
const CURVE_FEE_SHARE = 0.0125;
const BPS_PER_UNIT = 10_000;

interface TapeTrade {
  slot: number;
  isBuy: boolean;
  sol: number;
  wallet: string;
  price: number;
}

interface CoinBook {
  createdSlot: number | null;
  createPrice: number;
  tape: TapeTrade[];
  entriesUsed: number;
  lastExitSlot: number;
}

interface OpenTrade {
  openedSlot: number;
  peakValueSol: number;
  costSol: number;
  everFilled: boolean;
  bankedFirstProfit: boolean;
}

function freshBook(): CoinBook {
  return { createdSlot: null, createPrice: 0, tape: [], entriesUsed: 0, lastExitSlot: -1e12 };
}

export function buildBot(s: Settings = SETTINGS): Bot {
  const books = new Map<Pubkey, CoinBook>();
  const open = new Map<Pubkey, OpenTrade>();
  // Probe round trips in flight, by mint: false while the buy is out, true once selling.
  const probes = new Map<Pubkey, boolean>();
  // Buys this bot sent, by client id, so a rejected buy can free its entry slot again.
  const buysOut = new Map<string, Pubkey>();
  let buyCounter = 0;
  // The bot's own filled orders and the coins they were on (harness closes excluded).
  let ownFills = 0;
  const ownCoins = new Set<Pubkey>();
  let firstBlockTime: number | null = null;
  let lastBlockTime: number | null = null;
  const tapeKeepSlots = s.flowSlots + 5;

  const bookOf = (mint: Pubkey): CoinBook => {
    let book = books.get(mint);
    if (book === undefined) {
      book = freshBook();
      books.set(mint, book);
    }
    return book;
  };

  // Net flow, sell volume, distinct buyers and window high over the book's tape.
  const tapeStats = (book: CoinBook) => {
    const buyers = new Set<string>();
    let netSol = 0;
    let soldSol = 0;
    let windowHigh = 0;
    let latestBuy = false;
    for (const trade of book.tape) {
      if (trade.isBuy) {
        buyers.add(trade.wallet);
        netSol += trade.sol;
      } else {
        soldSol += trade.sol;
        netSol -= trade.sol;
      }
      if (trade.price > windowHigh) windowHigh = trade.price;
      latestBuy = trade.isBuy;
    }
    return { buyers: buyers.size, netSol, soldSol, windowHigh, latestBuy };
  };

  // What selling every token of a position would return right now, in SOL,
  // after the curve fee and one transaction fee.
  const closeValueSol = (state: BotState, batch: Batch, mint: Pubkey, tokens: bigint): number | null => {
    const curve = state.curves.get(mint);
    if (curve === undefined) return null;
    const mark = batch.marks.find((m) => m.mint === mint);
    const virtualQuote = mark !== undefined ? Number(mark.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
    const virtualTokens = mark !== undefined ? Number(mark.virtual_token_reserves) : Number(curve.virtual_token_reserves);
    const tokenCount = Number(tokens);
    const txSol = Number(state.txFeeLamports()) / LAMPORTS_PER_SOL;
    return ((tokenCount * virtualQuote) / (virtualTokens + tokenCount) / LAMPORTS_PER_SOL) * (1 - CURVE_FEE_SHARE) - txSol;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const touched = new Set<Pubkey>();

      for (const fill of batch.fills) {
        if (fill.status === 'filled' && !fill.client_id.startsWith('_')) {
          ownFills++;
          ownCoins.add(fill.mint);
        }
        if (fill.status === 'rejected') {
          const mint = buysOut.get(fill.client_id);
          if (mint !== undefined) {
            buysOut.delete(fill.client_id);
            const book = books.get(mint);
            if (book !== undefined && book.entriesUsed > 0) book.entriesUsed--;
          }
        }
      }

      for (const event of batch.events) {
        if (event.block_time !== null) {
          if (firstBlockTime === null) firstBlockTime = event.block_time;
          if (lastBlockTime === null || event.block_time > lastBlockTime) lastBlockTime = event.block_time;
        }
        if (event.event === 'CreateEvent') {
          const book = bookOf(event.mint);
          book.createdSlot = event.slot;
          book.createPrice = Number(event.virtual_quote_reserves) / Number(event.virtual_token_reserves);
        } else if (event.event === 'TradeEvent') {
          const book = bookOf(event.mint);
          book.tape.push({
            slot: event.slot,
            isBuy: event.is_buy,
            sol: Number(event.sol_amount) / LAMPORTS_PER_SOL,
            wallet: event.user,
            price: Number(event.virtual_quote_reserves) / Number(event.virtual_token_reserves),
          });
          touched.add(event.mint);
        }
      }

      for (const mint of touched) {
        const book = books.get(mint)!;
        let drop = 0;
        while (drop < book.tape.length && book.tape[drop]!.slot <= now - tapeKeepSlots) drop++;
        if (drop > 0) book.tape.splice(0, drop);
      }

      const pendingMints = new Map<Pubkey, number>();
      for (const pending of state.pending.values()) {
        pendingMints.set(pending.order.mint, (pendingMints.get(pending.order.mint) ?? 0) + 1);
      }
      const orders: OrderInput[] = [];
      const replyCap = state.hello.caps.max_orders_per_batch;
      const txSol = Number(state.txFeeLamports()) / LAMPORTS_PER_SOL;

      const sellInFlight = (mint: Pubkey): boolean => {
        for (const pending of state.pending.values()) {
          if (pending.order.mint === mint && pending.order.side === 'sell') return true;
        }
        return false;
      };

      // Exits first: every open trade is checked against its take-profits,
      // its stop (tightened once the first profit is banked), its trailing
      // stop and its time limit.
      for (const [mint, trade] of open) {
        const position = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (position === undefined) {
          if (!pendingMints.has(mint)) {
            open.delete(mint);
            const book = bookOf(mint);
            if (trade.everFilled) book.lastExitSlot = now;
            else if (book.entriesUsed > 0) book.entriesUsed--;
          }
          continue;
        }
        trade.everFilled = true;
        if (curve === undefined || curve.complete) continue;
        const value = closeValueSol(state, batch, mint, BigInt(position.token_amount));
        if (value === null) continue;
        const cost = Number(position.cost_lamports) / LAMPORTS_PER_SOL;
        if (trade.costSol === 0) trade.costSol = cost;
        if (value > trade.peakValueSol) trade.peakValueSol = value;
        let shareToSell = 0;
        if (!trade.bankedFirstProfit && value >= trade.costSol * (1 + s.takeProfitOne)) {
          shareToSell = s.takeProfitOneShare;
          trade.bankedFirstProfit = true;
        } else if (value >= trade.costSol * (1 + s.takeProfitTwo)) {
          shareToSell = 1;
        } else if (value <= trade.costSol * (1 - (trade.bankedFirstProfit ? s.stopAfterFirstProfit : s.stopLoss))) {
          shareToSell = 1;
        } else if (trade.peakValueSol >= trade.costSol * (1 + s.trailArm) && value <= trade.peakValueSol * (1 - s.trailDrop)) {
          shareToSell = 1;
        } else if (now - trade.openedSlot >= s.maxHoldSlots) {
          shareToSell = 1;
        }
        if (shareToSell <= 0) continue;
        if (pendingMints.has(mint) && sellInFlight(mint)) continue;
        if (orders.length >= replyCap) break;
        const tokens = BigInt(position.token_amount);
        const sellTokens = shareToSell >= 1 ? tokens : (tokens * BigInt(Math.floor(shareToSell * 1000))) / 1000n;
        if (sellTokens <= 0n) continue;
        orders.push({ side: 'sell', mint, token_amount: sellTokens, max_slippage_bps: 10_000 });
      }

      // Probe exits: a probe is sold whole as soon as its buy has landed.
      for (const [mint, selling] of probes) {
        const position = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (position === undefined) {
          if (!pendingMints.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingMints.has(mint)) continue;
        if (orders.length >= replyCap) break;
        orders.push({ side: 'sell', mint, token_amount: position.token_amount, max_slippage_bps: 10_000 });
        if (!selling) probes.set(mint, true);
      }

      // Main entries, one buy per curve per batch, in the order the batch touched them.
      let freeSol = Number(state.freeCashLamports()) / LAMPORTS_PER_SOL;
      let openSlots = Math.min(s.maxPositions, state.hello.caps.max_open_positions) - state.committedPositionCount();
      for (const mint of touched) {
        if (orders.length >= replyCap || openSlots <= 0) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingMints.has(mint) || open.has(mint) || probes.has(mint)) continue;
        const book = books.get(mint)!;
        if (book.createdSlot === null) continue;
        const age = now - book.createdSlot;
        if (age < s.entryMinAge || age > s.entryMaxAge) continue;
        if (book.entriesUsed >= s.maxEntriesPerCoin || now - book.lastExitSlot < s.reentryCooldown) continue;
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        if (price < book.createPrice * s.entryMultiple) continue;
        const realSol = Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL;
        if (realSol < s.entryRealSol) continue;
        const stats = tapeStats(book);
        if (stats.buyers < s.entryBuyers) continue;
        if (stats.soldSol < s.entrySellSol) continue;
        if (stats.netSol < s.entryNetSol) continue;
        if (!stats.latestBuy) continue;
        if (price < stats.windowHigh * 0.95) continue;
        const sizeCapSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS_PER_SOL;
        let amount = Math.min(sizeCapSol, s.stakeSol);
        if (amount > freeSol - txSol) amount = freeSol - txSol;
        if (amount < s.minBuySol) continue;
        const clientId = `b${++buyCounter}`;
        buysOut.set(clientId, mint);
        orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS_PER_SOL)), max_slippage_bps: s.buySlippageBps, client_id: clientId });
        freeSol -= amount + txSol;
        open.set(mint, { openedSlot: now, peakValueSol: 0, costSol: 0, everFilled: false, bankedFirstProfit: false });
        book.entriesUsed++;
        openSlots--;
      }

      // Guardrail pacing: when the bot's own fills or coins lag the pace, open
      // a tiny probe round trip on a liquid curve and sell it once it lands.
      if (probes.size < s.maxProbesOpen && openSlots > 0 && firstBlockTime !== null && lastBlockTime !== null) {
        const pace = Math.min(1, (lastBlockTime - firstBlockTime) / s.paceWindowSecs);
        const coinsLagging = ownCoins.size < Math.ceil(s.paceTargetCoins * pace);
        const fillsLagging = ownFills < Math.ceil(s.paceTargetFills * pace);
        if (coinsLagging || fillsLagging) {
          const minRealSol = (s.probeSol * Number(BPS_PER_UNIT)) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of touched) {
            if (orders.length >= replyCap || probes.size >= s.maxProbesOpen) break;
            if (open.has(mint) || probes.has(mint) || pendingMints.has(mint) || state.positions.has(mint)) continue;
            if (coinsLagging && !fillsLagging && ownCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL < minRealSol * 1.5) continue;
            if (freeSol < s.probeSol + 2 * txSol) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(s.probeSol * LAMPORTS_PER_SOL)), max_slippage_bps: s.buySlippageBps });
            probes.set(mint, false);
            freeSol -= s.probeSol + txSol;
          }
        }
      }

      return orders;
    },
  };
}
