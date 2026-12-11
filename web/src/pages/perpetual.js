// Perpetual: a leveraged long on an xStock that never expires. Under the hood it is the desk's
// everlasting capped-call book (a perpetual option) — presented as a perp: you pick margin and
// leverage, the desk reserves the notional, you pay daily funding from margin and close whenever.
// The quote and its Ed25519 instruction come from the desk; the bytes are decoded and checked
// against what the screen shows before the wallet is asked to sign. Long only — the program has
// no put, so there is no short side (the Short control is disabled, not faked).
import '../tokens.css';
import '../components.css';
import '../app.css';
import '../perpetual.css';
import { mountShell, shell } from '../lib/shell.js';
import { api } from '../lib/api.js';
import * as W from '../lib/wallet.js';
import { loadBalances } from '../lib/chain.js';
import { quoteAuth } from '../lib/signin.js';
import '../lib/cg-line.js';
import { isRefusal } from '../lib/cg-guard.js';
import { ensureRisk } from '../lib/risk.js';
import { txToast, $ } from '../lib/ui.js';
import { now, esc, usdc, usdc4, price, tokens, fromRaw, toRaw, signedUsdc, pct } from '../lib/format.js';
import {
  decodePerpQuote, checkPerpQuote, bytesFrom, perpTradeInstructions, sendInstructions, ed25519Data,
  pdas, PERP_QUOTE_SIZE, PERP_KIND,
} from '../lib/tx.js';
import { getAddressEncoder, address } from '@solana/kit';
import { accountUrl, txUrl, NETWORK } from '../lib/env.js';
import { mountChart } from '../lib/chart.js';

mountShell();

const LOCK_S = 4; // the last seconds are not enough to sign and land
const STEP = 0.01; // size rounds to whole cents of a token, like the options desk
const LEVELS = [1, 2, 3, 5, 10]; // leverage presets
const addrBytes = (a) => Uint8Array.from(getAddressEncoder().encode(address(a)));
const sameBytes = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

const st = {
  markets: [],
  market: null,
  bal: null,
  marginText: '20',
  lev: 2,
  positions: [],
  book: null,
  firm: null, // the live signed open quote
  phase: 'idle',
  timer: 0,
  poll: 0,
  chart: null,
  sizeText: '', // the size sent with the firm quote (derived), checked byte-for-byte
};

const m = () => st.market;
const sym = () => m()?.symbol || 'xStock';
const spot = () => m()?.price ?? null;
const mult = () => m()?.multiplier || 1;
const marginNum = () => { const n = Number(st.marginText); return Number.isFinite(n) && n > 0 ? n : null; };

/** From margin + leverage: the notional the book reserves, the token size (rounded), the entry. */
function derived() {
  const mg = marginNum();
  const s = spot();
  if (mg == null || s == null || s <= 0) return null;
  const target = mg * st.lev; // USDC of exposure the trader asks for
  let size = Number((Math.round(target / (s * mult()) / STEP) * STEP).toFixed(2));
  if (!(size >= STEP)) return { size: 0, notional: 0, strike: s };
  const notional = s * mult() * size; // what the book actually reserves (cap × size)
  return { size, notional, strike: s };
}

/* ----------------------------------------------------------------- data */

async function loadMarketsAndBook() {
  const [markets, book] = await Promise.all([api.markets().catch(() => null), api.perpBook().catch(() => null)]);
  st.deskDown = markets == null;
  const pageNote = $('#pageNote');
  if (pageNote) pageNote.innerHTML = st.deskDown ? '<p class="note" role="alert">Desk prices are unavailable right now. Try again in a minute.</p>' : '';
  st.markets = st.deskDown ? st.markets || [] : markets.filter((x) => x.price != null);
  st.book = book;
  const want = st.market?.symbol || shell.market?.symbol;
  st.market = st.markets.find((x) => x.symbol === want) || st.markets[0] || null;
  renderMarkets();
  renderStats();
  renderTicket();
  renderBook();
  renderChart();
}

/** Light refresh on a timer: fresh prices and book, no re-mount, no reset of a live quote. */
async function refresh() {
  try {
    const [markets, book] = await Promise.all([api.markets(), api.perpBook().catch(() => st.book)]);
    const map = new Map(markets.filter((x) => x.price != null).map((x) => [x.symbol, x]));
    if (map.size) {
      st.markets = st.markets.map((x) => map.get(x.symbol) || x);
      if (st.market) st.market = map.get(st.market.symbol) || st.market;
    }
    st.book = book;
  } catch { /* keep last */ }
  renderStats();
  renderTicket();
  renderBook();
  renderChartLines();
}

async function loadMine() {
  const wallet = W.address();
  if (!wallet) { st.positions = []; renderPositions(); renderChartLines(); return; }
  try {
    const j = await api.perpPositions(wallet);
    st.positions = (j.positions || []).filter((p) => p.state === 'Open');
  } catch { st.positions = []; }
  renderPositions();
  renderChartLines();
}

async function loadBal() {
  const wallet = W.address();
  st.bal = wallet ? await loadBalances(wallet).catch(() => null) : null;
}

/* ----------------------------------------------------------------- render */

function pickMarket(symbol) {
  const next = st.markets.find((x) => x.symbol === symbol);
  if (!next || next.symbol === sym()) return;
  st.market = next;
  resetFlow();
  renderMarkets();
  renderStats();
  renderTicket();
  renderChart();
}

function renderMarkets() {
  const seg = $('#mkts');
  if (!seg) return;
  seg.innerHTML = st.markets
    .map((x) => `<button type="button" data-sym="${esc(x.symbol)}" aria-pressed="${x === m()}">${esc(x.symbol)}</button>`)
    .join('');
  seg.querySelectorAll('button').forEach((b) =>
    b.addEventListener('click', () => {
      pickMarket(b.dataset.sym);
      shell.setMarket(b.dataset.sym);
    }));
}

function renderLev() {
  const el = $('#levChips');
  if (!el) return;
  el.innerHTML = LEVELS.map((l) => `<button type="button" data-lev="${l}" aria-pressed="${l === st.lev}">${l}×</button>`).join('');
  el.querySelectorAll('button').forEach((b) =>
    b.addEventListener('click', () => {
      st.lev = Number(b.dataset.lev) || 1;
      clearFlow();
      renderLev();
      renderTicket();
    }));
  $('#levOut') && ($('#levOut').textContent = `${st.lev}×`);
}

function statItem(k, v, cls = '') {
  return `<div><dt>${esc(k)}</dt><dd class="num ${cls}">${v}</dd></div>`;
}
function renderStats() {
  const el = $('#stats');
  if (!el) return;
  const change = m()?.change;
  el.innerHTML = [
    statItem('Price', m() ? price(spot()) : '—'),
    statItem('24h', change != null ? pct(change) : '—', change != null ? (change >= 0 ? 'pos' : 'neg') : ''),
    statItem('Book free', st.book?.exists ? `${usdc(st.book.free)} USDC` : '—'),
    statItem('Open', st.book?.exists ? String(st.book.openCount) : '—'),
  ].join('');
}

function renderTicket() {
  const sub = $('#pSub');
  if (sub) sub.textContent = m() ? `${sym()} · long · no expiry` : '';
  const sl = $('#spotLine');
  if (sl) sl.innerHTML = m() ? `${esc(sym())} <span class="num">${price(spot())}</span>` : '&nbsp;';
  $('#sizeUnit') && ($('#sizeUnit').textContent = sym());
  $('cg-line')?.setAttribute('symbol', sym());
  $('#levOut') && ($('#levOut').textContent = `${st.lev}×`);
  const d = derived();
  $('#tExp').textContent = d && d.notional ? usdc(st.firm ? st.firm.reserved : d.notional) : '—';
  $('#tSize').textContent = d && d.size ? tokens(st.firm ? st.firm.size : d.size) : '—';
  $('#tEntry').textContent = st.firm ? price(st.firm.strike) : spot() != null ? price(spot()) : '—';
  $('#tFunding').textContent = st.firm ? usdc4(st.firm.dailyFundingAtOpen) : '—';
  // the signature perp-option number: price never liquidates you, so this is how long the
  // margin funds the daily funding at these terms (a real estimate, only once the desk has quoted).
  const fundedDays = st.firm && st.firm.dailyFundingAtOpen > 0 && marginNum() != null
    ? marginNum() / st.firm.dailyFundingAtOpen : null;
  $('#tRunway').textContent = fundedDays != null ? (fundedDays < 1 ? '<1' : String(Math.floor(fundedDays))) : '—';
  updateCta();
}

function renderBook() {
  const el = $('#bookLine');
  if (!el) return;
  el.textContent = st.book?.exists
    ? `Desk book: ${usdc(st.book.free)} USDC free of ${usdc(st.book.vaultUsdc)}, backing ${st.book.openCount} open`
    : st.book && st.book.ready === false ? 'Desk perp book is off right now.' : '';
}

/** Net PnL if closed now: capped intrinsic payout minus the funding already paid. */
function pnlOf(p) { return (p.payoutIfSettledNow ?? 0) - (p.fundingPaid ?? 0); }
/** The max-payout share price: entry plus the per-token cap converted back to a share price. */
function capPriceOf(p) { return p.strike && p.cap ? p.strike + p.cap / (mult() || 1) : null; }

function posCard(p) {
  const pnl = pnlOf(p);
  const closeVal = (p.payoutIfSettledNow ?? 0) + (p.margin ?? 0);
  const notional = (p.cap ?? 0) * (p.size ?? 0);
  const lev = p.margin > 0 ? notional / p.margin : null;
  const runway = p.fundingPerDay > 0 ? p.marginAfterOwed / p.fundingPerDay : null;
  const cls = pnl >= 0 ? 'pos' : 'neg';
  return `<div class="perp-pos" data-pos="${esc(p.position)}">
    <div class="perp-pos-head">
      <b><span class="perp-dir">Long</span> ${esc(p.market || 'xStock')}</b>
      <span class="meta">${tokens(p.size)} ${esc(p.market || '')}${lev ? ` · ${Math.round(lev)}×` : ''}</span>
    </div>
    <dl class="perp-pos-grid">
      <div><dt>Entry</dt><dd class="num">${price(p.strike)}</dd></div>
      <div><dt>Mark</dt><dd class="num">${p.spot != null ? price(p.spot) : '—'}</dd></div>
      <div><dt>PnL now</dt><dd class="num ${cls}">${signedUsdc(pnl)}</dd></div>
      <div><dt>Margin</dt><dd class="num">${usdc(p.margin)}</dd></div>
      <div><dt>Funding / day</dt><dd class="num">${usdc4(p.fundingPerDay)}</dd></div>
      <div><dt>Max payout</dt><dd class="num">${usdc(notional)}</dd></div>
    </dl>
    <div class="perp-pos-foot">
      <span class="meta">${runway != null ? `margin funds ~${runway < 1 ? '<1' : Math.floor(runway)} day${runway >= 2 ? 's' : ''}` : ''}</span>
      <button type="button" class="btn btn-secondary btn-sm" data-settle="${esc(p.position)}">Close · ${usdc(closeVal)}</button>
    </div>
  </div>`;
}

function renderPositions() {
  const el = $('#positions');
  if (!el) return;
  if (!W.address()) { el.innerHTML = '<p class="muted">Connect a wallet to see your positions.</p>'; return; }
  if (!st.positions.length) { el.innerHTML = '<p class="muted">No open positions yet.</p>'; return; }
  el.innerHTML = st.positions.map(posCard).join('');
  el.querySelectorAll('[data-settle]').forEach((b) => b.addEventListener('click', () => settle(b.dataset.settle, b)));
}

/* ----------------------------------------------------------------- chart */

function renderChart() {
  const psym = m()?.perpSymbol;
  if (!psym) return;
  if (!st.chart) st.chart = mountChart($('#chart'), { symbol: psym, tfEl: $('#tf'), tf: '1h' });
  else st.chart.setSymbol(psym);
  renderChartLines();
}

function renderChartLines() {
  if (!st.chart) return;
  const V = (n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
  const lines = [];
  for (const p of st.positions) {
    if (p.market !== sym() || !p.strike) continue;
    lines.push({ price: p.strike, color: V('--accent'), title: 'Entry', style: 0 });
    const cap = capPriceOf(p);
    if (cap) lines.push({ price: cap, color: V('--meta'), title: 'Max payout', style: 2 });
  }
  st.chart.setLines(lines);
}

/* ----------------------------------------------------------------- open flow */

function block() {
  const c = shell.core;
  if (c && !c.deployed) return `Not live on ${NETWORK} yet`;
  if (c?.config?.deskPaused) return 'Desk paused';
  if (st.book && st.book.ready === false) return 'Perp desk is off';
  if (!m()) return st.deskDown ? 'Desk unreachable' : 'Loading markets';
  if (m().paused) return `${sym()} paused by the issuer`;
  if (isRefusal(m().opt.reason)) return 'New positions are off';
  return null;
}

function formError() {
  if (marginNum() == null) return 'Enter the margin in USDC, e.g. 20.';
  if (st.bal && marginNum() > fromRaw(st.bal.usdc, 6)) return `You have ${usdc(fromRaw(st.bal.usdc, 6), 'down')} USDC.`;
  if (spot() == null) return 'Waiting for the price.';
  const d = derived();
  if (!d || d.size < STEP) return 'Raise the margin or leverage: the size rounds to zero.';
  if (st.book?.exists && d.notional > st.book.free + 1e-6) return `The desk book has ${usdc(st.book.free)} USDC free. Lower the leverage.`;
  return null;
}

function setCta(html, disabled = false) {
  const b = $('#cta');
  if (!b) return;
  b.innerHTML = html;
  b.disabled = disabled;
}

function updateCta() {
  if (st.phase === 'fetching' || st.phase === 'sending') return;
  if (!W.address()) { st.phase = 'idle'; return setCta('Connect wallet'); }
  const blk = block();
  if (blk) { st.phase = 'idle'; return setCta(esc(blk), true); }
  if (st.phase === 'live' && st.firm) return;
  if (st.phase === 'expired') return setCta('<span>Quote expired</span><span class="count">Get new price</span>');
  const err = formError();
  $('#ctaNote') && ($('#ctaNote').textContent = err || '');
  st.phase = 'idle';
  setCta('Review', !!err);
}

function clearFlow() {
  clearInterval(st.timer);
  st.firm = null;
  if (st.phase !== 'sending') { st.phase = 'idle'; renderTicket(); }
}
function resetFlow() { clearInterval(st.timer); st.firm = null; st.phase = 'idle'; renderTicket(); }

function tick() {
  if (!st.firm || st.phase === 'sending') return;
  const leftS = st.firm.validUntil - now();
  if (leftS > LOCK_S) { st.phase = 'live'; setCta(`<span>Open long for ${usdc(st.firm.dailyFundingAtOpen)}/day</span><span class="count">${leftS}s</span>`); return; }
  if (leftS > 0) { setCta(`<span>Quote ends</span><span class="count">${leftS}s</span>`, true); return; }
  clearInterval(st.timer);
  st.phase = 'expired';
  st.firm = null;
  updateCta();
}

async function review() {
  const d = derived();
  if (!d || !d.size) return;
  st.sizeText = String(d.size);
  st.phase = 'fetching';
  setCta('Getting a firm price', true);
  const wallet = W.address();
  const body = { wallet, market: sym(), strike: d.strike, size: d.size };
  const ask = async (fresh) => api.perpOpenQuote({ ...body, auth: await quoteAuth(wallet, { fresh }) });
  let resp;
  try {
    resp = await ask(false);
  } catch (e) {
    if (e.status !== 401) throw e;
    resp = await ask(true);
  }
  const bytes = bytesFrom(resp.quote, PERP_QUOTE_SIZE);
  const q = checkPerpQuote(decodePerpQuote(bytes), { wallet, kind: PERP_KIND.open, mint: resp.mint, sizeRaw: toRaw(st.sizeText, 8) });
  if (q.validUntil <= now() + LOCK_S) throw new Error('The desk sent a price that already expired. Try again.');
  if (body.market !== sym()) return;
  const sig = bytesFrom(resp.signature, 64);
  const quoter = shell.core?.config?.quoter;
  if (!quoter) throw new Error("Can't read the desk key from the program. Try again.");
  if (resp.quoterPubkey && resp.quoterPubkey !== quoter) throw new Error("The desk signed with a key that isn't the program's quoter. Not sending.");
  if (resp.ed25519IxData && !sameBytes(bytesFrom(resp.ed25519IxData), ed25519Data(addrBytes(quoter), sig, bytes))) throw new Error("The desk's signature data doesn't match the quote. Not sending.");
  if (resp.position && resp.position !== (await pdas.perpPosition(q.quoteId)).address) throw new Error('The desk named a different position account. Not sending.');
  st.firm = { ...resp, bytes, sig, quoter, validUntil: q.validUntil };
  renderTicket();
  clearInterval(st.timer);
  tick();
  st.timer = setInterval(tick, 500);
}

async function open() {
  const firm = st.firm;
  if (!firm || firm.validUntil - now() <= LOCK_S) return;
  const margin = toRaw(st.marginText, 6);
  if (margin == null || margin <= 0n) return;
  clearInterval(st.timer);
  st.phase = 'sending';
  setCta(`Waiting for ${esc(W.walletName())}`, true);
  const t = txToast(W.walletName(), `Open ${sym()} long`);
  try {
    const user = W.address();
    const { instructions, vitaIndex } = await perpTradeInstructions({ user, quoteBytes: firm.bytes, signature: firm.sig, quoter: firm.quoter, kind: 'open', margin });
    const sig = await sendInstructions({
      payer: user, instructions, sign: W.signTransaction, ticker: sym(),
      layout: { vitaIndex, edIndex: vitaIndex - 1 },
      onStep: (s) => { t.step(s); if (s === 'sending') setCta('Sending', true); },
    });
    st.phase = 'idle';
    st.firm = null;
    done(`Opened. <a href="${accountUrl(firm.position)}" target="_blank" rel="noopener noreferrer">position</a> · <a href="${txUrl(sig)}" target="_blank" rel="noopener noreferrer">transaction</a>`);
    await Promise.all([loadMine(), loadBal(), loadMarketsAndBook()]);
    updateCta();
  } catch (e) {
    t.fail(e);
    clearFlow();
  }
}

async function settle(positionAddr, btn) {
  if (!(await ensureRisk(W.address()))) return;
  const wallet = W.address();
  if (btn) { btn.disabled = true; btn.textContent = 'Getting price'; }
  const t = txToast(W.walletName(), `Close ${sym()} long`);
  try {
    const ask = async (fresh) => api.perpSettleQuote({ wallet, position: positionAddr, auth: await quoteAuth(wallet, { fresh }) });
    let resp;
    try { resp = await ask(false); } catch (e) { if (e.status !== 401) throw e; resp = await ask(true); }
    const bytes = bytesFrom(resp.quote, PERP_QUOTE_SIZE);
    const q = checkPerpQuote(decodePerpQuote(bytes), { wallet, kind: PERP_KIND.settle, position: positionAddr });
    if (q.validUntil <= now() + LOCK_S) throw new Error('The desk sent a price that already expired. Try again.');
    const sig = bytesFrom(resp.signature, 64);
    const quoter = shell.core?.config?.quoter;
    if (resp.quoterPubkey && resp.quoterPubkey !== quoter) throw new Error("The desk signed with a key that isn't the program's quoter.");
    if (resp.ed25519IxData && !sameBytes(bytesFrom(resp.ed25519IxData), ed25519Data(addrBytes(quoter), sig, bytes))) throw new Error("The desk's signature data doesn't match the quote.");
    const user = W.address();
    const { instructions, vitaIndex } = await perpTradeInstructions({ user, quoteBytes: bytes, signature: sig, quoter, kind: 'settle' });
    const txSig = await sendInstructions({
      payer: user, instructions, sign: W.signTransaction, ticker: sym(),
      layout: { vitaIndex, edIndex: vitaIndex - 1 }, onStep: (s) => t.step(s),
    });
    done(`Closed for ${usdc(resp.payout)} USDC plus ${usdc(resp.marginBack)} margin back. <a href="${txUrl(txSig)}" target="_blank" rel="noopener noreferrer">transaction</a>`);
    await Promise.all([loadMine(), loadBal(), loadMarketsAndBook()]);
  } catch (e) {
    t.fail(e);
    renderPositions();
  }
}

function done(html) {
  const el = $('#done');
  if (!el) return;
  el.hidden = false;
  el.innerHTML = `<p>${html}</p>`;
}

/* ----------------------------------------------------------------- wiring */

function ensurePoll() {
  if (st.poll) return;
  st.poll = setInterval(async () => {
    if (document.hidden) return;
    await refresh();
    if (W.address()) await loadMine();
  }, 6000);
}

function bindInputs() {
  renderLev();
  $('#margin')?.addEventListener('input', (e) => { st.marginText = e.target.value.trim(); clearFlow(); renderTicket(); });
  $('#cta')?.addEventListener('click', async () => {
    if (st.phase === 'fetching' || st.phase === 'sending') return;
    if (!W.address()) { await shell.connect(); return; }
    if (st.phase === 'live') return open();
    if (formError()) return;
    if (!(await ensureRisk(W.address()))) return;
    try {
      await review();
    } catch (e) {
      clearFlow();
      if (e.declined || e.cancelled) return;
      txToast(W.walletName(), '').fail({ message: e.message || "Can't reach the desk right now." });
    }
  });
}

W.onWallet(async () => {
  resetFlow();
  await Promise.all([loadBal(), loadMine()]);
  updateCta();
});

bindInputs();
shell.onMarket((mk) => pickMarket(mk.symbol));
loadMarketsAndBook()
  .then(() => { if (W.address()) return Promise.all([loadBal(), loadMine()]); })
  .then(updateCta)
  .finally(ensurePoll);
