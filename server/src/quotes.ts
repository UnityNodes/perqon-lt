// Option chains and firm quotes signed with the quoter ed25519 key. Port of Vita desk.ts: same model, spread,
// rounding, 45 s reservations, ≤ 4 live quotes per wallet, 5 USDC per wallet per 24 h; pool limits now come
// from the chain (risk.ts) instead of the bot's own balances.
import { randomBytes } from 'node:crypto';
import {
  MARKETS, PROGRAM_ID, QuoteError, Unavailable, SIZE_STEP_RAW, RAW_PER_TOKEN, MIN_PREMIUM, QUOTE_TTL_S, MAX_LIVE_QUOTES,
  TAKER_PREMIUM_24H, STRIKE_BAND, STRIKE_BAND_ACCEPT, findMarket, type MarketDef,
} from './config.ts';
import { deskPrice, premiumRaw, type SpreadCtx } from './pricing.ts';
import { sessionAt, expiriesUntil } from './calendar.ts';
import { marketPrice, type Quoteable } from './prices.ts';
import { ivFor, ivMissing, twoSided } from './vol.ts';
import { cg } from './coingecko.ts';
import { chainState, holdingReservations, liveReservations, poolLimits, limitBreach, reserve, getReservation, dropReservation, chainHealth, type ChainState, type Reservation } from './risk.ts';
import {
  encodeQuote, ed25519IxData, findPosition, positionAccounts, feeOf, strikeUsdcOf, decodePosition, f64FromBits, ACTIONS, ZERO_PUBKEY, deskPausedText,
  type Quote, type PositionAcct,
} from './program.ts';
import { getAccount } from './rpc.ts';
import { signBytes, b64encode, hex, isPubkey, type Ed25519Key } from './keys.ts';
import type { DB } from './db.ts';

const YEAR = 365 * 86400;
const nowS = () => Math.floor(Date.now() / 1000);

let db: DB | null = null;
let quoter: Ed25519Key | null = null;
export const deskStats = { lastQuoteAt: 0 };
export function initQuotes(d: DB, q: Ed25519Key | null) {
  db = d;
  quoter = q;
}
export const quoterPubkey = () => quoter?.address ?? null;

/* ---------------- helpers ---------------- */
export function strikeStep(spot: number) {
  return spot < 100 ? 1 : spot < 200 ? 2.5 : spot < 400 ? 5 : 10;
}
/** Strikes on the market step within ±band of the share price. */
export function strikeList(spot: number, band = STRIKE_BAND): number[] {
  const step = strikeStep(spot);
  const lo = Math.ceil((spot * (1 - band)) / step - 1e-9) * step;
  const hi = Math.floor((spot * (1 + band)) / step + 1e-9) * step;
  const out: number[] = [];
  for (let k = lo; k <= hi + 1e-9; k += step) out.push(+k.toFixed(2));
  return out;
}
const onGrid = (k: number, spot: number) => {
  const step = strikeStep(spot);
  return Math.abs(k / step - Math.round(k / step)) < 1e-9;
};
/** strike_per_token (USDC 6 dp per 1.00000000 raw token) = share strike × multiplier. */
export const strikePerTokenOf = (strikeShare: number, mult: number) => BigInt(Math.round(strikeShare * mult * 1e6));
const usd = (raw: bigint) => Number(raw) / 1e6;
const spreadCtx = (p: Quoteable): SpreadCtx => ({ session: sessionAt(Date.now()).session, stale: p.ageS > 30 });
const actionOf = (a: unknown): number => {
  const names: Record<string, number> = { sell_call: 0, sell_put: 1, buy_call: 2, buy_put: 3, usersellscall: 0, usersellsput: 1, userbuyscall: 2, userbuysput: 3, close: 4 };
  if (typeof a === 'number' && Number.isInteger(a) && a >= 0 && a <= 4) return a;
  if (typeof a === 'string' && names[a.toLowerCase()] !== undefined) return names[a.toLowerCase()];
  if (typeof a === 'string' && /^[0-4]$/.test(a)) return Number(a);
  throw new QuoteError('action must be sell_call, sell_put, buy_call, buy_put or close');
};

/** Token size in raw units from `size` (tokens, 0.01 steps) or `sizeRaw`. */
export function parseSize(size: unknown, sizeRaw?: unknown): bigint {
  let raw: bigint;
  if (sizeRaw !== undefined && sizeRaw !== null && sizeRaw !== '') {
    if (!/^\d{1,18}$/.test(String(sizeRaw))) throw new QuoteError('sizeRaw must be an integer');
    raw = BigInt(String(sizeRaw));
  } else {
    const s = Number(size);
    if (!Number.isFinite(s) || s <= 0) throw new QuoteError('size must be a positive number of tokens');
    raw = BigInt(Math.round(s * 100)) * SIZE_STEP_RAW;
    if (Math.abs(Number(raw) / 1e8 - s) > 1e-9) throw new QuoteError('size moves in steps of 0.01 token');
  }
  if (raw <= 0n || raw % SIZE_STEP_RAW !== 0n) throw new QuoteError('size moves in steps of 0.01 token');
  return raw;
}

function requireChain(): ChainState {
  // the missing key is a server setting, reported before anything that depends on the network
  if (!quoter) throw new Unavailable('Quotes are off: QUOTER_SECRET_KEY is not set on the server');
  const st = chainState(30);
  if (!st) throw new Unavailable(chainHealth.error || 'Pool state is not readable from chain right now');
  return st;
}
function requireOptionsMarket(q: string | undefined): MarketDef {
  const m = findMarket(q);
  if (!m) throw new QuoteError('Unknown market');
  if (!m.options) throw new QuoteError(`${m.symbol} has no options market`);
  return m;
}

/** Expiries the desk quotes: trading days at least min_tenor away, up to the pool's epoch end. */
export function quotableExpiries(st: ChainState | null, t = nowS()) {
  const minTenor = st ? Number(st.config.minTenorS) : 900;
  if (!st) return { epochEnd: null as number | null, source: 'pool account not readable', expiries: [] as ReturnType<typeof expiriesUntil> };
  const epochEnd = Number(st.pool.epochEndTs);
  return { epochEnd, source: 'chain', expiries: expiriesUntil(t * 1000, epochEnd, minTenor) };
}

/* ---------------- DB-backed usage ---------------- */
function walletPremium24h(wallet: string, t = nowS()): bigint {
  if (!db) return 0n;
  const r = db.prepare('SELECT COALESCE(SUM(premium), 0) AS s FROM positions WHERE user = ? AND action IN (0, 1) AND opened_ts > ?').get(wallet, t - 86400) as { s: number };
  return BigInt(r.s) + liveReservations(t).filter((x) => x.wallet === wallet).reduce((a, x) => a + x.walletPremium, 0n);
}
const centsOf = (strikePerToken: number, mult: number) => Math.round(strikePerToken / (mult * 1e4));
/** Open notional (USDC raw) already in this series (mint, expiry, share strike), positions + holding quotes. */
function seriesNotional(mint: string, expiry: number, strikeShare: number): bigint {
  const cents = Math.round(strikeShare * 100);
  let total = 0n;
  if (db) {
    const rows = db.prepare("SELECT strike_per_token AS k, size_raw AS s, mult FROM positions WHERE mint = ? AND expiry_ts = ? AND state = 'Open'").all(mint, expiry) as { k: number; s: number; mult: number | null }[];
    for (const r of rows) if (centsOf(r.k, r.mult || 1) === cents) total += strikeUsdcOf(BigInt(r.k), BigInt(r.s));
  }
  total += holdingReservations().filter((r) => r.series === `${mint}:${expiry}:${cents}`).reduce((a, r) => a + r.notional, 0n);
  return total;
}
function vitaOi(mint: string, expiry: number): Map<number, { calls: bigint; puts: bigint }> {
  const out = new Map<number, { calls: bigint; puts: bigint }>();
  if (!db) return out;
  const rows = db.prepare("SELECT strike_per_token AS k, size_raw AS s, is_call AS c, mult FROM positions WHERE mint = ? AND expiry_ts = ? AND state = 'Open'").all(mint, expiry) as any[];
  for (const r of rows) {
    const c = centsOf(r.k, r.mult || 1);
    const e = out.get(c) || { calls: 0n, puts: 0n };
    if (r.c) e.calls += BigInt(r.s); else e.puts += BigInt(r.s);
    out.set(c, e);
  }
  return out;
}

/* ---------------- chain of strikes ---------------- */
export function optionChain(q: { market?: string; expiry?: string | number; size?: unknown; sizeRaw?: unknown }) {
  const m = requireOptionsMarket(q.market);
  const t = nowS();
  const p = marketPrice(m, t);
  if (!Number.isFinite(p.usdPrice) || !Number.isFinite(p.mult)) throw new Unavailable(p.reason || `No price for ${m.symbol}`);
  const iv = ivFor(m);
  if (!iv) throw new Unavailable(`No volatility estimate for ${m.symbol}: ${ivMissing(m)}`);
  const st = chainState(30);
  const ex = quotableExpiries(st, t);
  let expiry = Number(q.expiry);
  if (!q.expiry) {
    if (!ex.expiries.length) throw new Unavailable(st ? 'No expiry is open in this epoch right now' : ex.source);
    expiry = ex.expiries[0].ts;
  }
  if (!Number.isInteger(expiry) || expiry <= t) throw new QuoteError('expiry must be a future unix time');
  const sizeRaw = q.size !== undefined || q.sizeRaw !== undefined ? parseSize(q.size, q.sizeRaw) : 5_000_000n;
  const sizeTokens = Number(sizeRaw) / 1e8;
  const years = (expiry - t) / YEAR;
  const ctx = spreadCtx(p);
  const guardReason = cg.blockReason(m, t);
  const quotable = ex.expiries.some((e) => e.ts === expiry);
  const feeBps = st?.config.feeBps ?? null;
  const oi = vitaOi(m.mint, expiry);
  const limits = st ? poolLimits(st, holdingReservations()) : null;
  const mk = st?.markets[m.mint];

  const rows = strikeList(p.usdPrice).map((K) => {
    const kTok = K * p.mult;
    const spt = strikePerTokenOf(K, p.mult);
    const notional = strikeUsdcOf(spt, sizeRaw);
    const leg = (isCall: boolean) => {
      const d = twoSided(p.tokenPrice, kTok, years, iv.iv, iv.ivBid, isCall, ctx);
      const bidPremium = premiumRaw(d.bid, sizeTokens, 'bid');
      const askPremium = premiumRaw(d.ask, sizeTokens, 'ask');
      const fee = feeBps !== null ? feeOf(bidPremium, feeBps) : null;
      let sellBlock: string | null = null, buyBlock: string | null = null;
      if (!p.ok) sellBlock = buyBlock = p.reason!;
      else if (guardReason) sellBlock = buyBlock = guardReason;
      else if (!st) sellBlock = buyBlock = ex.source;
      else if (!quotable) sellBlock = buyBlock = 'This expiry is not quoted';
      else if (!mk?.acct?.enabled) sellBlock = buyBlock = 'This market is off for now.';
      else if (st.config.deskPaused) sellBlock = buyBlock = deskPausedText;
      if (limits && !sellBlock) {
        const series = seriesNotional(m.mint, expiry, K);
        sellBlock = bidPremium < MIN_PREMIUM ? 'Premium below 0.01 USDC at this size'
          : limitBreach(limits, { action: isCall ? 0 : 1, mint: m.mint, poolPays: bidPremium - (fee ?? 0n), locked: 0n, tokens: 0n, notional, seriesOpenNotional: series }, m.symbol);
        buyBlock = askPremium < MIN_PREMIUM ? 'Premium below 0.01 USDC at this size'
          : limitBreach(limits, { action: isCall ? 2 : 3, mint: m.mint, poolPays: 0n, locked: notional, tokens: isCall ? sizeRaw : 0n, notional, seriesOpenNotional: series }, m.symbol);
      }
      const o = oi.get(Math.round(K * 100));
      return {
        bid: d.bid, ask: d.ask, mark: d.mark, delta: d.delta,
        bidPremium: usd(bidPremium), askPremium: usd(askPremium), fee: fee !== null ? usd(fee) : null,
        receive: fee !== null ? usd(bidPremium - fee) : null,
        vitaOi: Number((isCall ? o?.calls : o?.puts) ?? 0n) / 1e8,
        sell: { ok: !sellBlock, reason: sellBlock }, buy: { ok: !buyBlock, reason: buyBlock },
      };
    };
    return { strike: K, strikePerToken: spt.toString(), notional: usd(notional), call: leg(true), put: leg(false) };
  });
  return {
    market: m.symbol, mint: m.mint, expiry, quotable, size: sizeTokens, sizeRaw: sizeRaw.toString(),
    sharePrice: p.usdPrice, tokenPrice: p.tokenPrice, multiplier: p.mult, priceAgeS: p.ageS,
    iv: iv.iv, ivBid: iv.ivBid, ivSource: iv.source, session: ctx.session, widenedForStaleness: ctx.stale, pricedOffClose: ctx.session === 'closed',
    feeBps, strikeStep: strikeStep(p.usdPrice), unit: 'bid/ask/mark per 1.00000000 raw token in USDC; strike per share',
    status: p.ok ? guardReason : p.reason, rows,
  };
}

/* ---------------- firm quotes ---------------- */
const openBySeries = new Map<string, string>();

function sign(q: Quote) {
  if (!quoter) throw new Unavailable('Quotes are off: QUOTER_SECRET_KEY is not set on the server');
  const msg = encodeQuote(q);
  return signBytes(msg, quoter).then((sig) => ({ msg, sig }));
}
function requireQuoter(st: ChainState) {
  if (!quoter) throw new Unavailable('Quotes are off: QUOTER_SECRET_KEY is not set on the server');
  if (st.config.quoter !== quoter.address) throw new Unavailable(`The server's quoter key ${quoter.address} is not config.quoter (${st.config.quoter}); quotes would fail on chain`);
}

async function respond(q: Quote, extra: Record<string, unknown>, mint: string, user: string, position: string) {
  const { msg, sig } = await sign(q);
  const acc = await positionAccounts({ position, mint, user });
  deskStats.lastQuoteAt = nowS();
  return {
    quote: b64encode(msg), signature: b64encode(sig), quoterPubkey: quoter!.address, quoteId: hex(q.quoteId),
    ed25519IxData: b64encode(ed25519IxData(quoter!.publicKey, sig, msg)),
    programId: PROGRAM_ID, action: q.action, actionName: ACTIONS[q.action], epoch: q.epoch,
    strikePerToken: q.strikePerToken.toString(), sizeRaw: q.sizeRaw.toString(), expiry: Number(q.expiryTs), premiumRaw: q.premium.toString(),
    validUntil: Number(q.validUntil), position, accounts: acc,
    vaults: { positionTokenVault: acc.positionTokenVault, positionUsdcVault: acc.positionUsdcVault, poolUsdcVault: acc.poolUsdcVault, poolTokenVault: acc.poolTokenVault },
    ...extra,
  };
}

function audit(q: Quote, position: string, ip: string, iv: number | null, tokenPrice: number | null, fee: bigint) {
  db?.prepare(`INSERT OR IGNORE INTO quotes_audit (quote_id, wallet, mint, action, strike_per_token, size_raw, expiry_ts, premium, fee, epoch, valid_until, position, ip, iv, token_price, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    hex(q.quoteId), q.wallet, q.mint, q.action, Number(q.strikePerToken), Number(q.sizeRaw), Number(q.expiryTs), Number(q.premium), Number(fee),
    q.epoch, Number(q.validUntil), position, ip, iv, tokenPrice, nowS());
}

export type QuoteReq = { market?: string; action?: unknown; strike?: unknown; expiry?: unknown; size?: unknown; sizeRaw?: unknown; wallet: string; ip: string; position?: string };

export async function firmQuote(req: QuoteReq) {
  const action = actionOf(req.action);
  if (action === 4) return closeQuote(req);
  if (!isPubkey(req.wallet)) throw new QuoteError('Connect a wallet first');
  const st = requireChain();
  requireQuoter(st);
  if (st.config.deskPaused) throw new QuoteError(deskPausedText);
  const m = requireOptionsMarket(req.market);
  const mk = st.markets[m.mint];
  if (!mk?.acct) throw new QuoteError(`${m.symbol} market is not set up on chain`);
  if (!mk.acct.enabled) throw new QuoteError('This market is off for now.');
  const t = nowS();
  const p = marketPrice(m, t);
  if (!p.ok) throw new QuoteError(p.reason!, 503);
  cg.assertOpen(m, t);
  const iv = ivFor(m);
  if (!iv) throw new Unavailable(`No volatility estimate for ${m.symbol}: ${ivMissing(m)}`);

  const expiry = Number(req.expiry);
  if (!Number.isInteger(expiry)) throw new QuoteError('expiry must be a unix time');
  if (!quotableExpiries(st, t).expiries.some((e) => e.ts === expiry)) throw new QuoteError('This expiry is not quoted');
  const sizeRaw = parseSize(req.size, req.sizeRaw);
  if (sizeRaw < mk.acct.minSizeRaw || sizeRaw > mk.acct.maxSizeRaw) {
    throw new QuoteError(`Size must be ${Number(mk.acct.minSizeRaw) / 1e8}–${Number(mk.acct.maxSizeRaw) / 1e8} ${m.symbol}`);
  }
  const K = Number(req.strike);
  if (!Number.isFinite(K) || K <= 0 || !onGrid(K, p.usdPrice) || Math.abs(K / p.usdPrice - 1) > STRIKE_BAND_ACCEPT) throw new QuoteError('Strike not quoted');

  const isCall = action === 0 || action === 2;
  const userBuys = action === 2 || action === 3;
  const sizeTokens = Number(sizeRaw) / 1e8;
  const spt = strikePerTokenOf(K, p.mult);
  const d = twoSided(p.tokenPrice, K * p.mult, (expiry - t) / YEAR, iv.iv, iv.ivBid, isCall, spreadCtx(p));
  const px = userBuys ? d.ask : d.bid;
  const premium = premiumRaw(px, sizeTokens, userBuys ? 'ask' : 'bid');
  if (premium < MIN_PREMIUM) throw new QuoteError('Minimum premium is 0.01 USDC. Raise the size or pick a closer strike.');
  const fee = userBuys ? 0n : feeOf(premium, st.config.feeBps);
  const notional = strikeUsdcOf(spt, sizeRaw);
  const wallet = req.wallet;
  const cents = Math.round(K * 100);
  const series = `${m.mint}:${expiry}:${cents}`;

  // one live quote per option and wallet: asking again replaces it (Vita behaviour)
  const seriesKey = `${wallet}:${series}:${action}`;
  const earlierId = openBySeries.get(seriesKey);
  const er = earlierId ? getReservation(earlierId) : undefined;
  if (er && er.until > t && er.usedSlot === undefined) {
    if (er.out && er.size === sizeRaw && er.until - t > 10) return er.out;
    if (er.walletPremium > 0n) er.replaced = true;
    else dropReservation(er.id);
  }

  const live = liveReservations(t).filter((r) => r.wallet === wallet && !r.replaced);
  if (live.length >= MAX_LIVE_QUOTES) throw new QuoteError('Too many open quotes for this wallet. Wait for them to lapse.');
  if (!userBuys) {
    const used = walletPremium24h(wallet, t);
    const cap = BigInt(Math.round(TAKER_PREMIUM_24H * 1e6));
    if (used + premium > cap) {
      const left = cap > used ? cap - used : 0n;
      throw new QuoteError(left >= MIN_PREMIUM ? `One wallet earns up to ${TAKER_PREMIUM_24H.toFixed(2)} USDC in premiums a day. ${usd(left).toFixed(2)} left, lower the size.` : `You've reached today's limit of ${TAKER_PREMIUM_24H.toFixed(2)} USDC in premiums.`);
    }
    const fromIp = liveReservations(t).filter((r) => r.ip === req.ip && r.walletPremium > 0n).reduce((a, r) => a + r.walletPremium, 0n);
    if (fromIp + premium > cap) throw new QuoteError('Too many open quotes from this connection. Wait for them to lapse.');
  }
  const poolPays = userBuys ? 0n : premium - fee;
  // Derive the position PDA up front so there is no await between the limit check and the reservation that follows it:
  // two concurrent quotes for the same pool must not both pass the check against a ledger that excludes the other.
  const quoteId = new Uint8Array(randomBytes(16));
  const position = await findPosition(quoteId);
  const breach = limitBreach(poolLimits(st, holdingReservations(t, st.slot)), {
    action, mint: m.mint, poolPays, locked: userBuys ? notional : 0n, tokens: action === 2 ? sizeRaw : 0n, notional,
    seriesOpenNotional: seriesNotional(m.mint, expiry, K),
  }, m.symbol);
  if (breach) throw new QuoteError(breach);

  const q: Quote = {
    version: 1, program: PROGRAM_ID, mint: m.mint, action, strikePerToken: spt, sizeRaw, expiryTs: BigInt(expiry), premium, wallet,
    epoch: st.pool.epoch, validUntil: BigInt(t + QUOTE_TTL_S), quoteId, position: ZERO_PUBKEY,
  };
  const res: Reservation = {
    id: hex(quoteId), wallet, ip: req.ip, mint: m.mint, action, position, until: t + QUOTE_TTL_S, poolPays,
    walletPremium: userBuys ? 0n : premium, locked: userBuys ? notional : 0n, tokens: action === 2 ? sizeRaw : 0n, notional, series, size: sizeRaw,
  };
  reserve(res); // hold the capacity now, synchronously right after the check; roll it back if signing fails
  let out;
  try {
    out = await respond(q, {
      market: m.symbol, mint: m.mint, strike: K, size: sizeTokens, premium: usd(premium), fee: usd(fee),
      receive: userBuys ? 0 : usd(premium - fee), pay: userBuys ? usd(premium) : 0, pricePerToken: px, tokenPrice: p.tokenPrice, sharePrice: p.usdPrice,
      multiplier: p.mult, iv: userBuys ? iv.iv : iv.ivBid, notional: usd(notional), counterparty: 'Perqon pool',
    }, m.mint, wallet, position);
  } catch (e) {
    dropReservation(res.id);
    throw e;
  }
  res.out = out;
  openBySeries.set(seriesKey, res.id);
  audit(q, position, req.ip, userBuys ? iv.iv : iv.ivBid, p.tokenPrice, fee);
  return out;
}

/** Close quote (action 4) for an open position of this wallet. The pool buys back what the user holds (fee
 *  charged), or sells back what the user wrote (no fee). Allowed while the desk is paused (INTERFACE: pause stops fill only). */
export async function closeQuote(req: QuoteReq) {
  if (!isPubkey(req.wallet)) throw new QuoteError('Connect a wallet first');
  if (!isPubkey(req.position)) throw new QuoteError('position is required');
  const st = requireChain();
  requireQuoter(st);
  const acc = await getAccount(req.position!);
  if (!acc.value || acc.value.owner !== PROGRAM_ID) throw new QuoteError('Position not found');
  const pos: PositionAcct = decodePosition(acc.value.data);
  if (pos.user !== req.wallet) throw new QuoteError('This price was made for another wallet.');
  if (pos.state !== 0) throw new QuoteError("This position can't do that in its current state.");
  const t = nowS();
  const expiry = Number(pos.expiryTs);
  if (t + Number(st.config.closeCutoffS) >= expiry) throw new QuoteError('Close is no longer available for this position');
  const m = MARKETS.find((x) => x.mint === pos.mint);
  if (!m) throw new QuoteError('Unknown market');
  const p = marketPrice(m, t);
  if (!p.ok) throw new QuoteError(p.reason!, 503);
  const iv = ivFor(m);
  if (!iv) throw new Unavailable(`No volatility estimate for ${m.symbol}: ${ivMissing(m)}`);
  const isCall = pos.isCall === 1;
  const userHolds = pos.poolIsWriter === 1;
  const sizeTokens = Number(pos.sizeRaw) / 1e8;
  const d = twoSided(p.tokenPrice, Number(pos.strikePerToken) / 1e6, (expiry - t) / YEAR, iv.iv, iv.ivBid, isCall, spreadCtx(p));
  const px = userHolds ? d.bid : d.ask;
  const premium = premiumRaw(px, sizeTokens, userHolds ? 'bid' : 'ask');
  // the program refuses a close quote with premium 0 (trade.rs close), so say so now instead of after the user has signed
  if (premium <= 0n) throw new QuoteError('The pool has no bid for this option right now. Hold it to expiry or try again later.');
  const fee = userHolds ? feeOf(premium, st.config.feeBps) : 0n;
  const poolPays = userHolds ? premium - fee : 0n;
  if (poolPays > 0n) {
    const l = poolLimits(st, holdingReservations(t, st.slot));
    if (l.usdcReserved + poolPays > l.freeUsdc) throw new QuoteError("The pool doesn't have enough free USDC.");
  }
  const live = liveReservations(t).filter((r) => r.wallet === req.wallet && !r.replaced);
  if (live.length >= MAX_LIVE_QUOTES) throw new QuoteError('Too many open quotes for this wallet. Wait for them to lapse.');
  const quoteId = new Uint8Array(randomBytes(16));
  const q: Quote = {
    version: 1, program: PROGRAM_ID, mint: pos.mint, action: 4, strikePerToken: pos.strikePerToken, sizeRaw: pos.sizeRaw, expiryTs: pos.expiryTs,
    premium, wallet: req.wallet, epoch: st.pool.epoch, validUntil: BigInt(t + QUOTE_TTL_S), quoteId, position: req.position!,
  };
  const res: Reservation = {
    id: hex(quoteId), wallet: req.wallet, ip: req.ip, mint: pos.mint, action: 4, position: req.position!, until: t + QUOTE_TTL_S,
    poolPays, walletPremium: 0n, locked: 0n, tokens: 0n, notional: 0n, series: `close:${req.position}`, size: pos.sizeRaw,
  };
  const mult0 = f64FromBits(pos.multBits) || 1;
  reserve(res); // hold the capacity now, synchronously right after the check; roll it back if signing fails
  let out;
  try {
    out = await respond(q, {
      market: m.symbol, mint: pos.mint, strike: Number(pos.strikePerToken) / 1e6 / mult0, size: sizeTokens, closeSide: userHolds ? 'pool buys back' : 'pool sells back',
      premium: usd(premium), fee: usd(fee), receive: userHolds ? usd(premium - fee) : 0, pay: userHolds ? 0 : usd(premium),
      pricePerToken: px, tokenPrice: p.tokenPrice, iv: userHolds ? iv.ivBid : iv.iv,
    }, pos.mint, pos.user, req.position!);
  } catch (e) {
    dropReservation(res.id);
    throw e;
  }
  res.out = out;
  audit(q, req.position!, req.ip, userHolds ? iv.ivBid : iv.iv, p.tokenPrice, fee);
  return out;
}

/* ---------------- views ---------------- */
export function limitsView(marketQ?: string, wallet?: string) {
  const st = chainState(30);
  const m = marketQ ? requireOptionsMarket(marketQ) : null;
  const t = nowS();
  const out: any = { pool: null, market: null, wallet: null, status: st ? null : chainHealth.error || 'Pool state not readable' };
  if (st) {
    const l = poolLimits(st, holdingReservations(t, st.slot));
    out.pool = {
      epoch: st.pool.epoch, epochEnd: Number(st.pool.epochEndTs), navStart: usd(l.navStart), deskPaused: !!st.config.deskPaused,
      strikeCap: usd(l.strikeCap), lockedCap: usd(l.lockedCap), lockedUsed: usd(l.lockedUsed), lockedReserved: usd(l.lockedReserved),
      premiumBudget: usd(l.premiumBudget), premiumPaid: usd(l.premiumPaid), premiumReserved: usd(l.premiumReserved),
      freeUsdc: usd(l.freeUsdc), usdcReserved: usd(l.usdcReserved), feeBps: st.config.feeBps,
    };
    if (m) {
      const mk = st.markets[m.mint];
      const inv = l.inventory[m.mint];
      out.market = mk?.acct ? {
        market: m.symbol, enabled: !!mk.acct.enabled, minSize: Number(mk.acct.minSizeRaw) / 1e8, maxSize: Number(mk.acct.maxSizeRaw) / 1e8, step: 0.01,
        inventory: Number(inv.total) / 1e8, inventoryReserved: Number(inv.reserved) / 1e8, callsWritten: Number(mk.acct.writtenCallsRaw) / 1e8, openInterest: Number(mk.acct.oiRaw) / 1e8,
      } : { market: m.symbol, enabled: false, status: 'market account not found on chain' };
    }
  }
  if (wallet) {
    if (!isPubkey(wallet)) throw new QuoteError('not a Solana address');
    const used = walletPremium24h(wallet, t);
    const live = liveReservations(t).filter((r) => r.wallet === wallet && !r.replaced);
    out.wallet = { premium24hLimit: TAKER_PREMIUM_24H, premium24hUsed: usd(used), premium24hLeft: Math.max(0, TAKER_PREMIUM_24H - usd(used)), liveQuotes: live.length, maxLiveQuotes: MAX_LIVE_QUOTES };
  }
  return out;
}

/** Model value of an open position for its holder, per INTERFACE units. */
export function modelValue(pos: { mint: string; isCall: boolean; strikePerToken: bigint; sizeRaw: bigint; expiryTs: number }) {
  const m = MARKETS.find((x) => x.mint === pos.mint);
  if (!m) return null;
  const p = marketPrice(m);
  const iv = ivFor(m);
  if (!Number.isFinite(p.tokenPrice) || !iv) return null;
  const years = Math.max(0, pos.expiryTs - nowS()) / YEAR;
  const g = twoSided(p.tokenPrice, Number(pos.strikePerToken) / 1e6, years, iv.iv, iv.ivBid, pos.isCall, spreadCtx(p));
  return { mark: g.mark * (Number(pos.sizeRaw) / 1e8), bid: g.bid * (Number(pos.sizeRaw) / 1e8), ask: g.ask * (Number(pos.sizeRaw) / 1e8), tokenPrice: p.tokenPrice, iv: iv.iv };
}
