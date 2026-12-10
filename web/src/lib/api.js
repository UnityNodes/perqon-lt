// Client for the desk server (server/README.md, server/src/api.ts). Every normalizer below maps
// the server's real field names, checked against GET responses of the local server on
// 2026-12-03. Errors are { error } with status 400/401/404/429/502/503; u64 values may come as
// strings. Units: sizes are token units (size_raw / 1e8); bid/ask/mark in a chain are USDC per
// 1.0 token; strikes are USD per share; premiums and fees are USDC for the whole size.
import { API_URL } from './env.js';

export class ApiError extends Error {
  constructor(message, { status, unreachable } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.unreachable = !!unreachable;
  }
}

const listeners = new Set();
let reachable = null; // null = unknown yet
/** Subscribe to desk reachability changes: cb(true|false). */
export function onReachability(cb) {
  listeners.add(cb);
  if (reachable !== null) cb(reachable);
  return () => listeners.delete(cb);
}
export const isReachable = () => reachable;
function setReachable(v) {
  if (reachable === v) return;
  reachable = v;
  listeners.forEach((cb) => cb(v));
}

async function call(path, { body, timeout = 10000, raw = false } = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeout);
  let r;
  try {
    r = await fetch(API_URL + path, {
      method: body ? 'POST' : 'GET',
      headers: body ? { 'content-type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal: ctrl.signal,
    });
  } catch {
    setReachable(false);
    throw new ApiError("Can't reach the desk right now.", { unreachable: true });
  } finally {
    clearTimeout(t);
  }
  const type = r.headers.get('content-type') || '';
  if (!type.includes('json')) {
    // a static host answering with an HTML 404 means there is no desk behind this URL
    setReachable(false);
    throw new ApiError("Can't reach the desk right now.", { status: r.status, unreachable: true });
  }
  const j = await r.json().catch(() => ({}));
  // 503 means "this part is off" (no key, no expiry open, builder code missing): the desk itself answered
  if (r.status === 503) {
    setReachable(true);
    throw new ApiError(j.error || 'This part of the desk is off right now.', { status: 503 });
  }
  if (r.status >= 500) {
    // 502 is an upstream (Phoenix, Jupiter) error passed through; the desk is up
    setReachable(r.status === 502);
    throw new ApiError(j.error || j.message || "Can't reach the desk right now.", { status: r.status, unreachable: r.status !== 502 });
  }
  setReachable(true);
  if (!r.ok) throw new ApiError(j.error || j.message || `The desk refused this (${r.status}).`, { status: r.status });
  return raw ? { status: r.status, body: j } : j;
}

const q = (o) =>
  Object.entries(o)
    .filter(([, v]) => v != null && v !== '')
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join('&');

/** Number from a number or a numeric string; null when missing or not finite. */
export const num = (x) => {
  if (x == null || x === '') return null;
  const n = Number(x);
  return Number.isFinite(n) ? n : null;
};
const big = (x) => {
  try {
    return x == null || x === '' ? null : BigInt(x);
  } catch {
    return null;
  }
};
const arr = (j, key) => (Array.isArray(j) ? j : Array.isArray(j?.[key]) ? j[key] : []);

/* ---------- normalizers ---------- */

/** GET /api/session: session is 'open' | 'extended' | 'closed' (server/src/calendar.ts sessionAt). */
export function normSession(j) {
  const session = ['open', 'extended', 'closed'].includes(j.session) ? j.session : 'closed';
  const day = j.day || {};
  return {
    session,
    label: j.label || '',
    now: num(j.now) ?? Math.floor(Date.now() / 1000),
    earlyClose: !!j.earlyClose,
    closesAt: num(j.closesAt),
    opensAt: num(j.opensAt),
    bellInS: num(j.bellInS),
    day: {
      key: day.key || null,
      trading: !!day.trading,
      weekend: !!day.weekend,
      holiday: !!day.holiday,
      earlyClose: !!day.earlyClose,
      expiryTs: num(day.expiryTs),
      windowEndTs: num(day.windowEndTs),
    },
    exerciseWindowS: num(j.exerciseWindowS),
    phoenix: j.phoenix && !j.phoenix.error ? j.phoenix : null,
  };
}

/** GET /api/markets element. `price` is Jupiter's USD price of one token as wallets show it;
 *  `tokenPrice` is the price of 1.0 token unit (raw / 1e8), which is what Vita counts. */
export function normMarket(m) {
  const o = m.options && typeof m.options === 'object' ? m.options : { listed: !!m.options };
  return {
    symbol: m.symbol,
    ticker: m.ticker || String(m.symbol || '').replace(/x$/, ''),
    name: m.name || '',
    mint: m.mint,
    price: num(m.xstockPrice),
    tokenPrice: num(m.tokenPrice),
    stockPrice: num(m.stockPrice),
    stockPriceUpdatedAt: m.stockPriceUpdatedAt || null,
    change: num(m.change24hPct),
    priceAgeS: num(m.priceAgeS),
    multiplier: num(m.multiplier),
    multiplierSource: m.multiplierSource || null,
    nextMultiplier: m.nextMultiplier ? { value: num(m.nextMultiplier.value), effectiveAt: num(m.nextMultiplier.effectiveAt) } : null,
    paused: m.paused == null ? null : !!m.paused,
    transferHook: m.transferHook || null,
    blackout: !!m.multiplierBlackout,
    blackoutResumesAt: num(m.blackoutResumesAt),
    options: !!o.listed,
    opt: { listed: !!o.listed, enabledOnChain: o.enabledOnChain ?? null, quoting: !!o.quoting, reason: o.reason || null },
    perps: m.perps === true,
    perpsKnown: m.perps !== null && m.perps !== undefined,
    perpsError: m.perpsError || null,
    perpSymbol: m.ticker || String(m.symbol || '').replace(/x$/, ''),
  };
}

const side = (s) => ({ ok: !!s?.ok, reason: s?.reason || null });
function normLeg(l) {
  if (!l) return null;
  return {
    bid: num(l.bid),
    ask: num(l.ask),
    mark: num(l.mark),
    delta: num(l.delta),
    bidPremium: num(l.bidPremium),
    askPremium: num(l.askPremium),
    fee: num(l.fee),
    receive: num(l.receive),
    oi: num(l.vitaOi) ?? 0,
    sell: side(l.sell),
    buy: side(l.buy),
  };
}

/** GET /api/chain. */
export function normChain(j) {
  const rows = (j.rows || []).map((r) => ({
    strike: num(r.strike),
    strikePerToken: big(r.strikePerToken),
    notional: num(r.notional),
    call: normLeg(r.call),
    put: normLeg(r.put),
  }));
  rows.sort((a, b) => a.strike - b.strike);
  return {
    market: j.market,
    mint: j.mint,
    expiry: num(j.expiry),
    quotable: !!j.quotable,
    size: num(j.size),
    sizeRaw: big(j.sizeRaw),
    sharePrice: num(j.sharePrice),
    tokenPrice: num(j.tokenPrice),
    multiplier: num(j.multiplier),
    priceAgeS: num(j.priceAgeS),
    iv: num(j.iv),
    ivBid: num(j.ivBid),
    ivSource: j.ivSource || null,
    session: j.session || null,
    widenedForStaleness: !!j.widenedForStaleness,
    pricedOffClose: !!j.pricedOffClose,
    feeBps: num(j.feeBps),
    strikeStep: num(j.strikeStep),
    status: j.status || null,
    rows,
  };
}

/** GET /api/limits: { pool, market, wallet|null, status }. */
export function normLimits(j) {
  const p = j.pool || {};
  const m = j.market || null;
  const w = j.wallet || null;
  return {
    status: j.status || null,
    pool: {
      epoch: num(p.epoch),
      epochEnd: num(p.epochEnd),
      navStart: num(p.navStart),
      deskPaused: !!p.deskPaused,
      strikeCap: num(p.strikeCap),
      lockedCap: num(p.lockedCap),
      lockedUsed: num(p.lockedUsed),
      lockedReserved: num(p.lockedReserved),
      premiumBudget: num(p.premiumBudget),
      premiumPaid: num(p.premiumPaid),
      premiumReserved: num(p.premiumReserved),
      freeUsdc: num(p.freeUsdc),
      feeBps: num(p.feeBps),
    },
    market: m && {
      symbol: m.market,
      enabled: !!m.enabled,
      minSize: num(m.minSize),
      maxSize: num(m.maxSize),
      step: num(m.step) ?? 0.01,
      inventory: num(m.inventory),
      inventoryReserved: num(m.inventoryReserved),
      callsWritten: num(m.callsWritten),
      openInterest: num(m.openInterest),
    },
    wallet: w && {
      premium24hLimit: num(w.premium24hLimit),
      premium24hUsed: num(w.premium24hUsed),
      premium24hLeft: num(w.premium24hLeft),
      liveQuotes: num(w.liveQuotes),
      maxLiveQuotes: num(w.maxLiveQuotes),
    },
  };
}

/** GET /api/positions/:wallet row, keyed by `position`. */
export function normServerPosition(r) {
  return {
    position: r.position,
    market: r.market,
    mint: r.mint,
    action: r.action,
    isCall: !!r.isCall,
    userHolds: r.role === 'holder',
    state: r.state,
    strike: num(r.strike),
    size: num(r.size),
    sizeRaw: big(r.sizeRaw),
    premium: num(r.premium),
    fee: num(r.fee),
    strikeUsdc: num(r.strikeUsdc),
    expiry: num(r.expiry),
    windowEnd: num(r.windowEnd),
    closeBy: num(r.closeBy),
    openedTs: num(r.openedTs),
    exercisedTs: num(r.exercisedTs),
    closedTs: num(r.closedTs),
    itmPct: num(r.itmPct),
    modelValue: num(r.modelValue),
    closeValue: r.closeValue ? { receive: num(r.closeValue.receive), pay: num(r.closeValue.pay), model: num(r.closeValue.model) } : null,
    actions: r.actions || {},
    tx: r.tx || null,
  };
}

/** POST /api/faucet (devnet desks only): { ok, minted: { USDC: 5000, NVDAx: 2, ... }, nextAt }. */
export function normFaucet(j) {
  if (j.ok === false) throw new ApiError(j.error || 'The faucet is off right now.', { status: 503 });
  const minted = {};
  for (const [k, v] of Object.entries(j.minted && typeof j.minted === 'object' ? j.minted : {})) {
    const n = num(v);
    if (n != null) minted[k] = n;
  }
  return { minted, nextAt: num(j.nextAt) };
}

/* ---------- endpoints ---------- */

const enc = encodeURIComponent;

export const api = {
  health: () => call('/api/health'),
  config: () => call('/api/config'),
  /** The desk mints test USDC and test xStocks to `wallet`. No signature. Refusals (429, 503) carry the desk's own sentence. */
  faucet: async (wallet) => normFaucet(await call('/api/faucet', { body: { wallet }, timeout: 30000 })),
  session: async () => normSession(await call('/api/session')),
  markets: async () => arr(await call('/api/markets'), 'markets').map(normMarket),
  /** { epoch, epochEnd, source, expiries: [{ ts, key, label, earlyClose }] } */
  expiryInfo: async (market) => {
    const j = await call(`/api/expiries?${q({ market })}`);
    return {
      epoch: num(j.epoch),
      epochEnd: num(j.epochEnd),
      source: j.source || null,
      expiries: arr(j, 'expiries')
        .map((e) => ({ ts: num(e.ts), key: e.key || null, label: e.label || null, earlyClose: !!e.earlyClose }))
        .filter((e) => e.ts),
    };
  },
  expiries: async (market) => (await api.expiryInfo(market)).expiries,
  limits: async (market, wallet) => normLimits(await call(`/api/limits?${q({ market, wallet })}`)),
  /** size in token units (0.01 steps). */
  chain: async ({ market, expiry, size }) => normChain(await call(`/api/chain?${q({ market, expiry, size })}`)),
  /** POST /api/quote. body: { wallet, market, action: 'sell_call'|'sell_put'|'buy_call'|'buy_put'|'close', strike, expiry, size, position?, auth? } */
  quote: (body) => call('/api/quote', { body, timeout: 15000 }),
  positions: async (wallet) => arr(await call(`/api/positions/${enc(wallet)}`), 'positions').map(normServerPosition),
  pool: () => call('/api/pool'),
  member: (wallet) => call(`/api/member/${enc(wallet)}`),
  epochs: async () => arr(await call('/api/epochs'), 'epochs'),
  desk: () => call('/api/desk'),
  coingecko: () => call('/api/coingecko'),
  receipts: async () => arr(await call('/api/receipts'), 'receipts'),
  kamino: () => call('/api/facts/kamino'),
  ack: (wallet) => call(`/api/ack/${enc(wallet)}`),
  postAck: (wallet) => call('/api/ack', { body: { wallet } }),

  /* perps (Phoenix through the desk) */
  candles: async ({ symbol, tf, from, to }) => {
    const j = await call(`/api/perps/candles?${q({ symbol, tf, from, to })}`);
    return arr(j, 'bars')
      .map((c) => ({ time: Number(c.time), open: +c.open, high: +c.high, low: +c.low, close: +c.close, volume: num(c.volume) }))
      .filter((c) => c.time && Number.isFinite(c.close));
  },
  perpsMarket: (symbol) => call(`/api/perps/market/${enc(symbol)}`),
  perpsKeys: () => call('/api/perps/keys'),
  perpsFunding: (symbol) => call(`/api/perps/funding/${enc(symbol)}`),
  /** Raw Phoenix passthrough: what = positions | orders | trades | funding | collateral | state | invite. */
  perpsUser: (wallet, what, query = {}) => call(`/api/perps/user/${enc(wallet)}/${enc(what)}${Object.keys(query).length ? `?${q(query)}` : ''}`),
  perpsRegister: (step, params) => call('/api/perps/register', { body: { step, params }, timeout: 20000 }),
  perpsOrder: (kind, params) => call('/api/perps/order', { body: { kind, params }, timeout: 20000 }),
  perpsTpsl: (kind, params) => call('/api/perps/tpsl', { body: { kind, params }, timeout: 20000 }),
  perpsSent: (wallet, signature, kind) => call('/api/perps/sent', { body: { wallet, signature, kind } }),

  /* perpetual options: the desk's own everlasting capped-call book (server/src/perpopt.ts) */
  perpBook: () => call('/api/perp/book'),
  /** { wallet, effectiveTenorDays, ready, positions: [...] }; positions carry live mark, intrinsic and funding owed. */
  perpPositions: (wallet) => call(`/api/perp/positions${wallet ? `?${q({ wallet })}` : ''}`),
  /** body: { wallet, market, strike, size, auth? } -> signed open quote + ed25519IxData + reserved/dailyFunding. */
  perpOpenQuote: (body) => call('/api/perp/open-quote', { body, timeout: 15000 }),
  /** body: { wallet, position, auth? } -> signed settle quote + payout + marginBack. */
  perpSettleQuote: (body) => call('/api/perp/settle-quote', { body, timeout: 15000 }),

  /* leaderboard and referrals */
  leaderboard: ({ week, wallet } = {}) => call(`/api/leaderboard?${q({ week, wallet })}`),
  hallOfFame: async () => arr(await call('/api/leaderboard/hall-of-fame'), 'rows'),
  referral: (wallet) => call(`/api/referral/${enc(wallet)}`),
  referralTerms: () => call('/api/referral-terms'),
  bindReferral: ({ wallet, code, nonce, signature }) => call('/api/referral/bind', { body: { wallet, code, nonce, signature } }),
};

let cfgP = null;
/** /api/config once per page: { quoteAuth, programId, network, usdcMint, faucet, ... }. */
export function deskConfig() {
  if (!cfgP) cfgP = api.config().catch((e) => { cfgP = null; throw e; });
  return cfgP;
}

/** Text the wallet signs to bind a referral (server/src/indexer.ts referralMessage). */
export const referralMessage = (code, wallet, nonce) => `Perqon referral. Invited by ${code}. Wallet ${wallet}. Nonce ${nonce}`;

/** Quote sign-in text (server/src/session.ts sessionMessage): the wallet signs it byte for byte. */
export function sessionMessage(wallet, programId, expires) {
  return [
    'Perqon: sign in to request quotes',
    'No transaction, no fee.',
    '',
    `Wallet: ${wallet}`,
    `Program: ${programId}`,
    `Valid until: ${new Date(expires * 1000).toISOString()}`,
  ].join('\n');
}
