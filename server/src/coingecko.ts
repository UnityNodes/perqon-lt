import Coingecko from '@coingecko/coingecko-typescript';
import {
  MARKETS, QuoteError, COINGECKO_PRO_API_KEY, COINGECKO_DEMO_API_KEY, COINGECKO_GUARD, CG_MAX_DIVERGENCE_BPS, CG_MAX_AGE_S, CG_MAX_VOL_GAP_PCT, CG_MIN_POOL_LIQUIDITY_USD, type MarketDef,
} from './config.ts';
import { evaluateGuard, GUARD_LIMITS, type CexTicker, type GuardLimits, type Verdict } from './guard.ts';
import { jupPrice } from './prices.ts';
import { makeLimiter } from './jupiter.ts';
import { ivFor, realizedVol } from './vol.ts';
import type { Bar } from './phoenix.ts';

export type CgPlan = 'pro' | 'demo' | 'keyless';
export type CgMode = 'required' | 'off';
export type CgPrice = { usd: number; updatedAt: number };

export type CgSource = {
  coinIds(mints: string[]): Promise<Record<string, string>>;
  prices(ids: string[]): Promise<Record<string, CgPrice>>;
  tickers(id: string): Promise<CexTicker[]>;
  history(id: string): Promise<CgClose[]>;
  pools(mint: string): Promise<number>;
};

export type CgClose = { time: number; close: number };

const PUBLIC_BASE = 'https://api.coingecko.com/api/v3';
const ATTRIBUTION = 'Data by Coingecko API';
const ENDPOINTS = {
  coin: '/coins/list?include_platform=true',
  price: '/simple/price?include_last_updated_at=true',
  tickers: '/coins/{id}/tickers',
  history: '/coins/{id}/market_chart?vs_currency=usd&days=30',
  pools: '/onchain/networks/solana/tokens/{mint}/pools',
};
const POLL_S: Record<CgPlan, { prices: number; tickers: number; pools: number; perMinute: number }> = {
  pro: { prices: 30, tickers: 120, pools: 300, perMinute: 200 },
  demo: { prices: 60, tickers: 600, pools: 600, perMinute: 25 },
  keyless: { prices: 120, tickers: 600, pools: 600, perMinute: 4 },
};
const DEEP_QUOTES = new Set([
  'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
  'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB',
  'So11111111111111111111111111111111111111112',
]);

const ID_RETRY_S = 3600;
const HISTORY_S = 1800;
const nowS = () => Math.floor(Date.now() / 1000);

export const keyPlan = (pro: string, demo: string): CgPlan => (pro ? 'pro' : demo ? 'demo' : 'keyless');
export function guardMode(forced: string, plan: CgPlan): CgMode {
  const f = forced.trim().toLowerCase();
  if (f === 'off' || f === 'required') return f;
  if (f) throw new Error(`COINGECKO_GUARD must be required, off or empty, got "${forced}"`);
  return plan === 'pro' ? 'required' : 'off';
}

export function parsePrices(raw: any): Record<string, CgPrice> {
  const out: Record<string, CgPrice> = {};
  for (const [id, v] of Object.entries<any>(raw ?? {})) {
    if (Number.isFinite(v?.usd) && v.usd > 0 && Number.isFinite(v?.last_updated_at)) out[id] = { usd: v.usd, updatedAt: v.last_updated_at };
  }
  return out;
}

export function parseHistory(raw: any): CgClose[] {
  return (raw?.prices ?? []).flatMap((p: any): CgClose[] => {
    const time = Math.floor(Number(p?.[0]) / 1000), close = Number(p?.[1]);
    return time > 0 && close > 0 ? [{ time, close }] : [];
  });
}

export function parsePoolLiquidity(raw: any, mint: string): number {
  if (!Array.isArray(raw?.data)) throw new Error('CoinGecko returned no pool list');
  const token = (p: any, side: 'base_token' | 'quote_token') => String(p?.relationships?.[side]?.data?.id ?? '').replace(/^solana_/, '');
  return raw.data.reduce((sum: number, p: any) => {
    const base = token(p, 'base_token'), quote = token(p, 'quote_token');
    const other = base === mint ? quote : quote === mint ? base : '';
    const reserve = Number(p?.attributes?.reserve_in_usd);
    return DEEP_QUOTES.has(other) && reserve > 0 ? sum + reserve : sum;
  }, 0);
}

export function parseCoinIds(raw: any, mints: string[]): Record<string, string> {
  const wanted = new Set(mints);
  const out: Record<string, string> = {};
  for (const coin of Array.isArray(raw) ? raw : []) {
    const mint = coin?.platforms?.solana;
    if (coin?.id && wanted.has(mint)) out[mint] = coin.id;
  }
  return out;
}

const MAX_HISTORY_LAG_S = 6 * 3600;

export function parseTickers(raw: any): CexTicker[] {
  if (!Array.isArray(raw?.tickers)) throw new Error('CoinGecko returned no ticker list');
  return raw.tickers.map((t: any): CexTicker => ({
    venue: String(t?.market?.name ?? ''),
    base: String(t?.base ?? ''),
    usd: Number(t?.converted_last?.usd),
    tradedAt: Math.floor(Date.parse(t?.last_traded_at) / 1000) || 0,
    volumeUsd: Number(t?.converted_volume?.usd) || 0,
    spreadPct: Number.isFinite(t?.bid_ask_spread_percentage) ? t.bid_ask_spread_percentage : null,
    stale: !!t?.is_stale,
    anomaly: !!t?.is_anomaly,
  }));
}

export function sdkSource(plan: CgPlan, proKey: string, demoKey: string): CgSource {
  const auth = plan === 'pro'
    ? { proAPIKey: proKey, demoAPIKey: null, environment: 'pro' as const, baseURL: null }
    : plan === 'demo'
      ? { proAPIKey: null, demoAPIKey: demoKey, environment: 'demo' as const, baseURL: null }
      : { proAPIKey: null, demoAPIKey: null, baseURL: PUBLIC_BASE, defaultHeaders: { 'x-cg-pro-api-key': null, 'x-cg-demo-api-key': null } };
  const client = new Coingecko({ ...auth, maxRetries: 1, timeout: 10_000 });
  const acquire = makeLimiter({ max: POLL_S[plan].perMinute, windowMs: 60_000, maxWaitMs: 600_000 });
  return {
    async coinIds(mints) {
      await acquire();
      return parseCoinIds(await client.coins.list.get({ include_platform: true }), mints);
    },
    async prices(ids) {
      await acquire();
      return parsePrices(await client.simple.price.get({ ids: ids.join(','), vs_currencies: 'usd', include_last_updated_at: true, precision: 'full' }));
    },
    async tickers(id) {
      await acquire();
      return parseTickers(await client.coins.tickers.get(id, { order: 'volume_desc' }));
    },
    async history(id) {
      await acquire();
      return parseHistory(await client.coins.marketChart.get(id, { vs_currency: 'usd', days: '30' }));
    },
    async pools(mint) {
      await acquire();
      return parsePoolLiquidity(await client.onchain.networks.tokens.pools.get(mint, { network: 'solana' }), mint);
    },
  };
}

type MarketState = { coinId: string | null; price: CgPrice | null; priceFetchedAt: number; tickers: CexTicker[]; tickersFetchedAt: number; vol: number | null; volFetchedAt: number; liq: number | null; liqFetchedAt: number };

export type GuardOptions = {
  source: CgSource;
  markets: MarketDef[];
  deskUsd: (m: MarketDef) => number;
  deskVol?: (m: MarketDef) => number | null;
  deskIv?: (m: MarketDef) => { ask: number; bid: number } | null;
  mode: CgMode;
  plan: CgPlan;
  limits?: GuardLimits;
  now?: () => number;
};

export function createGuard({ source, markets, deskUsd, deskVol, deskIv, mode, plan, limits = GUARD_LIMITS, now = nowS }: GuardOptions) {
  const state = new Map<string, MarketState>(
    markets.map((m) => [m.mint, { coinId: null, price: null, priceFetchedAt: 0, tickers: [], tickersFetchedAt: 0, vol: null, volFetchedAt: 0, liq: null, liqFetchedAt: 0 }]));
  const errors = { ids: '', prices: '', tickers: '', history: '', pools: '' };
  let idsAskedAt = -Infinity;
  const lastError = () => Object.values(errors).filter(Boolean).join('; ');

  async function resolveIds() {
    const missing = markets.filter((m) => !state.get(m.mint)!.coinId);
    if (!missing.length || now() - idsAskedAt < ID_RETRY_S) return;
    try {
      const ids = await source.coinIds(missing.map((m) => m.priceMint));
      idsAskedAt = now();
      for (const m of missing) state.get(m.mint)!.coinId = ids[m.priceMint] ?? null;
      const unlisted = missing.filter((m) => !ids[m.priceMint]).map((m) => m.symbol);
      errors.ids = unlisted.length ? `no CoinGecko coin for ${unlisted.join(', ')}` : '';
    } catch (e: any) {
      errors.ids = e.message;
    }
  }

  async function refreshPrices() {
    await resolveIds();
    const ids = [...state.values()].flatMap((s) => (s.coinId ? [s.coinId] : []));
    if (!ids.length) return;
    try {
      const prices = await source.prices(ids);
      const t = now();
      for (const s of state.values()) {
        const p = s.coinId ? prices[s.coinId] : undefined;
        if (!p) continue;
        s.price = p;
        s.priceFetchedAt = t;
      }
      errors.prices = '';
    } catch (e: any) {
      errors.prices = e.message;
    }
  }

  async function readTickers(olderThanS: number) {
    let failed = '';
    for (const s of state.values()) {
      if (!s.coinId || (s.tickersFetchedAt && now() - s.tickersFetchedAt < olderThanS)) continue;
      try {
        s.tickers = await source.tickers(s.coinId);
        s.tickersFetchedAt = now();
      } catch (e: any) {
        failed = e.message;
      }
    }
    errors.tickers = failed;
  }

  let tickerRun: Promise<void> | null = null;
  function refreshTickers(olderThanS = 0) {
    tickerRun ??= readTickers(olderThanS).finally(() => { tickerRun = null; });
    return tickerRun;
  }

  async function readHistory(olderThanS: number) {
    let failed = '';
    for (const s of state.values()) {
      if (!s.coinId || (s.volFetchedAt && now() - s.volFetchedAt < olderThanS)) continue;
      try {
        const bars = (await source.history(s.coinId)) as Bar[];
        if (bars.length && now() - bars[bars.length - 1].time > MAX_HISTORY_LAG_S) throw new Error(`price history of ${s.coinId} ends too long ago`);
        const estimate = realizedVol(bars);
        if (!estimate) throw new Error(`price history of ${s.coinId} is too short`);
        s.vol = estimate.rv;
        s.volFetchedAt = now();
      } catch (e: any) {
        failed = e.message;
      }
    }
    errors.history = failed;
  }

  let historyRun: Promise<void> | null = null;
  function refreshHistory(olderThanS = 0) {
    historyRun ??= readHistory(olderThanS).finally(() => { historyRun = null; });
    return historyRun;
  }

  async function readPools(olderThanS: number) {
    let failed = '';
    for (const m of markets) {
      const s = state.get(m.mint)!;
      if (s.liqFetchedAt && now() - s.liqFetchedAt < olderThanS) continue;
      try {
        s.liq = await source.pools(m.priceMint);
        s.liqFetchedAt = now();
      } catch (e: any) {
        failed = e.message;
      }
    }
    errors.pools = failed;
  }

  let poolRun: Promise<void> | null = null;
  function refreshPools(olderThanS = 0) {
    poolRun ??= readPools(olderThanS).finally(() => { poolRun = null; });
    return poolRun;
  }

  function verdict(m: MarketDef, t = now()): Verdict {
    const s = state.get(m.mint);
    return evaluateGuard({ symbol: m.symbol, nowS: t, deskUsd: deskUsd(m), aggregate: s?.price ?? null, tickers: s?.tickers ?? [], tickersAt: s?.tickersFetchedAt ?? 0, vol: deskVol && { desk: deskVol(m), cg: s?.vol ?? null, at: s?.volFetchedAt ?? 0 }, pools: { usd: s?.liq ?? null, at: s?.liqFetchedAt ?? 0 } }, limits);
  }

  const blockReason = (m: MarketDef, t = now()) => (mode === 'off' ? null : verdict(m, t).reason);

  function assertOpen(m: MarketDef, t = now()) {
    const reason = blockReason(m, t);
    if (reason) throw new QuoteError(reason, 503);
  }

  function snapshot() {
    const t = now();
    return {
      source: 'CoinGecko API', attribution: ATTRIBUTION, mode, plan, endpoints: ENDPOINTS, limits, error: lastError() || null, at: t,
      markets: markets.map((m) => {
        const s = state.get(m.mint)!;
        const desk = deskUsd(m);
        return {
          symbol: m.symbol, priceMint: m.priceMint, coinId: s.coinId, deskUsd: Number.isFinite(desk) ? desk : null,
          deskIv: deskIv?.(m) ?? null, priceFetchedAt: s.priceFetchedAt || null, tickersFetchedAt: s.tickersFetchedAt || null, poolsFetchedAt: s.liqFetchedAt || null, verdict: verdict(m, t),
        };
      }),
    };
  }

  return { refreshPrices, refreshTickers, refreshHistory, refreshPools, verdict, blockReason, assertOpen, snapshot, mode, plan };
}

const plan = keyPlan(COINGECKO_PRO_API_KEY, COINGECKO_DEMO_API_KEY);

export const cg = createGuard({
  source: sdkSource(plan, COINGECKO_PRO_API_KEY, COINGECKO_DEMO_API_KEY),
  markets: MARKETS,
  deskUsd: (m) => jupPrice(m.mint)?.p.usdPrice ?? NaN,
  deskVol: (m) => ivFor(m)?.rv ?? null,
  deskIv: (m) => {
    const v = ivFor(m);
    return v && { ask: v.iv, bid: v.ivBid };
  },
  mode: guardMode(COINGECKO_GUARD, plan),
  plan,
  limits: { ...GUARD_LIMITS, maxDivergenceBps: CG_MAX_DIVERGENCE_BPS, maxAgeS: CG_MAX_AGE_S, maxVolGapPct: CG_MAX_VOL_GAP_PCT, minPoolLiquidityUsd: CG_MIN_POOL_LIQUIDITY_USD },
});

let started = false;
export async function startCoingecko() {
  if (started || cg.mode === 'off') return;
  started = true;
  const every = POLL_S[plan];
  const prices = async () => {
    await cg.refreshPrices();
    await cg.refreshTickers(every.tickers + every.prices);
    await cg.refreshHistory(HISTORY_S);
    await cg.refreshPools(every.pools);
  };
  setInterval(prices, every.prices * 1000).unref();
  setInterval(() => cg.refreshTickers(), every.tickers * 1000).unref();
  await prices();
}
