// HTTP API for the site (docs/04_КОД.md §3.4) on node:http. JSON everywhere; bigint as strings.
// Every endpoint answers with real data or an explicit error / empty state; nothing is filled in.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import {
  MARKETS, PROGRAM_ID, USDC_MINT, NETWORK, CORS_ORIGINS, CLIENT_IP_HEADER, QUOTE_AUTH, RPC_IS_PUBLIC, QUOTE_TTL_S, TAKER_PREMIUM_24H, MAX_LIVE_QUOTES,
  PHOENIX_BUILDER_AUTHORITY, PHOENIX_FEE_COLLECTOR_TRADER, QuoteError, Unavailable, findMarket,
} from './config.ts';
import type { DB } from './db.ts';
import { toJson } from './db.ts';
import { sessionAt, dayInfo, nextOpen } from './calendar.ts';
import { marketPrice, jupPrice, mintState, priceHealth } from './prices.ts';
import { cg } from './coingecko.ts';
import { multiplierBlackout } from './mint.ts';
import { volState } from './vol.ts';
import { chainState, chainHealth, poolLimits, holdingReservations } from './risk.ts';
import { optionChain, firmQuote, limitsView, quotableExpiries, modelValue, quoterPubkey, deskStats } from './quotes.ts';
import { perpOpenQuote, perpSettleQuote, perpPositionsView, perpBookView, perpReady, PERP_EFF_DAYS } from './perpopt.ts';
import { requireSession, sessionMessage, SESSION_S } from './session.ts';
import * as phx from './phoenix.ts';
import { spotOrder, spotExecute, swapEnabled, jupiterKeyed, tokenIcon, lendTokens, lendPosition, lendBody, lendBuild } from './jupiter.ts';
import { leaderboard, hallOfFame, referralView, referralTerms, bindReferral, notePerpTx, indexerHealth, referralMessage } from './indexer.ts';
import { keeperHealth, windowEnd, itm, findSnapshot } from './keeper.ts';
import { getProgramAccounts, getMultipleAccounts, rpcStats } from './rpc.ts';
import {
  decodePosition, decodeEpoch, decodeMember, findMember, findEpoch, findProgramData, ACCOUNT_SIZES, STATES, ACTIONS, f64FromBits,
} from './program.ts';
import { isPubkey, b58decode } from './keys.ts';
import { createFaucet, type Faucet } from './faucet.ts';

/** `faucet` is the devnet faucet (faucet.ts); without it POST /api/faucet answers 503 with the reason. */
export type ApiCtx = { db: DB; startedAt: number; faucet?: Faucet };
const nowS = () => Math.floor(Date.now() / 1000);
const usd = (x: bigint | number) => Number(x) / 1e6;

/* ---------------- tiny router ---------------- */
type Req = { method: string; path: string; query: URLSearchParams; params: Record<string, string>; body: any; ip: string; raw: IncomingMessage };
type Handler = (r: Req) => Promise<unknown> | unknown;
type RawResult = { __raw: true; status: number; type: string; body: string | Buffer; cache?: string };
const routes: { method: string; re: RegExp; keys: string[]; h: Handler }[] = [];
function route(method: string, pattern: string, h: Handler) {
  const keys: string[] = [];
  const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_m, k) => (keys.push(k), '([^/]+)')) + '$');
  routes.push({ method, re, keys, h });
}
const raw = (status: number, body: string | Buffer, type = 'application/json'): RawResult => ({ __raw: true, status, type, body });

/* ---------------- rate limits ---------------- */
const hits = new Map<string, number[]>();
function rateLimit(ip: string, bucket: string, max: number, windowMs = 60_000) {
  const k = `${bucket}:${ip}`;
  const t = Date.now();
  const recent = (hits.get(k) || []).filter((x) => t - x < windowMs);
  if (recent.length >= max) throw new QuoteError('Too many requests. Wait a minute.', 429);
  recent.push(t);
  hits.delete(k);
  hits.set(k, recent);
  if (hits.size > 20_000) for (const old of hits.keys()) { hits.delete(old); if (hits.size <= 15_000) break; }
}
function clientIp(req: IncomingMessage) {
  const h = CLIENT_IP_HEADER ? req.headers[CLIENT_IP_HEADER] : undefined;
  const v = Array.isArray(h) ? h[0] : h;
  return ipKey((v ? v.split(',').pop()!.trim() : '') || req.socket.remoteAddress || 'unknown');
}
export function ipKey(raw: string): string {
  let ip = String(raw ?? '').trim();
  if (!ip || ip.length > 64) return 'unknown';
  const bracket = ip.match(/^\[([^\]]+)\](?::\d+)?$/);
  if (bracket) ip = bracket[1];
  else if (/^\d+\.\d+\.\d+\.\d+:\d+$/.test(ip)) ip = ip.slice(0, ip.lastIndexOf(':'));
  ip = ip.replace(/%.*$/, '');
  if (!ip.includes(':')) return ip;
  const dotted = ip.match(/^(?:0{1,4}:){5}ffff:(\d+\.\d+\.\d+\.\d+)$|^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  if (dotted) return dotted[1] || dotted[2];
  const hex = ip.match(/^(?:(?:0{1,4}:){5}|::)ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
  if (hex) {
    const n = (parseInt(hex[1], 16) << 16) | parseInt(hex[2], 16);
    return [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
  }
  const [head, tail] = ip.split('::');
  const h = head ? head.split(':') : [];
  const tl = tail ? tail.split(':') : [];
  const parts = ip.includes('::') ? [...h, ...Array(Math.max(0, 8 - h.length - tl.length)).fill('0'), ...tl] : h;
  return parts.slice(0, 4).map((x) => x.toLowerCase().replace(/^0+(?=.)/, '')).join(':') + '::/64';
}

/* ---------------- small caches ---------------- */
const memo = new Map<string, { at: number; v: Promise<any> }>();
function cached<T>(key: string, ttlMs: number, f: () => Promise<T>): Promise<T> {
  const e = memo.get(key);
  if (e && Date.now() - e.at < ttlMs) return e.v;
  const v = f();
  memo.set(key, { at: Date.now(), v });
  v.catch(() => memo.delete(key));
  if (memo.size > 5000) memo.clear();
  return v;
}

export function buildRoutes(ctx: ApiCtx) {
  const { db } = ctx;
  const faucet = ctx.faucet ?? createFaucet({ db, key: null });

  route('GET', '/api/health', () => {
    const st = chainState(60);
    return {
      ok: true, now: nowS(), uptimeS: nowS() - ctx.startedAt, network: NETWORK, programId: PROGRAM_ID,
      rpc: { public: RPC_IS_PUBLIC, calls: rpcStats.calls, errors: rpcStats.errors, lastError: rpcStats.lastError || null, warning: RPC_IS_PUBLIC ? 'SOLANA_RPC_URL not set: public RPC, read-mostly, rate-limited' : null },
      prices: { jupiterAgeS: priceHealth.jupiterOkAt ? nowS() - priceHealth.jupiterOkAt : null, jupiterError: priceHealth.jupiterError || null, mintsAgeS: priceHealth.mintsOkAt ? nowS() - priceHealth.mintsOkAt : null, mintsError: priceHealth.mintsError || null },
      chain: { ok: !!st, ageS: chainHealth.okAt ? nowS() - chainHealth.okAt : null, error: chainHealth.error || null },
      quoter: { configured: !!quoterPubkey(), pubkey: quoterPubkey(), matchesConfig: st ? st.config.quoter === quoterPubkey() : null, auth: QUOTE_AUTH },
      keeper: { ...keeperHealth },
      indexer: { ...indexerHealth },
      phoenix: { okAgeS: phx.phoenixHealth.okAt ? Math.floor((Date.now() - phx.phoenixHealth.okAt) / 1000) : null, lastError: phx.phoenixHealth.lastError || null, builderConfigured: phx.builderConfigured() },
      spot: { enabled: swapEnabled(), keyed: jupiterKeyed() },
      faucet: faucet.status(),
      vol: volState(),
      coingecko: { mode: cg.mode, plan: cg.plan, error: cg.snapshot().error },
    };
  });

  route('GET', '/api/coingecko', () => cg.snapshot());

  route('GET', '/api/config', async () => {
    const st = chainState(60);
    return {
      network: NETWORK, programId: PROGRAM_ID, usdcMint: USDC_MINT, faucet: faucet.status().usable, programData: await findProgramData(),
      config: st?.configAddr ?? null, pool: st?.poolAddr ?? null, poolUsdcVault: st?.poolUsdcVault ?? null,
      markets: MARKETS.map((m) => ({ symbol: m.symbol, ticker: m.ticker, name: m.name, mint: m.mint, options: m.options, market: st?.markets[m.mint]?.address ?? null, poolTokenVault: st?.markets[m.mint]?.poolTokenVault ?? null })),
      quoteTtlS: QUOTE_TTL_S, sizeStep: 0.01, premium24hLimit: TAKER_PREMIUM_24H, maxLiveQuotes: MAX_LIVE_QUOTES,
      quoteAuth: QUOTE_AUTH, sessionTtlS: SESSION_S, sessionMessageExample: sessionMessage('<wallet base58>', PROGRAM_ID, 1796300000),
      referralMessageFormat: referralMessage('<code>', '<wallet base58>', '<nonce>'),
      phoenix: { builderAuthority: PHOENIX_BUILDER_AUTHORITY || null, feeCollectorTrader: PHOENIX_FEE_COLLECTOR_TRADER || null },
    };
  });

  route('GET', '/api/session', async () => {
    const t = Date.now();
    const s = sessionAt(t);
    const st = chainState(60);
    const day = dayInfo(t, st ? Number(st.config.exerciseWindowS) : 3600);
    let phoenix: any = null;
    try {
      const m = await phx.market('NVDA');
      phoenix = m ? { calendar: m.metadata?.calendar?.id ?? null, nextMarketTransitionUtc: m.metadata?.calendar?.nextMarketTransitionUtc ?? null, marketStatus: m.marketStatus ?? null, isAfterHours: m.commodityMetadata?.isAfterHours ?? null } : null;
    } catch (e: any) {
      phoenix = { error: e.message };
    }
    return {
      now: Math.floor(t / 1000), session: s.session, label: s.label, earlyClose: s.earlyClose,
      closesAt: s.closesAt ? Math.floor(s.closesAt / 1000) : null, opensAt: s.opensAt ? Math.floor(s.opensAt / 1000) : Math.floor(nextOpen(t) / 1000),
      bellInS: s.closesAt ? Math.floor((s.closesAt - t) / 1000) : null, day,
      exerciseWindowS: st ? Number(st.config.exerciseWindowS) : null, phoenix,
    };
  });

  route('GET', '/api/markets', async () => {
    const st = chainState(60);
    let perps: Set<string> | null = null;
    let perpsError: string | null = null;
    try {
      perps = new Set((await phx.markets()).map((m) => m.symbol));
    } catch (e: any) {
      perpsError = e.message;
    }
    const t = nowS();
    return MARKETS.map((m) => {
      const jp = jupPrice(m.mint);
      const ms = mintState(m.mint);
      const p = marketPrice(m, t);
      const bo = ms ? multiplierBlackout(ms.info, t) : null;
      const guardReason = cg.blockReason(m, t);
      return {
        symbol: m.symbol, ticker: m.ticker, name: m.name, mint: m.mint,
        xstockPrice: jp?.p.usdPrice ?? null, stockPrice: jp?.p.stockData?.price ?? null, stockPriceUpdatedAt: jp?.p.stockData?.updatedAt ?? null,
        change24hPct: jp?.p.priceChange24h ?? null, priceAgeS: jp ? t - jp.at : null,
        multiplier: Number.isFinite(p.mult) ? p.mult : null, multiplierSource: ms ? 'chain' : null,
        nextMultiplier: ms?.info.scaled ? { value: ms.info.scaled.newMultiplier, effectiveAt: ms.info.scaled.newMultiplierEffectiveTs } : null,
        tokenPrice: Number.isFinite(p.tokenPrice) ? p.tokenPrice : null,
        paused: ms?.info.paused ?? null, transferHook: ms ? ms.info.hookProgram : null, multiplierBlackout: bo?.blackout ?? null, blackoutResumesAt: bo?.resumesAt ?? null,
        options: m.options ? { listed: true, enabledOnChain: st ? !!st.markets[m.mint]?.acct?.enabled : null, quoting: p.ok && !guardReason && !!st && !!st.markets[m.mint]?.acct?.enabled && !st.config.deskPaused, reason: p.ok ? guardReason : p.reason } : { listed: false },
        perps: perps ? perps.has(m.ticker) : null, perpsError,
        spot: swapEnabled(),
      };
    });
  });

  route('GET', '/api/expiries', (r) => {
    const st = chainState(60);
    if (r.query.get('market') && !findMarket(r.query.get('market'))) throw new QuoteError('Unknown market');
    const ex = quotableExpiries(st);
    return { epoch: st?.pool.epoch ?? null, epochEnd: ex.epochEnd, source: ex.source, expiries: ex.expiries };
  });

  route('GET', '/api/limits', (r) => limitsView(r.query.get('market') || undefined, r.query.get('wallet') || undefined));

  route('GET', '/api/chain', (r) => optionChain({ market: r.query.get('market') || undefined, expiry: r.query.get('expiry') || undefined, size: r.query.get('size') ?? undefined, sizeRaw: r.query.get('sizeRaw') ?? undefined }));

  route('POST', '/api/quote', async (r) => {
    rateLimit(r.ip, 'quote', 30);
    if (!quoterPubkey()) throw new Unavailable('Quotes are off: QUOTER_SECRET_KEY is not set on the server');
    const b = r.body || {};
    const wallet = String(b.wallet || '');
    if (QUOTE_AUTH === 'required') await requireSession(wallet, b.auth);
    return firmQuote({ market: b.market, action: b.action, strike: b.strike, expiry: b.expiry, size: b.size, sizeRaw: b.sizeRaw, wallet, ip: r.ip, position: b.position });
  });

  route('GET', '/api/positions/:wallet', async (r) => {
    const w = r.params.wallet;
    if (!isPubkey(w)) throw new QuoteError('not a Solana address');
    const accts = await cached(`pos:${w}`, 5_000, () => getProgramAccounts(PROGRAM_ID, { dataSize: ACCOUNT_SIZES.position, memcmp: [{ offset: 56, bytes: b58decode(w) }] }));
    const st = chainState(60);
    const windowS = st ? Number(st.config.exerciseWindowS) : 3600, graceS = st ? Number(st.config.pauseGraceS) : 86400, cutoffS = st ? Number(st.config.closeCutoffS) : 900;
    const t = nowS();
    const rows = accts.map(({ pubkey, data }) => {
      const p = decodePosition(data);
      const db0 = db.prepare('SELECT fill_sig, close_sig, exercise_sig, settle_sig, collect_sig, short_vault FROM positions WHERE position = ?').get(pubkey) as any;
      const m = MARKETS.find((x) => x.mint === p.mint);
      const mult0 = f64FromBits(p.multBits) || 1;
      const expiry = Number(p.expiryTs);
      const wEnd = windowEnd(p, windowS, graceS);
      const state = STATES[p.state] ?? `state ${p.state}`;
      const userHolds = p.poolIsWriter === 1;
      const inWindow = t >= expiry && t <= wEnd;
      let pill = state as string;
      if (p.state === 0) {
        if (p.pauseSeen && p.resumeTs === 0n) pill = 'Paused by issuer · window extended';
        else if (inWindow) pill = `Exercise window · ${Math.max(0, Math.ceil((wEnd - t) / 60))}m left`;
        else if (t < expiry && dayInfo(t * 1000).key === dayInfo(expiry * 1000).key) pill = `Expiring today · ${new Date(expiry * 1000).toLocaleTimeString('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: '2-digit' })} ET`;
        else if (t > wEnd) pill = 'Window passed · awaiting collect';
      } else if (p.state === 1) pill = 'Exercised · awaiting settle';
      const mv = p.state === 0 && t < expiry ? modelValue({ mint: p.mint, isCall: !!p.isCall, strikePerToken: p.strikePerToken, sizeRaw: p.sizeRaw, expiryTs: expiry }) : null;
      const fee = st?.config.feeBps ?? null;
      const closeValue = mv && t < expiry - cutoffS ? (userHolds ? { receive: fee !== null ? mv.bid * (1 - fee / 10000) : null, model: mv.mark } : { pay: mv.ask, model: mv.mark }) : null;
      const tp = m ? marketPrice(m, t).tokenPrice : NaN;
      return {
        position: pubkey, market: m?.symbol ?? null, mint: p.mint, action: ACTIONS[p.action], isCall: !!p.isCall,
        role: userHolds ? 'holder' : 'writer', counterparty: 'Perqon pool', state, pill,
        strike: Number(p.strikePerToken) / 1e6 / mult0, strikePerToken: p.strikePerToken.toString(), multiplierAtOpen: mult0,
        size: Number(p.sizeRaw) / 1e8, sizeRaw: p.sizeRaw.toString(), strikeUsdc: usd(p.strikeUsdc), premium: usd(p.premium), fee: usd(p.fee),
        collateralRecorded: p.collateralRecorded.toString(), epoch: p.epoch,
        expiry, windowEnd: Number.isFinite(wEnd) ? wEnd : null, closeBy: expiry - cutoffS, openedTs: Number(p.openedTs),
        exercisedTs: Number(p.exercisedTs) || null, closedTs: Number(p.closedTs) || null, pauseSeen: !!p.pauseSeen, resumeTs: Number(p.resumeTs) || null,
        tokenVault: p.tokenVault, usdcVault: p.usdcVault,
        itmPct: Number.isFinite(tp) ? itm(p, tp) * 100 : null, modelValue: mv?.mark ?? null, closeValue,
        actions: {
          close: p.state === 0 && t < expiry - cutoffS,
          exercise: p.state === 0 && userHolds && inWindow,
          collect: p.state === 0 && t > wEnd,
          settle: p.state === 1,
        },
        tx: db0 ? { fill: db0.fill_sig, close: db0.close_sig, exercise: db0.exercise_sig, settle: db0.settle_sig, collect: db0.collect_sig, shortVault: !!db0.short_vault } : null,
      };
    });
    rows.sort((a, b) => b.openedTs - a.openedTs);
    return { wallet: w, source: 'chain (getProgramAccounts) + indexer signatures', positions: rows };
  });

  route('GET', '/api/pool', async () => {
    const st = chainState(60);
    if (!st) throw new Unavailable(chainHealth.error || 'Pool state not readable');
    const p = st.pool, c = st.config;
    const l = poolLimits(st, holdingReservations());
    // estimate of the epoch result: everything the pool owns, marked to market/model, minus nav_start
    const t = nowS();
    const open = db.prepare("SELECT * FROM positions WHERE epoch = ? AND state IN ('Open', 'Exercised')").all(p.epoch) as any[];
    let inventoryValue = 0, collateralValue = 0, optionValue = 0, exercisedValue = 0, missing = 0;
    for (const m of MARKETS.filter((x) => st.markets[x.mint])) {
      const tp = marketPrice(m, t).tokenPrice;
      if (Number.isFinite(tp)) inventoryValue += (Number(st.markets[m.mint].inventory) / 1e8) * tp;
      else if (st.markets[m.mint].inventory > 0n) missing++;
    }
    for (const r of open) {
      const m = MARKETS.find((x) => x.mint === r.mint);
      const tp = m ? marketPrice(m, t).tokenPrice : NaN;
      if (!Number.isFinite(tp)) { missing++; continue; }
      const size = r.size_raw / 1e8, strikeUsdc = Math.floor((r.strike_per_token * r.size_raw) / 1e8) / 1e6;
      const poolWrote = r.pool_is_writer === 1;
      if (r.state === 'Open') {
        const mv = modelValue({ mint: r.mint, isCall: !!r.is_call, strikePerToken: BigInt(r.strike_per_token), sizeRaw: BigInt(r.size_raw), expiryTs: r.expiry_ts });
        const mark = mv?.mark ?? (r.is_call ? Math.max(0, tp - r.strike_per_token / 1e6) : Math.max(0, r.strike_per_token / 1e6 - tp)) * size;
        if (poolWrote) { collateralValue += r.is_call ? size * tp : strikeUsdc; optionValue -= mark; } else optionValue += mark;
      } else {
        // exercised, not settled: the pool receives the other leg on settle
        exercisedValue += poolWrote ? (r.is_call ? strikeUsdc : size * tp) : (r.is_call ? size * tp : strikeUsdc);
      }
    }
    const navNow = usd(st.freeUsdc) + inventoryValue + collateralValue + optionValue + exercisedValue;
    const seniorNow = p.seniorNav + p.pendingUsdc;
    return {
      address: st.poolAddr, epoch: p.epoch, epochStart: Number(p.epochStartTs), epochEnd: Number(p.epochEndTs), slot: st.slot,
      navStart: usd(p.navStart), seniorNav: usd(p.seniorNav), juniorNav: usd(p.juniorNav), seniorShares: Number(p.seniorShares) / 1e6,
      sharePrice: Number(p.sharePriceE12) / 1e12, pendingUsdc: usd(p.pendingUsdc), withdrawSharesPending: Number(p.withdrawSharesPending) / 1e6,
      claimableUsdc: usd(p.claimableUsdc), juniorPending: usd(p.juniorPending), juniorWithdrawPending: usd(p.juniorWithdrawPending), juniorClaimable: usd(p.juniorClaimable),
      usdcVault: st.poolUsdcVault, usdcInVault: usd(st.poolUsdc), freeUsdc: usd(st.freeUsdc),
      openPositions: p.openPositions, totalPositions: Number(p.totalPositions),
      thisEpoch: {
        premiumsReceived: usd(p.premiumInEpoch), premiumsPaid: usd(p.premiumPaidEpoch), feesSweptIn: usd(p.feesInEpoch),
        estimate: { navNow, resultSoFar: navNow - usd(p.navStart), freeUsdc: usd(st.freeUsdc), inventoryValue, collateralInVaults: collateralValue, openOptionValueModel: optionValue, exercisedToReceive: exercisedValue, positionsWithoutPrice: missing },
        note: 'estimate until the roll: positions from the indexer, prices from Jupiter, options at the desk model mark',
      },
      risk: {
        lockedUsed: usd(l.lockedUsed), lockedReserved: usd(l.lockedReserved), lockedCap: usd(l.lockedCap),
        premiumPaid: usd(l.premiumPaid), premiumReserved: usd(l.premiumReserved), premiumBudget: usd(l.premiumBudget), strikeCap: usd(l.strikeCap),
        callsWritten: Object.fromEntries(MARKETS.filter((m) => st.markets[m.mint]?.acct).map((m) => [m.symbol, { written: Number(st.markets[m.mint].acct!.writtenCallsRaw) / 1e8, inventory: Number(st.markets[m.mint].inventory) / 1e8 }])),
      },
      limits: {
        seniorCapTotal: usd(c.seniorCapTotal), seniorCapWallet: usd(c.seniorCapWallet), seniorRatio: c.seniorRatio,
        // NOT VERIFIED: the exact TrancheLimit formula is the program's; this is min(cap_total, ratio × junior) − (senior + pending)
        seniorRoomEstimate: Math.max(0, Math.min(usd(c.seniorCapTotal), c.seniorRatio * usd(p.juniorNav)) - usd(seniorNow)),
      },
    };
  });

  route('GET', '/api/member/:wallet', async (r) => {
    const w = r.params.wallet;
    if (!isPubkey(w)) throw new QuoteError('not a Solana address');
    const st = chainState(60);
    if (!st) throw new Unavailable(chainHealth.error || 'Pool state not readable');
    const addr = await findMember(w);
    const { values } = await getMultipleAccounts([addr]);
    if (!values[0] || values[0].owner !== PROGRAM_ID) return { wallet: w, member: addr, exists: false, epochRecordToPass: st.poolAddr };
    const m = decodeMember(values[0].data);
    // pending amounts convert lazily with the Epoch record of pending_epoch (INTERFACE.md "Member")
    let converted: any = null;
    if (m.pendingEpoch < st.pool.epoch && (m.pendingDeposit > 0n || m.pendingWithdrawShares > 0n)) {
      const er = await getMultipleAccounts([await findEpoch(m.pendingEpoch)]);
      if (er.values[0]) {
        const e = decodeEpoch(er.values[0].data);
        const px = e.sharePriceE12;
        converted = { epoch: m.pendingEpoch, sharePrice: Number(px) / 1e12, sharesFromDeposit: px > 0n ? Number((m.pendingDeposit * 1_000_000_000_000n) / px) / 1e6 : null, usdcFromWithdraw: usd((m.pendingWithdrawShares * px) / 1_000_000_000_000n) };
      }
    }
    return {
      wallet: w, member: addr, exists: true, shares: Number(m.shares) / 1e6, valueAtLastRoll: usd((m.shares * st.pool.sharePriceE12) / 1_000_000_000_000n),
      pendingDeposit: usd(m.pendingDeposit), pendingWithdrawShares: Number(m.pendingWithdrawShares) / 1e6, claimable: usd(m.claimable), pendingEpoch: m.pendingEpoch,
      depositedTotal: usd(m.depositedTotal), withdrawnTotal: usd(m.withdrawnTotal), convertsAtRoll: converted,
      epochRecordToPass: m.pendingEpoch < st.pool.epoch ? await findEpoch(m.pendingEpoch) : st.poolAddr,
    };
  });

  const epochsFromChain = () => cached('epochs', 60_000, async () => {
    const accts = await getProgramAccounts(PROGRAM_ID, { dataSize: ACCOUNT_SIZES.epoch });
    return accts.map((a) => ({ address: a.pubkey, ...decodeEpoch(a.data) }));
  });
  route('GET', '/api/epochs', async () => {
    const list = await epochsFromChain();
    return list.sort((a, b) => b.epoch - a.epoch).map((e) => {
      const hashHex = Buffer.from(e.pricesHash).toString('hex');
      const row = db.prepare('SELECT signature FROM epochs WHERE epoch = ?').get(e.epoch) as { signature: string } | undefined;
      const snap = findSnapshot(e.epoch, hashHex);
      return {
        epoch: e.epoch, address: e.address, start: Number(e.startTs), end: Number(e.endTs), rolledTs: Number(e.rolledTs),
        navStart: usd(e.navStart), navEnd: usd(e.navEnd), result: usd(e.result), returnPct: e.navStart > 0n ? (Number(e.navEnd) / Number(e.navStart) - 1) * 100 : null,
        juniorStart: usd(e.juniorStart), juniorEnd: usd(e.juniorEnd), seniorStart: usd(e.seniorStart), seniorEnd: usd(e.seniorEnd),
        sharePrice: Number(e.sharePriceE12) / 1e12, depositsConverted: usd(e.depositsConverted), sharesMinted: Number(e.sharesMinted) / 1e6,
        withdrawShares: Number(e.withdrawShares) / 1e6, withdrawUsdc: usd(e.withdrawUsdc), premiumIn: usd(e.premiumIn), premiumPaid: usd(e.premiumPaid), feesIn: usd(e.feesIn),
        pricesHash: hashHex, rollTx: row?.signature ?? null, snapshot: snap ? `/api/epochs/${e.epoch}/snapshot` : null,
      };
    });
  });
  route('GET', '/api/epochs/:n/snapshot', async (r) => {
    const n = Number(r.params.n);
    if (!Number.isInteger(n) || n < 0) throw new QuoteError('bad epoch');
    const e = (await epochsFromChain()).find((x) => x.epoch === n);
    if (!e) throw new QuoteError('No roll record for this epoch on chain', 404);
    const snap = findSnapshot(n, Buffer.from(e.pricesHash).toString('hex'));
    if (!snap) throw new QuoteError('This server has no snapshot file matching the on-chain prices_hash', 404);
    return raw(200, snap.bytes, 'application/json'); // exact bytes: sha256 of the body = prices_hash
  });

  route('GET', '/api/receipts', () => {
    const rows = db.prepare("SELECT * FROM positions WHERE state IN ('Settled', 'Expired', 'Closed') ORDER BY updated_ts DESC LIMIT 100").all() as any[];
    return rows.map((r) => {
      const m = MARKETS.find((x) => x.mint === r.mint);
      return {
        position: r.position, market: m?.symbol ?? r.mint, action: ACTIONS[r.action], strike: r.strike_per_token / 1e6 / (r.mult || 1), size: r.size_raw / 1e8,
        expiry: r.expiry_ts, premium: r.premium / 1e6, fee: r.fee / 1e6, state: r.state,
        tx: { fill: r.fill_sig, exercise: r.exercise_sig, settle: r.settle_sig, collect: r.collect_sig, close: r.close_sig }, shortVault: !!r.short_vault,
      };
    });
  });

  route('GET', '/api/desk', async () => {
    const st = chainState(60);
    const t = nowS();
    const up = (db.prepare('SELECT COUNT(*) AS n FROM heartbeat WHERE minute > ?').get(Math.floor(t / 60) - 1440) as { n: number }).n;
    const sweeps = db.prepare("SELECT signature, ts, data FROM events WHERE name = 'FeeSweep' ORDER BY ts DESC LIMIT 50").all() as any[];
    const qa = db.prepare('SELECT COUNT(*) AS n, MAX(created_at) AS last FROM quotes_audit WHERE created_at > ?').get(t - 86400) as { n: number; last: number | null };
    const deskStatus = !st ? 'unavailable' : st.config.deskPaused ? 'paused' : !quoterPubkey() || st.config.quoter !== quoterPubkey() ? 'not quoting' : 'quoting';
    return {
      program: {
        id: PROGRAM_ID, programData: await findProgramData(), config: st?.configAddr ?? null, pool: st?.poolAddr ?? null, poolUsdcVault: st?.poolUsdcVault ?? null,
        poolTokenVaults: st ? Object.fromEntries(Object.values(st.markets).map((m) => [MARKETS.find((x) => x.mint === m.mint)!.symbol, m.poolTokenVault])) : null,
        solscan: `https://solscan.io/account/${PROGRAM_ID}`,
      },
      keys: {
        quoter: { onChain: st?.config.quoter ?? null, server: quoterPubkey(), matches: st ? st.config.quoter === quoterPubkey() : null, can: 'sign quotes (price, size, expiry, wallet, 45 s)', cannot: 'move any funds; it is not a funded wallet' },
        operator: { onChain: st?.config.operator ?? null, server: keeperHealth.operator || null, matches: keeperHealth.operatorMatchesConfig, can: 'roll the epoch, exercise options the pool holds, note pauses, collect, settle, rebalance inventory', cannot: 'withdraw pool USDC to itself' },
        admin: { onChain: st?.config.admin ?? null, can: 'pause new trades, change limits and keys', cannot: 'move pool or vault USDC to itself (JuniorClaim pays only the junior tranche its own claimable)' },
      },
      status: {
        desk: deskStatus, reason: !st ? chainHealth.error : null, lastQuoteAt: qa.last ?? (deskStats.lastQuoteAt || null), quotes24h: qa.n,
        uptime24hPct: (up / 1440) * 100, model: 'Black-Scholes r=0, Vita pricing.ts (unchanged); pool sells at Phoenix 1h realized vol × 1.15 (floored), buys at bipower realized vol (no markup)', iv: volState(),
      },
      limits: st ? {
        feeBps: st.config.feeBps, lockedBps: st.config.lockedBps, premiumBudgetBps: st.config.premiumBudgetBps, strikeCapBps: st.config.strikeCapBps, strikeCapMin: usd(st.config.strikeCapMin),
        seniorRatio: st.config.seniorRatio, seniorCapTotal: usd(st.config.seniorCapTotal), seniorCapWallet: usd(st.config.seniorCapWallet), rebalanceCap: usd(st.config.rebalanceCap),
        exerciseWindowS: Number(st.config.exerciseWindowS), minTenorS: Number(st.config.minTenorS), closeCutoffS: Number(st.config.closeCutoffS), pauseGraceS: Number(st.config.pauseGraceS),
        premium24hPerWallet: TAKER_PREMIUM_24H, maxLiveQuotes: MAX_LIVE_QUOTES,
        markets: Object.values(st.markets).map((m) => ({ symbol: MARKETS.find((x) => x.mint === m.mint)!.symbol, enabled: !!m.acct?.enabled, minSize: m.acct ? Number(m.acct.minSizeRaw) / 1e8 : null, maxSize: m.acct ? Number(m.acct.maxSizeRaw) / 1e8 : null, index: m.acct?.index ?? null })),
      } : null,
      epochs: '/api/epochs',
      receipts: (db.prepare("SELECT COUNT(*) AS n FROM positions WHERE state IN ('Settled', 'Expired', 'Closed')").get() as { n: number }).n,
      moneyFlows: {
        feeSweeps: sweeps.map((s) => ({ signature: s.signature, ts: s.ts, ...JSON.parse(s.data) })),
        payouts: db.prepare('SELECT wallet, kind, amount, signature, ts, note FROM payouts ORDER BY ts DESC LIMIT 100').all(),
      },
      keeper: { ...keeperHealth, log: db.prepare('SELECT ts, action, target, signature, error FROM keeper_log ORDER BY id DESC LIMIT 30').all() },
      trust: [
        'Option prices come from the bot model. The program checks only the signature, validity and limits.',
        'The roll price is posted by the operator; its Jupiter snapshot is published and its SHA-256 is on chain.',
        'Pool inventory swaps are done by the operator, bounded by the quote or by his own logged trade.',
        'The admin can pause new trades and change limits; there is no instruction that moves pool or vault USDC to the admin.',
        'The program is upgradeable during the hackathon; the upgrade key is with the team. Limits are small for this reason.',
        'The xStocks issuer can pause a token or move tokens out of any account, vaults included. The program pays min(recorded, actual) and does not cover the loss.',
      ],
    };
  });

  route('GET', '/api/facts/kamino', () => {
    throw new Unavailable('Kamino supply APY is not wired: the Kamino API endpoint and response fields are NOT VERIFIED on this server');
  });

  /* ---------------- perps ---------------- */
  route('POST', '/api/perps/register', async (r) => {
    rateLimit(r.ip, 'perps', 30);
    const res = await phx.register(String(r.body?.step || ''), r.body?.params);
    return raw(res.status, res.text);
  });
  route('POST', '/api/perps/order', async (r) => {
    rateLimit(r.ip, 'perps', 30);
    const res = await phx.buildOrder(String(r.body?.kind || ''), r.body?.params);
    return raw(res.status, res.text);
  });
  route('POST', '/api/perps/tpsl', async (r) => {
    rateLimit(r.ip, 'perps', 30);
    const res = await phx.buildTpsl(String(r.body?.kind || ''), r.body?.params);
    return raw(res.status, res.text);
  });
  route('POST', '/api/perps/sent', (r) => {
    rateLimit(r.ip, 'perps', 60);
    notePerpTx(db, String(r.body?.wallet || ''), String(r.body?.signature || ''), String(r.body?.kind || 'order'));
    return { ok: true, note: 'recorded as a candidate; it counts after the indexer finds the Flight builder code and fee log in the transaction' };
  });
  route('GET', '/api/perps/candles', async (r) => {
    const symbol = phx.assertSymbol(r.query.get('symbol'));
    const tf = r.query.get('tf') || '1h';
    const sec = (v: string | null) => { const x = Number(v); return x > 1e12 ? Math.floor(x / 1000) : x; };
    const to = r.query.get('to') ? sec(r.query.get('to')) : nowS();
    const from = r.query.get('from') ? sec(r.query.get('from')) : to - 300 * (phx.TIMEFRAMES[tf] || 3600);
    if (!Number.isFinite(from) || !Number.isFinite(to)) throw new QuoteError('from/to must be unix times');
    if ((to - from) / (phx.TIMEFRAMES[tf] || 3600) > 5000) throw new QuoteError('range too long for this timeframe');
    const c = await phx.candles(symbol, tf, from, to);
    return { symbol, tf, from, to, unit: 'time in unix seconds; Phoenix candles_v2 (perp trade and mark prices)', stale: c.stale, bars: c.bars };
  });
  route('GET', '/api/perps/market/:symbol', async (r) => {
    const symbol = phx.assertSymbol(r.params.symbol);
    const [market, mark, stats] = await Promise.all([phx.market(symbol), phx.markPrice(symbol).catch((e) => ({ error: e.message })), phx.statsLatest(symbol).catch((e) => ({ error: e.message }))]);
    if (!market) throw new QuoteError(`${symbol} is not listed on Phoenix`, 404);
    return {
      symbol, market: { baseLotsDecimals: market.baseLotsDecimals, tickSize: market.tickSize, takerFee: market.takerFee, makerFee: market.makerFee, maxLeverage: market.leverageTiers?.[0]?.maxLeverage ?? null, calendar: market.metadata?.calendar ?? null, marketStatus: market.marketStatus },
      mark, stats,
    };
  });
  route('GET', '/api/perps/keys', async () => phx.exchangeKeys());
  route('GET', '/api/perps/funding/:symbol', async (r) => phx.fundingRates(phx.assertSymbol(r.params.symbol)));
  route('GET', '/api/perps/user/:wallet/:what', async (r) => {
    const res = await phx.userData(r.params.what, r.params.wallet, r.query);
    return raw(res.status, res.text);
  });

  /* ---------------- perpetual options (everlasting capped calls on xStocks) ---------------- */
  route('GET', '/api/perp/book', async () => perpBookView());
  route('GET', '/api/perp/positions', async (r) => {
    const w = r.query.get('wallet') || undefined;
    if (w && !isPubkey(w)) throw new QuoteError('wallet is not a Solana address');
    return { wallet: w ?? null, effectiveTenorDays: PERP_EFF_DAYS, ready: perpReady(), positions: await perpPositionsView(w) };
  });
  route('POST', '/api/perp/open-quote', async (r) => {
    rateLimit(r.ip, 'perp', 30);
    if (!perpReady()) throw new Unavailable('Perp desk is off: QUOTER_SECRET_KEY is not set on the server');
    const b = r.body || {};
    const wallet = String(b.wallet || '');
    if (QUOTE_AUTH === 'required') await requireSession(wallet, b.auth);
    return perpOpenQuote({ wallet, market: b.market, strike: b.strike, size: b.size });
  });
  route('POST', '/api/perp/settle-quote', async (r) => {
    rateLimit(r.ip, 'perp', 30);
    if (!perpReady()) throw new Unavailable('Perp desk is off: QUOTER_SECRET_KEY is not set on the server');
    const b = r.body || {};
    const wallet = String(b.wallet || '');
    if (QUOTE_AUTH === 'required') await requireSession(wallet, b.auth);
    return perpSettleQuote({ wallet, position: b.position });
  });

  /* ---------------- company logos ---------------- */
  // xStock logos from Jupiter's token list, fetched once and served from here so visitors'
  // browsers do not call a third party (as the first Vita did with its stock icons).
  const icons = new Map<string, { at: number; v: { body: Buffer; type: string } | null }>();
  route('GET', '/api/icon/:symbol', async (r) => {
    const m = findMarket(r.params.symbol);
    if (!m) throw new QuoteError('unknown market', 404);
    let e = icons.get(m.mint);
    if (!e || (!e.v && Date.now() - e.at > 600_000)) {
      e = { at: Date.now(), v: await tokenIcon(m.priceMint).catch(() => null) };
      icons.set(m.mint, e);
    }
    if (!e.v) throw new QuoteError('no logo for this market', 404);
    return { __raw: true, status: 200, type: e.v.type, body: e.v.body, cache: 'public, max-age=86400' } as RawResult;
  });

  /* ---------------- spot ---------------- */
  route('GET', '/api/spot/order', async (r) => {
    rateLimit(r.ip, 'spot', 30);
    const res = await spotOrder(Object.fromEntries(r.query));
    return raw(res.status, res.body);
  });
  route('POST', '/api/spot/execute', async (r) => {
    rateLimit(r.ip, 'spot', 30);
    const res = await spotExecute(r.body);
    return raw(res.status, res.body);
  });

  /* ---------------- cash: Jupiter Lend Earn, USDC ---------------- */
  // The rate is cached for a minute: keyless Jupiter Lend allows 5 requests per 10 s for the whole desk.
  let lend: { at: number; v: Awaited<ReturnType<typeof lendTokens>> } | null = null;
  route('GET', '/api/cash', async () => {
    if (!lend || Date.now() - lend.at > 60_000) lend = { at: Date.now(), v: await lendTokens() };
    return { ...lend.v, asOf: Math.floor(lend.at / 1000), source: 'Jupiter Lend Earn API, GET /earn/tokens' };
  });
  route('GET', '/api/cash/:wallet', async (r) => {
    if (!isPubkey(r.params.wallet)) throw new QuoteError('wallet is not a Solana address');
    rateLimit(r.ip, 'cash', 30);
    return lendPosition(r.params.wallet);
  });
  route('POST', '/api/cash/:kind', async (r) => {
    lendBody(r.params.kind, r.body); // input errors answer 400 before the rate limit counts the call
    rateLimit(r.ip, 'cash', 30);
    const res = await lendBuild(r.params.kind, r.body);
    return raw(res.status, res.body);
  });

  /* ---------------- leaderboard and referrals ---------------- */
  route('GET', '/api/leaderboard', (r) => leaderboard(db, r.query.get('week') || undefined, r.query.get('wallet') || undefined));
  route('GET', '/api/leaderboard/hall-of-fame', () => hallOfFame(db));
  route('GET', '/api/referral-terms', () => referralTerms());
  route('GET', '/api/referral/:wallet', (r) => referralView(db, r.params.wallet));
  route('POST', '/api/referral/bind', async (r) => {
    rateLimit(r.ip, 'referral', 10);
    return bindReferral(db, r.body || {});
  });

  /* ---------------- devnet faucet: test USDC and test xStocks ---------------- */
  route('POST', '/api/faucet', async (r) => {
    rateLimit(r.ip, 'faucet', 10);
    const res = await faucet.claim(r.body?.wallet, r.ip);
    return raw(res.status, toJson(res.body));
  });

  /* ---------------- risk acknowledgement (no personal data) ---------------- */
  route('GET', '/api/ack/:wallet', (r) => {
    if (!isPubkey(r.params.wallet)) throw new QuoteError('not a Solana address');
    const a = db.prepare('SELECT ts FROM acks WHERE wallet = ?').get(r.params.wallet) as { ts: number } | undefined;
    return { wallet: r.params.wallet, acknowledged: !!a, ts: a?.ts ?? null };
  });
  route('POST', '/api/ack', (r) => {
    rateLimit(r.ip, 'ack', 20);
    const w = String(r.body?.wallet || '');
    if (!isPubkey(w)) throw new QuoteError('not a Solana address');
    db.prepare('INSERT OR IGNORE INTO acks (wallet, ts) VALUES (?, ?)').run(w, nowS());
    return { ok: true };
  });
}

/* ---------------- server ---------------- */
function cors(req: IncomingMessage, res: ServerResponse) {
  const origin = req.headers.origin;
  if (!CORS_ORIGINS.length) res.setHeader('access-control-allow-origin', '*');
  else if (origin && CORS_ORIGINS.includes(origin)) {
    res.setHeader('access-control-allow-origin', origin);
    res.setHeader('vary', 'origin');
  }
  res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
  res.setHeader('access-control-allow-headers', 'content-type');
  res.setHeader('access-control-max-age', '600');
}

async function readBody(req: IncomingMessage): Promise<any> {
  if (req.method !== 'POST') return undefined;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > 64 * 1024) throw new QuoteError('body too large', 413);
    chunks.push(c as Buffer);
  }
  const s = Buffer.concat(chunks).toString('utf8');
  if (!s) return {};
  try {
    return JSON.parse(s);
  } catch {
    throw new QuoteError('body is not JSON');
  }
}

export function startApi(ctx: ApiCtx, port: number) {
  buildRoutes(ctx);
  const server = createServer(async (req, res) => {
    cors(req, res);
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
    const url = new URL(req.url || '/', 'http://x');
    const send = (status: number, body: string | Buffer, type = 'application/json', cache = 'no-store') => {
      res.writeHead(status, { 'content-type': type, 'cache-control': cache });
      res.end(body);
    };
    try {
      const hit = routes.map((r) => ({ r, m: r.method === req.method ? r.re.exec(url.pathname) : null })).find((x) => x.m);
      if (!hit) {
        const pathExists = routes.some((r) => r.re.test(url.pathname));
        return send(pathExists ? 405 : 404, toJson({ error: pathExists ? 'method not allowed' : 'not found' }));
      }
      const ip = clientIp(req);
      if (req.method === 'GET') rateLimit(ip, 'get', 600);
      const params: Record<string, string> = {};
      hit.r.keys.forEach((k, i) => {
        try {
          params[k] = decodeURIComponent(hit.m![i + 1]);
        } catch {
          throw new QuoteError('bad percent-encoding in the path');
        }
      });
      const out = await hit.r.h({ method: req.method!, path: url.pathname, query: url.searchParams, params, body: await readBody(req), ip, raw: req });
      if (out && (out as RawResult).__raw) {
        const r = out as RawResult;
        return send(r.status, r.body, r.type, r.cache);
      }
      send(200, toJson(out));
    } catch (e: any) {
      const status = e instanceof QuoteError ? e.status : e instanceof phx.PhoenixError ? (e.status === 429 ? 429 : 502) : 500;
      if (status === 500) console.error('[api]', req.method, url.pathname, e);
      send(status, toJson({ error: status === 500 ? `Server error: ${e.message}` : e.message }));
    }
  });
  server.listen(port);
  return server;
}
