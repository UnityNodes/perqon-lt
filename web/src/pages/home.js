// Landing in the first Vita's look (b20-options-desk/vita-src/web/index.html), on live desk data.
// Every number here comes from the desk API (server/src/api.ts) or Jupiter through it. When the
// desk does not answer, a section says so and shows no prices: nothing on this page is sample data.
import '../wash.css';
import '../home.css';
import './home-check.js';
import { api } from '../lib/api.js';
import { API_URL, RPC_URL, PROGRAM_ID, txUrl, accountUrl } from '../lib/env.js';
import { initFavicon, setFaviconSession } from '../lib/favicon.js';
import { onTheme, theme } from '../lib/theme.js';
import { usdc, price, strike as fmtK, tokens, pct, timeET, esc, short, setClockOffset } from '../lib/format.js';
import { tickerReps } from '../lib/ticker.js';

const SYM = 'NVDAx';
const TICK = 'NVDA';
const SIZE = 0.05;
const QUOTE_S = 45; // the desk's signed quotes hold for 45 s; the price on this page refreshes as often
const LOCAL = /^(https?:\/\/)?(127\.0\.0\.1|localhost|\[::1\])/.test(RPC_URL);
const RM = matchMedia('(prefers-reduced-motion: reduce)').matches;

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const lerp = (a, b, t) => a + (b - a) * t;
const pad = (n) => String(n).padStart(2, '0');
const iconUrl = (sym) => `${API_URL}/api/icon/${encodeURIComponent(sym)}`;
const CHEV = '<svg class="go" viewBox="0 0 20 20" aria-hidden="true"><path d="M7 4l6 6-6 6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';

// Referral links are /?r=CODE (server/src/indexer.ts referralView). Keep the code for /invite,
// which shows the exact text to sign before anything is bound.
{
  const ref = new URLSearchParams(location.search).get('r');
  if (ref && /^[1-9A-HJ-NP-Za-km-z]{4,12}$/.test(ref)) {
    try { localStorage.setItem('vita.ref.v1', ref); } catch {}
  }
}

/* ---------- shared frame loop, also driven into the particle module (home-gl.js) ---------- */

const CB = (window.CB = { hooks: [], mx: 0, my: 0, RM, dark: theme() === 'dark', pulse: 0 });
const frame = (t) => { for (const h of CB.hooks) h(t); };
const G = window.gsap;
if (G) {
  G.ticker.add((time) => frame(time * 1000));
  G.ticker.lagSmoothing(0);
} else {
  const r = (t) => { frame(t || 0); requestAnimationFrame(r); };
  requestAnimationFrame(r);
}
let lenis = null;
if (!RM && window.Lenis) {
  try {
    lenis = new window.Lenis({ lerp: 0.07 });
    CB.hooks.push((t) => lenis.raf(t));
    lenis.on('scroll', () => window.ScrollTrigger?.update());
  } catch { lenis = null; }
}
document.addEventListener('click', (e) => {
  const a = e.target.closest('a[href^="#"]');
  const to = a && a.getAttribute('href').length > 1 && document.querySelector(a.getAttribute('href'));
  if (!to || !lenis) return;
  e.preventDefault();
  lenis.scrollTo(to, { offset: 0 });
});
addEventListener('pointermove', (e) => { CB.mx = e.clientX / innerWidth - 0.5; CB.my = e.clientY / innerHeight - 0.5; }, { passive: true });
onTheme((t) => { CB.dark = t === 'dark'; });

/* ---------- header ---------- */

initFavicon();
if (!LOCAL) $('#progLink').href = accountUrl(PROGRAM_ID);
$('#eIcon').src = iconUrl(SYM);
$('#eIcon').addEventListener('load', () => { $('#eIcon').hidden = false; }, { once: true });
$('#pIcon').src = iconUrl(SYM);
$('#pIcon').addEventListener('load', () => { $('#pIcon').hidden = false; }, { once: true });

const note = (text) => { $('#note').textContent = text || ''; };

/* ---------- state ---------- */

const st = {
  session: null,
  markets: null,
  perpBook: null,
  health: null,
  exps: [], // [{ ts, key, label, earlyClose }]
  earnExp: null,
  exp: null, // expiry shown in the Options section
  chains: new Map(), // expiry ts -> { v, at } | { err }
  K: null,
  call: true,
  eK: null,
};
const win = () => st.session?.exerciseWindowS || 1800;
const chainOf = (ts) => st.chains.get(ts)?.v || null;
const mkt = () => st.markets?.find((m) => m.symbol === SYM) || null;

async function fetchChain(ts) {
  try {
    const v = await api.chain({ market: SYM, expiry: ts, size: SIZE });
    st.chains.set(ts, { v, at: Date.now() });
  } catch (e) {
    if (!st.chains.get(ts)?.v) st.chains.set(ts, { err: e.message || 'no answer' });
  }
  if (st.earnExp && ts === st.earnExp.ts) renderEarn();
  if (st.exp && ts === st.exp.ts) renderTrade();
}

/* ---------- Earn: sell a covered call on 0.05 NVDAx ---------- */

let eShown = null;
let eTarget = null;
const eAmt = $('#eAmt');
CB.hooks.push(() => {
  if (eTarget == null || eShown === eTarget) return;
  eShown = RM || eShown == null || Math.abs(eShown - eTarget) < 0.00005 ? eTarget : lerp(eShown, eTarget, 0.08);
  eAmt.innerHTML = `${usdc(eShown, 'down')}<small>USDC</small>`;
});

function earnOff(text) {
  $('#earnPanel').classList.add('is-off');
  $('#earnOffP').textContent = text;
  const px = mkt()?.tokenPrice ?? mkt()?.price ?? null;
  $('#eMk').textContent = px != null ? `${TICK} now ${price(px)}` : 'Reading the desk';
  $('#earnOff').hidden = false;
  $('#eChips').innerHTML = '';
  $('#eAmt').innerHTML = '&nbsp;';
  eTarget = eShown = null;
  $('#eSell').textContent = '';
  $('#eSrc').innerHTML = `<span class="off">${esc(text)}</span>`;
  $('#eGo').setAttribute('aria-disabled', 'true');
}

function renderEarn() {
  const e = st.earnExp;
  if (!e) return;
  const c = chainOf(e.ts);
  if (!c) {
    const err = st.chains.get(e.ts)?.err;
    if (err) earnOff(`Desk prices unavailable: ${err}`);
    return;
  }
  const S = c.sharePrice;
  const rows = c.rows.filter((r) => r.call && r.strike > S).slice(0, 3);
  if (!rows.length) return earnOff('The desk lists no strikes above the price for this expiry.');
  const box = $('#eChips');
  box.innerHTML = rows
    .map((r) => {
      const ok = r.call.sell.ok && r.call.receive != null;
      return `<button type="button" class="chip" role="radio" data-k="${r.strike}" aria-checked="false" tabindex="-1"${ok ? '' : ` disabled title="${esc(r.call.sell.reason || 'The desk is not buying this strike now')}"`}><b>${esc(fmtK(r.strike))}</b><span>+${((r.strike / S - 1) * 100).toFixed(1)}%</span></button>`;
    })
    .join('');
  const enabled = rows.filter((r) => r.call.sell.ok && r.call.receive != null);
  const keep = enabled.find((r) => r.strike === st.eK);
  const pick = keep || enabled[Math.min(1, enabled.length - 1)];
  $('#eLine').textContent = `${SIZE} ${SYM}, ${e.label}, you receive now`;
  const m = mkt();
  $('#eMk').textContent = `${TICK} ${price(S)}${m?.change != null ? `, ${pct(m.change)} in 24 h` : ''}`;
  $('#eSrc').textContent = '';
  $('#earnPanel').classList.remove('is-off');
  $('#earnOff').hidden = true;
  if (!pick) {
    const why = rows[0].call.sell.reason || 'The desk is not buying calls right now.';
    earnOff(why);
    $('#eChips').innerHTML = box.innerHTML;
    return;
  }
  setEarn(pick.strike, false);
}

function setEarn(K, user) {
  const c = chainOf(st.earnExp.ts);
  const r = c?.rows.find((x) => x.strike === K);
  if (!r) return;
  st.eK = K;
  eTarget = r.call.receive;
  if (eShown == null) eShown = user ? eTarget : 0;
  $('#eExT').textContent = `${TICK} at or above ${price(K * 1.005)}`;
  $('#eSell').textContent = usdc(r.notional);
  const go = $('#eGo');
  go.removeAttribute('aria-disabled');
  go.href = `/earn?market=${SYM}&kind=call&expiry=${st.earnExp.ts}&strike=${K}&size=${SIZE}`;
  $$('#eChips .chip').forEach((b) => {
    const on = Number(b.dataset.k) === K;
    b.setAttribute('aria-checked', String(on));
    b.tabIndex = on ? 0 : -1;
  });
  if (user) CB.pulse = 1;
}

$('#eChips').addEventListener('click', (e) => {
  const b = e.target.closest('.chip');
  if (b && !b.disabled) setEarn(Number(b.dataset.k), true);
});
$('#eChips').addEventListener('keydown', (e) => {
  const all = $$('#eChips .chip:not(:disabled)');
  const i = all.indexOf(document.activeElement);
  if (i < 0) return;
  let j = null;
  if (e.key === 'ArrowRight' || e.key === 'ArrowDown') j = (i + 1) % all.length;
  if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') j = (i + all.length - 1) % all.length;
  if (j == null) return;
  e.preventDefault();
  all[j].focus();
  setEarn(Number(all[j].dataset.k), true);
});
$('#eGo').addEventListener('click', (e) => { if ($('#eGo').getAttribute('aria-disabled') === 'true') e.preventDefault(); });

/* ---------- Perp option: pick leverage, see the capped payoff (illustrative margin, live spot) ----------
   The one figure the desk cannot quote without a wallet is the daily funding, so this panel shows only
   what is honest off a public read: the live NVDA price is the entry, exposure and the max payout are
   margin × leverage (exactly the notional the book reserves, server/src api perpBookView + the perp
   ticket's own arithmetic), and the loss floor is the margin. No funding number is invented here. */

const PMARGIN = 100; // the illustrative margin, the way the Earn panel uses a fixed 0.05 NVDAx
const PLEV = [1, 2, 3, 5, 10];
let pLev = 2;
let pExpShown = null, pExpTarget = null;
const pExpEl = $('#pExp');
CB.hooks.push(() => {
  if (pExpTarget == null || pExpShown === pExpTarget) return;
  pExpShown = RM || pExpShown == null || Math.abs(pExpShown - pExpTarget) < 0.5 ? pExpTarget : lerp(pExpShown, pExpTarget, 0.14);
  pExpEl.innerHTML = `${usdc(pExpShown, 'down')}<small>USDC</small>`;
});

function perpDerived() {
  const m = mkt();
  const s = m?.price ?? null;
  if (s == null || s <= 0) return null;
  const mult = m.multiplier || 1;
  const exposure = PMARGIN * pLev;
  const size = Number((exposure / (s * mult)).toFixed(2));
  return { entry: s, exposure, size };
}

function perpOff(text) {
  $('#perpPanel').classList.add('is-off');
  $('#perpOffP').textContent = text;
  const m = mkt();
  $('#pMk').textContent = m?.price != null ? `${TICK} now ${price(m.price)}` : 'Reading the desk';
  $('#perpOff').hidden = false;
  $('#pLev').innerHTML = '';
  pExpEl.innerHTML = '&nbsp;';
  pExpShown = pExpTarget = null;
  $('#pFig').innerHTML = '';
  $('#pGo').setAttribute('aria-disabled', 'true');
  $('#pSrc').innerHTML = `<span class="off">${esc(text)}</span>`;
}

function pLevChips() {
  $('#pLev').innerHTML = PLEV.map((l) =>
    `<button type="button" class="chip" role="radio" data-lev="${l}" aria-checked="${l === pLev}" tabindex="${l === pLev ? 0 : -1}"><b>${l}&times;</b></button>`,
  ).join('');
}

// the capped-call payoff: flat until the entry, then rises with NVDA, then plateaus at the max payout;
// a band below zero shows the margin, the only thing a price fall can cost (through funding, over time).
function perpPayoff(entry, exposure, margin) {
  const s = $('#pFig');
  s.innerHTML = '';
  const plotL = 76, plotR = 508, yTop = 22, y0 = 112, yBot = 150;
  const xEntry = plotL + (plotR - plotL) * 0.3;
  const xCap = plotL + (plotR - plotL) * 0.72;
  el('rect', { x: plotL, y: y0, width: plotR - plotL, height: yBot - y0, rx: 4, style: 'fill:var(--acc);opacity:.1' }, s);
  el('line', { x1: plotL, y1: y0, x2: plotR, y2: y0, style: 'stroke:var(--ink);opacity:.26' }, s);
  el('line', { x1: xEntry, y1: yTop - 4, x2: xEntry, y2: yBot, style: 'stroke:var(--mute)', 'stroke-dasharray': '3 4' }, s);
  const txt = (x, y, str, anchor, fill, size) => {
    const n = el('text', { x, y, 'font-family': 'JetBrains Mono', 'font-size': size || 11, 'text-anchor': anchor || 'start', style: `fill:${fill || 'var(--soft)'}` }, s);
    n.textContent = str;
    return n;
  };
  txt(xEntry, yTop - 9, `entry ${price(entry)}`, 'middle', 'var(--ink)');
  txt(plotR, yTop - 9, `max payout ${usdc(exposure)}`, 'end', 'var(--acc)');
  txt(plotL, yBot - 8, `−${usdc(margin)} margin`, 'start', 'var(--soft)');
  txt(plotR, y0 + 24, 'NVDA price →', 'end', 'var(--mute)', 10.5);
  return el('path', {
    d: `M${plotL} ${y0} L${xEntry} ${y0} L${xCap} ${yTop} L${plotR} ${yTop}`,
    fill: 'none', style: 'stroke:var(--acc)', 'stroke-width': 2.6, 'stroke-linejoin': 'round', 'stroke-linecap': 'round',
    pathLength: 1, 'stroke-dasharray': 1, 'stroke-dashoffset': 0,
  }, s);
}

function renderPerpTicket(animate) {
  const d = perpDerived();
  if (!d) return;
  pExpTarget = d.exposure;
  if (pExpShown == null) pExpShown = 0;
  $('#pCap').textContent = `${usdc(d.exposure)} USDC`;
  $('#pMarginOut').textContent = String(PMARGIN);
  const path = perpPayoff(d.entry, d.exposure, PMARGIN);
  if (animate && !RM && path.animate) path.animate([{ strokeDashoffset: 1 }, { strokeDashoffset: 0 }], { duration: 900, easing: 'cubic-bezier(.19,1,.22,1)', fill: 'forwards' });
}

function renderPerp() {
  const m = mkt();
  if (!m || m.price == null) return perpOff('Desk prices are unavailable right now. Try again in a minute.');
  $('#perpPanel').classList.remove('is-off');
  $('#perpOff').hidden = true;
  $('#pGo').removeAttribute('aria-disabled');
  $('#pMk').textContent = `${TICK} ${price(m.price)}${m.change != null ? `, ${pct(m.change)} in 24 h` : ''}`;
  if (!$('#pLev').children.length) pLevChips();
  renderPerpTicket(false);
  const pb = st.perpBook;
  $('#pSrc').textContent = pb?.exists ? `desk book ${usdc(pb.free)} USDC free · ${pb.openCount} open` : pb?.ready ? 'desk book ready' : '';
}

function setPerpLev(l, user) {
  pLev = l;
  $$('#pLev .chip').forEach((b) => {
    const on = Number(b.dataset.lev) === l;
    b.setAttribute('aria-checked', String(on));
    b.tabIndex = on ? 0 : -1;
  });
  renderPerpTicket(user);
  if (user) CB.pulse = 1;
}

$('#pLev').addEventListener('click', (e) => {
  const b = e.target.closest('.chip');
  if (b) setPerpLev(Number(b.dataset.lev), true);
});
$('#pLev').addEventListener('keydown', (e) => {
  const all = $$('#pLev .chip');
  const i = all.indexOf(document.activeElement);
  if (i < 0) return;
  let j = null;
  if (e.key === 'ArrowRight' || e.key === 'ArrowDown') j = (i + 1) % all.length;
  if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') j = (i + all.length - 1) % all.length;
  if (j == null) return;
  e.preventDefault();
  all[j].focus();
  setPerpLev(Number(all[j].dataset.lev), true);
});
$('#pGo').addEventListener('click', (e) => { if ($('#pGo').getAttribute('aria-disabled') === 'true') e.preventDefault(); });

/* ---------- Options: expiry tabs, desk ask per strike, ticket ---------- */

const seg = $('#seg');
const thumb = $('#thumb');
let tabs = [];
let thX = 0, thW = 0, thTX = 0, thTW = 0;
const fET24 = new Intl.DateTimeFormat('en-GB', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hour12: false });

function buildTabs() {
  $$('.tab', seg).forEach((n) => n.remove());
  tabs = st.exps.map((e) => {
    const [w, d] = String(e.label || '').split(' ');
    const n = document.createElement('button');
    n.type = 'button';
    n.className = 'tab';
    n.setAttribute('role', 'tab');
    n.setAttribute('aria-label', `${e.label}, ${timeET(e.ts)}${e.earlyClose ? ', early close' : ''}`);
    n.innerHTML = `<b>${esc(w || '')} ${esc(d || '')}</b><span>${fET24.format(new Date(e.ts * 1000))}${e.earlyClose ? ' early' : ''}</span>`;
    n._e = e;
    n.addEventListener('click', () => selectExp(e, true));
    seg.appendChild(n);
    return n;
  });
}
seg.addEventListener('keydown', (ev) => {
  const i = tabs.indexOf(document.activeElement);
  if (i < 0) return;
  let j = null;
  if (ev.key === 'ArrowRight') j = Math.min(tabs.length - 1, i + 1);
  if (ev.key === 'ArrowLeft') j = Math.max(0, i - 1);
  if (ev.key === 'Home') j = 0;
  if (ev.key === 'End') j = tabs.length - 1;
  if (j == null) return;
  ev.preventDefault();
  tabs[j].focus();
  selectExp(tabs[j]._e, true);
});
function placeThumb() {
  const b = tabs.find((t) => t._e === st.exp);
  if (!b) return;
  thTX = b.offsetLeft;
  thTW = b.offsetWidth;
}
CB.hooks.push(() => {
  const k = RM ? 1 : 0.15;
  thX = lerp(thX, thTX, k);
  thW = lerp(thW, thTW, k);
  thumb.style.transform = `translate3d(${thX.toFixed(2)}px,0,0)`;
  thumb.style.width = `${thW.toFixed(2)}px`;
});
addEventListener('resize', placeThumb);

function selectExp(e, user) {
  st.exp = e;
  tabs.forEach((b) => {
    const on = b._e === e;
    b.setAttribute('aria-selected', String(on));
    b.tabIndex = on ? 0 : -1;
  });
  placeThumb();
  if (user) CB.pulse = 1;
  Q.start = performance.now();
  if (chainOf(e.ts)) renderTrade(true);
  else {
    $('#chain').innerHTML = `<tr><td colspan="3" class="k">Reading the desk</td></tr>`;
    fetchChain(e.ts);
  }
}

/** The 7 strikes around the share price. */
function window7(c) {
  if (!c.rows.length) return [];
  let i = 0;
  c.rows.forEach((r, j) => { if (Math.abs(r.strike - c.sharePrice) < Math.abs(c.rows[i].strike - c.sharePrice)) i = j; });
  const from = Math.max(0, Math.min(c.rows.length - 7, i - 3));
  return { rows: c.rows.slice(from, from + 7), atm: c.rows[i].strike };
}

function cellBtn(r, call) {
  const leg = call ? r.call : r.put;
  const ok = !!leg && leg.buy.ok && leg.askPremium != null;
  const on = st.K === r.strike && st.call === call;
  const text = leg?.askPremium != null ? usdc(leg.askPremium, 'up') : '—';
  return `<button type="button" data-k="${r.strike}" data-c="${call ? 1 : 0}" aria-pressed="${on}" aria-label="${call ? 'Call' : 'Put'} ${esc(fmtK(r.strike))}, ${esc(text)} USDC"${ok ? '' : ` disabled title="${esc(leg?.buy.reason || 'The desk is not selling this now')}"`}>${esc(text)}</button>`;
}

function renderTrade(animate) {
  const e = st.exp;
  if (!e) return;
  const c = chainOf(e.ts);
  if (!c) {
    const err = st.chains.get(e.ts)?.err;
    if (err) {
      $('#chain').innerHTML = `<tr><td colspan="3" class="k">Desk prices unavailable: ${esc(err)}</td></tr>`;
      $('#tWhat').innerHTML = '&nbsp;';
      $('#tFig').innerHTML = '';
      ['#tPrice', '#tBe', '#tMax'].forEach((s) => { $(s).textContent = ''; });
      $('#qtext').textContent = 'Open Options';
      $('#always').textContent = '';
    }
    return;
  }
  const w = window7(c);
  if (!w.rows?.length) return;
  if (!w.rows.some((r) => r.strike === st.K)) {
    st.K = (w.rows.find((r) => r.strike > c.sharePrice) || w.rows[3] || w.rows[0]).strike;
    st.call = true;
  }
  $('#chain').innerHTML = w.rows
    .map((r) => `<tr><td>${cellBtn(r, true)}</td><td class="k">${r.strike.toFixed(1)}${r.strike === w.atm ? `<small>now ${c.sharePrice.toFixed(2)}</small>` : ''}</td><td>${cellBtn(r, false)}</td></tr>`)
    .join('');
  drawTicket(animate);
}

$('#chain').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b || b.disabled) return;
  st.K = Number(b.dataset.k);
  st.call = b.dataset.c === '1';
  renderTrade(true);
});

const NS = 'http://www.w3.org/2000/svg';
function el(tag, a, p) {
  const n = document.createElementNS(NS, tag);
  for (const k in a) n.setAttribute(k, a[k]);
  if (p) p.appendChild(n);
  return n;
}

function payoff(K, prem, call, mult) {
  const s = $('#tFig');
  s.innerHTML = '';
  const span = K * 0.11;
  const x0 = K - span, x1 = K + span, L = 4, R = 316, T = 10, B = 102;
  const per = SIZE * mult; // USDC per $1 of share price
  let ymax = span * per - prem;
  if (ymax <= prem * 0.6) ymax = prem * 0.6;
  const ymin = -prem * 1.6;
  const X = (v) => L + ((v - x0) / (x1 - x0)) * (R - L);
  const Y = (v) => B - ((v - ymin) / (ymax - ymin)) * (B - T);
  el('line', { x1: L, y1: Y(0), x2: R, y2: Y(0), style: 'stroke:var(--ink);opacity:.28' }, s);
  const be = call ? K + prem / per : K - prem / per;
  const bx = Math.max(L, Math.min(R, X(be)));
  el('line', { x1: bx, y1: T, x2: bx, y2: B, style: 'stroke:var(--mute)', 'stroke-dasharray': '3 4' }, s);
  const right = bx < (L + R) / 2; // label on the roomier side of the line
  const t = el('text', { x: bx + (right ? 6 : -6), y: T + 8, 'font-family': 'JetBrains Mono', 'font-size': 11, style: 'fill:var(--soft)', 'text-anchor': right ? 'start' : 'end' }, s);
  t.textContent = `breakeven ${price(be)}`;
  let d = '';
  for (let i = 0; i <= 80; i++) {
    const v = x0 + ((x1 - x0) * i) / 80;
    const pay = (call ? Math.max(v - K, 0) : Math.max(K - v, 0)) * per - prem;
    d += `${i ? 'L' : 'M'}${X(v).toFixed(1)} ${Math.max(T - 6, Y(pay)).toFixed(1)}`;
  }
  return el('path', { d, fill: 'none', style: 'stroke:var(--acc)', 'stroke-width': 2.4, 'stroke-linejoin': 'round', pathLength: 1, 'stroke-dasharray': 1, 'stroke-dashoffset': 0 }, s);
}

function drawTicket(animate) {
  const e = st.exp;
  const c = e && chainOf(e.ts);
  const r = c?.rows.find((x) => x.strike === st.K);
  if (!r) return;
  const leg = st.call ? r.call : r.put;
  const p = leg?.askPremium;
  const kind = st.call ? 'call' : 'put';
  $('#tWhat').innerHTML = `Buy ${esc(fmtK(r.strike))} ${kind}<small>${TICK}, ${esc(e.label)}, ${SIZE} ${SYM}</small>`;
  if (p == null || !leg.buy.ok) {
    $('#tPrice').textContent = '';
    $('#tBe').textContent = '';
    $('#tMax').textContent = '';
    $('#tFig').innerHTML = '';
    $('#qtext').textContent = 'Open Options';
    $('#always').textContent = leg?.buy.reason || 'The desk is not selling this option right now.';
    return;
  }
  const be = st.call ? r.strike + p / (SIZE * c.multiplier) : r.strike - p / (SIZE * c.multiplier);
  $('#tPrice').textContent = `${usdc(p, 'up')} USDC`;
  $('#tBe').textContent = price(be);
  $('#tMax').textContent = `${usdc(p, 'up')} USDC`;
  $('#qtext').textContent = `Buy for ${usdc(p, 'up')} USDC`;
  $('#always').textContent = '';
  const path = payoff(r.strike, p, st.call, c.multiplier || 1);
  if (animate && !RM && path.animate) path.animate([{ strokeDashoffset: 1 }, { strokeDashoffset: 0 }], { duration: 900, easing: 'cubic-bezier(.19,1,.22,1)', fill: 'forwards' });
}

// the bar on the button runs down to the next desk price; the click opens the trade in Options
const Q = { start: performance.now() };
const qbar = $('#qbar');
CB.hooks.push(() => {
  if (!st.exp) return;
  const el2 = (performance.now() - Q.start) / 1000;
  if (el2 >= QUOTE_S) {
    Q.start = performance.now();
    if (!document.hidden) {
      fetchChain(st.exp.ts);
      if (st.earnExp && st.earnExp.ts !== st.exp.ts) fetchChain(st.earnExp.ts);
    }
  }
  qbar.style.transform = `scaleX(${Math.min(1, el2 / QUOTE_S).toFixed(4)})`;
});
$('#quote').addEventListener('click', () => {
  const q = new URLSearchParams({ market: SYM, size: String(SIZE) });
  if (st.exp) q.set('expiry', String(st.exp.ts));
  if (st.K != null) q.set('strike', String(st.K));
  q.set('type', st.call ? 'call' : 'put');
  location.href = `/options?${q}`;
});

/* ---------- time: countdown to the next expiry and the expiry-day track ---------- */

const LT = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit' });
const fETs = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: '2-digit', hour12: true });
const hm = (ts) => fETs.format(new Date(ts * 1000)).replace(/\s?[AP]M$/, '');
const fParts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
const secOfDayET = (ms) => {
  const o = {};
  fParts.formatToParts(new Date(ms)).forEach((p) => { o[p.type] = p.value; });
  return ((+o.hour % 24) * 60 + +o.minute) * 60 + +o.second;
};

let cdExp = null;
let cdLast = -1;
function nextExpiry() {
  const t = Date.now() / 1000;
  const listed = st.exps.find((e) => e.ts + win() > t);
  if (listed) return listed;
  // nothing listed: fall back to today's expiry from the desk calendar, when it is still ahead
  const ts = st.session?.day?.trading ? st.session.day.expiryTs : null;
  return ts && ts + win() > t ? { ts, label: 'today' } : null;
}

// track: 45 min before the expiry to 45 min after, 600 units wide
const SPAN = 5400;
let trkE = null;
function drawTrack() {
  const e = cdExp;
  const s = $('#trk');
  if (!e) { s.innerHTML = ''; return; }
  const E = e.ts, W = win(), t0 = E - SPAN / 2;
  const X = (t) => Math.max(0, Math.min(600, ((t - t0) / SPAN) * 600));
  trkE = { t0secDay: null, E };
  s.setAttribute('aria-label', `Close until ${timeET(E - 900)}, expiry ${timeET(E)}, exercise window until ${timeET(E + W)}`);
  s.innerHTML = '';
  el('rect', { x: 0, y: 54, width: 600, height: 6, rx: 3, style: 'fill:var(--s3)' }, s);
  el('rect', { x: X(E), y: 54, width: X(E + W) - X(E), height: 6, style: 'fill:var(--acc)' }, s);
  const g = el('g', { 'font-family': 'JetBrains Mono', 'font-size': 13, style: 'fill:var(--mute)' }, s);
  const txt = (x, y, text, anchor, style) => { const n = el('text', { x, y, 'text-anchor': anchor || 'middle', ...(style ? { style } : {}) }, g); n.textContent = text; return n; };
  txt(0, 32, hm(t0), 'start');
  txt(X(E - 900), 32, hm(E - 900));
  txt(X(E - 900), 94, 'last close');
  txt(X(E), 32, hm(E), 'middle', 'fill:var(--ink)');
  txt(X(E + W), 32, hm(E + W), 'middle', 'fill:var(--ink)');
  txt((X(E) + X(E + W)) / 2, 94, 'exercise window', 'middle', 'fill:var(--acc)');
  txt((X(E) + X(E + W)) / 2, 116, `${LT.format(new Date(E * 1000))} to ${LT.format(new Date((E + W) * 1000))} your time`);
  txt(600, 94, 'result', 'end');
  el('rect', { x: X(E - 900) - 2, y: 46, width: 4, height: 22, rx: 2, style: 'fill:var(--mute)' }, s);
  el('rect', { x: X(E) - 2, y: 42, width: 4, height: 30, rx: 2, style: 'fill:var(--ink)' }, s);
  el('rect', { x: X(E + W) - 2, y: 42, width: 4, height: 30, rx: 2, style: 'fill:var(--ink)' }, s);
  el('circle', { id: 'trkDot', cx: 0, cy: 57, r: 7, style: 'fill:var(--ink)' }, s);
  // the dot follows the time of day in New York against the expiry's time of day
  trkE.t0secDay = secOfDayET(t0 * 1000);
}

let cdSet = false;
function setCountdownTarget() {
  const e = nextExpiry();
  if (cdSet && (e?.ts ?? null) === (cdExp?.ts ?? null)) return;
  cdSet = true;
  cdExp = e;
  cdLast = -1;
  $('#how').classList.toggle('no-exp', !e);
  $('#howTime').textContent = e ? timeET(e.ts) : '3:00 PM ET';
  if (!e) {
    $('#cd').innerHTML = '<span class="dash">&mdash;</span>';
    $('#cdFor').textContent = st.session ? 'The next expiry shows here once the desk lists it.' : 'The desk calendar is unavailable right now.';
  }
  drawTrack();
}

const cdEl = $('#cd');
const cdFor = $('#cdFor');
CB.hooks.push(() => {
  if (!cdExp) return;
  const nowMs = Date.now();
  const s = Math.floor(nowMs / 1000);
  if (s === cdLast) return;
  cdLast = s;
  const E = cdExp.ts * 1000, W = win() * 1000;
  const diff = E - nowMs;
  if (diff > 0) {
    const d = Math.floor(diff / 864e5), h = Math.floor(diff / 36e5) % 24, m = Math.floor(diff / 6e4) % 60, ss = Math.floor(diff / 1e3) % 60;
    cdEl.innerHTML = `${d}<small>d</small>${pad(h)}<small>h</small>${pad(m)}<small>m</small>${pad(ss)}<small>s</small>`;
    cdFor.textContent = `to ${cdExp.label === 'today' ? "today's" : `the ${cdExp.label}`} expiry, ${LT.format(new Date(E))} your time`;
  } else if (diff > -W) {
    const r = W + diff;
    cdEl.innerHTML = `${pad(Math.floor(r / 6e4))}<small>m</small>${pad(Math.floor(r / 1e3) % 60)}<small>s</small>`;
    cdFor.textContent = `exercise window open until ${timeET(cdExp.ts + win())}`;
  } else {
    setCountdownTarget();
    return;
  }
  const dot = $('#trkDot');
  if (dot && trkE?.t0secDay != null) {
    let off = secOfDayET(nowMs) - trkE.t0secDay;
    if (off < -43200) off += 86400;
    dot.setAttribute('cx', Math.max(0, Math.min(600, (off / SPAN) * 600)).toFixed(1));
  }
});

/* ---------- on chain: positions that already ran ---------- */

const ACT = { UserSellsCall: 'sold a call', UserSellsPut: 'sold a put', UserBuysCall: 'bought a call', UserBuysPut: 'bought a put' };
const STEPS = [['fill', 'Filled'], ['exercise', 'Exercised'], ['settle', 'Settled'], ['collect', 'Collected'], ['close', 'Closed']];

async function loadReceipts() {
  let list;
  try { list = await api.receipts(); } catch { return; }
  if (!list.length) return;
  $('#lifeWhere').textContent = LOCAL
    ? 'These ran on a test validator. No Solscan links yet.'
    : 'Each step opens its transaction on Solscan.';
  $('#lifeRows').innerHTML = list
    .slice(0, 3)
    .map((r) => {
      const steps = STEPS.filter(([k]) => r.tx?.[k])
        .map(([k, label]) => (LOCAL ? `<span class="st">${label}</span>` : `<a href="${esc(txUrl(r.tx[k]))}" target="_blank" rel="noopener">${label}</a>`))
        .join('<i>›</i>');
      return `<div class="lrow"><span class="id">${esc(short(r.position, 3))}</span><span>A user ${esc(ACT[r.action] || r.action)} on ${esc(r.market)}, strike ${esc(price(r.strike))}, ${esc(tokens(r.size))} ${esc(r.market)}</span><span class="steps">${steps}</span></div>`;
    })
    .join('');
  $('#life').hidden = false;
}

/* ---------- the rest of the desk, and the markets ---------- */

const row = (href, t, sub, p, c, cls = '') =>
  `<a class="panel" href="${esc(href)}"><span class="t"><span>${esc(t)} <small>${esc(sub)}</small></span></span><span class="p">${esc(p)}</span><span class="c ${cls}">${esc(c)}</span>${CHEV}</a>`;

let moreRetry = 0;
async function renderMore() {
  const [pool, perp] = await Promise.allSettled([api.pool(), api.perpBook()]);
  if ((pool.status === 'rejected' || perp.status === 'rejected') && moreRetry++ < 4) setTimeout(renderMore, 15_000);
  const nav = pool.status === 'fulfilled' ? pool.value?.thisEpoch?.estimate?.navNow ?? pool.value?.navStart : null;
  const pb = perp.status === 'fulfilled' ? perp.value : null;
  $('#more').innerHTML = [
    row('/perpetual', 'Perp options', 'Long with leverage, no expiry, loss capped at your margin', pb?.exists ? `${usdc(pb.free)} USDC free` : '—', pb?.exists ? `${pb.openCount} open` : (pb?.ready ? 'Ready' : '—')),
    row('/pool', 'Pool', "The other side of every option; the team's money takes the first loss", nav != null ? `${usdc(nav)} USDC` : '—', pool.status === 'fulfilled' ? `epoch ${pool.value.epoch}` : '—'),
  ].filter(Boolean).join('');
  enter('#more a', '#more');
}

// hero: live NVDA price and the count of listed stocks, straight from the desk
function renderHeroStats() {
  const ms = st.markets;
  const m = ms?.find((x) => x.symbol === SYM) || null;
  const pr = $('#hsPrice');
  if (pr && m) {
    const up = (m.change ?? 0) >= 0;
    pr.innerHTML = m.change != null
      ? `${esc(price(m.price))}<small class="${up ? 'up' : 'down'}">${esc(pct(m.change))}</small>`
      : esc(price(m.price));
  }
  const mk = $('#hsMkts');
  if (mk && ms?.length) mk.textContent = String(ms.length);
}

function renderMarkets() {
  const ms = st.markets;
  if (!ms?.length) {
    $('#mk').innerHTML = '';
    return;
  }
  $('#mk').innerHTML = ms
    .map((m) => {
      const tags = m.opt.listed && m.opt.enabledOnChain ? ['Options'] : [];
      const href = `/options?market=${encodeURIComponent(m.symbol)}`;
      const up = (m.change ?? 0) >= 0;
      return `<a class="panel" href="${esc(href)}"><span class="t"><img src="${esc(iconUrl(m.symbol))}" alt="" width="30" height="30"><span>${esc(m.symbol)} <small>${esc(m.name)}</small><span class="tags">${tags.map((t) => `<span>${t}</span>`).join('')}</span></span></span><span class="p">${esc(price(m.price))}</span><span class="c ${m.change == null ? '' : up ? 'up' : 'down'}"><b>${esc(price(m.price))}</b>${esc(pct(m.change))}</span>${CHEV}</a>`;
    })
    .join('');
  $$('#mk img').forEach((i) => i.addEventListener('error', () => i.remove(), { once: true }));
  enter('#mk a', '#mk');
}

/* ---------- market strip: a calm logo marquee of the stocks on the desk, right under the hero ----------
   Each item is the stock's logo, its ticker and a muted live price. Two identical runs scroll one after the
   other so the loop has no visible seam (copies after the first are hidden from screen readers). The track is rebuilt
   only when the set of markets changes, so prices refresh without the scroll jumping. Nothing here is sample
   data: with no desk the strip is empty, never sample prices. */

function tapeRun(ms, reps, hidden) {
  const items = Array.from({ length: reps }, (_, i) =>
    ms
      .map(
        (m) =>
          `<a href="/options?market=${encodeURIComponent(m.symbol)}" data-s="${esc(m.symbol)}"${hidden || i > 0 ? ' tabindex="-1" aria-hidden="true"' : ''}><img class="tp-ic" src="${esc(iconUrl(m.symbol))}" alt="" width="38" height="38"><b>${esc(m.symbol)}</b><span class="tp-p num"></span><span class="tp-c num"></span></a>`,
      )
      .join(''),
  ).join('');
  return `<div class="tp-run"${hidden ? ' aria-hidden="true"' : ''}>${items}</div>`;
}
function tapeFill(ms) {
  const track = $('#tapeTrack');
  if (!track) return;
  for (const m of ms) {
    const up = (m.change ?? 0) >= 0;
    const px = price(m.price);
    const ch = m.change == null ? '' : pct(m.change);
    track.querySelectorAll(`[data-s="${CSS.escape(m.symbol)}"]`).forEach((a) => {
      a.querySelector('.tp-p').textContent = px;
      const c = a.querySelector('.tp-c');
      c.textContent = ch;
      c.className = 'tp-c num ' + (m.change == null ? '' : up ? 'up' : 'down');
    });
  }
}
function tapeBuild(ms, reps) {
  const track = $('#tapeTrack');
  track.innerHTML = tapeRun(ms, reps, false) + tapeRun(ms, reps, true);
  track.dataset.reps = String(reps);
  track.style.setProperty('--tp-n', String(ms.length * reps)); // scroll speed stays constant per market
  track.querySelectorAll('.tp-ic').forEach((i) => i.addEventListener('error', () => i.remove(), { once: true }));
}
function tapeFit(ms) {
  const track = $('#tapeTrack');
  if (!track || !ms?.length) return;
  const reps = Number(track.dataset.reps) || 1;
  const unit = track.firstElementChild ? track.firstElementChild.scrollWidth / reps : 0;
  const want = tickerReps(unit, track.clientWidth);
  if (want === reps) return;
  tapeBuild(ms, want);
  tapeFill(ms);
}
let tapeSig = '';
function renderTape() {
  const track = $('#tapeTrack');
  if (!track) return;
  const ms = st.markets;
  if (!ms?.length) {
    track.innerHTML = '';
    tapeSig = '';
    return;
  }
  const sig = ms.map((m) => m.symbol).join(',');
  if (sig !== tapeSig) {
    tapeSig = sig;
    tapeBuild(ms, 1);
  }
  tapeFill(ms);
  tapeFit(ms); // measure one copy, then repeat the list until a run is as wide as the strip
}
let tapeRz;
addEventListener('resize', () => {
  clearTimeout(tapeRz);
  tapeRz = setTimeout(() => tapeFit(st.markets), 150);
});

/* ---------- entrances (the first Vita's: one rise per section, once) ---------- */

const ST = window.ScrollTrigger;
const entered = new Set();
function enter(sel, trigger) {
  if (!G || !ST || RM || entered.has(sel)) return;
  entered.add(sel);
  G.from(sel, { x: 30, opacity: 0, duration: 0.8, ease: 'expo.out', stagger: 0.06, scrollTrigger: { trigger, start: 'top 80%', once: true } });
}
if (G && ST && !RM) {
  G.registerPlugin(ST);
  G.from('.hero h1, .hero .sub, .hero .cta, .hero .hero-stats', { y: 30, opacity: 0, filter: 'blur(6px)', duration: 1, ease: 'expo.out', stagger: 0.09, delay: 0.2 });
  $$('section.sc').forEach((sec) => {
    const rv = $$('.rv', sec);
    if (rv.length) G.from(rv, { y: 30, opacity: 0, duration: 0.9, ease: 'expo.out', stagger: 0.08, scrollTrigger: { trigger: sec, start: 'top 72%', once: true } });
  });
  ST.create({ trigger: '#trade', start: 'top 62%', once: true, onEnter: () => drawTicket(true) });
  ST.create({ trigger: '#perp', start: 'top 62%', once: true, onEnter: () => renderPerpTicket(true) });
}

/* ---------- load ---------- */

async function loadSession() {
  try {
    st.session = await api.session();
    if (st.session.now) setClockOffset(st.session.now - Math.floor(Date.now() / 1000));
    setFaviconSession(st.session.session);
  } catch {}
}

function tradeOff(reachable) {
  $('#tradeOff').textContent = reachable ? 'No expiries open right now. Calls and puts appear here as soon as the desk lists them.' : 'Desk prices are unavailable right now. Try again in a minute.';
  $('#tradeOff').hidden = false;
  $('#tradeOff').closest('.panel').classList.add('is-off');
}

async function boot() {
  const [, markets, info, health, perpBook] = await Promise.allSettled([loadSession(), api.markets(), api.expiryInfo(SYM), api.health(), api.perpBook()]);
  st.markets = markets.status === 'fulfilled' ? markets.value : null;
  st.health = health.status === 'fulfilled' ? health.value : null;
  st.perpBook = perpBook.status === 'fulfilled' ? perpBook.value : null;
  renderMarkets();
  renderHeroStats();
  renderTape();
  renderPerp();
  renderMore();
  loadReceipts();

  st.exps = info.status === 'fulfilled' ? info.value.expiries : [];
  if (!st.exps.length) {
    earnOff(info.status === 'fulfilled' ? 'No expiries open right now. A covered call shows up here as soon as the desk lists one.' : 'Desk prices are unavailable right now. Try again in a minute.');
    tradeOff(info.status === 'fulfilled');
    setCountdownTarget();
    return;
  }
  st.earnExp = st.exps.find((e) => /^Fri/.test(e.label)) || st.exps[st.exps.length - 1];
  buildTabs();
  setCountdownTarget();
  selectExp(st.earnExp, false);
  requestAnimationFrame(() => { placeThumb(); thX = thTX; thW = thTW; });
  document.fonts?.ready.then(() => { placeThumb(); thX = thTX; thW = thTW; });
}

boot();
setInterval(() => {
  if (document.hidden) return;
  loadSession().then(() => { if (!st.exps.length) setCountdownTarget(); });
  Promise.allSettled([api.markets(), api.perpBook()]).then(([m, b]) => {
    if (m.status === 'fulfilled') st.markets = m.value;
    if (b.status === 'fulfilled') st.perpBook = b.value;
    renderMarkets();
    renderHeroStats();
    renderTape();
    renderEarn();
    renderPerp();
  });
}, 60_000);
setInterval(() => { if (!document.hidden) { moreRetry = 0; renderMore(); } }, 120_000);

// the dotted pictures: three.js from a CDN, loaded after the page has its content
const startGl = () => import('./home-gl.js').catch(() => {});
if ('requestIdleCallback' in window) requestIdleCallback(startGl, { timeout: 1500 });
else setTimeout(startGl, 300);
