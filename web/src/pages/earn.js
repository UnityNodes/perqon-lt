// Earn: sell a covered call on your xStocks or a cash-secured put with USDC (docs/01_ВКЛАДКИ.md §2).
import '../tokens.css';
import '../components.css';
import '../app.css';
import { mountShell, shell } from '../lib/shell.js';
import { api } from '../lib/api.js';
import * as W from '../lib/wallet.js';
import { loadBalances, loadMarkets } from '../lib/chain.js';
import { quoteFlow } from '../lib/quote.js';
import { payoffSvg } from '../lib/payoff.js';
import { calendarLink } from '../lib/ics.js';
import { $, $$, rollText } from '../lib/ui.js';
import { usdc, price, strike as fmtStrike, tokens, pct, left, dateET, timeET, dateTimeET, sameDayET, now, esc, fromRaw, toRaw, short, etKyiv, multNote } from '../lib/format.js';
import { ACTION, tokenAta, usdcAta, pdas, PROGRAMS, quoteFee } from '../lib/tx.js';
import { accountUrl, BRAND, NETWORK } from '../lib/env.js';
import { claimTestTokens, onBalances } from '../lib/faucet.js';
import '../lib/cg-line.js';
import { shortReason } from '../lib/cg-guard.js';

mountShell();

const qs = new URLSearchParams(location.search);
const st = {
  kind: qs.get('kind') === 'put' ? 'put' : 'call',
  exp: Number(qs.get('expiry')) || null,
  sizeText: qs.get('size') || '0.05',
  K: qs.get('strike') ? Number(qs.get('strike')) : null,
  market: null,
  expiries: null,
  chain: null,
  chainErr: null, // text of the reason when the chain could not be loaded
  expInfo: null,
  limits: null,
  marketAcc: null,
  bal: null,
  faucetBusy: false, // a test-token request is running
  faucetSaid: null, // { text, err }: what the desk answered to the last request
  firm: null, // { receive, vault }
};

const m = () => st.market;
const sym = () => m()?.symbol || 'xStock';
const tick = () => m()?.ticker || 'the stock';
// fee bps: the on-chain Config first, then what the desk reports; null until one of them loads
const feeBps = () => shell.core?.config?.feeBps ?? st.chain?.feeBps ?? st.limits?.pool.feeBps ?? null;
const mult = () => st.chain?.multiplier || m()?.multiplier || 1;
// spot per share (strikes are per share); tokenPrice per 1.0 token unit (= share price x multiplier)
const spot = () => st.chain?.sharePrice ?? m()?.price ?? null;
const tokenPrice = () => st.chain?.tokenPrice ?? m()?.tokenPrice ?? null;
const sizeRaw = () => toRaw(st.sizeText, 8);
const size = () => (sizeRaw() == null ? null : Number(sizeRaw()) / 1e8);
const winS = () => shell.core?.config?.exerciseWindowS ?? shell.session?.exerciseWindowS ?? null;

function strikes() {
  const c = st.chain;
  if (!c || !c.rows.length || !spot()) return [];
  const legOf = (r) => (st.kind === 'call' ? r.call : r.put);
  const rows = c.rows.filter((r) => legOf(r));
  const s = spot();
  const pick = st.kind === 'call' ? rows.filter((r) => r.strike > s).slice(0, 5) : rows.filter((r) => r.strike < s).slice(-5).reverse();
  return pick.map((r) => ({ K: r.strike, leg: legOf(r) }));
}
const cur = () => strikes().find((x) => x.K === st.K) || null;

/** Indicative USDC the seller keeps. The desk's own figure when the chain was priced at this
 *  size; while a new size loads, bid x size minus the fee, rounded down. */
const receiveFor = (leg) => {
  const sz = size();
  if (!leg || sz == null) return null;
  if (st.chain?.size === sz && leg.receive != null) return leg.receive;
  if (leg.bid == null || feeBps() == null) return null;
  return Math.floor(leg.bid * sz * (1 - feeBps() / 1e4) * 1e4 + 1e-9) / 1e4;
};

const sizeLimits = () => {
  const a = st.marketAcc;
  if (a) return { min: Number(a.minSizeRaw) / 1e8, max: Number(a.maxSizeRaw) / 1e8, src: 'chain' };
  const lm = st.limits?.market;
  if (lm?.minSize != null) return { min: lm.minSize, max: lm.maxSize, src: 'api' };
  return null;
};

/** Notional the put locks: strike x multiplier x size (what strike_usdc will be). */
const putLock = (K) => (size() == null ? null : K * mult() * size());

/* ---------------- validation and blocking ---------------- */

function sizeError() {
  const raw = sizeRaw();
  if (raw == null || raw <= 0n) return 'Enter a size like 0.05.';
  if (raw % 1_000_000n !== 0n) return 'Size goes in steps of 0.01.';
  const lim = sizeLimits();
  const sz = Number(raw) / 1e8;
  if (lim && sz < lim.min - 1e-12) return `The desk's minimum is ${tokens(lim.min)} ${sym()}.`;
  if (lim && sz > lim.max + 1e-12) return `The desk's maximum is ${tokens(lim.max)} ${sym()} per position.`;
  if (st.bal && st.kind === 'call') {
    const have = st.bal.tokens.get(m()?.mint)?.raw ?? 0n;
    if (raw > have) return have > 0n ? `You can sell up to ${tokens(Number(have) / 1e8)} ${sym()}.` : `You don't hold ${sym()}.`;
  }
  if (st.bal && st.kind === 'put' && cur()) {
    const lock = putLock(cur().K);
    const have = fromRaw(st.bal.usdc, 6);
    if (lock > have) return `You have ${usdc(have, 'down')} USDC. This put locks ${usdc(lock, 'up')} USDC.`;
  }
  return null;
}

function dailyLimitError() {
  const w = st.limits?.wallet;
  const prem = cur()?.leg && st.chain?.size === size() ? cur().leg.bidPremium : null;
  if (!w || w.premium24hLeft == null || prem == null) return null;
  if (prem > w.premium24hLeft + 1e-9)
    return `The pool pays one wallet at most ${usdc(w.premium24hLimit)} USDC of premium over 24 hours. You have ${usdc(w.premium24hLeft, 'down')} USDC left.`;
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
  if (st.chainErr || !st.chain) return 'Quotes unavailable';
  if (!cur()) return 'Pick a strike';
  if (!cur().leg.sell.ok) return shortReason(cur().leg.sell.reason, 'New positions are off') || 'The desk is not buying this strike';
  if (sizeError()) return 'Check the size';
  if (dailyLimitError()) return 'Daily limit reached';
  return null;
}

/* ---------------- rendering ---------------- */

function renderHead() {
  $('cg-line').setAttribute('symbol', sym());
  $$('[data-kind]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.kind === st.kind)));
  $('#kcCall').textContent = `Earn on your ${sym()}`;
  $('#kcPut').textContent = `Get paid to buy ${sym()} lower`;
  $('#earnSub').textContent = '';
  document.title = `${st.kind === 'call' ? 'Covered call' : 'Cash-secured put'} on ${sym()} | ${BRAND}`;
}

function renderNote() {
  const el = $('#pageNote');
  const c = shell.core;
  let html = '';
  if (c && !c.deployed) html = `<div class="banner"><span>The Perqon program isn't live on ${NETWORK} yet. Prices below come from the desk; trading opens when the program is deployed.</span></div>`;
  else if (shell.deskReachable === false && !shell.markets.length) html = '';
  el.innerHTML = html;
}

function renderBalance() {
  const el = $('#balance');
  if (!W.address()) {
    el.textContent = 'Connect a wallet to see your balance.';
    return;
  }
  if (!st.bal) {
    el.innerHTML = '&nbsp;';
    return;
  }
  // devnet desks with a faucet: a button where the empty balance is
  const gift = shell.faucet ? `<button type="button" class="btn btn-secondary btn-sm" data-faucet${st.faucetBusy ? ' disabled' : ''}>${st.faucetBusy ? 'Getting test tokens' : 'Get test tokens'}</button>` : '';
  const said = st.faucetSaid ? `<span class="${st.faucetSaid.err ? 'field-error' : 'meta'} mult-note" role="status">${esc(st.faucetSaid.text)}</span>` : '';
  if (st.kind === 'call') {
    const raw = st.bal.tokens.get(m()?.mint)?.raw ?? 0n;
    if (raw === 0n) {
      const href = m()?.mint ? `https://jup.ag/swap/USDC-${m().mint}` : 'https://jup.ag';
      // Jupiter swaps real xStocks; on devnet there is nothing to buy there
      const how = gift || (NETWORK === 'devnet' ? '' : `<a class="link" href="${href}" target="_blank" rel="noopener">Buy on Jupiter</a>`);
      el.innerHTML = `You don't hold ${esc(sym())}.${how ? ` ${how}` : ''}${said}`;
    } else {
      const note = multNote(raw, mult(), sym());
      el.innerHTML = `You hold ${esc(tokens(fromRaw(raw, 8)))} ${esc(sym())}${note ? `<span class="meta mult-note">${esc(note)}</span>` : ''}${said}`;
    }
  } else {
    el.innerHTML = `You have ${esc(usdc(fromRaw(st.bal.usdc, 6), 'down'))} USDC${gift && st.bal.usdc === 0n ? ` ${gift}` : ''}${said}`;
  }
}

$('#balance').addEventListener('click', (e) => {
  if (!e.target.closest('[data-faucet]') || !W.address()) return;
  claimTestTokens(W.address(), {
    busy: (on) => { st.faucetBusy = on; if (on) st.faucetSaid = null; renderBalance(); },
    say: (text, err) => { st.faucetSaid = { text, err }; },
  });
});
onBalances(() => loadBal());

function renderExpiries() {
  const el = $('#expiries');
  if (!st.expiries) {
    el.innerHTML = shell.deskReachable === false ? '<span class="meta">Can\'t reach the desk right now.</span>' : '<span class="skel" style="width:240px;height:36px"></span>';
    return;
  }
  document.querySelector('.ticket').classList.toggle('is-empty', !st.expiries.length);
  if (!st.expiries.length) {
    el.innerHTML = '<span class="meta">No expiries open right now.</span>';
    return;
  }
  const t = now();
  el.innerHTML = st.expiries
    .map((e) => {
      const sub = sameDayET(t, e.ts) ? timeET(e.ts) : left(e.ts - t);
      return `<button type="button" class="chip exp" data-exp="${e.ts}" aria-pressed="${e.ts === st.exp}" title="${esc(etKyiv(e.ts))}"><span class="top">${esc(dateET(e.ts))}</span><span class="sub">${esc(sub)}</span></button>`;
    })
    .join('');
}

function renderSize() {
  $('#sizeUnit').textContent = sym();
  const lim = sizeLimits();
  $('#sizeRange').textContent = lim ? `min ${tokens(lim.min)}  max ${tokens(lim.max)}` : '';
  const err = sizeError();
  const show = err && !/^You don't hold/.test(err) ? err : null;
  $('#sizeErr').textContent = show || '';
  $('#sizeErr').hidden = !show;
  $('#sizeField').classList.toggle('bad', !!show);
}

function renderStrikes() {
  const el = $('#strikes');
  const note = $('#strikeNote');
  if (st.chainErr) {
    el.innerHTML = `<span class="meta">${esc(st.chainErr)}</span>`;
    note.hidden = true;
    return;
  }
  if (st.expiries && !st.expiries.length) {
    el.innerHTML = '';
    note.hidden = true;
    return;
  }
  if (!st.chain) {
    el.innerHTML = Array.from({ length: 5 }, () => '<span class="skel" style="width:104px;height:64px"></span>').join('');
    return;
  }
  const list = strikes();
  if (!list.length) {
    el.innerHTML = '<span class="meta">No strikes quoted for this expiry.</span>';
    return;
  }
  if (!list.some((x) => x.K === st.K)) st.K = (list.find((x) => x.leg.sell.ok) || list[0]).K;
  const s = spot();
  el.innerHTML = list
    .map((x) => {
      const d = (x.K / s - 1) * 100;
      const r = receiveFor(x.leg);
      const off = !x.leg.sell.ok;
      const why = x.leg.sell.reason || 'The desk is not buying this strike.';
      return `<button type="button" class="chip${off ? ' chip-off' : ''}" data-k="${x.K}" aria-pressed="${x.K === st.K}" ${off ? `disabled title="${esc(why)}"` : ''}>
        <span class="top"><span>${fmtStrike(x.K)}</span><span class="sub">${pct(d)}</span></span>
        <span class="prem${off ? ' why' : ' num'}">${off ? esc(shortReason(why, 'Off: price check')) : r == null ? 'No price' : usdc(r, 'down')}</span></button>`;
    })
    .join('');
  const parts = [];
  if (st.chain.pricedOffClose) parts.push("Weekend: priced off Friday's close.");
  if (st.chain.widenedForStaleness) parts.push('The price feed is late.');
  note.textContent = parts.join(' ');
  note.hidden = !parts.length;
}

function renderReceive() {
  const c = cur();
  const e = st.exp;
  const r = st.firm ? st.firm.receive : receiveFor(c?.leg);
  rollText($('#recv'), r == null ? '—' : usdc(r, 'down'));
  $('#recvLbl').textContent = st.firm ? 'You receive (firm price)' : 'You receive';
  $('#feeLine').textContent = feeBps() == null ? '' : `Fee ${feeBps() / 100}% included.`;
  if (!c || !e || size() == null) {
    $('#lockLine').textContent = '';
    $('#yieldLine').textContent = '';
    return;
  }
  const until = winS() != null ? dateTimeET(e + winS()) : `the exercise window after ${dateTimeET(e)}`;
  const lockTxt = st.kind === 'call' ? `${tokens(size())} ${sym()}` : `${usdc(putLock(c.K), 'up')} USDC`;
  $('#lockLine').textContent = `Locks ${lockTxt} until ${until}.`;
  const lockedValue = st.kind === 'call' ? (tokenPrice() || 0) * size() : putLock(c.K);
  const days = Math.max(1, Math.round((e - now()) / 86400));
  $('#yieldLine').textContent = r && lockedValue ? `${((r / lockedValue) * 100).toFixed(1)}% of locked value for ${days} ${days === 1 ? 'day' : 'days'}. Not guaranteed.` : '';
}

function renderOutcomes() {
  const c = cur();
  const e = st.exp;
  const s = spot();
  if (!c || !e || size() == null || !s) {
    ['#o1h', '#o1', '#o2h', '#o2', '#caveat'].forEach((k) => ($(k).textContent = ''));
    $('#payoff').innerHTML = '';
    $('#legend').innerHTML = '';
    return;
  }
  const sz = size();
  const day = dateET(e);
  const notional = c.K * mult() * sz;
  if (st.kind === 'call') {
    const thr = c.K * 1.005;
    $('#o1h').textContent = `If ${tick()} ends below ${price(thr)} on ${day}`;
    $('#o1').textContent = `You keep ${tokens(sz)} ${sym()}`;
    $('#o2h').textContent = `If ${tick()} ends at or above ${price(thr)}`;
    $('#o2').textContent = `You sell ${tokens(sz)} ${sym()} for ${usdc(notional, 'down')} USDC`;
    $('#caveat').textContent = `Your ${sym()} still falls if ${tick()} falls.`;
  } else {
    const thr = c.K * 0.995;
    $('#o1h').textContent = `If ${tick()} ends at or below ${price(thr)} on ${day}`;
    $('#o1').textContent = `You buy ${tokens(sz)} ${sym()} for ${usdc(notional, 'up')} USDC`;
    $('#o2h').textContent = `If ${tick()} ends above ${price(thr)}`;
    $('#o2').textContent = `You get ${usdc(notional, 'down')} USDC back`;
    $('#caveat').textContent = `If ${tick()} falls far below the strike, you still pay the strike.`;
  }
  const prem = st.firm ? st.firm.receive : receiveFor(c.leg) ?? 0;
  const o = { kind: st.kind, side: 'sell', K: c.K, size: sz, m: mult(), premium: prem, spot: s, covered: st.kind === 'call', compareHold: st.kind === 'call' };
  const w = Math.max(280, Math.min(960, $('#payoff').clientWidth || 420));
  $('#payoff').innerHTML = payoffSvg(o, { width: w, height: 210, title: 'Result at expiry' });
  $('#legend').innerHTML = st.kind === 'call' ? `<span><i></i>This trade</span><span><i class="hold"></i>Just holding ${esc(sym())}</span>` : `<span><i></i>This trade, against holding USDC</span>`;
}

function render() {
  renderHead();
  renderNote();
  renderBalance();
  renderExpiries();
  renderSize();
  renderStrikes();
  renderReceive();
  renderOutcomes();
  flow.refresh();
}

/* ---------------- data ---------------- */

async function loadMarket() {
  const mk = m();
  if (!mk) return;
  st.expiries = null;
  st.chain = null;
  st.chainErr = false;
  render();
  const [ex, lim, accs] = await Promise.allSettled([api.expiryInfo(mk.symbol), api.limits(mk.symbol, W.address()), loadMarkets([mk.mint])]);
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
    const c = await api.chain({ market: mk.symbol, expiry: st.exp, size: sz != null && sz > 0 && !sizeError()?.startsWith('Size goes') ? sz.toFixed(2) : undefined });
    if (seq !== chainSeq) return;
    st.chain = c;
    st.chainErr = null;
  } catch (e) {
    if (seq !== chainSeq) return;
    st.chain = null;
    st.chainErr = e.unreachable ? 'Desk quotes are unavailable right now.' : e.message;
  }
  render();
}

async function loadBal() {
  const a = W.address();
  if (!a) {
    st.bal = null;
    render();
    return;
  }
  try {
    st.bal = await loadBalances(a);
  } catch {
    st.bal = null;
  }
  render();
}

/* ---------------- firm quote ---------------- */

/** What the seller keeps from a signed quote: premium minus the program's fee (on-chain fee bps), else the desk's figure. */
const firmReceive = (q, resp) => (feeBps() != null ? fromRaw(q.premium - quoteFee(q.premium, feeBps()), 6) : Number(resp?.receive));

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
    return { market: sym(), action: st.kind === 'call' ? 'sell_call' : 'sell_put', strike: st.K, expiry: st.exp, size: size().toFixed(2) };
  },
  expect: () => ({ action: st.kind === 'call' ? ACTION.UserSellsCall : ACTION.UserSellsPut, mint: m().mint, sizeRaw: sizeRaw() }),
  label: (q, resp) => `Sell for ${usdc(firmReceive(q, resp), 'down')} USDC`,
  what: () => `Sell ${tokens(size())} ${sym()} ${fmtStrike(st.K)} ${st.kind === 'call' ? 'Call' : 'Put'}`,
  async onQuote(q, resp) {
    const receive = firmReceive(q, resp);
    const pos = (await pdas.position(q.quoteId)).address;
    const vault = st.kind === 'call' ? await tokenAta(pos, q.mint) : await usdcAta(pos);
    st.firm = { receive, vault, expiry: q.expiryTs };
    const fe = $('#firm');
    fe.innerHTML = `<div><span class="k">Vault</span><a class="addr" href="${accountUrl(vault)}" target="_blank" rel="noopener">${esc(short(vault))}</a></div>
      <div><span class="k">Program</span><a class="addr" href="${accountUrl(PROGRAMS.vita)}" target="_blank" rel="noopener">${esc(short(PROGRAMS.vita))}</a></div>`;
    fe.hidden = false;
    renderReceive();
    renderOutcomes();
  },
  onClear() {
    st.firm = null;
    $('#firm').hidden = true;
    renderReceive();
  },
  async onDone(sig, q, resp) {
    const receive = firmReceive(q, resp);
    const pos = (await pdas.position(q.quoteId)).address;
    const vault = st.kind === 'call' ? await tokenAta(pos, q.mint) : await usdcAta(pos);
    const held = st.kind === 'call' ? `${tokens(fromRaw(q.sizeRaw, 8))} ${sym()}` : `${usdc(fromRaw((q.strikePerToken * q.sizeRaw) / 100_000_000n, 6))} USDC`;
    const d = $('#done');
    d.innerHTML = `<h2>Sold. ${usdc(receive, 'down')} USDC is in your wallet.</h2>
      <p>Vault <a class="addr" href="${accountUrl(vault)}" target="_blank" rel="noopener">${esc(short(vault, 3))}</a> holds ${esc(held)} until ${esc(winS() != null ? dateTimeET(q.expiryTs + winS()) : `the exercise window after ${dateTimeET(q.expiryTs)}`)}.</p>
      <div class="row"><a class="btn btn-secondary" href="/portfolio">View in Portfolio</a>${calendarLink({ expiryTs: q.expiryTs, windowS: winS() ?? 1800, what: `${sym()} ${fmtStrike(st.K)} ${st.kind === 'call' ? 'Call' : 'Put'}` })}</div>`;
    d.hidden = false;
    d.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    setTimeout(loadBal, 1500);
  },
});

/* ---------------- events ---------------- */

$$('[data-kind]').forEach((b) =>
  b.addEventListener('click', () => {
    if (st.kind === b.dataset.kind) return;
    st.kind = b.dataset.kind;
    st.K = null;
    flow.reset();
    $('#done').hidden = true;
    const u = new URL(location.href);
    u.searchParams.set('kind', st.kind);
    history.replaceState(null, '', u);
    loadChain();
  }),
);

$('#expiries').addEventListener('click', (e) => {
  const b = e.target.closest('[data-exp]');
  if (!b) return;
  st.exp = Number(b.dataset.exp);
  flow.reset();
  loadChain();
});

$('#strikes').addEventListener('click', (e) => {
  const b = e.target.closest('[data-k]');
  if (!b || b.disabled) return;
  st.K = Number(b.dataset.k);
  flow.reset();
  render();
});

let sizeT = 0;
$('#size').addEventListener('input', (e) => {
  st.sizeText = e.target.value;
  flow.reset();
  render();
  clearTimeout(sizeT);
  sizeT = setTimeout(loadChain, 600);
});

$('#max').addEventListener('click', () => {
  const lim = sizeLimits();
  let max = lim ? lim.max : null;
  if (st.bal && st.kind === 'call') {
    const have = Number(st.bal.tokens.get(m()?.mint)?.raw ?? 0n) / 1e8;
    max = max == null ? have : Math.min(max, have);
  }
  if (st.bal && st.kind === 'put' && cur()) {
    const have = fromRaw(st.bal.usdc, 6) / (cur().K * mult());
    max = max == null ? have : Math.min(max, have);
  }
  if (max == null) return;
  st.sizeText = (Math.floor(max * 100 + 1e-9) / 100).toFixed(2);
  $('#size').value = st.sizeText;
  flow.reset();
  render();
  loadChain();
});

let firstMarket = true;
shell.onMarket((mk) => {
  const same = st.market?.symbol === mk.symbol;
  st.market = mk;
  if (same) return;
  if (!firstMarket) st.K = null; // a strike from the URL only applies to the first market
  firstMarket = false;
  flow.reset();
  loadMarket();
});
shell.onData(() => {
  if (shell.market && st.market) st.market = shell.market;
  if (!st.market && shell.deskReachable === false) {
    st.chainErr = 'Desk quotes are unavailable right now.';
  }
  render();
});
W.onWallet(() => {
  st.faucetSaid = null;
  loadBal();
});
loadBal();
render();

// refresh the indicative chain unless a firm quote is on screen
setInterval(() => {
  if (!flow.live && document.visibilityState === 'visible') loadChain();
}, 15000);
setInterval(() => {
  if (document.visibilityState === 'visible') renderExpiries();
}, 30000);
addEventListener('resize', () => renderOutcomes());
