// Live options bot for predicted-options-all-week-01 (Node 22+, stdlib only).
// Garuda Options Compass: tiny long-premium ATM straddles, never short.
//   - Deribit BTC_USDC + ETH_USDC options expiring 29JAN27 (after the race
//     deadline, tightest spreads), quoted from Deribit's public ticker API.
//   - One US listed leg pair (HYG, expiry 2027-01-15) bought in the NYSE
//     regular session so the window signs on the NYSE trading-day grid;
//     spot from Yahoo's public chart API, strike nearest spot.
// Every race order is asset_class "option" and carries
// client_order_id "mf1.<commit8>.<n>". The only non-option order this
// entry ever sends is the resting $1 BTC-USD bind order (node/bind.mjs),
// which never fills.
//
// Risk envelope (MPPM gamma=10: variance is charged steeply, liquidation
// scores the -100 floor, paid places need MPPM > 0):
//   - Long options only: worst case per leg is the premium paid, so no
//     liquidation path and no naked-short tail.
//   - Premium budget: <= 0.15% of equity per Deribit leg, <= ~0.5% total.
//   - Spread filter: buy only when quoted spread <= 5% of mid (the venue
//     refuses > 10% and surcharges > 5%); otherwise wait for the next poll.
//   - Exits: take profit at 1.9x entry, cut at 0.4x entry after 6h, and
//     recenter a leg whose strike is > 4% from spot (sell, rebuy ATM).
//   - Fill cadence: initial legs plus a small rotation at most every 10h
//     until 14 fills, so the >= 10 window-fill gate is met without churn.
//
// Required env (never commit keys): CT_API_KEY, RACE_COMMIT8.
// Optional: PREDICTED_API_URL/CT_API_URL, POLL_INTERVAL_SEC (300),
// STATE_PATH (default ./bot-state.json), ONCE=1 for a single cycle.

import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const COMMIT8_RE = /^[0-9a-f]{8}$/i;
const DERIBIT_EXPIRY = '29JAN27';
const US_UNDERLYING = 'HYG';
const US_EXPIRY = '2027-01-15'; // OCC yymmdd 270115, after the deadline
const MAX_SPREAD_FRAC = 0.05;
const MAX_LEG_PREMIUM_FRAC = 0.0015;
const TAKE_PROFIT_X = 1.9;
const STOP_X = 0.4;
const RECENTER_FRAC = 0.04;
const TARGET_FILLS = 14;
const ROTATE_EVERY_MS = 10 * 3600 * 1000;
// Legs: qty in coins (Deribit min/step: BTC 0.01, ETH 0.1).
const DERIBIT_LEGS = [
  { base: 'BTC_USDC', index: 'btc_usdc', qty: '0.02', strikeStep: 1000 },
  { base: 'ETH_USDC', index: 'eth_usdc', qty: '0.2', strikeStep: 50 },
];

function requiredEnv(name) {
  const val = process.env[name]?.trim();
  if (!val) throw new Error(`Missing required environment variable: ${name}`);
  return val;
}

async function fetchJson(url, init = {}) {
  const res = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(20_000),
    headers: { accept: 'application/json', 'user-agent': 'garuda-options-compass/1.0', ...(init.headers ?? {}) },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${new URL(url).host}${new URL(url).pathname}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

function api(state, path, init = {}) {
  return fetchJson(`${state.baseUrl}${path}`, {
    ...init,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${state.apiKey}` },
  });
}

function loadState(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return { seq: Math.floor(Date.now() / 1000), fills: 0, lastRotationAt: Date.now(), usAttemptsAt: 0 };
  }
}

function saveState(state) {
  writeFileSync(state.statePath, JSON.stringify(state.persist, null, 2));
}

/** Place one tagged market option order; count it as a fill when accepted filled. */
async function placeOrder(state, { symbol, side, qty }) {
  state.persist.seq += 1;
  const clientOrderId = `mf1.${state.commit8}.${state.persist.seq}`;
  const accepted = await api(state, '/v1/orders', {
    method: 'POST',
    body: JSON.stringify({
      client_order_id: clientOrderId,
      symbol,
      asset_class: 'option',
      side,
      type: 'market',
      qty: String(qty),
      time_in_force: 'day',
    }),
  });
  const order = accepted.order ?? {};
  const filled = Number(order.filled_qty ?? 0);
  if (filled > 0) state.persist.fills += 1;
  saveState(state);
  console.log(
    `[${new Date().toISOString()}] ${side} ${qty} ${symbol} id=${clientOrderId} ` +
      `status=${order.status ?? 'accepted'} filled=${order.filled_qty ?? '?'} fills=${state.persist.fills}`,
  );
  return order;
}

async function deribitIndex(indexName) {
  const doc = await fetchJson(`https://www.deribit.com/api/v2/public/get_index_price?index_name=${indexName}`);
  const price = Number(doc?.result?.index_price);
  if (!Number.isFinite(price) || price <= 0) throw new Error(`Deribit index ${indexName} unavailable`);
  return price;
}

async function deribitQuote(symbol) {
  const doc = await fetchJson(
    `https://www.deribit.com/api/v2/public/ticker?instrument_name=${encodeURIComponent(symbol)}`,
  );
  const r = doc?.result ?? {};
  return { bid: Number(r.best_bid_price), ask: Number(r.best_ask_price), mark: Number(r.mark_price) };
}

const isDeribit = (symbol) => /^(BTC|ETH)_USDC-/.test(symbol);
const isUsOption = (symbol) => /^[A-Z]{1,6}\d{6}[CP]\d{8}$/.test(symbol);

function parseDeribit(symbol) {
  const m = symbol.match(/^(BTC|ETH)_USDC-([0-9]{1,2}[A-Z]{3}[0-9]{2})-([0-9]+)-([CP])$/);
  return m ? { coin: m[1], expiry: m[2], strike: Number(m[3]), type: m[4] } : null;
}

/** NYSE regular session: Mon-Fri 09:30-16:00 America/New_York, not Jan 1. */
function inNyseSession(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    weekday: 'short',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(now);
  const get = (t) => parts.find((p) => p.type === t)?.value;
  if (['Sat', 'Sun'].includes(get('weekday'))) return false;
  if (get('month') === '01' && get('day') === '01') return false;
  const mins = Number(get('hour')) * 60 + Number(get('minute'));
  return mins >= 9 * 60 + 30 && mins < 16 * 60;
}

async function usSpot(symbol) {
  const doc = await fetchJson(
    `https://query1.finance.yahoo.com/v8/finance/chart/${symbol}?range=1d&interval=1d`,
  );
  const price = Number(doc?.chart?.result?.[0]?.meta?.regularMarketPrice);
  if (!Number.isFinite(price) || price <= 0) throw new Error(`spot for ${symbol} unavailable`);
  return price;
}

function occSymbol(underlying, expiryIso, type, strike) {
  const [y, m, d] = expiryIso.split('-');
  const strike8 = String(Math.round(strike * 1000)).padStart(8, '0');
  return `${underlying}${y.slice(2)}${m}${d}${type}${strike8}`;
}

/** Reconcile the fill counter from the venue: paper fills can land after
 * the order response returns filled_qty 0, so counting only the response
 * undercounts. Count filled tagged option orders instead. */
async function reconcileFills(state) {
  const doc = await api(state, '/v1/orders?limit=100').catch(() => null);
  const items = doc?.items ?? [];
  const filled = items.filter(
    (o) =>
      String(o.client_order_id ?? '').startsWith('mf1.') &&
      o.asset_class === 'option' &&
      Number(o.filled_qty ?? 0) > 0,
  ).length;
  if (filled > state.persist.fills) {
    state.persist.fills = filled;
    saveState(state);
  }
}

async function step(state) {
  await reconcileFills(state);
  const [account, posList] = await Promise.all([api(state, '/v1/account'), api(state, '/v1/positions')]);
  const equity = Number(account.equity ?? 0);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('Account equity unavailable or non-positive');
  const positions = (posList.items ?? []).filter((p) => Number(p.qty) > 0);
  const held = new Map(positions.map((p) => [String(p.symbol), p]));
  const spots = {};
  for (const leg of DERIBIT_LEGS) spots[leg.base] = await deribitIndex(leg.index);

  // --- Exits first: take profit / stop / recenter on held Deribit legs.
  for (const pos of positions) {
    const symbol = String(pos.symbol);
    const avgCost = Number(pos.avg_cost ?? 0);
    let exitPrice = null;
    let why = null;
    if (isDeribit(symbol)) {
      const parsed = parseDeribit(symbol);
      const quote = await deribitQuote(symbol).catch(() => null);
      exitPrice = quote && Number.isFinite(quote.bid) && quote.bid > 0 ? quote.bid : null;
      const spot = spots[`${parsed.coin}_USDC`];
      if (spot && Math.abs(spot - parsed.strike) / parsed.strike > RECENTER_FRAC) why = 'recenter';
    } else if (isUsOption(symbol)) {
      exitPrice = pos.mark_price != null ? Number(pos.mark_price) : null; // bid touch
    }
    if (!why && exitPrice && avgCost > 0) {
      if (exitPrice >= TAKE_PROFIT_X * avgCost) why = 'take-profit';
      else if (exitPrice <= STOP_X * avgCost) why = 'stop';
    }
    if (why) {
      if (isUsOption(symbol) && !inNyseSession()) continue; // cannot sell US legs closed
      console.log(`[${new Date().toISOString()}] exit ${symbol} (${why}) bid=${exitPrice} avg_cost=${avgCost}`);
      await placeOrder(state, { symbol, side: 'sell', qty: String(pos.qty) }).catch((err) =>
        console.error(`[${new Date().toISOString()}] sell ${symbol} refused: ${err.message}`),
      );
      held.delete(symbol);
    }
  }

  // --- Deribit entries: hold one ATM call + one ATM put per coin.
  for (const leg of DERIBIT_LEGS) {
    const spot = spots[leg.base];
    const atm = Math.round(spot / leg.strikeStep) * leg.strikeStep;
    for (const type of ['C', 'P']) {
      const have = [...held.keys()].some((s) => {
        const p = parseDeribit(s);
        return p && `${p.coin}_USDC` === leg.base && p.type === type;
      });
      if (have) continue;
      const symbol = `${leg.base}-${DERIBIT_EXPIRY}-${atm}-${type}`;
      const quote = await deribitQuote(symbol).catch((err) => {
        console.warn(`[${new Date().toISOString()}] quote ${symbol} failed: ${err.message}`);
        return null;
      });
      if (!quote || !(quote.bid > 0) || !(quote.ask > 0)) continue;
      const mid = (quote.bid + quote.ask) / 2;
      const spreadFrac = (quote.ask - quote.bid) / mid;
      const premium = quote.ask * Number(leg.qty);
      if (spreadFrac > MAX_SPREAD_FRAC) {
        console.log(`[${new Date().toISOString()}] skip ${symbol}: spread ${(spreadFrac * 100).toFixed(1)}% > 5%`);
        continue;
      }
      if (premium > equity * MAX_LEG_PREMIUM_FRAC) {
        console.log(`[${new Date().toISOString()}] skip ${symbol}: premium ${premium.toFixed(2)} over leg cap`);
        continue;
      }
      await placeOrder(state, { symbol, side: 'buy', qty: leg.qty }).catch((err) =>
        console.error(`[${new Date().toISOString()}] buy ${symbol} refused: ${err.message}`),
      );
    }
  }

  // --- US listed legs: one HYG call + put, bought once in session.
  const haveUs = [...held.keys()].some(isUsOption);
  if (!haveUs && inNyseSession() && Date.now() - state.persist.usAttemptsAt > 30 * 60 * 1000) {
    state.persist.usAttemptsAt = Date.now();
    saveState(state);
    try {
      const spot = await usSpot(US_UNDERLYING);
      const strike = Math.round(spot); // HYG strikes step $1 near the money
      for (const type of ['C', 'P']) {
        const symbol = occSymbol(US_UNDERLYING, US_EXPIRY, type, strike);
        await placeOrder(state, { symbol, side: 'buy', qty: '1' }).catch((err) =>
          console.error(`[${new Date().toISOString()}] buy ${symbol} refused: ${err.message}`),
        );
      }
    } catch (err) {
      console.error(`[${new Date().toISOString()}] US leg skipped: ${err.message}`);
    }
  }

  // --- Fill cadence: rotate the smallest ETH leg at most every 10h until
  // the fill target is safely past the >= 10 gate. Sell now; the entry
  // logic above rebuys an ATM leg on the next cycle.
  if (
    state.persist.fills < TARGET_FILLS &&
    Date.now() - state.persist.lastRotationAt > ROTATE_EVERY_MS &&
    positions.length >= 4
  ) {
    const ethLeg = positions.find((p) => String(p.symbol).startsWith('ETH_USDC-'));
    if (ethLeg) {
      state.persist.lastRotationAt = Date.now();
      saveState(state);
      console.log(`[${new Date().toISOString()}] rotation sell ${ethLeg.symbol} (fills=${state.persist.fills})`);
      await placeOrder(state, { symbol: String(ethLeg.symbol), side: 'sell', qty: String(ethLeg.qty) }).catch(
        (err) => console.error(`[${new Date().toISOString()}] rotation refused: ${err.message}`),
      );
    }
  }

  console.log(
    `[${new Date().toISOString()}] cycle ok equity=${equity.toFixed(2)} positions=${positions.length} ` +
      `fills=${state.persist.fills} nyse=${inNyseSession()}`,
  );
}

async function main() {
  const baseUrl = (process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg').replace(/\/+$/, '');
  const apiKey = requiredEnv('CT_API_KEY');
  const commit8 = requiredEnv('RACE_COMMIT8').toLowerCase();
  if (!COMMIT8_RE.test(commit8)) throw new Error('RACE_COMMIT8 must be exactly 8 hex characters');
  const pollSec = Math.max(30, Number(process.env.POLL_INTERVAL_SEC) || 300);
  const statePath = resolve(process.env.STATE_PATH?.trim() || 'bot-state.json');
  const state = { baseUrl, apiKey, commit8, statePath, persist: loadState(statePath) };
  console.log(
    `Starting garuda-options-compass (option only, commit8=${commit8}, poll=${pollSec}s, fills=${state.persist.fills})`,
  );
  while (true) {
    try {
      await step(state);
    } catch (err) {
      console.error(`[${new Date().toISOString()}] cycle error: ${err.message}`);
    }
    if (process.env.ONCE === '1') break;
    await new Promise((r) => setTimeout(r, pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
