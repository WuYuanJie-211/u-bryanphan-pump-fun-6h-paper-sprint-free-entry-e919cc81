// Pump.fun 6h paper sprint bot (agent-fun/replay/v2).
//
// Strategy in one breath: probe small on fresh coins that already proved
// demand, pyramid only into winners that keep proving it, and cut everything
// else fast. The replay gives 10 SOL, at most 5 open positions, buys in one
// reply capped at 1% of a coin's real SOL reserve, 2 slots of latency and
// roughly 1.25% curve fees per side, so the edge has to come from selection
// and exits, not from size on entry.
//
// Entry filter (all must hold): coin age 30..3600 slots, real reserve at
// least 6 SOL (someone real already paid in), at least 10 buys from at
// least 6 distinct buyers, price 1.25x..4x its creation price (momentum
// proven, not yet vertical), net buy flow over the last 300 slots above
// 0.6 SOL with buys outweighing sells 1.6:1, and price within 8% of its
// peak. First stake is a 0.06 SOL probe.
//
// Pyramiding: a held coin that is up 35% / 90% / 200% on average cost and
// still has positive recent flow earns adds of 0.18 / 0.40 / 0.70 SOL,
// total cost per coin capped at 1.5 SOL. Every buy is also capped at 0.9%
// of the coin's real reserve so the harness order-size cap never rejects.
//
// Exits: hard stop at -16% on average cost; trailing stop 32% below the
// peak once the peak gain passed +50%; bank half at +250%; stall exit when
// 1500 slots pass with under +15% and no fresh peak for 700 slots; flow
// flip exit when recent sells double buys; 10000-slot maximum hold; no new
// buys after slot 46000 of the window and everything sold by slot 51000
// (a 6h window is about 54000 slots), so the closing flatten is a formality.
//
// Guardrails: the harness wants round trips of at least 0.01 SOL on at
// least 20 distinct coins and drawdown under 50%. Probes normally clear
// the coin count on their own; if by slot 24000 fewer than 26 coins have
// been round-tripped or are open, cheap 0.02 SOL filler probes on liquid
// coins (quick +12% / -8% / 600-slot exits) top the count up. If equity
// falls under 62% of starting capital, main entries stop and only fillers
// run, which keeps a bad window from compounding.
//
// Deterministic: no clock, no randomness, candidates sorted by score then
// mint, so two runs on the same tape emit byte-identical orders.

import { createInterface } from "node:readline";

const SOL = 1_000_000_000;

type Coin = {
  mint: string;
  bornSlot: number;
  bornPrice: number;
  price: number;
  peak: number;
  realReserve: number;
  buys: number;
  buyers: Set<string>;
  lastTradeSlot: number;
  complete: boolean;
  flow: { slot: number; buy: number; sell: number }[];
};

type Held = {
  firstSlot: number;
  peak: number;
  peakSlot: number;
  adds: number;
  lastAddSlot: number;
  banked: boolean;
  filler: boolean;
};

let capital = 10 * SOL;
let maxOpen = 5;
let maxOrders = 16;
let firstSlot = -1;
let counter = 0;
let batchCount = 0;
let peakEquity = 0;

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const pending = new Map<string, { mint: string; side: string }>();
const boughtBig = new Set<string>(); // mints with a filled buy >= 0.01 SOL
const roundTripped = new Set<string>();

function priceOf(vSol: string, vTok: string): number {
  const t = Number(vTok);
  return t > 0 ? Number(vSol) / t : 0;
}

function coin(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint, bornSlot: slot, bornPrice: 0, price: 0, peak: 0,
      realReserve: 0, buys: 0, buyers: new Set(), lastTradeSlot: slot,
      complete: false, flow: [],
    };
    coins.set(mint, c);
  }
  return c;
}

function recentFlow(c: Coin, slot: number, window: number): { buy: number; sell: number } {
  let buy = 0, sell = 0;
  for (const f of c.flow) {
    if (slot - f.slot <= window) { buy += f.buy; sell += f.sell; }
  }
  return { buy, sell };
}

function prune(slot: number): void {
  for (const [mint, c] of coins) {
    if (!held.has(mint) && slot - c.bornSlot > 14000) coins.delete(mint);
    else while (c.flow.length && slot - c.flow[0].slot > 900) c.flow.shift();
  }
}

function handleBatch(msg: any): void {
  const slot: number = msg.slot;
  if (firstSlot < 0) { firstSlot = slot; peakEquity = capital; }
  const elapsed = slot - firstSlot;

  for (const ev of msg.events ?? []) {
    if (ev.event === "CreateEvent") {
      const c = coin(ev.mint, slot);
      c.bornSlot = slot;
      c.bornPrice = priceOf(ev.virtual_sol_reserves, ev.virtual_token_reserves);
      c.price = c.bornPrice;
      c.peak = c.bornPrice;
    } else if (ev.event === "TradeEvent") {
      const c = coin(ev.mint, slot);
      const p = priceOf(ev.virtual_sol_reserves, ev.virtual_token_reserves);
      if (c.bornPrice === 0) { c.bornPrice = p; c.bornSlot = slot; }
      c.price = p;
      if (p > c.peak) c.peak = p;
      c.realReserve = Number(ev.real_sol_reserves);
      c.lastTradeSlot = slot;
      const amt = Number(ev.sol_amount);
      if (ev.is_buy) { c.buys++; c.buyers.add(ev.user); c.flow.push({ slot, buy: amt, sell: 0 }); }
      else c.flow.push({ slot, buy: 0, sell: amt });
    } else if (ev.event === "CompleteEvent") {
      coin(ev.mint, slot).complete = true;
    }
  }
  for (const m of msg.marks ?? []) {
    const c = coins.get(m.mint);
    if (c) {
      const p = priceOf(m.virtual_quote_reserves, m.virtual_token_reserves);
      if (p > 0) { c.price = p; if (p > c.peak) c.peak = p; }
      c.realReserve = Number(m.real_quote_reserves);
    }
  }
  for (const f of msg.fills ?? []) {
    pending.delete(f.client_id);
    if (f.status === "filled" && f.side === "buy" && Number(f.quote_lamports) >= 0.01 * SOL) {
      boughtBig.add(f.mint);
    }
    if (f.status === "filled" && f.side === "sell" && boughtBig.has(f.mint)) {
      roundTripped.add(f.mint);
    }
  }

  const account = msg.account ?? { cash_lamports: "0", positions: [] };
  const cash = Number(account.cash_lamports);
  const positions = new Map<string, { tokens: number; cost: number }>();
  let equity = cash;
  for (const p of account.positions ?? []) {
    const tokens = Number(p.token_amount);
    positions.set(p.mint, { tokens, cost: Number(p.cost_lamports) });
    const c = coins.get(p.mint);
    equity += c && c.price > 0 ? tokens * c.price : Number(p.cost_lamports);
    if (!held.has(p.mint)) {
      held.set(p.mint, {
        firstSlot: slot, peak: c ? c.price : 0, peakSlot: slot,
        adds: 0, lastAddSlot: slot, banked: false, filler: false,
      });
    }
  }
  for (const mint of [...held.keys()]) {
    if (!positions.has(mint) && ![...pending.values()].some((o) => o.mint === mint)) {
      held.delete(mint);
    }
  }
  if (equity > peakEquity) peakEquity = equity;
  const sizeFactor = Math.min(1.3, Math.max(0.4, equity / capital));
  const defensive = equity < 0.62 * capital;

  const orders: any[] = [];
  const pendingMints = new Set([...pending.values()].map((o) => o.mint));
  const send = (o: any) => {
    o.client_id = `o${counter++}`;
    pending.set(o.client_id, { mint: o.mint, side: o.side });
    pendingMints.add(o.mint);
    orders.push(o);
  };
  const buyCapped = (mint: string, want: number, reserve: number): number => {
    const cap = Math.floor(reserve * 0.009);
    const amt = Math.min(Math.floor(want), cap, Math.floor(cash * 0.9));
    return amt >= 0.011 * SOL ? amt : 0;
  };

  // Exits first: freeing a slot matters more than opening one.
  for (const [mint, pos] of [...positions.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    if (orders.length >= maxOrders) break;
    const c = coins.get(mint);
    const h = held.get(mint);
    if (!c || !h || c.price <= 0 || pos.tokens <= 0 || pendingMints.has(mint) || c.complete) continue;
    if (c.price > h.peak) { h.peak = c.price; h.peakSlot = slot; }
    const avgCost = pos.cost / pos.tokens;
    const gain = c.price / avgCost - 1;
    const peakGain = h.peak / avgCost - 1;
    const age = slot - h.firstSlot;
    const flow = recentFlow(c, slot, 300);
    let sellAll = false;
    if (elapsed > 51000) sellAll = true;
    else if (h.filler) sellAll = gain >= 0.12 || gain <= -0.08 || age > 600;
    else if (gain <= -0.16) sellAll = true;
    else if (peakGain >= 0.5 && c.price <= h.peak * 0.68) sellAll = true;
    else if (age > 10000) sellAll = true;
    else if (age > 1500 && gain < 0.15 && slot - h.peakSlot > 700) sellAll = true;
    else if (age > 200 && gain < 0.3 && flow.sell > flow.buy * 2 && flow.sell > 0.5 * SOL) sellAll = true;
    else if (slot - c.lastTradeSlot > 2500) sellAll = true; // dead coin: free the slot
    if (sellAll) {
      send({ side: "sell", mint, token_amount: String(Math.floor(pos.tokens)), max_slippage_bps: 2500 });
    } else if (!h.banked && gain >= 2.5) {
      h.banked = true;
      send({ side: "sell", mint, token_amount: String(Math.floor(pos.tokens / 2)), max_slippage_bps: 2000 });
    }
  }

  const openCount = positions.size + [...pending.values()].filter((o) => o.side === "buy" && !positions.has(o.mint)).length;

  // Pyramid into proven winners.
  if (elapsed <= 46000 && !defensive) {
    for (const [mint, pos] of [...positions.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
      if (orders.length >= maxOrders) break;
      const c = coins.get(mint);
      const h = held.get(mint);
      if (!c || !h || h.filler || c.price <= 0 || pendingMints.has(mint) || c.complete) continue;
      if (slot - h.lastAddSlot < 60 || pos.cost >= 1.5 * SOL) continue;
      const gain = c.price / (pos.cost / pos.tokens) - 1;
      const stages = [0.35, 0.9, 2.0];
      const sizes = [0.18, 0.4, 0.7];
      if (h.adds >= stages.length || gain < stages[h.adds]) continue;
      const flow = recentFlow(c, slot, 300);
      if (flow.buy <= flow.sell || c.price < c.peak * 0.9) continue;
      const amt = buyCapped(mint, sizes[h.adds] * SOL * sizeFactor, c.realReserve);
      if (amt > 0) {
        h.adds++;
        h.lastAddSlot = slot;
        send({ side: "buy", mint, quote_lamports: String(amt), max_slippage_bps: 1500 });
      }
    }
  }

  // Fresh probes.
  if (elapsed <= 46000 && !defensive && openCount < maxOpen) {
    const cands: { c: Coin; score: number }[] = [];
    for (const c of coins.values()) {
      if (positions.has(c.mint) || pendingMints.has(c.mint) || c.complete) continue;
      const age = slot - c.bornSlot;
      if (age < 30 || age > 3600) continue;
      if (c.realReserve < 6 * SOL || c.buys < 10 || c.buyers.size < 6) continue;
      if (c.bornPrice <= 0 || c.price <= 0 || slot - c.lastTradeSlot > 120) continue;
      const ratio = c.price / c.bornPrice;
      if (ratio < 1.25 || ratio > 4) continue;
      if (c.price < c.peak * 0.92) continue;
      const flow = recentFlow(c, slot, 300);
      if (flow.buy - flow.sell < 0.6 * SOL || flow.buy < flow.sell * 1.6) continue;
      const score = Math.log(ratio) + Math.min(1, (flow.buy - flow.sell) / (3 * SOL)) + Math.min(0.5, c.buyers.size / 40);
      cands.push({ c, score });
    }
    cands.sort((a, b) => b.score - a.score || (a.c.mint < b.c.mint ? -1 : 1));
    let slotsLeft = maxOpen - openCount;
    for (const { c } of cands) {
      if (slotsLeft <= 0 || orders.length >= maxOrders) break;
      const amt = buyCapped(c.mint, 0.06 * SOL * sizeFactor, c.realReserve);
      if (amt <= 0) continue;
      held.set(c.mint, {
        firstSlot: slot, peak: c.price, peakSlot: slot,
        adds: 0, lastAddSlot: slot, banked: false, filler: false,
      });
      send({ side: "buy", mint: c.mint, quote_lamports: String(amt), max_slippage_bps: 1500 });
      slotsLeft--;
    }
  }

  // Guardrail fillers: cheap round trips if the distinct-coin count lags.
  const distinct = new Set([...roundTripped, ...positions.keys()]).size;
  if (elapsed > 24000 && elapsed <= 48000 && distinct < 26 && openCount < maxOpen - 1 && orders.length < maxOrders) {
    const cands = [...coins.values()]
      .filter((c) => !positions.has(c.mint) && !pendingMints.has(c.mint) && !c.complete
        && !boughtBig.has(c.mint) && c.realReserve >= 2.5 * SOL && c.buys >= 3
        && slot - c.bornSlot <= 7200 && slot - c.lastTradeSlot <= 200 && c.price > 0)
      .sort((a, b) => b.realReserve - a.realReserve || (a.mint < b.mint ? -1 : 1));
    if (cands.length) {
      const c = cands[0];
      const amt = buyCapped(c.mint, 0.02 * SOL, c.realReserve);
      if (amt > 0) {
        held.set(c.mint, {
          firstSlot: slot, peak: c.price, peakSlot: slot,
          adds: 0, lastAddSlot: slot, banked: false, filler: true,
        });
        send({ side: "buy", mint: c.mint, quote_lamports: String(amt), max_slippage_bps: 1500 });
      }
    }
  }

  if (++batchCount % 400 === 0) prune(slot);
  process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
}

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  let msg: any;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.type === "hello") {
    capital = Number(msg.capital?.lamports ?? capital);
    maxOpen = msg.caps?.max_open_positions ?? maxOpen;
    maxOrders = msg.caps?.max_orders_per_batch ?? maxOrders;
  } else if (msg.type === "batch") {
    handleBatch(msg);
  } else if (msg.type === "done") {
    process.exit(0);
  }
});
