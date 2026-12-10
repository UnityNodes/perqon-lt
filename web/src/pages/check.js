import '../tokens.css';
import '../components.css';
import '../app.css';
import '../check.css';
import { mountShell } from '../lib/shell.js';
import { api } from '../lib/api.js';
import { $ } from '../lib/ui.js';
import { esc } from '../lib/format.js';
import { marketCards, summary, errorNote } from '../lib/cg-guard.js';

mountShell();

const PILL = { open: ['pos', 'Passes'], refused: ['warn', 'Refused'], off: ['', 'Not checked'] };
const state = { snap: null, error: null };

const side = (label, ref, empty) => `<div class="cg-ref">
  <dt>${label}</dt>
  <dd>${ref ? `<b class="num">${ref.price}</b> <span class="meta num">gap ${ref.gap}</span>` : `<span class="meta">${esc(empty)}</span>`}</dd>
  ${ref ? `<dd class="meta cg-when">${ref.venues ? `${esc(ref.venues)}, ` : ''}read ${ref.read}</dd>` : ''}
</div>`;

const card = (c) => `<article class="panel cg-card">
  <header><h2>${esc(c.symbol)}</h2><span class="pill ${PILL[c.state][0]}">${PILL[c.state][1]}</span></header>
  <dl>
    <div class="cg-ref"><dt>Desk (Jupiter)</dt><dd><b class="num">${c.desk}</b></dd></div>
    ${side('CoinGecko', c.aggregate, 'No price yet.')}
    ${side('Exchanges, median', c.exchanges, c.noExchanges)}
    <div class="cg-ref"><dt>Realized volatility, 30 days</dt><dd>${c.vol ? `<b class="num">${c.vol.cg}</b> <span class="meta num">gap ${c.vol.gap}</span>` : '<span class="meta">Not compared.</span>'}</dd>
    ${c.vol ? `<dd class="meta cg-when">desk measures ${c.vol.desk}${c.iv ? `, sells at ${c.iv.sells}, buys at ${c.iv.buys}` : ''}</dd>` : ''}</div>
    <div class="cg-ref"><dt>Solana pools</dt><dd>${c.liquidity ? `<b class="num">${c.liquidity}</b>` : '<span class="meta">Not read yet.</span>'}</dd>
    <dd class="meta cg-when">against USDC, USDT and SOL</dd></div>
  </dl>
  ${c.reason ? `<p class="cg-reason">${esc(c.reason)}</p>` : ''}
</article>`;

const rules = (s) => [
  `The CoinGecko price is no older than ${s.limits.maxAgeS} seconds.`,
  `The desk price is within ${(s.limits.maxDivergenceBps / 100).toFixed(2)}% of the CoinGecko price.`,
  `The CoinGecko price is mostly decided by the same Solana pools Jupiter routes through, so the desk price is also compared with the median of centralized exchange tickers, within the same limit.`,
  `Exchange tickers count only if they traded in the last ${Math.round(s.limits.maxCexAgeS / 60)} minutes, with at least $${s.limits.minCexVolumeUsd.toLocaleString('en-US')} of daily volume. A market with none is judged on the CoinGecko price alone.`,
  `The 30-day realized volatility the desk starts its premiums from is within ${s.limits.maxVolGapPct}% of the one measured from CoinGecko hourly prices. The markup and floor on the selling side and the separate buying figure are not compared.`,
  `The stock's Solana pools against USDC, USDT and SOL hold at least $${s.limits.minPoolLiquidityUsd.toLocaleString('en-US')}. The desk price comes from these pools, and a thin one is easy to push.`,
  `If a source has not been read, the open is refused. Closing, settling and funding are not checked.`,
];

function render() {
  const s = state.snap;
  if (!s) {
    $('#cgStatus').innerHTML = `<span class="meta">${esc(state.error || 'Reading the desk...')}</span>`;
    return;
  }
  const now = Math.floor(Date.now() / 1000);
  $('#cgStatus').innerHTML = `<strong>${esc(summary(s))}</strong>
    <a class="link" href="https://www.coingecko.com/en/api" target="_blank" rel="noopener">${esc(s.attribution)}</a>
    ${s.error ? `<span class="meta">${esc(errorNote(s.error))}</span>` : ''}
    ${state.error ? `<span class="meta">${esc(state.error)} Showing the last answer.</span>` : ''}`;
  $('#cgGrid').innerHTML = marketCards(s, now).map(card).join('');
  $('#cgRules').innerHTML = rules(s).map((r) => `<li>${esc(r)}</li>`).join('');
  $('#cgSources').innerHTML = [
    ['Coin ids, matched by mint address', s.endpoints.coin],
    ['CoinGecko price and its update time', s.endpoints.price],
    ['Exchange tickers', s.endpoints.tickers],
    ['Hourly prices for volatility', s.endpoints.history],
    ['Pool liquidity, on-chain', s.endpoints.pools],
  ].map(([k, v]) => `<div><dt>${k}</dt><dd><code class="mono">${esc(v)}</code></dd></div>`).join('');
}

async function load() {
  try {
    state.snap = await api.coingecko();
    state.error = null;
  } catch (e) {
    state.error = e.message;
  }
  render();
}

load();
setInterval(() => document.visibilityState === 'visible' && load(), 15000);
