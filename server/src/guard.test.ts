import test from 'node:test';
import assert from 'node:assert/strict';
import { cexReference, evaluateGuard, isCentralized, GUARD_LIMITS, type CexTicker } from './guard.ts';

const NOW = 1_796_900_000;

const ticker = (venue: string, usd: number, over: Partial<CexTicker> = {}): CexTicker => ({
  venue, base: 'NVDAX', usd, tradedAt: NOW - 60, volumeUsd: 500_000, spreadPct: 0.05, stale: false, anomaly: false, ...over,
});

const input = (over: Record<string, unknown> = {}) => ({
  symbol: 'NVDAx', nowS: NOW, deskUsd: 128.2, aggregate: { usd: 128.1, updatedAt: NOW - 30 }, tickersAt: NOW - 60, tickers: [ticker('Bybit', 128.4), ticker('Kraken', 128.34)], ...over,
});

test('a DEX ticker carries the mint as its base, a centralized one carries the symbol', () => {
  assert.equal(isCentralized({ base: 'NVDAX' }), true);
  assert.equal(isCentralized({ base: 'XSC9QVGR1EFVDFGLRVSMKZV3QI45LTBJEUKSPMX9QEH' }), false);
});

test('the CEX reference is the median of fresh, liquid, centralized tickers', () => {
  const ref = cexReference([
    ticker('Bybit', 128.0), ticker('Kraken', 128.4), ticker('Gate', 129.0),
    ticker('Raydium', 90, { base: 'XSC9QVGR1EFVDFGLRVSMKZV3QI45LTBJEUKSPMX9QEH' }),
    ticker('Old', 90, { tradedAt: NOW - GUARD_LIMITS.maxCexAgeS - 1 }),
    ticker('Thin', 90, { volumeUsd: 25 }),
    ticker('Wide', 90, { spreadPct: 5 }),
    ticker('Stale', 90, { stale: true }),
    ticker('Odd', 90, { anomaly: true }),
  ], NOW);
  assert.deepEqual(ref, { usd: 128.4, venues: ['Bybit', 'Kraken', 'Gate'] });
});

test('no usable centralized ticker means there is no CEX reference', () => {
  assert.equal(cexReference([ticker('Thin', 128, { volumeUsd: 1 })], NOW), null);
});

test('agreeing sources pass and report the gap to each', () => {
  const v = evaluateGuard(input());
  assert.equal(v.ok, true);
  assert.equal(v.code, 'ok');
  assert.equal(v.reason, null);
  assert.equal(v.aggregate?.bps, 8);
  assert.equal(v.cex?.venues.length, 2);
});

test('no CoinGecko price refuses', () => {
  const v = evaluateGuard(input({ aggregate: null }));
  assert.equal(v.ok, false);
  assert.equal(v.code, 'no_data');
  assert.match(v.reason!, /NVDAx/);
});

test('a CoinGecko price older than the limit refuses and says how old', () => {
  const v = evaluateGuard(input({ aggregate: { usd: 128.1, updatedAt: NOW - 412 } }));
  assert.equal(v.code, 'stale');
  assert.match(v.reason!, /412 s/);
});

test('a desk price too far from the CoinGecko price refuses with both numbers', () => {
  const v = evaluateGuard(input({ deskUsd: 131.07 }));
  assert.equal(v.code, 'diverged');
  assert.match(v.reason!, /131\.07/);
  assert.match(v.reason!, /128\.10/);
  assert.match(v.reason!, /limit 1\.50%/);
});

test('the centralized median catches what the DEX-weighted aggregate does not', () => {
  const v = evaluateGuard(input({ deskUsd: 131.07, aggregate: { usd: 131.0, updatedAt: NOW - 10 } }));
  assert.equal(v.code, 'cex_diverged');
  assert.match(v.reason!, /Bybit, Kraken/);
});

test('missing CEX tickers do not refuse on their own, and the verdict says there was none', () => {
  const v = evaluateGuard(input({ tickers: [] }));
  assert.equal(v.ok, true);
  assert.equal(v.cex, null);
});

test('exchange tickers that were never read refuse', () => {
  const v = evaluateGuard(input({ tickers: [], tickersAt: 0 }));
  assert.equal(v.code, 'cex_unread');
  assert.match(v.reason!, /not read yet/);
});

test('exchange tickers older than the limit refuse and say how old', () => {
  const v = evaluateGuard(input({ tickersAt: NOW - 1200 }));
  assert.equal(v.code, 'cex_unread');
  assert.match(v.reason!, /1200 s/);
});

test('no desk price refuses', () => {
  const v = evaluateGuard(input({ deskUsd: NaN }));
  assert.equal(v.ok, false);
  assert.equal(v.code, 'no_data');
});

const vol = (desk: number | null, cg: number | null, at = NOW - 60) => ({ desk, cg, at });

test('close volatilities pass and report the gap', () => {
  const v = evaluateGuard(input({ vol: vol(0.99, 1.03) }));
  assert.equal(v.code, 'ok');
  assert.deepEqual(v.vol, { desk: 0.99, cg: 1.03, gapPct: 3.9 });
});

test('a desk volatility far from CoinGecko refuses, in either direction', () => {
  for (const desk of [0.2, 0.5]) {
    const v = evaluateGuard(input({ vol: vol(desk, 0.32) }));
    assert.equal(v.ok, false);
    assert.equal(v.code, 'vol_diverged');
    assert.match(v.reason!, /30-day realized volatility.*New positions are off/);
  }
});

test('unread or old CoinGecko price history refuses', () => {
  assert.equal(evaluateGuard(input({ vol: vol(0.3, null, 0) })).code, 'vol_unread');
  assert.equal(evaluateGuard(input({ vol: vol(0.3, 0.3, NOW - GUARD_LIMITS.maxVolAgeS - 1) })).code, 'vol_unread');
});

test('without a desk volatility there is nothing to compare', () => {
  const v = evaluateGuard(input({ vol: vol(null, 0.3) }));
  assert.equal(v.code, 'ok');
  assert.equal(v.vol, null);
});

test('deep pools pass and the liquidity is reported', () => {
  const v = evaluateGuard(input({ pools: { usd: 4_346_001, at: NOW - 60 } }));
  assert.equal(v.ok, true);
  assert.deepEqual(v.liquidity, { usd: 4_346_001 });
});

test('thin pools refuse with what they hold and the minimum', () => {
  const v = evaluateGuard(input({ pools: { usd: 42_000, at: NOW - 60 } }));
  assert.equal(v.code, 'liq_thin');
  assert.match(v.reason!, /\$42,000/);
  assert.match(v.reason!, /\$100,000/);
});

test('unread or old pool data refuses instead of passing', () => {
  assert.equal(evaluateGuard(input({ pools: { usd: null, at: 0 } })).code, 'liq_unread');
  assert.equal(evaluateGuard(input({ pools: { usd: 4_000_000, at: NOW - GUARD_LIMITS.maxPoolAgeS - 1 } })).code, 'liq_unread');
});

test('an exchange that disagreed when it was read still disagrees while that read is in use', () => {
  const tickers = [ticker('Bybit', 134.7, { tradedAt: NOW - 700 })];
  assert.equal(evaluateGuard(input({ tickers, tickersAt: NOW })).code, 'cex_diverged');
  assert.equal(evaluateGuard(input({ tickers, tickersAt: NOW, nowS: NOW + 201, aggregate: { usd: 128.1, updatedAt: NOW + 200 } })).code, 'cex_diverged');
});
