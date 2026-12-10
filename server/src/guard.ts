export const GUARD_LIMITS = {
  maxDivergenceBps: 150,
  maxAgeS: 300,
  maxCexAgeS: 900,
  minCexVolumeUsd: 10_000,
  maxCexSpreadPct: 2,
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

export type GuardCode = 'ok' | 'no_data' | 'stale' | 'diverged' | 'cex_unread' | 'cex_diverged';

export type Verdict = {
  ok: boolean;
  code: GuardCode;
  reason: string | null;
  aggregate: { usd: number; bps: number; ageS: number } | null;
  cex: (CexReference & { bps: number }) | null;
};

export type GuardInput = {
  symbol: string;
  nowS: number;
  deskUsd: number;
  aggregate: { usd: number; updatedAt: number } | null;
  tickers: CexTicker[];
  tickersAt: number;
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

export function evaluateGuard(i: GuardInput, limits: GuardLimits = GUARD_LIMITS): Verdict {
  const ref = cexReference(i.tickers, i.nowS, limits);
  const aggregate = i.aggregate && positive(i.aggregate.usd)
    ? { usd: i.aggregate.usd, ageS: Math.max(0, i.nowS - i.aggregate.updatedAt), bps: positive(i.deskUsd) ? bpsBetween(i.deskUsd, i.aggregate.usd) : 0 }
    : null;
  const cex = ref ? { ...ref, bps: positive(i.deskUsd) ? bpsBetween(i.deskUsd, ref.usd) : 0 } : null;
  const refuse = (code: GuardCode, reason: string): Verdict => ({ ok: false, code, reason: `CoinGecko check: ${reason} ${OFF}`, aggregate, cex });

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
  return { ok: true, code: 'ok', reason: null, aggregate, cex };
}
