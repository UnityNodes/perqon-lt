import test from 'node:test';
import assert from 'node:assert/strict';
import { createGuard, guardMode, keyPlan, parseCoinIds, parseHistory, parsePrices, parseTickers, type CgSource } from './coingecko.ts';
import { MARKETS } from './config.ts';

const NOW = 1_796_900_000;
const nvda = MARKETS.find((m) => m.symbol === 'NVDAx')!;

const rawTicker = {
  base: 'NVDAX', target: 'USDT', market: { name: 'Bybit', identifier: 'bybit_spot' },
  converted_last: { usd: 128.41 }, converted_volume: { usd: 1_109_728 }, bid_ask_spread_percentage: 0.046,
  last_traded_at: new Date((NOW - 60) * 1000).toISOString(), is_stale: false, is_anomaly: false,
};

const hourly = (step: number) => Array.from({ length: 721 }, (_, i) => ({ time: NOW - (720 - i) * 3600, close: 128 * (i % 2 ? 1 + step : 1) }));

function fake(over: Partial<CgSource> = {}) {
  const calls: string[] = [];
  const source: CgSource = {
    coinIds: async (mints) => { calls.push(`coinIds ${mints.join(',')}`); return Object.fromEntries(mints.map((m) => [m, 'nvidia-xstock'])); },
    prices: async (ids) => { calls.push(`prices ${ids.join(',')}`); return { 'nvidia-xstock': { usd: 128.1, updatedAt: NOW - 20 } }; },
    tickers: async (id) => { calls.push(`tickers ${id}`); return parseTickers({ tickers: [rawTicker] }); },
    history: async (id) => { calls.push(`history ${id}`); return hourly(0.01); },
    ...over,
  };
  return { source, calls };
}

const guardFor = (source: CgSource, deskUsd = 128.2, mode: 'required' | 'off' = 'required') =>
  createGuard({ source, markets: [nvda], deskUsd: () => deskUsd, mode, plan: 'pro', now: () => NOW });

test('simple price rows become usd and the time CoinGecko updated them', () => {
  assert.deepEqual(parsePrices({ 'nvidia-xstock': { usd: 128.1, last_updated_at: NOW }, broken: {} }), { 'nvidia-xstock': { usd: 128.1, updatedAt: NOW } });
});

test('ticker rows keep what the CEX reference needs', () => {
  assert.deepEqual(parseTickers({ tickers: [rawTicker] }), [{
    venue: 'Bybit', base: 'NVDAX', usd: 128.41, tradedAt: NOW - 60, volumeUsd: 1_109_728, spreadPct: 0.046, stale: false, anomaly: false,
  }]);
});

test('coin ids are matched by the Solana mint address, not by symbol', () => {
  const list = [{ id: 'nvidia-xstock', platforms: { solana: nvda.priceMint } }, { id: 'impostor', symbol: 'nvdax', platforms: { solana: 'Other' } }, { id: 'bare' }];
  assert.deepEqual(parseCoinIds(list, [nvda.priceMint]), { [nvda.priceMint]: 'nvidia-xstock' });
});

test('only unread tickers are asked for again', async () => {
  const { source, calls } = fake();
  const g = guardFor(source);
  await g.refreshPrices();
  await g.refreshTickers();
  await g.refreshTickers(Infinity);
  await g.refreshTickers(600);
  assert.equal(calls.filter((c) => c.startsWith('tickers')).length, 1);
  await g.refreshTickers();
  assert.equal(calls.filter((c) => c.startsWith('tickers')).length, 2);
});

test('the key decides the plan, and a pro key wins', () => {
  assert.equal(keyPlan('p', 'd'), 'pro');
  assert.equal(keyPlan('', 'd'), 'demo');
  assert.equal(keyPlan('', ''), 'keyless');
});

test('the guard is required with a pro key, off otherwise, either can be forced, and a typo stops the start', () => {
  assert.equal(guardMode('', 'pro'), 'required');
  assert.equal(guardMode('', 'keyless'), 'off');
  assert.equal(guardMode('off', 'pro'), 'off');
  assert.equal(guardMode('Required', 'keyless'), 'required');
  assert.equal(guardMode('', 'demo'), 'off');
  assert.throws(() => guardMode('requierd', 'pro'), /COINGECKO_GUARD/);
});

test('before the first read a required guard refuses', () => {
  const g = guardFor(fake().source);
  assert.equal(g.verdict(nvda).code, 'no_data');
  assert.throws(() => g.assertOpen(nvda), (e: any) => e.status === 503 && /CoinGecko check/.test(e.message));
});

test('after a read of price and tickers the open is allowed', async () => {
  const { source, calls } = fake();
  const g = guardFor(source);
  await g.refreshPrices();
  await g.refreshTickers();
  assert.equal(g.verdict(nvda).ok, true);
  assert.doesNotThrow(() => g.assertOpen(nvda));
  assert.deepEqual(calls, [`coinIds ${nvda.priceMint}`, 'prices nvidia-xstock', 'tickers nvidia-xstock']);
});

test('the coin id is resolved from the mint once', async () => {
  const { source, calls } = fake();
  const g = guardFor(source);
  await g.refreshPrices();
  await g.refreshPrices();
  assert.equal(calls.filter((c) => c.startsWith('coinIds')).length, 1);
});

test('a desk price away from CoinGecko refuses the open', async () => {
  const g = guardFor(fake().source, 135);
  await g.refreshPrices();
  assert.throws(() => g.assertOpen(nvda), /5\.39% from CoinGecko/);
});

test('an outage keeps the last read until it ages out, and the error is reported', async () => {
  let down = false;
  let now = NOW;
  const base = fake().source;
  const source: CgSource = { ...base, prices: async (ids) => { if (down) throw new Error('HTTP 429'); return base.prices(ids); } };
  const g = createGuard({ source, markets: [nvda], deskUsd: () => 128.2, mode: 'required', plan: 'pro', now: () => now });
  await g.refreshPrices();
  await g.refreshTickers();
  down = true;
  await g.refreshPrices();
  assert.equal(g.verdict(nvda).ok, true);
  assert.equal(g.snapshot().error, 'HTTP 429');
  now = NOW + 600;
  assert.equal(g.verdict(nvda).code, 'stale');
});

test('a guard that is off refuses nothing', () => {
  const g = guardFor(fake().source, 999, 'off');
  assert.doesNotThrow(() => g.assertOpen(nvda));
  assert.equal(g.blockReason(nvda), null);
});

test('a failed ticker read refuses the open instead of passing it, and a price read does not erase the error', async () => {
  const g = guardFor(fake({ tickers: async () => { throw new Error('429 tickers'); } }).source);
  await g.refreshPrices();
  await g.refreshTickers();
  await g.refreshPrices();
  assert.equal(g.verdict(nvda).code, 'cex_unread');
  assert.match(g.snapshot().error!, /429 tickers/);
});

test('a mint CoinGecko does not list is named and looked up again only after an hour', async () => {
  let now = NOW;
  let asked = 0;
  const source = fake({ coinIds: async () => { asked++; return {}; } }).source;
  const g = createGuard({ source, markets: [nvda], deskUsd: () => 128.2, mode: 'required', plan: 'pro', now: () => now });
  await g.refreshPrices();
  await g.refreshPrices();
  assert.equal(asked, 1);
  assert.match(g.snapshot().error!, /NVDAx/);
  now = NOW + 3601;
  await g.refreshPrices();
  assert.equal(asked, 2);
});

test('the snapshot carries the attribution, the endpoints and the read times', async () => {
  const g = guardFor(fake().source);
  await g.refreshPrices();
  await g.refreshTickers();
  const s = g.snapshot();
  assert.equal(s.attribution, 'Data by Coingecko API');
  assert.equal(s.markets[0].coinId, 'nvidia-xstock');
  assert.equal(s.markets[0].priceFetchedAt, NOW);
  assert.equal(s.markets[0].tickersFetchedAt, NOW);
  assert.match(s.endpoints.price, /simple\/price/);
  assert.match(s.endpoints.tickers, /tickers/);
});

test('market chart rows become hourly closes in seconds', () => {
  assert.deepEqual(parseHistory({ prices: [[NOW * 1000, 128.1], [(NOW + 3600) * 1000, 0], [NaN, 5]] }), [{ time: NOW, close: 128.1 }]);
});

test('with a desk volatility, an open waits for the CoinGecko history and then compares the two', async () => {
  const { source, calls } = fake();
  let desk = 0.4;
  const g = createGuard({ source, markets: [nvda], deskUsd: () => 128.2, deskVol: () => desk, mode: 'required', plan: 'pro', now: () => NOW });
  await g.refreshPrices();
  await g.refreshTickers();
  assert.equal(g.verdict(nvda).code, 'vol_unread');
  await g.refreshHistory();
  const read = g.verdict(nvda).vol!;
  assert.ok(read.cg > 0.9 && read.cg < 0.96, String(read.cg));
  assert.equal(g.verdict(nvda).code, 'vol_diverged');
  desk = read.cg;
  assert.equal(g.verdict(nvda).code, 'ok');
  await g.refreshHistory(1800);
  assert.equal(calls.filter((c) => c.startsWith('history')).length, 1);
});

test('a failed history read keeps the open refused and says why', async () => {
  const g = createGuard({ source: fake({ history: async () => { throw new Error('429 slow down'); } }).source, markets: [nvda], deskUsd: () => 128.2, deskVol: () => 0.9, mode: 'required', plan: 'pro', now: () => NOW });
  await g.refreshPrices();
  await g.refreshTickers();
  await g.refreshHistory();
  assert.equal(g.verdict(nvda).code, 'vol_unread');
  assert.match(g.snapshot().error!, /429/);
});
