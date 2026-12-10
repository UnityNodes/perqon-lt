import './env.ts';
import { MARKETS, COINGECKO_PRO_API_KEY, COINGECKO_DEMO_API_KEY, CG_MAX_DIVERGENCE_BPS, CG_MAX_AGE_S } from './config.ts';
import { createGuard, keyPlan, sdkSource } from './coingecko.ts';
import { GUARD_LIMITS } from './guard.ts';
import { fetchJupiterPrices } from './jupiter.ts';

const plan = keyPlan(COINGECKO_PRO_API_KEY, COINGECKO_DEMO_API_KEY);
const limits = { ...GUARD_LIMITS, maxDivergenceBps: CG_MAX_DIVERGENCE_BPS, maxAgeS: CG_MAX_AGE_S };

console.log(`Checking ${MARKETS.length} xStocks against CoinGecko (${plan === 'keyless' ? 'no key: about 5 requests a minute, takes a few minutes' : `${plan} key`})`);

const { data } = await fetchJupiterPrices(MARKETS.map((m) => m.mint));
const guard = createGuard({
  source: sdkSource(plan, COINGECKO_PRO_API_KEY, COINGECKO_DEMO_API_KEY),
  markets: MARKETS,
  deskUsd: (m) => data[m.mint]?.usdPrice ?? NaN,
  mode: 'required',
  plan,
  limits,
});

const unread = () => guard.snapshot().markets.some((m) => !m.priceFetchedAt || !m.tickersFetchedAt);
for (let attempt = 0; attempt < 3 && (attempt === 0 || unread()); attempt++) {
  await guard.refreshPrices();
  await guard.refreshTickers(Infinity);
}
await guard.refreshPrices();
const snap = guard.snapshot();

const money = (x: number | null | undefined) => (x == null || !Number.isFinite(x) ? '-' : x.toFixed(2));
console.table(snap.markets.map((m) => ({
  market: m.symbol,
  desk: money(m.deskUsd),
  coingecko: money(m.verdict.aggregate?.usd),
  gapBps: m.verdict.aggregate?.bps ?? '-',
  cexMedian: money(m.verdict.cex?.usd),
  cexGapBps: m.verdict.cex?.bps ?? '-',
  cexVenues: m.tickersFetchedAt ? m.verdict.cex?.venues.length ?? 0 : 'not read',
  verdict: m.verdict.code,
})));
for (const m of snap.markets) if (m.verdict.reason) console.log(`${m.symbol}: ${m.verdict.reason}`);
if (snap.error) console.log(`last error: ${snap.error}`);
console.log(`limit ${limits.maxDivergenceBps} bps, max age ${limits.maxAgeS} s, read ${new Date(snap.at * 1000).toISOString()}`);
console.log(Object.values(snap.endpoints).join('  '));
console.log(snap.attribution);
process.exit(snap.markets.some((m) => m.verdict.aggregate) ? 0 : 1);
