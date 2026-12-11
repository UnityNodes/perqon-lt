import test from 'node:test';
import assert from 'node:assert/strict';
import { marketCards, summary, errorNote, ticketLine, lineHtml, shortReason, isRefusal } from '../src/lib/cg-guard.js';

const NOW = 1_796_900_000;

const market = (over = {}) => ({
  symbol: 'NVDAx', coinId: 'nvidia-xstock', deskUsd: 127.58, priceFetchedAt: NOW - 12, tickersFetchedAt: NOW - 95,
  verdict: { ok: true, code: 'ok', reason: null, aggregate: { usd: 127.76, bps: 14, ageS: 30 }, cex: { usd: 127.71, bps: 10, venues: ['Bybit', 'Kraken'] } },
  ...over,
});
const snapshot = (markets, over = {}) => ({ mode: 'required', at: NOW, markets, ...over });

test('a market that agrees shows both references with their gaps and read ages', () => {
  const [c] = marketCards(snapshot([market()]), NOW);
  assert.equal(c.state, 'open');
  assert.equal(c.desk, '$127.58');
  assert.deepEqual(c.aggregate, { price: '$127.76', gap: '0.14%', read: '12 s ago' });
  assert.deepEqual(c.exchanges, { price: '$127.71', gap: '0.10%', venues: 'Bybit, Kraken', read: '1 min ago' });
  assert.equal(c.vol, null);
});

test('a volatility comparison is shown as two percentages and their gap', () => {
  const verdict = { ...market().verdict, vol: { desk: 1.03, cg: 0.991, gapPct: 3.9 } };
  assert.deepEqual(marketCards(snapshot([market({ verdict })]), NOW)[0].vol, { desk: '103.0%', cg: '99.1%', gap: '3.9%' });
});

test('pool liquidity is shown in whole dollars, and its absence is not a number', () => {
  const verdict = { ...market().verdict, liquidity: { usd: 4346001.7 } };
  assert.equal(marketCards(snapshot([market({ verdict })]), NOW)[0].liquidity, '$4,346,002');
  assert.equal(marketCards(snapshot([market()]), NOW)[0].liquidity, null);
});

test('a refused market carries the reason', () => {
  const [c] = marketCards(snapshot([market({ verdict: { ok: false, code: 'diverged', reason: 'CoinGecko check: too far.', aggregate: null, cex: null } })]), NOW);
  assert.equal(c.state, 'refused');
  assert.equal(c.reason, 'CoinGecko check: too far.');
  assert.equal(c.aggregate, null);
});

test('no usable exchange ticker is said plainly, and unread is not the same as none', () => {
  const none = market({ verdict: { ok: true, code: 'ok', reason: null, aggregate: { usd: 452, bps: 1, ageS: 10 }, cex: null } });
  assert.equal(marketCards(snapshot([none]), NOW)[0].noExchanges, 'No exchange ticker is fresh and liquid enough.');
  const unread = { ...none, tickersFetchedAt: null };
  assert.equal(marketCards(snapshot([unread]), NOW)[0].noExchanges, 'Exchange tickers are not read yet.');
});

test('with the check off no market claims to be checked', () => {
  const [c] = marketCards(snapshot([market()], { mode: 'off' }), NOW);
  assert.equal(c.state, 'off');
  assert.equal(c.reason, null);
});

test('the summary counts the markets that can open', () => {
  const refused = market({ verdict: { ok: false, code: 'stale', reason: 'x', aggregate: null, cex: null } });
  assert.equal(summary(snapshot([market(), refused])), '1 of 2 markets pass the CoinGecko check.');
  assert.equal(summary(snapshot([market()], { mode: 'off' })), 'The CoinGecko check is off on this server.');
});

test('a failed read is one plain sentence, never the raw upstream body', () => {
  assert.equal(errorNote('429 {"status":{"error_code":429}}'), 'CoinGecko is rate limiting this desk.');
  assert.equal(errorNote('Request timed out.'), 'The last CoinGecko read failed.');
  assert.equal(errorNote('no coin for mint of QQQx'), 'The last CoinGecko read failed.');
  assert.equal(errorNote(null), null);
});

test('a ticket line says what passed, with the numbers that were compared', () => {
  const verdict = { ...market().verdict, vol: { desk: 1.03, cg: 0.991, gapPct: 3.9 }, liquidity: { usd: 3530521 } };
  assert.deepEqual(ticketLine(snapshot([market({ verdict })]), 'NVDAx'), { ok: true, text: 'price gap 0.14%, volatility gap 3.9%, pools $3.5M' });
  const small = { ...verdict, vol: null, liquidity: { usd: 622985 } };
  assert.equal(ticketLine(snapshot([market({ verdict: small })]), 'NVDAx').text, 'price gap 0.14%, pools $623k');
});

test('a ticket line for a refused market is the reason itself', () => {
  const verdict = { ok: false, code: 'liq_thin', reason: 'CoinGecko check: thin. New positions are off.', aggregate: null, cex: null };
  assert.deepEqual(ticketLine(snapshot([market({ verdict })]), 'NVDAx'), { ok: false, text: 'CoinGecko check: thin. New positions are off.' });
});

test('a ticket says nothing when there is nothing true to say', () => {
  assert.equal(ticketLine(null, 'NVDAx'), null);
  assert.equal(ticketLine(snapshot([market()], { mode: 'off' }), 'NVDAx'), null);
  assert.equal(ticketLine(snapshot([market()]), 'MSFTx'), null);
});

test('the volatility the desk sells and buys at is shown apart from the one it compares', () => {
  const verdict = { ...market().verdict, vol: { desk: 0.38, cg: 0.39, gapPct: 2.6 } };
  assert.deepEqual(marketCards(snapshot([market({ verdict, deskIv: { ask: 0.55, bid: 0.3 } })]), NOW)[0].iv, { sells: '55.0%', buys: '30.0%' });
  assert.equal(marketCards(snapshot([market({ verdict })]), NOW)[0].iv, null);
});

test('a CoinGecko refusal gets a short label where the full reason would not fit, other reasons stay as they are', () => {
  assert.equal(shortReason('CoinGecko check: the Solana pools of NVDAx are too thin. New positions are off.', 'New positions are off'), 'New positions are off');
  assert.equal(shortReason('Calls on NVDAx are sold out for this epoch.', 'New positions are off'), 'Calls on NVDAx are sold out for this epoch.');
  assert.equal(shortReason(null, 'New positions are off'), null);
});

test('only a reason from the CoinGecko check counts as its refusal', () => {
  assert.equal(isRefusal('CoinGecko check: no data. New positions are off.'), true);
  assert.equal(isRefusal('The price feed is late.'), false);
  assert.equal(isRefusal(undefined), false);
});

const CREDIT = '<a class="cg-credit-line" href="https://www.coingecko.com/en/api" target="_blank" rel="noopener noreferrer">Data by Coingecko API</a>';

test('the check line in an order form credits CoinGecko next to the numbers, passed or refused', () => {
  const esc = (s) => s.replaceAll('<', '&lt;');
  assert.equal(lineHtml({ ok: true, text: 'price gap 0.02%' }, esc), `<a href="/check">CoinGecko check passed</a>: price gap 0.02%.${CREDIT}`);
  assert.equal(lineHtml({ ok: false, text: 'CoinGecko check: <b> pools too thin.' }, esc), `CoinGecko check: &lt;b> pools too thin. <a href="/check">Details</a>${CREDIT}`);
  assert.equal(lineHtml(null, esc), '');
});
