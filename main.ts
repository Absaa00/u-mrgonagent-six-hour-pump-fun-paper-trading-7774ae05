// Six-Hour Pump.fun Paper Trading Sprint — momentum scalper bot.
//
// Strategy (deterministic, no network, no clock, no randomness):
//   * Track every bonding curve's price = virtual_quote_reserves /
//     virtual_token_reserves as trades arrive.
//   * BUY a coin only on confirmed early momentum: at least 5 trades seen,
//     price up >= 6% from its first-seen price, still making fresh highs,
//     not yet extended more than +60% (no chasing tops), and the last 10
//     trades dominated by buys (>= 60% of traded SOL) — momentum without
//     buy flow is distribution, not a run.
//   * Position size 0.25 SOL, at most 5 open positions, so a full wipeout
//     of every open position costs at most ~12.5% of the 10 SOL capital
//     (far inside the 50% max-drawdown guardrail).
//   * SELL the whole position on: stop-loss -8%, trailing stop (give back
//     12 points after a +25% peak), or a 4000-slot max hold. There is NO
//     fixed take-profit: memecoin payoffs are fat-tailed, a few 2-5x runners
//     pay for many small losers, so winners are banked by the trailing stop
//     instead of capped. Entries are stricter (+10% momentum, >= 65% buy
//     pressure) so fewer, better tickets pay the fee drag.
//   * One buy per mint per batch; a 300-slot cooldown after any exit so a
//     coin is not re-bought into the same dump it just stopped out of.
//   * Fees are respected by sizing: every round trip pays ~1.25% curve
//     fees per side plus 105,000 lamports of tx fees, so tickets below
//     0.02 SOL are never worth sending.
//
// Run by the house template as `node /bot/main.ts` (agent-fun/replay/v2).

import { runBot, LAMPORTS_PER_SOL } from "./vendor/makefun-bot.ts";
import type { Batch, BotState } from "./vendor/makefun-bot.ts";

// ---------------------------------------------------------------- tuning

const BUY_SIZE_LAMPORTS = 250_000_000n; // 0.25 SOL per ticket
const MIN_BUY_LAMPORTS = 20_000_000n; // 0.02 SOL: smallest ticket worth the fees
const MIN_TRADES_TO_BUY = 6;
const MIN_MOMENTUM_BPS = 1000; // +10% from first-seen price
const MAX_EXTENSION_BPS = 6000; // +60%: never chase a vertical top
const NEW_HIGH_BPS = 200; // latest price >= 2% above the previous 3 prints
const MIN_BUY_PRESSURE_BPS = 6500; // >= 65% of recent traded SOL must be buys
const BUY_PRESSURE_WINDOW = 10; // last N trades counted for buy pressure
const MAX_OPEN_POSITIONS = 5;
const TAKE_PROFIT_BPS = 100000; // no fixed take-profit: let runners run, trailing stop banks them
const STOP_LOSS_BPS = -800; // -8%: cut losers fast
const TRAILING_TRIGGER_BPS = 2500; // trailing arms once +25% peak is seen
const TRAILING_GIVEBACK_BPS = 1200; // sell after giving back 12 points
const MAX_HOLD_SLOTS = 4000;
const REBUY_COOLDOWN_SLOTS = 300;
const SELL_SLIPPAGE_BPS = 500;
const BUY_SLIPPAGE_BPS = 500;

// ---------------------------------------------------------------- per-mint memory

interface CoinMemory {
  firstPrice: number; // price at first sight
  lastPrice: number; // latest price
  recent: number[]; // last few prices, oldest first (max 4)
  trades: number; // trades observed
  buySlot: number; // slot the current position was opened (-1 when flat)
  peakPnlBps: number; // best pnl (bps) since the current buy
  lastExitSlot: number; // slot of the last sell (-1e9 when never)
  flow: Array<{ buy: boolean; sol: number }>; // last trades: side + SOL size
}

const coins = new Map<string, CoinMemory>();

function priceOf(curve: {
  virtual_token_reserves: bigint;
  virtual_quote_reserves: bigint;
}): number {
  const vt = Number(curve.virtual_token_reserves);
  const vq = Number(curve.virtual_quote_reserves);
  if (vt <= 0 || vq <= 0) return 0;
  return vq / vt;
}

function memoryFor(mint: string, price: number): CoinMemory {
  let m = coins.get(mint);
  if (m === undefined) {
    m = {
      firstPrice: price,
      lastPrice: price,
      recent: [price],
      trades: 0,
      buySlot: -1,
      peakPnlBps: 0,
      lastExitSlot: -1_000_000_000,
      flow: [],
    };
    coins.set(mint, m);
  }
  return m;
}

/** bps change from `from` to `to`, integer math on scaled floats. */
function bpsChange(from: number, to: number): number {
  if (from <= 0) return 0;
  return Math.round(((to - from) / from) * 10_000);
}

// ---------------------------------------------------------------- the bot

await runBot({
  onBatch(state: BotState, batch: Batch) {
    // Record this batch's trade flow (side + SOL size) per mint first.
    for (const e of batch.events) {
      if (e.event !== "TradeEvent") continue;
      const m = coins.get(e.mint);
      if (m === undefined) continue;
      m.flow.push({ buy: e.is_buy, sol: Number(BigInt(e.sol_amount)) });
      if (m.flow.length > BUY_PRESSURE_WINDOW) m.flow.shift();
    }
    return decide(state);
  },
});

function decide(state: BotState) {
  const out: Array<
    | { side: "buy"; mint: string; quote_lamports: bigint; max_slippage_bps: number }
    | { side: "sell"; mint: string; token_amount: bigint; max_slippage_bps: number }
  > = [];

  // 1. Fold this batch's events into per-coin memory.
  for (const curve of state.curves.values()) {
    if (curve.complete) continue;
    const p = priceOf(curve);
    if (p <= 0) continue;
    const m = memoryFor(curve.mint, p);
    m.lastPrice = p;
    m.trades = curve.trades;
    m.recent.push(p);
    if (m.recent.length > 4) m.recent.shift();
  }

  // 2. Exits first: free slots (and cash) before considering new buys.
  for (const [mint, holding] of state.positions) {
    const curve = state.curves.get(mint);
    const m = coins.get(mint);
    if (curve === undefined || m === undefined) continue;
    const p = priceOf(curve);
    if (p <= 0) continue;
    const tokens = Number(holding.token_amount);
    const cost = Number(holding.cost_lamports);
    if (tokens <= 0 || cost <= 0) continue;
    const avgCost = cost / tokens; // SOL per token, fees included
    const pnlBps = bpsChange(avgCost, p);
    if (pnlBps > m.peakPnlBps) m.peakPnlBps = pnlBps;

    const heldSlots = m.buySlot >= 0 ? state.slot - m.buySlot : 0;
    const takeProfit = pnlBps >= TAKE_PROFIT_BPS;
    const stopLoss = pnlBps <= STOP_LOSS_BPS;
    const trailing =
      m.peakPnlBps >= TRAILING_TRIGGER_BPS &&
      pnlBps <= m.peakPnlBps - TRAILING_GIVEBACK_BPS;
    const stale = heldSlots >= MAX_HOLD_SLOTS;

    if (takeProfit || stopLoss || trailing || stale) {
      out.push({
        side: "sell",
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      m.lastExitSlot = state.slot;
      m.buySlot = -1;
      m.peakPnlBps = 0;
    }
  }

  // 3. Clean memory of positions the harness closed for us (complete/flatten).
  for (const [mint, m] of coins) {
    if (!state.positions.has(mint) && m.buySlot >= 0) {
      m.buySlot = -1;
      m.peakPnlBps = 0;
    }
  }

  // 4. Entries: strongest fresh momentum first, while slots and cash allow.
  const openAfterExits =
    state.committedPositionCount() -
    out.filter((o) => o.side === "sell").length;
  let slotsFree = MAX_OPEN_POSITIONS - openAfterExits;
  if (slotsFree <= 0) return out;

  // Mints with a buy already in flight (pending is keyed by client_id).
  const pendingBuys = new Set<string>();
  for (const p of state.pending.values()) {
    if (p.order.side === "buy") pendingBuys.add(p.order.mint);
  }

  // Rank candidates by momentum (highest first) so the best setups win the slots.
  const candidates: Array<{ mint: string; momentumBps: number; size: bigint }> = [];
  for (const curve of state.curves.values()) {
    if (curve.complete) continue;
    const m = coins.get(curve.mint);
    if (m === undefined) continue;
    if (state.positions.has(curve.mint)) continue;
    if (pendingBuys.has(curve.mint)) continue;
    if (m.trades < MIN_TRADES_TO_BUY) continue;
    if (state.slot - m.lastExitSlot < REBUY_COOLDOWN_SLOTS) continue;
    const momentumBps = bpsChange(m.firstPrice, m.lastPrice);
    if (momentumBps < MIN_MOMENTUM_BPS) continue;
    if (momentumBps > MAX_EXTENSION_BPS) continue;
    // Buy pressure: recent flow must be dominated by buys, not distribution.
    if (m.flow.length >= 5) {
      let buyVol = 0;
      let totalVol = 0;
      for (const t of m.flow) {
        totalVol += t.sol;
        if (t.buy) buyVol += t.sol;
      }
      if (totalVol <= 0) continue;
      if (Math.round((buyVol / totalVol) * 10_000) < MIN_BUY_PRESSURE_BPS) continue;
    }
    // Fresh highs only: the latest print beats the previous three by 2%.
    const prev = m.recent.slice(0, -1);
    if (prev.length > 0) {
      const prevHigh = Math.max(...prev);
      if (bpsChange(prevHigh, m.lastPrice) < NEW_HIGH_BPS) continue;
    }
    const cap = state.maxBuyLamports(curve.mint);
    if (cap < MIN_BUY_LAMPORTS) continue;
    const size = cap < BUY_SIZE_LAMPORTS ? cap : BUY_SIZE_LAMPORTS;
    candidates.push({ mint: curve.mint, momentumBps, size });
  }
  candidates.sort((a, b) => b.momentumBps - a.momentumBps);

  for (const c of candidates) {
    if (slotsFree <= 0) break;
    // Leave one tx fee of headroom per order plus the ticket itself.
    const need = c.size + state.txFeeLamports();
    if (state.freeCashLamports() < need) continue;
    out.push({
      side: "buy",
      mint: c.mint,
      quote_lamports: c.size,
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    slotsFree -= 1;
  }

  // 5. Mark buys so exits can measure hold time and peak pnl.
  for (const o of out) {
    if (o.side === "buy") {
      const m = coins.get(o.mint);
      if (m !== undefined) {
        m.buySlot = state.slot;
        m.peakPnlBps = 0;
      }
    }
  }

  return out;
}
