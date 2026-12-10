// Perps (docs/01_ВКЛАДКИ.md §7): Phoenix market data, candles and the wallet's Phoenix account
// through the desk proxy; orders are built by Phoenix with Vita's builder code and signed by the
// user. Until the builder code is registered the desk answers 503 and the ticket stays off,
// while every read-only part keeps working. Builder request bodies live in lib/perps-ix.js
// (checked against Phoenix's public SDK and live error replies, not run with a funded account).
import '../tokens.css';
import '../components.css';
import '../app.css';
import '../p1.css';
import { getTransactionDecoder, getSignatureFromTransaction } from '@solana/kit';
import { mountShell, shell } from '../lib/shell.js';
import { api, ApiError } from '../lib/api.js';
import * as W from '../lib/wallet.js';
import * as rpc from '../lib/rpc.js';
import { mountChart } from '../lib/chart.js';
import { sendInstructions, compileExact } from '../lib/tx.js';
import { ensureRisk } from '../lib/risk.js';
import { $, $$, txToast, toast } from '../lib/ui.js';
import { usdc, price, pct, tokens, dateTimeET, esc } from '../lib/format.js';
import { readMarket, loadAccount, renderList, accountText, BUILDER_OFF, INVITE_ONLY, fundingText, ordersOffReason } from '../lib/perps.js';
import { BRAND, NETWORK } from '../lib/env.js';
import * as PX from '../lib/perps-ix.js';
import * as COLL from '../lib/perps-collateral.js';

mountShell();
// the market stats live in the market bar, one row with the market and its price
$('.mbar')?.append($('#stats'));

// devnet builds show the live Phoenix markets but never place orders (Phoenix trades on mainnet only)
const OFF_REASON = ordersOffReason(NETWORK);
const VITA_BPS = 5; // Vita's Flight builder fee, docs/01_ВКЛАДКИ.md §7
const V = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const bps = (x) => (x == null ? null : +(x * 1e4).toFixed(2));
const parse = (s) => {
  const t = String(s || '').trim().replace(/,/g, '');
  if (!t) return null;
  const x = Number(t);
  return Number.isFinite(x) ? x : NaN;
};

const qs = new URLSearchParams(location.search);
const st = {
  symbol: (qs.get('symbol') || '').toUpperCase() || null,
  symbols: [],
  mk: null,
  mkErr: null,
  builderOn: null, // null = not known yet or desk unreachable
  acc: null,
  side: 'long',
  type: 'market',
  unit: 'usdc',
  tab: 'positions',
  busy: false,
};

/* ---------- markets ---------- */

async function loadSymbols() {
  try {
    const list = await api.markets();
    st.symbols = list.filter((m) => m.options && m.perps).map((m) => m.perpSymbol);
    if (!list.some((m) => m.perpsKnown)) st.mkErr = "The desk couldn't read Phoenix's market list.";
  } catch (e) {
    st.symbols = [];
    st.mkErr = e.message;
  }
  const fromShell = shell.market?.perpSymbol;
  if (!st.symbols.includes(st.symbol)) st.symbol = st.symbols.includes(fromShell) ? fromShell : st.symbols[0] || null;
  renderSymbols();
  if (st.symbol) selectSymbol(st.symbol, true);
  else {
    $('#stats').innerHTML = '';
    $('#pageNote').innerHTML = `<p class="state-note">${esc(st.mkErr || 'Phoenix lists none of the option markets right now.')}</p>`;
  }
}

function renderSymbols() {
  $('#mkts').innerHTML = st.symbols.map((s) => `<button type="button" data-sym="${esc(s)}" aria-pressed="${s === st.symbol}">${esc(s)}</button>`).join('');
}
$('#mkts').addEventListener('click', (e) => {
  const b = e.target.closest('[data-sym]');
  if (b) selectSymbol(b.dataset.sym);
});

let mkTimer = 0;
function selectSymbol(sym, first = false) {
  if (!first && sym === st.symbol) return;
  st.symbol = sym;
  st.mk = null;
  const u = new URL(location.href);
  u.searchParams.set('symbol', sym);
  history.replaceState(null, '', u);
  renderSymbols();
  $('#chTitle').textContent = `${sym} perp`;
  document.title = `${sym} perps | ${BRAND}`;
  chart.setSymbol(sym);
  renderStats();
  loadMarket();
}

async function loadMarket() {
  clearTimeout(mkTimer);
  const sym = st.symbol;
  try {
    const j = await api.perpsMarket(sym);
    if (sym !== st.symbol) return;
    st.mk = readMarket(j);
    st.mkErr = null;
  } catch (e) {
    if (sym !== st.symbol) return;
    st.mkErr = e.message || "Can't read Phoenix right now.";
  }
  renderStats();
  syncLeverage();
  updateTicket();
  mkTimer = setTimeout(loadMarket, 15000);
}

function renderStats() {
  const m = st.mk;
  const el = $('#stats');
  if (!m) {
    el.innerHTML = st.mkErr ? `<div><dt>Phoenix</dt><dd>${esc(st.mkErr)}</dd></div>` : `<div><dt>Mark</dt><dd class="meta">Loading</dd></div>`;
    return;
  }
  const items = [
    ['Mark', m.mark == null ? 'not reported' : price(m.mark)],
    ['Oracle', m.oracle == null ? 'not reported' : price(m.oracle)],
    ['24h', m.change == null ? 'not reported' : pct(m.change, 2), m.change == null ? '' : m.change >= 0 ? 'pos' : 'neg'],
    ['Volume 24h', m.volumeUsd == null ? 'not reported' : price(m.volumeUsd)],
    ['Open interest', m.openInterest == null ? 'not reported' : `${tokens(m.openInterest)} ${st.symbol}`],
    ['Funding', m.fundingHour == null ? 'not reported' : `${fundingText(m.fundingHour)}${m.fundingYear != null ? `, ${m.fundingYear.toFixed(2)}% a year` : ''}`],
    ['Fees', m.takerFee == null ? 'not reported' : `${bps(m.takerFee)} bps taker, ${bps(m.makerFee)} bps maker`],
    ['Max leverage', m.maxLeverage == null ? 'not reported' : `${m.maxLeverage}×`],
    ['Status', `${m.status || 'not reported'}${m.nextTransition ? `, next change ${dateTimeET(m.nextTransition)}` : ''}`],
  ];
  if (st.mkErr) items.push(['Last update', `failed: ${st.mkErr}`]);
  el.innerHTML = items.map(([k, v, tone]) => `<div><dt>${esc(k)}</dt><dd class="num ${tone || ''}">${esc(v)}</dd></div>`).join('');
}

/* ---------- chart ---------- */

const chart = mountChart($('#chart'), { tf: '1h', tfEl: $('#tf') });

function syncLines(c) {
  const items = [];
  if (c.tp > 0) items.push({ id: 'tp', price: c.tp, color: V('--pos'), label: 'TP' });
  if (c.sl > 0) items.push({ id: 'sl', price: c.sl, color: V('--neg'), label: 'SL' });
  chart.setDraggable(items, (id, p) => {
    $(id === 'tp' ? '#tp' : '#sl').value = p.toFixed(2);
    updateTicket();
  });
  chart.setLines(st.type === 'limit' && c.entry > 0 ? [{ price: c.entry, color: V('--accent'), title: 'Limit', style: 0 }] : []);
}

/* ---------- ticket ---------- */

function seg(id, key, val) {
  $$(`#${id} [data-${key}]`).forEach((b) => b.setAttribute('aria-pressed', String(b.dataset[key] === val)));
}
$('#sideSeg').addEventListener('click', (e) => {
  const b = e.target.closest('[data-side]');
  if (!b) return;
  st.side = b.dataset.side;
  seg('sideSeg', 'side', st.side);
  $('#ticket').dataset.side = st.side;
  updateTicket();
});
$('#ticket').dataset.side = st.side;
$('#typeSeg').addEventListener('click', (e) => {
  const b = e.target.closest('[data-type]');
  if (!b) return;
  st.type = b.dataset.type;
  seg('typeSeg', 'type', st.type);
  $('#limitRow').hidden = st.type !== 'limit';
  if (st.type === 'limit' && !$('#limitPx').value && st.mk?.mark) $('#limitPx').value = st.mk.mark.toFixed(2);
  updateTicket();
});
$('#unitBtn').addEventListener('click', () => {
  const c = calc();
  st.unit = st.unit === 'usdc' ? 'base' : 'usdc';
  if (c.sizeBase > 0 && c.entry > 0) $('#size').value = st.unit === 'usdc' ? c.notional.toFixed(2) : String(c.sizeBase);
  updateTicket();
});
['#size', '#limitPx', '#tp', '#sl'].forEach((s) => $(s).addEventListener('input', updateTicket));
$('#lev').addEventListener('input', updateTicket);

function syncLeverage() {
  const max = st.mk?.maxLeverage;
  const lev = $('#lev');
  lev.max = String(max || 1);
  if (Number(lev.value) > (max || 1)) lev.value = String(max || 1);
  lev.disabled = !max;
  $('#levNote').textContent = max ? `Up to ${max}× on ${st.symbol}.` : '';
}

function calc() {
  const m = st.mk;
  const decimals = m?.baseLotsDecimals ?? 3;
  const lot = 10 ** -decimals;
  const entry = st.type === 'limit' ? parse($('#limitPx').value) : m?.mark ?? null;
  const raw = parse($('#size').value);
  const errs = [];
  let sizeBase = null;
  if (raw == null) errs.push(['size', 'Enter a size.']);
  else if (!(raw > 0)) errs.push(['size', 'Size must be a positive number.']);
  else if (entry > 0) {
    const base = st.unit === 'usdc' ? raw / entry : raw;
    sizeBase = Math.floor(base / lot + 1e-9) * lot;
    sizeBase = +sizeBase.toFixed(decimals);
    if (sizeBase <= 0) errs.push(['size', `The smallest size is ${lot.toFixed(decimals)} ${st.symbol}.`]);
  } else if (st.type !== 'limit') errs.push(['size', 'Waiting for the mark price.']); // market order with no mark yet: block instead of sending size 0
  if (st.type === 'limit' && !(entry > 0)) errs.push(['limit', 'Enter a limit price.']);
  const lev = Number($('#lev').value) || 1;
  const notional = sizeBase && entry ? sizeBase * entry : null;
  const tp = parse($('#tp').value);
  const sl = parse($('#sl').value);
  const long = st.side === 'long';
  if (Number.isNaN(tp) || Number.isNaN(sl)) errs.push(['tpsl', 'TP and SL must be prices in USD.']);
  else if (entry > 0) {
    if (tp != null && (long ? tp <= entry : tp >= entry)) errs.push(['tpsl', `For a ${st.side}, take profit must be ${long ? 'above' : 'below'} the entry price.`]);
    if (sl != null && (long ? sl >= entry : sl <= entry)) errs.push(['tpsl', `For a ${st.side}, stop loss must be ${long ? 'below' : 'above'} the entry price.`]);
  }
  const vita = st.builderOn ? VITA_BPS / 1e4 : 0;
  const fee = notional != null && m?.takerFee != null ? notional * (m.takerFee + vita) : null;
  return { entry, sizeBase, notional, margin: notional != null ? notional / lev : null, lev, fee, tp: tp > 0 ? tp : null, sl: sl > 0 ? sl : null, errs, decimals };
}

function updateTicket() {
  const m = st.mk;
  const c = calc();
  $('#unitBtn').textContent = st.unit === 'usdc' ? 'USDC' : st.symbol || 'shares';
  $('#levOut').textContent = `${c.lev}×`;
  const sizeErr = c.errs.find((e) => e[0] === 'size' || e[0] === 'limit');
  $('#sizeErr').hidden = !sizeErr || !$('#size').value;
  $('#sizeErr').textContent = sizeErr ? sizeErr[1] : '';
  $('#sizeField').classList.toggle('bad', !!sizeErr && !!$('#size').value);
  $('#sizeNote').textContent =
    c.sizeBase > 0
      ? st.unit === 'usdc'
        ? `${tokens(c.sizeBase)} ${st.symbol} at ${price(c.entry)}. Steps of ${(10 ** -c.decimals).toFixed(c.decimals)} ${st.symbol}.`
        : `${usdc(c.notional)} USDC at ${price(c.entry)}.`
      : m
        ? ''
        : 'Waiting for the mark price.';
  const tpslErr = c.errs.find((e) => e[0] === 'tpsl');
  $('#tpslErr').hidden = !tpslErr;
  $('#tpslErr').textContent = tpslErr ? tpslErr[1] : '';

  const rows = [
    [st.type === 'limit' ? 'Limit' : 'Entry, about', c.entry > 0 ? price(c.entry) : st.type === 'limit' ? 'not set' : 'waiting for the mark price'],
    ['Notional', c.notional != null ? `${usdc(c.notional)} USDC` : 'not set'],
    ['Margin', c.margin != null ? `${usdc(c.margin, 'up')} USDC at ${c.lev}×` : 'not set'],
    ['Liquidation price', 'once the position is open'],
  ];
  $('#sum').innerHTML = rows.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd class="num">${esc(v)}</dd></div>`).join('');

  if (m?.takerFee == null) $('#feeLine').textContent = 'Fees: Phoenix has not reported its fee rates yet.';
  else {
    const t = bps(m.takerFee);
    const total = c.fee != null ? ` = ${usdc(c.fee, 'up')} USDC` : '';
    const head = st.type === 'limit' ? 'Fees if it fills at once' : 'Fees';
    const rest = st.type === 'limit' ? ` A resting order pays Phoenix ${bps(m.makerFee)} bps maker.` : '';
    $('#feeLine').textContent = st.builderOn
      ? `${head}: Phoenix ${t} bps + Perqon ${VITA_BPS} bps${total}.${rest}`
      : `${head}: Phoenix ${t} bps taker${total}.${rest}`;
  }
  syncLines(c);

  // button and the reason it is off
  const cta = $('#cta');
  const off = $('#offLine');
  const verb = st.side === 'long' ? 'Long' : 'Short';
  let text = c.sizeBase > 0 ? `${verb} ${tokens(c.sizeBase)} ${st.symbol}` : `${verb} ${st.symbol || ''}`.trim();
  let disabled = false;
  let reason = '';
  if (OFF_REASON) {
    disabled = true;
    reason = OFF_REASON;
  } else if (st.builderOn === false) {
    disabled = true;
    reason = BUILDER_OFF;
  } else if (st.builderOn === null) {
    disabled = true;
    reason = "Can't check the Perqon builder code on the desk right now.";
  } else if (!W.address()) text = 'Connect a wallet';
  else if (st.acc && !st.acc.exists && !st.acc.error) {
    if (st.acc.whitelisted === false) {
      disabled = true;
      reason = INVITE_ONLY;
    } else text = 'Create your Phoenix account';
  } else if (c.errs.length || !m) disabled = true;
  if (st.busy) disabled = true;
  cta.textContent = text;
  cta.disabled = disabled;
  off.hidden = !reason;
  off.textContent = reason;
}

$('#cta').addEventListener('click', () => {
  if (OFF_REASON) return;
  if (!W.address()) return shell.connect();
  if (st.acc && !st.acc.exists && !st.acc.error) return register();
  placeOrder();
});

/* ---------- sending ---------- */

function setBusy(b) {
  st.busy = b;
  updateTicket();
  $('#depBtn').disabled = b;
  $('#wdBtn').disabled = b;
}

const regionText = (e) => (e instanceof ApiError && (e.status === 403 || e.status === 451) ? "Phoenix isn't available in your region." : e?.message || 'unknown error');

async function confirm(sig, step) {
  for (let i = 0; i < 40; i++) {
    await sleep(1500);
    let s = null;
    try {
      s = await rpc.getSignatureStatus(sig);
    } catch {}
    if (s?.err) throw Object.assign(new Error('The transaction failed on chain.'), { signature: sig });
    if (s && (s.confirmationStatus === 'confirmed' || s.confirmationStatus === 'finalized')) {
      step('confirmed', sig);
      return sig;
    }
  }
  throw Object.assign(new Error('The transaction did not confirm in time. Check it on Solscan.'), { signature: sig });
}

/** Signs and sends what a Phoenix builder returned (a transaction or instructions). */
async function signAndSend(built, step) {
  const payer = W.address();
  if (built.instructions) return sendInstructions({ payer, instructions: built.instructions, sign: W.signTransaction, onStep: step });
  step('wallet');
  const signed = await W.signTransaction(built.tx);
  const sig = getSignatureFromTransaction(getTransactionDecoder().decode(signed));
  step('sending', sig);
  await rpc.sendRaw(rpc.bytesToB64(signed));
  return confirm(sig, step);
}

async function register() {
  const w = W.address();
  if (!w) return shell.connect();
  if (!(await ensureRisk(w))) return;
  const t = txToast(W.walletName(), 'Create your Phoenix account');
  setBusy(true);
  try {
    t.step('check');
    // Phoenix returns the instructions and a co-signer of its own; the wallet signs its part and Phoenix sends
    const built = PX.readBuilt(await api.perpsRegister('build', PX.registerBuildBody({ wallet: w })), { keepBudget: true });
    if (!built.instructions) throw new Error("Phoenix answered in a shape this site doesn't read yet.");
    const wire = compileExact({ payer: w, instructions: built.instructions, blockhash: await rpc.getLatestBlockhash() });
    t.step('wallet');
    const signed = await W.signTransaction(wire);
    const sig = getSignatureFromTransaction(getTransactionDecoder().decode(signed));
    t.step('sending', sig);
    await api.perpsRegister('send', PX.registerSendBody({ wallet: w, transaction: rpc.bytesToB64(signed) }));
    await confirm(sig, t.step);
  } catch (e) {
    t.fail(e?.cancelled ? e : Object.assign(new Error(regionText(e)), { signature: e?.signature }));
  } finally {
    setBusy(false);
    loadUser();
  }
}

async function placeOrder() {
  const w = W.address();
  const c = calc();
  if (c.errs.length || !st.mk) return;
  if (!(await ensureRisk(w))) return;
  const kind = PX.orderKind({ type: st.type, tp: c.tp, sl: c.sl });
  // the position gets its own collateral: margin at the chosen leverage plus the fee on entry
  const o = { wallet: w, symbol: st.symbol, side: st.side, size: c.sizeBase, baseLotsDecimals: c.decimals, price: c.entry, margin: c.margin + (c.fee || 0), tp: c.tp, sl: c.sl };
  const what = `${st.side === 'long' ? 'Long' : 'Short'} ${tokens(c.sizeBase)} ${st.symbol}`;
  const t = txToast(W.walletName(), what);
  setBusy(true);
  try {
    t.step('check');
    // TP and SL travel inside the same order, so there is one transaction to sign
    const sig = await signAndSend(PX.readBuilt(await api.perpsOrder(kind, PX.orderBody(kind, o))), t.step);
    api.perpsSent(w, sig, 'order').catch(() => {});
  } catch (e) {
    if (e instanceof ApiError && e.status === 503) {
      st.builderOn = false;
      t.close();
    } else t.fail(e?.cancelled ? e : Object.assign(new Error(regionText(e)), { signature: e?.signature }));
  } finally {
    setBusy(false);
    renderTab();
  }
}

/* ---------- USDC in and out of the Phoenix account ---------- */

async function moveCollateral(kind) {
  const w = W.address();
  if (!w) return shell.connect();
  const amount = COLL.toRaw($('#collAmt').value);
  if (amount == null) {
    $('#collAmt').focus();
    return toast({ title: 'Enter an amount', body: 'USDC, up to 6 decimals.', kind: 'fail', timeout: 4000 });
  }
  if (!(await ensureRisk(w))) return;
  const t = txToast(W.walletName(), `${kind === 'deposit' ? 'Deposit' : 'Withdraw'} ${usdc(Number(amount) / 1e6)} USDC`);
  setBusy(true);
  try {
    t.step('check');
    const keys = await api.perpsKeys();
    const build = kind === 'deposit' ? COLL.buildDeposit : COLL.buildWithdraw;
    await sendInstructions({ payer: w, instructions: await build({ wallet: w, amount, keys }), sign: W.signTransaction, onStep: t.step });
    $('#collAmt').value = '';
  } catch (e) {
    t.fail(e?.cancelled ? e : Object.assign(new Error(regionText(e)), { signature: e?.signature }));
  } finally {
    setBusy(false);
    renderTab();
  }
}
$('#depBtn').addEventListener('click', () => moveCollateral('deposit'));
$('#wdBtn').addEventListener('click', () => moveCollateral('withdraw'));

/* ---------- the wallet's Phoenix account ---------- */

async function loadUser() {
  if (OFF_REASON) {
    // a devnet address has no Phoenix account: do not ask Phoenix about it
    st.acc = null;
    $('#coll').hidden = true;
    $('#acct').textContent = 'Phoenix accounts live on Solana mainnet.';
    updateTicket();
    renderTab();
    return;
  }
  const w = W.address();
  if (!w) {
    st.acc = null;
    $('#coll').hidden = true;
    $('#acct').textContent = 'Connect a wallet to see your Phoenix account.';
    updateTicket();
    renderTab();
    return;
  }
  $('#acct').textContent = 'Reading your Phoenix account';
  const acc = await loadAccount(w);
  if (W.address() !== w) return;
  st.acc = acc;
  $('#acct').textContent = accountText(acc);
  $('#coll').hidden = !acc.exists;
  updateTicket();
  renderTab();
}

/* ---------- tabs ---------- */

function renderTab(quiet = false) {
  const pane = $('#ppane');
  pane.setAttribute('aria-labelledby', `pt-${st.tab}`);
  const w = W.address();
  if (OFF_REASON) {
    pane.innerHTML = `<p class="empty">Your Phoenix positions show here on mainnet.</p>`;
    return;
  }
  if (!w) {
    pane.innerHTML = `<p class="empty">Connect a wallet to see your perps.</p>`;
    return;
  }
  renderList(pane, w, st.tab, { quiet });
}
const tabs = $$('#ptabs [data-tab]');
function selectTab(b, focus) {
  st.tab = b.dataset.tab;
  tabs.forEach((x) => {
    const on = x === b;
    x.setAttribute('aria-selected', String(on));
    x.tabIndex = on ? 0 : -1;
  });
  if (focus) b.focus();
  renderTab();
}
$('#ptabs').addEventListener('click', (e) => {
  const b = e.target.closest('[data-tab]');
  if (b) selectTab(b);
});
$('#ptabs').addEventListener('keydown', (e) => {
  const i = tabs.findIndex((x) => x.getAttribute('aria-selected') === 'true');
  const k = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: tabs.length - 1 }[e.key];
  if (k == null) return;
  e.preventDefault();
  selectTab(tabs[(k + tabs.length) % tabs.length], true);
});

/* ---------- builder code ---------- */

async function loadBuilder() {
  try {
    const h = await api.health();
    st.builderOn = h?.phoenix?.builderConfigured === true;
  } catch {
    st.builderOn = null;
  }
  updateTicket();
}

W.onWallet(() => loadUser());
loadBuilder();
loadSymbols();
loadUser();
setInterval(loadBuilder, 60000);
setInterval(() => {
  if (W.address() && !document.hidden) renderTab(true);
}, 30000);
