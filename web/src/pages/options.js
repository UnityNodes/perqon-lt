// Options: the chain and the buy ticket (docs/01_ВКЛАДКИ.md §3, P0 = buying).
import '../tokens.css';
import '../components.css';
import '../app.css';
import { mountShell, shell } from '../lib/shell.js';
import { api } from '../lib/api.js';
import * as W from '../lib/wallet.js';
import { loadBalances, loadMarkets } from '../lib/chain.js';
import { quoteFlow } from '../lib/quote.js';
import { payoffSvg, breakeven } from '../lib/payoff.js';
import { mountChart } from '../lib/chart.js';
import { calendarLink } from '../lib/ics.js';
import { $, $$ } from '../lib/ui.js';
import { usdc, price, strike as fmtStrike, tokens, left, dateET, timeET, sameDayET, now, esc, fromRaw, toRaw, short, etKyiv, volPct, MINUS } from '../lib/format.js';
import { ACTION, tokenAta, usdcAta, pdas } from '../lib/tx.js';
import { accountUrl, BRAND, NETWORK } from '../lib/env.js';
import { onBalances } from '../lib/faucet.js';
import '../lib/cg-line.js';
import { shortReason } from '../lib/cg-guard.js';

mountShell();
$('#chainWrap')?.addEventListener('scroll', () => $('#chainHint')?.classList.add('seen'), { once: true, passive: true });

const qs = new URLSearchParams(location.search);
const st = {
  market: null,
  expiries: null,
  exp: Number(qs.get('expiry')) || null,
  chain: null,
  chainErr: null, // reason text when the chain could not be loaded
  expInfo: null,
  limits: null,
  K: qs.get('strike') ? Number(qs.get('strike')) : null,
  type: qs.get('type') === 'put' ? 'put' : 'call',
  sizeText: qs.get('size') || '0.05',
  marketAcc: null,
  bal: null,
  firm: null,
};

const m = () => st.market;
const sym = () => m()?.symbol || 'xStock';
const tick = () => m()?.ticker || 'the stock';
const mult = () => st.chain?.multiplier || m()?.multiplier || 1;
const spot = () => st.chain?.sharePrice ?? m()?.price ?? null; // per share, like strikes
const sizeRaw = () => toRaw(st.sizeText, 8);
const size = () => (sizeRaw() == null ? null : Number(sizeRaw()) / 1e8);
const cfg = () => shell.core?.config;
// from the on-chain Config, else the desk's session answer; null until one of them loads
const winS = () => cfg()?.exerciseWindowS ?? shell.session?.exerciseWindowS ?? null;
const cutoffS = () => cfg()?.closeCutoffS ?? null;
const tenorS = () => cfg()?.minTenorS ?? null; // opening a new position needs at least this long to expiry (program error 6010)
const row = () => st.chain?.rows.find((r) => r.strike === st.K) || null;
const leg = () => (row() ? row()[st.type] : null);
const action = () => (st.type === 'call' ? ACTION.UserBuysCall : ACTION.UserBuysPut);

/** What the buyer pays: the desk's ask premium at this size; while a new size loads, ask x size rounded up. */
function cost() {
  const l = leg(), sz = size();
  if (!l || sz == null) return null;
  if (st.chain?.size === sz && l.askPremium != null) return l.askPremium;
  if (l.ask == null) return null;
  return Math.ceil(l.ask * sz * 1e4 - 1e-9) / 1e4;
}
const notional = () => (st.K && size() != null ? st.K * mult() * size() : null);

function sizeLimits() {
  const a = st.marketAcc;
  if (a) return { min: Number(a.minSizeRaw) / 1e8, max: Number(a.maxSizeRaw) / 1e8 };
  const lm = st.limits?.market;
  return lm?.minSize != null ? { min: lm.minSize, max: lm.maxSize } : null;
}

function sizeError() {
  const raw = sizeRaw();
  if (raw == null || raw <= 0n) return 'Enter a size like 0.05.';
  if (raw % 1_000_000n !== 0n) return 'Size goes in steps of 0.01.';
  const lim = sizeLimits();
  const sz = Number(raw) / 1e8;
  if (lim && sz < lim.min - 1e-12) return `The desk's minimum is ${tokens(lim.min)} ${sym()}.`;
  if (lim && sz > lim.max + 1e-12) return `The desk's maximum is ${tokens(lim.max)} ${sym()} per position.`;
  const c = st.firm ? st.firm.pay : cost();
  if (st.bal && c != null && fromRaw(st.bal.usdc, 6) < c) return `This costs ${usdc(c, 'up')} USDC. You have ${usdc(fromRaw(st.bal.usdc, 6), 'down')} USDC.`;
  return null;
}

function block() {
  const c = shell.core;
  if (c && !c.deployed) return `Not live on ${NETWORK} yet`;
  if (c?.config?.deskPaused) return 'Desk paused';
  if (!m()) return 'Quotes unavailable';
  if (!m().options) return `No options on ${sym()}`;
  if (m().paused) return `${sym()} paused by the issuer`;
  if (m().opt.enabledOnChain === false) return `${sym()} options are off on chain`;
  if (st.expiries && !st.expiries.length) return 'No expiries open';
  if (st.chainErr || !st.chain) return 'Quotes unavailable';
  if (!leg() || leg().ask == null) return 'Pick an ask in the chain';
  if (!leg().buy.ok) return shortReason(leg().buy.reason, 'New positions are off') || 'The desk is not selling this strike';
  if (st.exp && tenorS() != null && now() >= st.exp - tenorS()) return 'Too close to expiry';
  if (sizeError()) return 'Check the size';
  return null;
}

/* ---------------- rendering ---------------- */

function renderExpiries() {
  const el = $('#expiries');
  if (!st.expiries) {
    el.innerHTML = shell.deskReachable === false ? '<span class="meta">Can\'t reach the desk right now.</span>' : '<span class="skel" style="width:240px;height:36px"></span>';
    return;
  }
  if (!st.expiries.length) {
    el.innerHTML = '';
    return;
  }
  const t = now();
  el.innerHTML = st.expiries
    .map((e) => `<button type="button" class="chip exp" data-exp="${e.ts}" aria-pressed="${e.ts === st.exp}" title="${esc(etKyiv(e.ts))}"><span class="top">${esc(dateET(e.ts))}</span><span class="sub">${esc(sameDayET(t, e.ts) ? timeET(e.ts) : left(e.ts - t))}</span></button>`)
    .join('');
}

function cellNum(x, dp = 4) {
  return x == null || !isFinite(x) ? '—' : x.toFixed(dp);
}
const delta = (x) => (x == null || !isFinite(x) ? '—' : (x <= -0.005 ? MINUS : '') + Math.abs(x).toFixed(2));

const chainHead = () => `<thead>
      <tr><th class="side-h" colspan="4" scope="colgroup">Calls</th><th class="k"></th><th class="side-h" colspan="4" scope="colgroup">Puts</th></tr>
      <tr><th scope="col">Bid</th><th scope="col">Ask</th><th scope="col" class="hide-m">Δ</th><th scope="col" class="hide-m">Perqon OI</th><th scope="col" class="k">Strike</th><th scope="col">Bid</th><th scope="col">Ask</th><th scope="col" class="hide-m">Δ</th><th scope="col" class="hide-m">Perqon OI</th></tr>
    </thead>`;

function renderChain() {
  const t = $('#chain');
  const iv = st.chain?.iv, ivBid = st.chain?.ivBid;
  // two-sided: the pool sells to you at `iv` and buys from you at `ivBid`
  $('#ivLine').textContent = iv ? `IV ${volPct(iv)} buy${ivBid ? ` / ${volPct(ivBid)} sell` : ''}` : '';
  if (st.chainErr) {
    t.innerHTML = `<caption class="state-note" style="padding:32px 16px;text-align:left">${esc(st.chainErr)}</caption>`;
    return;
  }
  if (st.expiries && !st.expiries.length) {
    t.innerHTML = `${chainHead()}<tbody><tr><td class="chain-empty" colspan="9">No expiries open right now.</td></tr></tbody>`;
    return;
  }
  if (!st.chain) {
    t.innerHTML = `<tbody>${Array.from({ length: 6 }, () => `<tr><td colspan="9"><span class="skel" style="height:18px"></span></td></tr>`).join('')}</tbody>`;
    return;
  }
  const c = st.chain, s = spot();
  if (!c.rows.length) {
    t.innerHTML = '<caption style="padding:32px 16px;text-align:left" class="meta">No strikes quoted for this expiry.</caption>';
    return;
  }
  const evUrl = (K, kind) => `/earn?market=${encodeURIComponent(sym())}&kind=${kind}&expiry=${st.exp}&strike=${K}&size=${encodeURIComponent(st.sizeText)}`;
  // a side the desk won't trade keeps its price visible, struck through, with the desk's reason;
  // picking it puts that reason on the ticket button
  const bidCell = (K, l, kind, itm) =>
    !l || l.bid == null
      ? `<td class="${itm ? 'itm' : ''}">—</td>`
      : l.sell.ok
        ? `<td class="px ${itm ? 'itm' : ''}"><a class="bidlink" href="${evUrl(K, kind)}" aria-label="Sell the ${fmtStrike(K)} ${kind} in Earn at ${cellNum(l.bid)} USDC">${cellNum(l.bid)}</a></td>`
        : `<td class="px off ${itm ? 'itm' : ''}" title="${esc(l.sell.reason || 'The desk is not buying this strike.')}"><s>${cellNum(l.bid)}</s></td>`;
  const askCell = (K, l, kind, itm) =>
    l && l.ask != null
      ? `<td class="px ${itm ? 'itm' : ''}${l.buy.ok ? '' : ' off'}"><button type="button" data-k="${K}" data-type="${kind}" aria-pressed="${st.K === K && st.type === kind}" ${l.buy.ok ? '' : `title="${esc(l.buy.reason || 'The desk is not selling this strike.')}"`} aria-label="Buy the ${fmtStrike(K)} ${kind} at ${cellNum(l.ask)} USDC${l.buy.ok ? '' : `. Not available: ${esc(l.buy.reason || 'the desk is not selling this strike')}`}">${l.buy.ok ? cellNum(l.ask) : `<s>${cellNum(l.ask)}</s>`}</button></td>`
      : `<td class="${itm ? 'itm' : ''}">—</td>`;
  let body = '';
  c.rows.forEach((r, i) => {
    if (s && i > 0 && c.rows[i - 1].strike < s && r.strike >= s) body += `<tr class="spot"><td colspan="9"><span>${esc(sym())} ${price(s)}</span></td></tr>`;
    const ci = s && r.strike < s, pi = s && r.strike > s;
    body += `<tr>
      ${bidCell(r.strike, r.call, 'call', ci)}${askCell(r.strike, r.call, 'call', ci)}
      <td class="hide-m ${ci ? 'itm' : ''}">${delta(r.call?.delta)}</td><td class="hide-m ${ci ? 'itm' : ''}">${r.call ? tokens(r.call.oi) : '—'}</td>
      <td class="k">${fmtStrike(r.strike)}</td>
      ${bidCell(r.strike, r.put, 'put', pi)}${askCell(r.strike, r.put, 'put', pi)}
      <td class="hide-m ${pi ? 'itm' : ''}">${delta(r.put?.delta)}</td><td class="hide-m ${pi ? 'itm' : ''}">${r.put ? tokens(r.put.oi) : '—'}</td>
    </tr>`;
  });
  t.innerHTML = `${chainHead()}<tbody>${body}</tbody>`;
}

function renderTicket() {
  const l = leg();
  const e = st.exp;
  $('#sizeUnit').textContent = sym();
  $('cg-line').setAttribute('symbol', sym());
  const lim = sizeLimits();
  $('#sizeRange').textContent = lim ? `min ${tokens(lim.min)}  max ${tokens(lim.max)}` : '';
  const err = W.address() || !/You have/.test(sizeError() || '') ? sizeError() : null;
  $('#sizeErr').textContent = err || '';
  $('#sizeErr').hidden = !err;
  $('#sizeField').classList.toggle('bad', !!err);
  if (!l || !e) {
    $('#tName').textContent = st.chain ? 'Pick an ask in the chain' : 'Options';
    $('#tSub').textContent = 'Buy to open';
    $('#tRows').innerHTML = '';
    $('#ruleLine').textContent = '';
    $('#needLine').textContent = '';
    return;
  }
  const kind = st.type === 'call' ? 'Call' : 'Put';
  $('#tName').textContent = `${sym()} ${fmtStrike(st.K)} ${kind}`;
  $('#tSub').textContent = `${dateET(e)}, buy to open`;
  const pay = st.firm ? st.firm.pay : cost();
  const be = pay != null && size() ? breakeven({ kind: st.type, side: 'buy', K: st.K, size: size(), m: mult(), premium: pay }) : null;
  $('#tRows').innerHTML = `
    <div><dt>Price</dt><dd class="num">${pay == null ? '—' : usdc(pay, 'up') + ' USDC'}${st.firm ? ' <span class="meta">firm</span>' : ''}</dd></div>
    <div><dt>Breakeven</dt><dd class="num">${be == null ? '—' : price(be)}</dd></div>
    <div><dt>Max loss</dt><dd class="num">${pay == null ? '—' : usdc(pay, 'up') + ' USDC'}</dd></div>
    <div><dt>Model mark</dt><dd class="num">${l.mark == null ? '—' : cellNum(l.mark) + ' per token'}</dd></div>`;
  const day = dateET(e);
  if (winS() == null) {
    $('#ruleLine').textContent = '';
    $('#needLine').textContent = '';
    return;
  }
  $('#ruleLine').textContent = `Exercise ${timeET(e).replace(' ET', '')} to ${timeET(e + winS())}, ${day}${cutoffS() != null ? `. Close by ${timeET(e - cutoffS())}` : ''}`;
  const n = notional();
  let need = '';
  if (st.type === 'call' && n != null) {
    need = `To exercise: ${usdc(n, 'up')} USDC.`;
    if (st.bal && pay != null) need += ` You'll have ${usdc(fromRaw(st.bal.usdc, 6) - pay, 'down')} after.`;
  } else if (st.type === 'put' && size() != null) {
    need = `To exercise: deliver ${tokens(size())} ${sym()}.`;
    if (st.bal) need += ` You hold ${tokens(Number(st.bal.tokens.get(m()?.mint)?.raw ?? 0n) / 1e8)}.`;
  }
  $('#needLine').textContent = need;
}

function renderPayoff() {
  const l = leg(), s = spot(), sz = size();
  const el = $('#payoff');
  const pay = st.firm ? st.firm.pay : cost();
  const sec = el.closest('section');
  if (!l || !s || !sz || pay == null) {
    el.innerHTML = '';
    sec.hidden = true;
    return;
  }
  sec.hidden = false;
  const w = Math.max(260, Math.min(960, el.clientWidth || 360));
  el.innerHTML = payoffSvg({ kind: st.type, side: 'buy', K: st.K, size: sz, m: mult(), premium: pay, spot: s }, { width: w, height: 230 });
}

let chart = null;
function renderChart() {
  const sym_ = m()?.perpSymbol;
  if (!chart) chart = mountChart($('#chart'), { symbol: sym_, tfEl: $('#tf'), tf: '1h' });
  else chart.setSymbol(sym_);
  $('#chartCap').textContent = '';
  const lines = [];
  const V = (n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
  if (leg()) {
    lines.push({ price: st.K, color: V('--accent'), title: 'Strike', style: 0 });
    const pay = st.firm ? st.firm.pay : cost();
    if (pay != null && size()) lines.push({ price: breakeven({ kind: st.type, side: 'buy', K: st.K, size: size(), m: mult(), premium: pay }), color: V('--muted'), title: 'Breakeven', style: 2 });
  }
  chart.setLines(lines);
}

function render() {
  $('#optTitle').textContent = `Options on ${sym()}`;
  document.title = `${sym()} options | ${BRAND}`;
  const c = shell.core;
  $('#pageNote').innerHTML = c && !c.deployed ? `<div class="banner"><span>Not live on ${NETWORK} yet.</span></div>` : '';
  renderExpiries();
  renderChain();
  renderTicket();
  renderPayoff();
  flow.refresh();
}

/* ---------------- data ---------------- */

async function loadMarket() {
  const mk = m();
  if (!mk) return;
  st.expiries = null;
  st.chain = null;
  st.chainErr = null;
  render();
  renderChart();
  const [ex, accs, lim] = await Promise.allSettled([api.expiryInfo(mk.symbol), loadMarkets([mk.mint]), api.limits(mk.symbol, W.address())]);
  st.expInfo = ex.status === 'fulfilled' ? ex.value : null;
  st.expiries = st.expInfo ? st.expInfo.expiries : null;
  st.limits = lim.status === 'fulfilled' ? lim.value : null;
  st.marketAcc = accs.status === 'fulfilled' ? accs.value.get(mk.mint) : null;
  if (st.expiries && !st.expiries.some((e) => e.ts === st.exp)) st.exp = st.expiries[0]?.ts ?? null;
  await loadChain();
}

let chainSeq = 0; // only the newest request may write the chain: an older, slower answer belongs to another selection
async function loadChain() {
  const seq = ++chainSeq;
  const mk = m();
  if (!mk || !st.exp) {
    st.chain = null;
    st.chainErr = st.expiries ? null : shell.deskReachable === false ? 'Desk quotes are unavailable right now.' : null;
    render();
    return;
  }
  const sz = size();
  try {
    const c = await api.chain({ market: mk.symbol, expiry: st.exp, size: sz != null && sz > 0 && sizeRaw() % 1_000_000n === 0n ? sz.toFixed(2) : undefined });
    if (seq !== chainSeq) return;
    st.chain = c;
    st.chainErr = null;
  } catch (e) {
    if (seq !== chainSeq) return;
    st.chain = null;
    st.chainErr = e.unreachable ? 'Desk quotes are unavailable right now.' : e.message;
  }
  render();
  renderChart();
}

async function loadBal() {
  const a = W.address();
  st.bal = null;
  if (a) {
    try { st.bal = await loadBalances(a); } catch {}
  }
  render();
}

/* ---------------- firm quote ---------------- */

const flow = quoteFlow({
  button: $('#cta'),
  kind: 'fill',
  ticker: sym,
  idle: () => {
    const b = block();
    return b ? { text: b, disabled: true } : { text: 'Review' };
  },
  request: () => {
    const b = block();
    if (b) throw new Error(b);
    return { market: sym(), action: st.type === 'call' ? 'buy_call' : 'buy_put', strike: st.K, expiry: st.exp, size: size().toFixed(2) };
  },
  expect: () => ({ action: action(), mint: m().mint, sizeRaw: sizeRaw() }),
  label: (q) => `Buy for ${usdc(fromRaw(q.premium, 6), 'up')} USDC`,
  what: () => `Buy ${tokens(size())} ${sym()} ${fmtStrike(st.K)} ${st.type === 'call' ? 'Call' : 'Put'}`,
  async onQuote(q) {
    st.firm = { pay: fromRaw(q.premium, 6) };
    const pos = (await pdas.position(q.quoteId)).address;
    const vault = st.type === 'call' ? await tokenAta(pos, q.mint) : await usdcAta(pos);
    const fe = $('#firm');
    fe.innerHTML = `<div><span class="k">Vault</span><a class="addr" href="${accountUrl(vault)}" target="_blank" rel="noopener">${esc(short(vault))}</a></div>`;
    fe.hidden = false;
    renderTicket();
    renderPayoff();
    renderChart();
  },
  onClear() {
    st.firm = null;
    $('#firm').hidden = true;
    renderTicket();
  },
  async onDone(sig, q) {
    const d = $('#done');
    d.innerHTML = `<h2>Bought. You hold the ${esc(sym())} ${fmtStrike(st.K)} ${st.type === 'call' ? 'Call' : 'Put'}.</h2>
      <p>${winS() != null ? `Exercise between ${esc(timeET(q.expiryTs))} and ${esc(timeET(q.expiryTs + winS()))} on ${esc(dateET(q.expiryTs))}.` : `Exercise opens at ${esc(timeET(q.expiryTs))} on ${esc(dateET(q.expiryTs))}.`}</p>
      <div class="row"><a class="btn btn-secondary" href="/portfolio">View in Portfolio</a>${calendarLink({ expiryTs: q.expiryTs, windowS: winS() ?? 1800, what: `${sym()} ${fmtStrike(st.K)} ${st.type === 'call' ? 'Call' : 'Put'}` })}</div>`;
    d.hidden = false;
    setTimeout(() => { loadBal(); loadChain(); }, 1500);
  },
});

/* ---------------- events ---------------- */

const ticket = $('#ticket');
$('#chain').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-k]');
  if (!b || b.disabled) return;
  st.K = Number(b.dataset.k);
  st.type = b.dataset.type;
  $('#done').hidden = true;
  flow.reset();
  render();
  renderChart();
  ticket.classList.add('open');
  if (matchMedia('(max-width: 899px)').matches) $('#size').focus({ preventScroll: true });
});
$('#sheetClose').addEventListener('click', () => ticket.classList.remove('open'));
ticket.addEventListener('keydown', (e) => { if (e.key === 'Escape') ticket.classList.remove('open'); });

$('#expiries').addEventListener('click', (e) => {
  const b = e.target.closest('[data-exp]');
  if (!b) return;
  st.exp = Number(b.dataset.exp);
  flow.reset();
  loadChain();
});

let sizeT = 0;
$('#size').addEventListener('input', (e) => {
  st.sizeText = e.target.value;
  flow.reset();
  render();
  renderChart();
  clearTimeout(sizeT);
  sizeT = setTimeout(loadChain, 600);
});

let firstMarket = true;
shell.onMarket((mk) => {
  const same = st.market?.symbol === mk.symbol;
  st.market = mk;
  if (same) return;
  if (!firstMarket) st.K = null;
  firstMarket = false;
  flow.reset();
  loadMarket();
});
shell.onData(() => {
  if (shell.market) st.market = shell.market;
  render();
});
W.onWallet(loadBal);
onBalances(loadBal);
loadBal();

setInterval(() => {
  if (!flow.live && document.visibilityState === 'visible') loadChain();
}, 15000);
addEventListener('resize', renderPayoff);
