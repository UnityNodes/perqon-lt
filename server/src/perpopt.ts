// Perpetual (everlasting) capped-call desk. Mark = Black-Scholes fair value at an
// effective tenor; funding = mark − intrinsic per day (Paradigm everlasting options).
// The quoter signs the perp quote (open), the mark (funding) and the spot (settle);
// the program does only `mark − intrinsic` and the capped payout. See INTERFACE.md.
import { randomBytes } from 'node:crypto';
import { QuoteError, Unavailable, PROGRAM_ID, QUOTE_TTL_S, findMarket, type MarketDef } from './config.ts';
import { bs } from './pricing.ts';
import { marketPrice } from './prices.ts';
import { ivFor, ivMissing } from './vol.ts';
import { cg } from './coingecko.ts';
import { chainState } from './risk.ts';
import {
  encodePerpQuote, perpEd25519IxData, perpEd25519Instruction, findPerpPosition, findPerpBook, decodePerpPosition, decodePerpBook,
  PERP_KIND, PERP_FUNDING_PERIOD_S, ZERO_PUBKEY, type PerpQuote, type PerpPositionAcct,
} from './program.ts';
import { getAccount, getProgramAccounts, tokenAmount } from './rpc.ts';
import { signBytes, b64encode, b58decode, hex, isPubkey, type Ed25519Key } from './keys.ts';

const nowS = () => Math.floor(Date.now() / 1000);
const toRaw = (usd: number) => BigInt(Math.max(0, Math.round(usd * 1e6)));
const usd = (raw: bigint) => Number(raw) / 1e6;

// Effective tenor of the everlasting call. Daily funding (D=1) ⇒ mean maturity ≈ 2 days.
export const PERP_EFF_DAYS = 2;
const EFF_YEARS = PERP_EFF_DAYS / 365;

let quoter: Ed25519Key | null = null;
export function initPerp(q: Ed25519Key | null) {
  quoter = q;
}
export const perpReady = () => !!quoter;

function requireChain() {
  const st = chainState();
  if (!st) throw new QuoteError('Desk is starting up, try again in a moment', 503);
  return st;
}
function requireQuoter() {
  if (!quoter) throw new QuoteError('The desk price key is not loaded', 503);
  return quoter;
}

/** Per-token figures (USDC raw) for a market right now: spot and the model mark for a strike. */
function priceFor(m: MarketDef, strikeShare: number, t: number) {
  const p = marketPrice(m, t);
  if (!p.ok) throw new QuoteError(p.reason!, 503);
  const iv = ivFor(m);
  if (!iv) throw new Unavailable(`No volatility estimate for ${m.symbol}: ${ivMissing(m)}`);
  const spotPt = p.tokenPrice; // USDC per 1.0 token
  const strikePt = strikeShare * p.mult; // same per-token space
  const mark = bs(spotPt, strikePt, EFF_YEARS, iv.iv, true).price;
  return { spotPt, strikePt, markPt: mark, usdPrice: p.usdPrice, iv: iv.iv };
}

async function sign(pq: PerpQuote) {
  const q = requireQuoter();
  const msg = encodePerpQuote(pq);
  const sig = await signBytes(msg, q);
  return {
    quote: b64encode(msg),
    signature: b64encode(sig),
    quoterPubkey: q.address,
    ed25519IxData: b64encode(perpEd25519IxData(q.publicKey, sig, msg)),
  };
}

/** Open quote for a perpetual capped call. The cap equals the current notional per
 *  token, so the book reserves the full notional — solvent like a covered call. */
export async function perpOpenQuote(req: { wallet?: string; market?: string; strike?: unknown; size?: unknown }) {
  if (!isPubkey(req.wallet)) throw new QuoteError('Connect a wallet first');
  const st = requireChain();
  if (st.config.deskPaused) throw new QuoteError('Desk is paused by our team.');
  const m = findMarket(req.market ?? '');
  if (!m) throw new QuoteError('Unknown market');
  const t = nowS();
  const K = Number(req.strike);
  if (!Number.isFinite(K) || K <= 0) throw new QuoteError('Pick a strike');
  const sizeTokens = Number(req.size);
  if (!Number.isFinite(sizeTokens) || sizeTokens <= 0) throw new QuoteError('Pick a size');
  const sizeRaw = BigInt(Math.round(sizeTokens * 1e8));

  cg.assertOpen(m, t);
  const pr = priceFor(m, K, t);
  if (Math.abs(K / pr.usdPrice - 1) > 0.5) throw new QuoteError('Strike is too far from the price');
  const strikePerToken = toRaw(pr.strikePt);
  const capPerToken = toRaw(pr.spotPt); // reserve = cap×size = current notional
  const markPerToken = toRaw(pr.markPt);
  const quoteId = new Uint8Array(randomBytes(16));
  const position = await findPerpPosition(quoteId);

  const pq: PerpQuote = {
    version: 1, program: PROGRAM_ID, mint: m.mint, kind: PERP_KIND.open,
    strikePerToken, capPerToken, sizeRaw, markPerToken, spotPerToken: toRaw(pr.spotPt),
    wallet: req.wallet!, validUntil: BigInt(t + QUOTE_TTL_S), quoteId, position: ZERO_PUBKEY,
  };
  const signed = await sign(pq);
  const dailyFunding = usd(fundingDue(markPerToken, intrinsicPt(toRaw(pr.spotPt), strikePerToken, capPerToken), sizeRaw, PERP_FUNDING_PERIOD_S));
  return {
    ...signed, quoteId: hex(quoteId), position,
    market: m.symbol, mint: m.mint, strike: K, size: sizeTokens, sharePrice: pr.usdPrice,
    markPerToken: pr.markPt, spotPerToken: pr.spotPt, capPerToken: pr.spotPt,
    reserved: usd(strikeUsdcOf(capPerToken, sizeRaw)), dailyFundingAtOpen: dailyFunding, iv: pr.iv, counterparty: 'Perqon perp book',
  };
}

/** Settle quote: signs the current spot for a position the wallet holds. */
export async function perpSettleQuote(req: { wallet?: string; position?: string }) {
  if (!isPubkey(req.wallet)) throw new QuoteError('Connect a wallet first');
  if (!isPubkey(req.position)) throw new QuoteError('Which position?');
  const st = requireChain();
  const acct = await loadPosition(req.position!);
  if (!acct) throw new QuoteError('Position not found');
  if (acct.owner !== req.wallet) throw new QuoteError('This position belongs to another wallet');
  if (acct.state !== 0) throw new QuoteError('This position is already closed');
  const m = marketByMint(acct.mint);
  if (!m) throw new QuoteError('Unknown market for this position');
  const t = nowS();
  const p = marketPrice(m, t);
  if (!p.ok) throw new QuoteError(p.reason!, 503);
  const spotPerToken = toRaw(p.tokenPrice);
  const iv = ivFor(m);
  if (!iv) throw new QuoteError('The funding price is not available right now. Try again in a minute; your position is safe.', 503);
  const markPerToken = toRaw(bs(p.tokenPrice, Number(acct.strikePerToken) / 1e6, EFF_YEARS, iv.iv, true).price);
  const pq: PerpQuote = {
    version: 1, program: PROGRAM_ID, mint: acct.mint, kind: PERP_KIND.settle,
    strikePerToken: acct.strikePerToken, capPerToken: acct.capPerToken, sizeRaw: acct.sizeRaw,
    markPerToken, spotPerToken, wallet: req.wallet!, validUntil: BigInt(t + QUOTE_TTL_S),
    quoteId: acct.quoteId, position: req.position!,
  };
  const signed = await sign(pq);
  const intrinsic = intrinsicPt(spotPerToken, acct.strikePerToken, acct.capPerToken);
  const payout = strikeUsdcOf(intrinsic, acct.sizeRaw);
  const owed = fundingDue(markPerToken, intrinsic, acct.sizeRaw, Math.max(0, t - acct.lastFundingTs), true);
  const marginBack = acct.margin > owed ? acct.margin - owed : 0n;
  return { ...signed, position: req.position, payout: usd(payout), marginBack: usd(marginBack), fundingOwed: usd(owed < acct.margin ? owed : acct.margin), sharePrice: p.usdPrice };
}

/** A signed funding mark for the keeper: returns the ed25519 instruction data for one position. */
export async function perpFundingSigned(acct: PerpPositionAcct) {
  const m = marketByMint(acct.mint);
  if (!m) return null;
  const t = nowS();
  const p = marketPrice(m, t);
  if (!p.ok) return null;
  const iv = ivFor(m);
  if (!iv) return null; // no funding charge off a fabricated vol; wait for a real estimate (same refusal as opening, priceFor)
  const spotPerToken = toRaw(p.tokenPrice);
  const markPerToken = toRaw(bs(p.tokenPrice, Number(acct.strikePerToken) / 1e6, EFF_YEARS, iv.iv, true).price);
  const pq: PerpQuote = {
    version: 1, program: PROGRAM_ID, mint: acct.mint, kind: PERP_KIND.funding,
    strikePerToken: acct.strikePerToken, capPerToken: acct.capPerToken, sizeRaw: acct.sizeRaw,
    markPerToken, spotPerToken, wallet: ZERO_PUBKEY, validUntil: BigInt(t + QUOTE_TTL_S),
    quoteId: acct.quoteId, position: await findPerpPosition(acct.quoteId),
  };
  const dt = t - acct.lastFundingTs;
  const intrinsic = intrinsicPt(spotPerToken, acct.strikePerToken, acct.capPerToken);
  if (dt > 0 && markPerToken > intrinsic && fundingDue(markPerToken, intrinsic, acct.sizeRaw, dt) === 0n) return { skip: true as const };
  const q = requireQuoter();
  const msg = encodePerpQuote(pq);
  const sig = await signBytes(msg, q);
  return { skip: false as const, ed25519Ix: perpEd25519Instruction(q.publicKey, sig, msg), markPerToken, spotPerToken };
}

// ---------------------------------------------------------------- math (mirrors the program)

export const intrinsicPt = (spot: bigint, strike: bigint, cap: bigint) => {
  const i = spot > strike ? spot - strike : 0n;
  return i < cap ? i : cap;
};
export const strikeUsdcOf = (perToken: bigint, sizeRaw: bigint) => (perToken * sizeRaw) / 100_000_000n;
export function fundingDue(markPt: bigint, intrinsic: bigint, sizeRaw: bigint, dt: number, roundUp = false) {
  if (dt <= 0) return 0n;
  const extrinsic = markPt > intrinsic ? markPt - intrinsic : 0n;
  const den = 100_000_000n * BigInt(PERP_FUNDING_PERIOD_S);
  const num = extrinsic * sizeRaw * BigInt(dt);
  return roundUp ? (num + den - 1n) / den : num / den;
}

// ---------------------------------------------------------------- chain reads

const marketByMint = (mint: string) => findMarket(mint);

export async function loadPosition(address: string): Promise<PerpPositionAcct | null> {
  const acc = await getAccount(address);
  if (!acc.value?.data?.length) return null;
  try {
    return decodePerpPosition(acc.value.data);
  } catch {
    return null;
  }
}

export async function loadBook() {
  const addr = await findPerpBook();
  const acc = await getAccount(addr);
  if (!acc.value?.data?.length) return null;
  try {
    const book = decodePerpBook(acc.value.data);
    const vault = await getAccount(book.usdcVault);
    const vaultAmount = tokenAmount(vault.value);
    return { address: addr, ...book, vaultAmount, free: book.freeUsdc(vaultAmount) };
  } catch {
    return null;
  }
}

/** Perp positions, optionally for one wallet (memcmp on owner at offset 20). */
export async function listPositions(wallet?: string): Promise<(PerpPositionAcct & { address: string })[]> {
  const memcmp = wallet && isPubkey(wallet) ? [{ offset: 20, bytes: b58decode(wallet) }] : [];
  const rows = await getProgramAccounts(PROGRAM_ID, { dataSize: 156, memcmp });
  const out: (PerpPositionAcct & { address: string })[] = [];
  for (const r of rows) {
    try {
      out.push({ address: r.pubkey, ...decodePerpPosition(r.data) });
    } catch {
      /* skip */
    }
  }
  return out;
}

/** Open perp positions (state 0), for the keeper's funding sweep. */
export async function listOpenPositions() {
  return (await listPositions()).filter((p) => p.state === 0);
}

// ---------------------------------------------------------------- views for the UI

/** Live mark for a position's strike right now (USDC per 1.0 token), or null if no price. */
function markNow(mint: string, strikePerToken: bigint, t: number) {
  const m = marketByMint(mint);
  if (!m) return null;
  const p = marketPrice(m, t);
  if (!p.ok) return null;
  const iv = ivFor(m);
  const markPt = iv ? toRaw(bs(p.tokenPrice, Number(strikePerToken) / 1e6, EFF_YEARS, iv.iv, true).price) : null;
  return { spotPt: toRaw(p.tokenPrice), markPt, usdPrice: p.usdPrice, iv: iv ? iv.iv : null, symbol: m.symbol };
}

/** Positions for the UI: live intrinsic, mark, funding owed since last charge, and the payout if settled now. */
export async function perpPositionsView(wallet?: string) {
  const t = nowS();
  const rows = await listPositions(wallet);
  return rows.map((p) => {
    const live = markNow(p.mint, p.strikePerToken, t);
    const spotPt = live?.spotPt ?? 0n;
    const markPt = live?.markPt ?? null; // null when there is no fresh vol: show mark and funding as unknown, never off a fabricated vol
    const intrinsic = intrinsicPt(spotPt, p.strikePerToken, p.capPerToken);
    const dtOwed = p.state === 0 ? Math.max(0, t - p.lastFundingTs) : 0;
    const fundingOwed = markPt == null ? null : fundingDue(markPt, intrinsic, p.sizeRaw, dtOwed);
    const payout = strikeUsdcOf(intrinsic, p.sizeRaw); // intrinsic is spot-only, so the payout is honest even without vol
    return {
      position: p.address, market: live?.symbol ?? null, mint: p.mint, state: p.stateName,
      strike: Number(p.strikePerToken) / 1e6, cap: Number(p.capPerToken) / 1e6, size: Number(p.sizeRaw) / 1e8,
      margin: usd(p.margin), reserved: usd(p.reserved), fundingPaid: usd(p.fundingPaid),
      spot: live?.usdPrice ?? null, markPerToken: markPt == null ? null : Number(markPt) / 1e6, spotPerToken: live ? Number(spotPt) / 1e6 : null,
      payoutIfSettledNow: usd(payout),
      fundingOwedNow: fundingOwed == null ? null : usd(fundingOwed), fundingPerDay: markPt == null ? null : usd(fundingDue(markPt, intrinsic, p.sizeRaw, PERP_FUNDING_PERIOD_S)),
      marginAfterOwed: fundingOwed == null ? usd(p.margin) : usd(p.margin > fundingOwed ? p.margin - fundingOwed : 0n),
      openedTs: p.openedTs, lastFundingTs: p.lastFundingTs, closedTs: p.closedTs || null, iv: live?.iv ?? null,
    };
  });
}

/** Perp book state for the UI (vault, reserve, margin, free collateral). */
export async function perpBookView() {
  const book = await loadBook();
  if (!book) return { exists: false, ready: perpReady() };
  return {
    exists: true, ready: perpReady(), address: book.address,
    openCount: book.openCount, totalCount: Number(book.totalCount),
    vaultUsdc: usd(book.vaultAmount), reserved: usd(book.collateralReserved), marginHeld: usd(book.marginHeld), free: usd(book.free),
    usdcVault: book.usdcVault,
  };
}
