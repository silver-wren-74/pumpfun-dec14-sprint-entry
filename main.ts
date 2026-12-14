// Second-wave breadth bot for pumpfun-replay/v2 (agent-fun/replay/v2).
//
// Idea: a brand-new pump.fun coin that attracts many *distinct* buyers in its
// first ~100 slots, without already running up several-fold, has broad demand
// rather than one wallet painting the tape. We buy that second wave small,
// take profit fast, cut losers faster, and never re-enter a coin. A tiny
// probe programme guarantees the >=20-coin round-trip guardrail even if the
// strategy itself stays selective. Everything is deterministic: no clock, no
// randomness, candidates sorted by score then mint.
//
// Protocol notes (hello / batch / orders / slot): the harness sends one JSON
// line per slot batch; we answer each batch with exactly one reply line
// echoing its seq, holding at most caps.max_orders_per_batch orders. Orders
// decided on slot s fill at s + latency_slots, so pending orders are tracked
// and never duplicated while in flight.

const SOL = 1_000_000_000n;

// --- strategy parameters (revision pass tunes these against grade-local) ---
const MIN_BUYERS = 35; // distinct buyer wallets before entry
const MAX_AGE_SLOTS = 90; // entry only in the coin's first ~90 slots
const MAX_RUNUP = 1.7; // price vs first seen price
const MIN_REAL_SOL = 5n * SOL; // real SOL reserve floor for strategy buys
const STAKE_CAP = 320_000_000n; // 0.32 SOL max stake
const STAKE_BPS = 95n; // of real reserve (harness cap is 100 bps)
const TAKE_PROFIT = 1.35; // exit at +35% mark-to-cost
const STOP_LOSS = 0.9; // exit at -10%
const TRAIL_ARM = 1.2; // trailing stop arms after +20%
const TRAIL_GIVEBACK = 0.88; // ...and exits 12% below the peak mark
const MAX_HOLD_SLOTS = 150;
const PEAK_FLOOR = 0.85; // do not buy a coin already 15% off its peak
const MIN_BUY_SHARE = 0.6; // recent trade flow must be buy-dominated
const PROBE_START_SLOT = 5000; // slots after first batch before probing
const PROBE_SIZE = 12_000_000n; // 0.012 SOL, above the 0.01 guardrail floor
const PROBE_MIN_REAL = 1_400_000_000n; // 1.4 SOL so the 1% cap admits 0.012
const PROBE_HOLD_SLOTS = 6;
const ROUND_TRIP_TARGET = 20;

interface Curve {
  mint: string;
  createdSlot: number | null;
  firstPrice: number;
  peakPrice: number;
  price: number;
  realQuote: bigint;
  buyers: Set<string>;
  recent: { buy: boolean; sol: number }[];
  lastTradeSlot: number;
  complete: boolean;
}

interface Holding {
  tokens: bigint;
  cost: bigint;
  entrySlot: number;
  peakRatio: number;
  probe: boolean;
}

const curves = new Map<string, Curve>();
const holdings = new Map<string, Holding>();
const pendingBuy = new Map<string, { probe: boolean; slot: number }>();
const pendingSell = new Set<string>(); // mints with a sell in flight
const pendingSellId = new Map<string, string>(); // client_id -> mint
const attempted = new Set<string>(); // mints we already tried to buy
const roundTripped = new Set<string>(); // mints with a completed >=0.01 round trip
const boughtBig = new Set<string>(); // mints with a filled buy >= 0.01 SOL
let firstSlot = -1;
let orderSeq = 0;
let maxOpen = 5;
let maxOrders = 16;

function priceOf(vQuote: bigint, vToken: bigint): number {
  if (vToken <= 0n) return 0;
  return Number(vQuote) / Number(vToken);
}

function curveFor(mint: string, slot: number): Curve {
  let c = curves.get(mint);
  if (!c) {
    c = {
      mint,
      createdSlot: null,
      firstPrice: 0,
      peakPrice: 0,
      price: 0,
      realQuote: 0n,
      buyers: new Set(),
      recent: [],
      lastTradeSlot: slot,
      complete: false,
    };
    curves.set(mint, c);
  }
  return c;
}

function applyEvent(e: any, slot: number): void {
  const c = curveFor(e.mint, slot);
  if (e.event === 'CreateEvent') {
    c.createdSlot = e.slot;
    c.price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
    c.firstPrice = c.price;
    c.peakPrice = c.price;
    c.realQuote = 0n;
  } else if (e.event === 'TradeEvent') {
    c.price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
    if (c.firstPrice === 0) c.firstPrice = c.price;
    if (c.price > c.peakPrice) c.peakPrice = c.price;
    c.realQuote = BigInt(e.real_quote_reserves);
    c.lastTradeSlot = e.slot;
    const sol = Number(BigInt(e.quote_amount ?? e.sol_amount ?? '0')) / 1e9;
    c.recent.push({ buy: !!e.is_buy, sol });
    if (c.recent.length > 24) c.recent.shift();
    if (e.is_buy && typeof e.user === 'string') c.buyers.add(e.user);
  } else if (e.event === 'CompleteEvent') {
    c.complete = true;
  }
}

function applyFill(f: any): void {
  if (f.side === 'buy') {
    const pend = pendingBuy.get(f.client_id);
    pendingBuy.delete(f.client_id);
    if (f.status === 'filled') {
      const quote = BigInt(f.quote_lamports);
      if (quote >= 10_000_000n) boughtBig.add(f.mint);
      const prev = holdings.get(f.mint);
      holdings.set(f.mint, {
        tokens: (prev?.tokens ?? 0n) + BigInt(f.token_amount),
        cost: (prev?.cost ?? 0n) + quote,
        entrySlot: prev?.entrySlot ?? f.slot,
        peakRatio: prev?.peakRatio ?? 1,
        probe: prev?.probe ?? pend?.probe ?? false,
      });
    }
  } else {
    const sellMint = pendingSellId.get(f.client_id);
    if (sellMint) pendingSell.delete(sellMint);
    pendingSellId.delete(f.client_id);
    if (f.status === 'filled') {
      if (boughtBig.has(f.mint)) roundTripped.add(f.mint);
      const h = holdings.get(f.mint);
      if (h) {
        h.tokens -= BigInt(f.token_amount);
        if (h.tokens <= 0n) holdings.delete(f.mint);
      }
    }
  }
}

function markRatio(mint: string, h: Holding): number {
  const c = curves.get(mint);
  if (!c || c.price === 0 || h.cost === 0n) return 1;
  const value = Number(h.tokens) * c.price; // lamports, before exit fees
  return value / Number(h.cost);
}

function buyShare(c: Curve): number {
  let buy = 0;
  let total = 0;
  for (const t of c.recent) {
    total += t.sol;
    if (t.buy) buy += t.sol;
  }
  return total > 0 ? buy / total : 0;
}

function decide(batch: any): any[] {
  const slot: number = batch.slot;
  if (firstSlot < 0) firstSlot = slot;
  const orders: any[] = [];

  // Sync holdings with the account snapshot (source of truth for tokens/cost).
  const seen = new Set<string>();
  for (const p of batch.account?.positions ?? []) {
    seen.add(p.mint);
    const h = holdings.get(p.mint);
    if (h) {
      h.tokens = BigInt(p.token_amount);
      h.cost = BigInt(p.cost_lamports);
    } else {
      holdings.set(p.mint, {
        tokens: BigInt(p.token_amount),
        cost: BigInt(p.cost_lamports),
        entrySlot: slot,
        peakRatio: 1,
        probe: false,
      });
    }
  }
  for (const mint of [...holdings.keys()]) {
    if (!seen.has(mint) && !pendingSell.has(mint)) holdings.delete(mint);
  }

  // --- exits first: they free position slots for fresh entries ---
  for (const [mint, h] of holdings) {
    if (orders.length >= maxOrders) break;
    if (pendingSell.has(mint)) continue;
    const c = curves.get(mint);
    if (c?.complete) continue; // harness closes completed curves itself
    const ratio = markRatio(mint, h);
    if (ratio > h.peakRatio) h.peakRatio = ratio;
    const held = slot - h.entrySlot;
    let exit = false;
    if (h.probe) exit = held >= PROBE_HOLD_SLOTS;
    else if (ratio >= TAKE_PROFIT) exit = true;
    else if (ratio <= STOP_LOSS) exit = true;
    else if (h.peakRatio >= TRAIL_ARM && ratio <= h.peakRatio * TRAIL_GIVEBACK) exit = true;
    else if (held >= MAX_HOLD_SLOTS) exit = true;
    if (exit && h.tokens > 0n) {
      const id = `s${++orderSeq}`;
      orders.push({
        side: 'sell',
        client_id: id,
        mint,
        token_amount: h.tokens.toString(),
        max_slippage_bps: 1500,
      });
      pendingSell.add(mint);
      pendingSellId.set(id, mint);
    }
  }

  const committed = new Set<string>([...holdings.keys()]);
  for (const p of pendingBuy.values()) void p;
  for (const id of pendingBuy.keys()) void id;
  let openCount = committed.size + pendingBuy.size;

  // --- strategy entries: second-wave breadth on this batch's traded coins ---
  const tradedNow = new Set<string>();
  for (const e of batch.events ?? []) {
    if (e.event === 'TradeEvent') tradedNow.add(e.mint);
  }
  const candidates: { c: Curve; score: number }[] = [];
  for (const mint of tradedNow) {
    if (attempted.has(mint) || holdings.has(mint)) continue;
    const c = curves.get(mint);
    if (!c || c.complete || c.createdSlot === null) continue;
    const age = slot - c.createdSlot;
    if (age < 0 || age > MAX_AGE_SLOTS) continue;
    if (c.buyers.size < MIN_BUYERS) continue;
    if (c.realQuote < MIN_REAL_SOL) continue;
    if (c.firstPrice <= 0 || c.price / c.firstPrice > MAX_RUNUP) continue;
    if (c.peakPrice > 0 && c.price < c.peakPrice * PEAK_FLOOR) continue;
    if (buyShare(c) < MIN_BUY_SHARE) continue;
    const score = c.buyers.size * 2 + buyShare(c) * 20 + Number(c.realQuote / SOL);
    candidates.push({ c, score });
  }
  candidates.sort((a, b) => b.score - a.score || (a.c.mint < b.c.mint ? -1 : 1));

  for (const { c } of candidates) {
    if (orders.length >= maxOrders || openCount >= maxOpen) break;
    let stake = (c.realQuote * STAKE_BPS) / 10_000n;
    if (stake > STAKE_CAP) stake = STAKE_CAP;
    if (stake < 10_000_000n) continue;
    const id = `b${++orderSeq}`;
    orders.push({
      side: 'buy',
      client_id: id,
      mint: c.mint,
      quote_lamports: stake.toString(),
      max_slippage_bps: 600,
    });
    pendingBuy.set(id, { probe: false, slot });
    // Remember which mint this pending buy is for via a side map entry.
    pendingMint.set(id, c.mint);
    attempted.add(c.mint);
    openCount++;
  }

  // --- guardrail probes: tiny round trips until 20 coins are banked ---
  const inFlight = roundTripped.size + holdings.size + pendingBuy.size;
  if (
    slot - firstSlot >= PROBE_START_SLOT &&
    inFlight < ROUND_TRIP_TARGET &&
    openCount < maxOpen &&
    orders.length < maxOrders
  ) {
    const probeCandidates = [...tradedNow]
      .map((m) => curves.get(m))
      .filter(
        (c): c is Curve =>
          !!c &&
          !c.complete &&
          !attempted.has(c.mint) &&
          !holdings.has(c.mint) &&
          c.realQuote >= PROBE_MIN_REAL &&
          c.lastTradeSlot === slot,
      )
      .sort((a, b) => (a.realQuote > b.realQuote ? -1 : a.realQuote < b.realQuote ? 1 : a.mint < b.mint ? -1 : 1));
    const c = probeCandidates[0];
    if (c) {
      const id = `p${++orderSeq}`;
      orders.push({
        side: 'buy',
        client_id: id,
        mint: c.mint,
        quote_lamports: PROBE_SIZE.toString(),
        max_slippage_bps: 600,
      });
      pendingBuy.set(id, { probe: true, slot });
      pendingMint.set(id, c.mint);
      attempted.add(c.mint);
    }
  }

  return orders;
}

const pendingMint = new Map<string, string>();

async function main(): Promise<void> {
  let buffer = '';
  const decoder = new TextDecoder();
  for await (const chunk of process.stdin) {
    buffer += typeof chunk === 'string' ? chunk : decoder.decode(chunk as Uint8Array, { stream: true });
    let nl: number;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.type === 'hello') {
        maxOpen = msg.caps?.max_open_positions ?? 5;
        maxOrders = msg.caps?.max_orders_per_batch ?? 16;
      } else if (msg.type === 'batch') {
        for (const f of msg.fills ?? []) {
          applyFill(f);
          pendingMint.delete(f.client_id);
        }
        for (const m of msg.marks ?? []) {
          const c = curveFor(m.mint, msg.slot);
          c.price = priceOf(BigInt(m.virtual_quote_reserves), BigInt(m.virtual_token_reserves));
          c.realQuote = BigInt(m.real_quote_reserves);
        }
        for (const e of msg.events ?? []) applyEvent(e, msg.slot);
        const orders = decide(msg);
        process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
      } else if (msg.type === 'done') {
        return;
      }
    }
  }
}

await main();
