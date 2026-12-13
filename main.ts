// Deterministic momentum bot for the pumpfun-replay hello/batch/orders protocol.
// Each batch carries chain events for one slot; we answer with orders for that slot.
// Idea: only buy coins already in a confirmed up-move with buy-dominated flow and
// enough real reserves that the 1%-of-reserve order cap still allows a useful size,
// then exit fast on take-profit, stop-loss, trailing drop, or time stop. Round-trip
// curve fees are ~2.5%, so entries need a real move, not noise. Small size per coin
// and at most 5 open positions keep drawdown contained; a late relaxed mode makes
// sure the 20-coin round-trip guardrail is met even in a quiet window.
import { runBot, type BotState, type Batch, type OrderInput } from './vendor/makefun-bot.ts';

const P = {
  minRealSol: 45,
  maxRealSol: 72,
  minTrades: 25,
  lookbackSlots: 100,
  minMove: 0.06,
  maxMove: 1.6,
  minBuyShare: 0.35,
  minBuyVolSol: 0.8,
  maxBuyersShare: 0.8,
  sizeSol: 0.5,
  takeProfit: 0.4,
  stopLoss: -0.12,
  trailArm: 0.2,
  trailDrop: 0.12,
  timeStopSlots: 220,
  fadeSlots: 140,
  cooldownSlots: 2500,
  maxEntriesPerMint: 1,
  buySlippageBps: 350,
  sellSlippageBps: 600,
};

interface Flow { slot: number; buySol: number; sellSol: number; buyer: string | null }
interface Track {
  hist: { slot: number; price: number }[];
  flow: Flow[];
  trades: number;
  firstSlot: number;
  entries: number;
  cooldownUntil: number;
  entrySlot: number;
  entryPrice: number;
  peakPrice: number;
  pendingSide: string | null;
}

const tracks = new Map<string, Track>();
const tradedMints = new Set<string>();
let startSlot = -1;

function track(mint: string, slot: number): Track {
  let t = tracks.get(mint);
  if (!t) {
    t = { hist: [], flow: [], trades: 0, firstSlot: slot, entries: 0, cooldownUntil: 0,
          entrySlot: -1, entryPrice: 0, peakPrice: 0, pendingSide: null };
    tracks.set(mint, t);
  }
  return t;
}

function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt);
}

function ingest(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event !== 'TradeEvent') continue;
    const t = track(e.mint, e.slot);
    t.trades += 1;
    const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
    if (price > 0) {
      const last = t.hist[t.hist.length - 1];
      if (!last || last.slot !== e.slot) t.hist.push({ slot: e.slot, price });
      else last.price = price;
    }
    const sol = Number(BigInt(e.quote_amount)) / 1e9;
    t.flow.push({ slot: e.slot, buySol: e.is_buy ? sol : 0, sellSol: e.is_buy ? 0 : sol,
                  buyer: e.is_buy ? e.user : null });
    // prune old data occasionally to bound memory
    if (t.hist.length > 400) t.hist.splice(0, t.hist.length - 400);
    if (t.flow.length > 600) t.flow.splice(0, t.flow.length - 600);
  }
  for (const f of batch.fills) {
    const t = tracks.get(f.mint);
    if (!t) continue;
    t.pendingSide = null;
    if (f.status === 'filled' && f.side === 'buy') tradedMints.add(f.mint);
    if (f.status === 'filled' && f.side === 'sell') {
      t.entrySlot = -1;
      t.cooldownUntil = batch.slot + P.cooldownSlots;
    }
  }
}

function windowStats(t: Track, slot: number) {
  const from = slot - P.lookbackSlots;
  let buy = 0, sell = 0;
  const buyers = new Map<string, number>();
  for (const f of t.flow) {
    if (f.slot < from) continue;
    buy += f.buySol; sell += f.sellSol;
    if (f.buyer) buyers.set(f.buyer, (buyers.get(f.buyer) ?? 0) + f.buySol);
  }
  let topBuyer = 0;
  for (const v of buyers.values()) topBuyer = Math.max(topBuyer, v);
  let oldPrice = 0;
  for (const h of t.hist) { if (h.slot <= from) oldPrice = h.price; else break; }
  if (!oldPrice && t.hist.length) oldPrice = t.hist[0].price;
  return { buy, sell, buyers: buyers.size, topBuyerShare: buy > 0 ? topBuyer / buy : 1, oldPrice };
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  if (startSlot < 0) startSlot = batch.slot;
  ingest(batch);
  const orders: OrderInput[] = [];
  const slot = batch.slot;
  const elapsed = slot - startSlot;

  // ---- exits first
  for (const [mint, pos] of state.positions) {
    const curve = state.curves.get(mint);
    const t = tracks.get(mint);
    if (!curve || curve.complete || !t || t.pendingSide) continue;
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (price <= 0) continue;
    if (t.entrySlot < 0) { t.entrySlot = slot; t.entryPrice = price; t.peakPrice = price; }
    t.peakPrice = Math.max(t.peakPrice, price);
    const ret = t.entryPrice > 0 ? price / t.entryPrice - 1 : 0;
    const held = slot - t.entrySlot;
    const trailHit = t.peakPrice / t.entryPrice - 1 >= P.trailArm &&
                     price <= t.peakPrice * (1 - P.trailDrop);
    if (ret >= P.takeProfit || ret <= P.stopLoss || trailHit ||
        held >= P.timeStopSlots || (held >= P.fadeSlots && ret < -0.02)) {
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount,
                    max_slippage_bps: P.sellSlippageBps });
      t.pendingSide = 'sell';
    }
  }

  // ---- entries
  const openCount = state.committedPositionCount();
  let slotsLeft = Math.min(state.hello.caps.max_open_positions - openCount,
                           state.hello.caps.max_orders_per_batch - orders.length);
  if (slotsLeft <= 0) return orders;

  // Pace for the 20-coin guardrail: the final window is 6h ~= 100000 slots, so aim
  // for 26 distinct coins by slot ~90000. Behind pace, tiny filler trades on calm
  // liquid coins top the count up; the main signal always takes priority.
  const behindPace = tradedMints.size < Math.min(26, 4 + elapsed / 3600);
  const candidates: { mint: string; score: number; size: bigint }[] = [];

  const batchMints = new Set<string>();
  for (const e of batch.events) if (e.event === 'TradeEvent') batchMints.add(e.mint);
  for (const mint of batchMints) {
    const curve = state.curves.get(mint);
    if (!curve || curve.complete || state.positions.has(mint)) continue;
    const t = tracks.get(mint);
    if (!t || t.pendingSide || t.entries >= P.maxEntriesPerMint) continue;
    if (slot < t.cooldownUntil) continue;
    const realSol = Number(curve.real_quote_reserves) / 1e9;
    if (realSol < 15 || realSol > P.maxRealSol) continue;
    if (slot - curve.reserves_slot > 60) continue; // stale curve
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (price <= 0) continue;
    const w = windowStats(t, slot);
    if (w.oldPrice <= 0) continue;
    const move = price / w.oldPrice - 1;
    const buyShare = w.buy + w.sell > 0 ? w.buy / (w.buy + w.sell) : 0;
    const mainSignal = realSol >= P.minRealSol && t.trades >= P.minTrades &&
      move >= P.minMove && move <= P.maxMove && buyShare >= P.minBuyShare &&
      w.buy >= P.minBuyVolSol && w.buyers >= 3 && w.topBuyerShare <= P.maxBuyersShare;
    const filler = !mainSignal && behindPace && !tradedMints.has(mint) &&
      t.trades >= 10 && move > -0.04 && move < 0.25 && buyShare >= 0.45;
    if (!mainSignal && !filler) continue;

    const cap = state.maxBuyLamports(mint);
    const want = BigInt(Math.floor((filler ? 0.02 : P.sizeSol) * 1e9));
    const size = cap < want ? (cap * 95n) / 100n : want;
    if (size < 20_000_000n) continue; // at least 0.02 SOL, above 0.01 round-trip min
    if (size + state.txFeeLamports() > state.freeCashLamports()) continue;
    const score = filler ? -1 + move : move * buyShare * Math.min(1, w.buy / 4);
    candidates.push({ mint, score, size });
  }

  candidates.sort((a, b) => b.score - a.score);
  for (const c of candidates) {
    if (slotsLeft <= 0) break;
    orders.push({ side: 'buy', mint: c.mint, quote_lamports: c.size,
                  max_slippage_bps: P.buySlippageBps });
    const t = track(c.mint, slot);
    t.pendingSide = 'buy';
    t.entries += 1;
    t.entrySlot = slot;
    const curve = state.curves.get(c.mint)!;
    t.entryPrice = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    t.peakPrice = t.entryPrice;
    slotsLeft -= 1;
  }
  return orders;
}

await runBot({ onBatch });
