export const GUARD_LIMITS = {
  maxDivergenceBps: 150,
  maxAgeS: 300,
  maxCexAgeS: 900,
  minCexVolumeUsd: 10_000,
  maxCexSpreadPct: 2,
  maxVolGapPct: 25,
  maxVolAgeS: 7200,
  minPoolLiquidityUsd: 100_000,
  maxPoolAgeS: 900,
};

export type GuardLimits = typeof GUARD_LIMITS;

export type CexTicker = {
  venue: string;
  base: string;
  usd: number;
  tradedAt: number;
  volumeUsd: number;
  spreadPct: number | null;
  stale: boolean;
  anomaly: boolean;
};

export type CexReference = { usd: number; venues: string[] };

export type GuardCode = 'ok' | 'no_data' | 'stale' | 'diverged' | 'cex_unread' | 'cex_diverged' | 'vol_unread' | 'vol_diverged' | 'liq_unread' | 'liq_thin';

export type Verdict = {
  ok: boolean;
  code: GuardCode;
  reason: string | null;
  aggregate: { usd: number; bps: number; ageS: number } | null;
  cex: (CexReference & { bps: number }) | null;
  vol: { desk: number; cg: number; gapPct: number } | null;
  liquidity: { usd: number } | null;
};

export type GuardInput = {
  symbol: string;
  nowS: number;
  deskUsd: number;
  aggregate: { usd: number; updatedAt: number } | null;
  tickers: CexTicker[];
  tickersAt: number;
  vol?: { desk: number | null; cg: number | null; at: number };
  pools?: { usd: number | null; at: number };
};

export const isCentralized = (t: { base: string }) => t.base.length < 20;

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};

const positive = (x: number) => Number.isFinite(x) && x > 0;

export function cexReference(tickers: CexTicker[], nowS: number, limits: GuardLimits = GUARD_LIMITS): CexReference | null {
  const usable = tickers.filter((t) =>
    isCentralized(t) && !t.stale && !t.anomaly && positive(t.usd)
    && nowS - t.tradedAt <= limits.maxCexAgeS
    && t.volumeUsd >= limits.minCexVolumeUsd
    && (t.spreadPct === null || t.spreadPct <= limits.maxCexSpreadPct));
  if (!usable.length) return null;
  return { usd: median(usable.map((t) => t.usd)), venues: [...new Set(usable.map((t) => t.venue))] };
}

const bpsBetween = (a: number, ref: number) => Math.round((Math.abs(a - ref) / ref) * 10_000);
const money = (x: number) => `$${x.toFixed(2)}`;
const percent = (bps: number) => `${(bps / 100).toFixed(2)}%`;
const OFF = 'New positions are off.';
const dollars = (x: number) => `$${Math.round(x).toLocaleString('en-US')}`;

export function evaluateGuard(i: GuardInput, limits: GuardLimits = GUARD_LIMITS): Verdict {
  const ref = cexReference(i.tickers, i.tickersAt || i.nowS, limits);
  const aggregate = i.aggregate && positive(i.aggregate.usd)
    ? { usd: i.aggregate.usd, ageS: Math.max(0, i.nowS - i.aggregate.updatedAt), bps: positive(i.deskUsd) ? bpsBetween(i.deskUsd, i.aggregate.usd) : 0 }
    : null;
  const cex = ref ? { ...ref, bps: positive(i.deskUsd) ? bpsBetween(i.deskUsd, ref.usd) : 0 } : null;
  const compared = i.vol?.desk != null && positive(i.vol.desk) ? { desk: i.vol.desk, cg: i.vol.cg, at: i.vol.at } : null;
  const vol = compared?.cg != null && positive(compared.cg)
    ? { desk: compared.desk, cg: compared.cg, gapPct: Math.round((Math.abs(compared.desk - compared.cg) / compared.cg) * 1000) / 10 }
    : null;
  const liquidity = i.pools?.usd != null && Number.isFinite(i.pools.usd) ? { usd: i.pools.usd } : null;
  const refuse = (code: GuardCode, reason: string): Verdict => ({ ok: false, code, reason: `CoinGecko check: ${reason} ${OFF}`, aggregate, cex, vol, liquidity });

  if (!positive(i.deskUsd)) return refuse('no_data', `the desk has no price for ${i.symbol}.`);
  if (!aggregate) return refuse('no_data', `no CoinGecko price for ${i.symbol} yet.`);
  if (aggregate.ageS > limits.maxAgeS) return refuse('stale', `the ${i.symbol} price is ${aggregate.ageS} s old (limit ${limits.maxAgeS} s).`);
  if (aggregate.bps > limits.maxDivergenceBps) {
    return refuse('diverged', `desk price ${money(i.deskUsd)} is ${percent(aggregate.bps)} from CoinGecko ${money(aggregate.usd)} (limit ${percent(limits.maxDivergenceBps)}).`);
  }
  if (!i.tickersAt) return refuse('cex_unread', `exchange prices for ${i.symbol} are not read yet.`);
  const tickersAgeS = i.nowS - i.tickersAt;
  if (tickersAgeS > limits.maxCexAgeS) return refuse('cex_unread', `exchange prices for ${i.symbol} were last read ${tickersAgeS} s ago (limit ${limits.maxCexAgeS} s).`);
  if (cex && cex.bps > limits.maxDivergenceBps) {
    return refuse('cex_diverged', `desk price ${money(i.deskUsd)} is ${percent(cex.bps)} from ${money(cex.usd)}, the median of ${cex.venues.join(', ')} (limit ${percent(limits.maxDivergenceBps)}).`);
  }
  if (compared && (!vol || i.nowS - compared.at > limits.maxVolAgeS)) return refuse('vol_unread', `the 30-day price history of ${i.symbol} is not read yet or is too old.`);
  if (vol && vol.gapPct > limits.maxVolGapPct) {
    return refuse('vol_diverged', `desk 30-day realized volatility ${(vol.desk * 100).toFixed(1)}% is ${vol.gapPct}% away from ${(vol.cg * 100).toFixed(1)}% on CoinGecko (limit ${limits.maxVolGapPct}%).`);
  }
  if (i.pools && (!liquidity || i.nowS - i.pools.at > limits.maxPoolAgeS)) return refuse('liq_unread', `the Solana pools of ${i.symbol} are not read yet or the read is too old.`);
  if (liquidity && liquidity.usd < limits.minPoolLiquidityUsd) {
    return refuse('liq_thin', `the Solana pools of ${i.symbol} hold ${dollars(liquidity.usd)} against USDC, USDT and SOL (minimum ${dollars(limits.minPoolLiquidityUsd)}), too thin to trust the price.`);
  }
  return { ok: true, code: 'ok', reason: null, aggregate, cex, vol, liquidity };
}
