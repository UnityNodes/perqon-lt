// Desk: transparency (docs/01_ВКЛАДКИ.md §6). Program accounts, keys, limits and epochs come
// from Solana; desk state, receipts and money flows come from the desk server.
import '../tokens.css';
import '../components.css';
import '../app.css';
import { mountShell, shell } from '../lib/shell.js';
import { api } from '../lib/api.js';
import { loadCore, loadAllMarkets, loadEpochs } from '../lib/chain.js';
import { rpc, getAccounts, b64ToBytes } from '../lib/rpc.js';
import { PROGRAMS, usdcAta } from '../lib/tx.js';
import { $ } from '../lib/ui.js';
import { usdc, usdc4, signedUsdc, tokens, pct, short, dateET, timeET, dateTimeET, ago, now, esc, fromRaw } from '../lib/format.js';
import { accountUrl, txUrl, API_URL, NETWORK } from '../lib/env.js';
import { getAddressDecoder } from '@solana/kit';
import * as W from '../lib/wallet.js';
import { renderAdmin } from './desk-admin.js';
import { summary } from '../lib/cg-guard.js';

mountShell();
// the static copy in desk.html says "mainnet"; a devnet build names its own network
if (NETWORK === 'devnet') {
  const lead = document.querySelector('#progTitle + .lead');
  if (lead) lead.textContent = 'Its accounts on devnet (test tokens).';
  const rc = document.getElementById('rcTitle');
  if (rc) rc.textContent = 'Receipts on devnet';
}

const addrDec = getAddressDecoder();
const st = { core: null, coreErr: false, markets: null, inventory: new Map(), epochs: null, upgrade: null, desk: null, deskErr: false, epochApi: null, receipts: null, receiptsErr: false, poolVault: null, cg: null };

const u6 = (x) => fromRaw(x ?? 0n, 6);
const link = (a, text) => (a ? `<a class="addr" href="${accountUrl(a)}" target="_blank" rel="noopener" title="${esc(a)}">${esc(text || short(a, 6))}</a>` : '<span class="meta">—</span>');
const txLink = (sig, text = 'View on Solscan') => (sig ? `<a class="link" href="${txUrl(sig)}" target="_blank" rel="noopener">${esc(text)}</a>` : '<span class="meta">—</span>');
const row = (k, v) => `<div><dt>${k}</dt><dd>${v}</dd></div>`;
const symFor = (mint) => shell.marketByMint(mint)?.symbol || short(mint);
const bpsPct = (bps) => `${(bps / 100).toFixed(bps % 100 ? 2 : 0)}%`;
const duration = (s) => (s % 86400 === 0 ? `${s / 86400} ${s === 86400 ? 'day' : 'days'}` : s % 3600 === 0 ? `${s / 3600} ${s === 3600 ? 'hour' : 'hours'}` : `${Math.round(s / 60)} ${Math.round(s / 60) === 1 ? 'minute' : 'minutes'}`);
const empty = (text) => `<div class="empty"><p>${text}</p></div>`;

/* ---------------- program ---------------- */

/** Upgrade authority and last deploy slot from the program's ProgramData account. */
async function loadUpgrade() {
  const prog = await rpc('getAccountInfo', [PROGRAMS.vita, { encoding: 'base64' }]);
  const pd = prog?.value?.data?.[0] ? b64ToBytes(prog.value.data[0]) : null;
  if (!pd || pd.length < 36 || pd[0] !== 2) return null; // not an upgradeable program account
  const programData = addrDec.decode(pd.subarray(4, 36));
  const r = await rpc('getAccountInfo', [programData, { encoding: 'base64', dataSlice: { offset: 0, length: 45 } }]);
  const b = r?.value?.data?.[0] ? b64ToBytes(r.value.data[0]) : null;
  if (!b || b.length < 13) return { programData };
  const slot = new DataView(b.buffer, b.byteOffset).getBigUint64(4, true);
  const authority = b[12] === 1 && b.length >= 45 ? addrDec.decode(b.subarray(13, 45)) : null;
  return { programData, slot, authority };
}

function renderProgram() {
  const c = st.core;
  const el = $('#program');
  const note = $('#pageNote');
  if (st.coreErr && !c) {
    note.innerHTML = `<div class="banner"><span>Can't reach Solana right now.</span></div>`;
  } else if (c && !c.deployed) {
    note.innerHTML = `<div class="banner"><span>Not live on ${NETWORK} yet.</span></div>`;
  } else note.innerHTML = '';
  const rows = [row('Program ID', link(PROGRAMS.vita, PROGRAMS.vita))];
  if (!c) {
    el.innerHTML = rows.join('') + row('Accounts', st.coreErr ? 'Not loaded' : '<span class="skel" style="width:200px;height:14px"></span>');
    return;
  }
  const made = (exists) => (exists ? '' : ' <span class="meta">not created yet</span>');
  rows.push(row('Config', link(c.configAddress) + made(!!c.config)));
  rows.push(row('Pool', link(c.poolAddress) + made(!!c.pool)));
  rows.push(row('Pool USDC vault', link(st.poolVault) + made(!!c.pool)));
  for (const m of st.markets || []) rows.push(row(`Pool ${esc(symFor(m.mint))} vault`, link(m.poolVault)));
  const u = st.upgrade;
  if (u) {
    rows.push(row('Upgrade authority', u.authority ? link(u.authority) : u.slot != null ? 'None, the program can no longer be changed' : '<span class="meta">—</span>'));
    if (u.slot != null) rows.push(row('Last deployed', `slot ${Number(u.slot).toLocaleString('en-US')}`));
  }
  rows.push(row('Verifiable build', '<span class="meta">Not published yet</span>'));
  if (c.config) rows.push(row('New trades', c.config.deskPaused ? 'Paused by the admin' : 'Open'));
  el.innerHTML = rows.join('');
}

/* ---------------- keys ---------------- */

// `server` is the key the desk server runs with (GET /api/desk keys); it must match the chain
const KEYS = [
  {
    name: 'Quoter',
    field: 'quoter',
    role: 'The desk bot. Signs each 45 second quote.',
    can: 'sign quotes that the program accepts for opening and closing options.',
    cant: 'move any funds, or get a trade past the pool limits. The program checks every quote against them.',
  },
  {
    name: 'Operator',
    field: 'operator',
    role: 'Runs the weekly roll and the pool inventory.',
    can: 'roll the epoch with token prices, swap pool inventory up to the rebalance cap, and exercise options the pool holds.',
    cant: 'take pool USDC for itself, change limits or pause the desk.',
  },
  {
    name: 'Admin',
    field: 'admin',
    role: 'The team key for settings.',
    can: 'pause new trades, change limits and keys, list markets, and add or withdraw the team first-loss money.',
    cant: "move pool or vault USDC to itself, except the first-loss tranche's own claimable USDC, or stop exercise, close and collect.",
  },
];

function keyMatch(field) {
  const k = st.desk?.keys?.[field];
  if (!k || field === 'admin') return '';
  if (!k.server) return '<p class="meta">The desk server reports no key for this role.</p>';
  if (k.matches === true) return '<p class="meta">The desk server runs with this key.</p>';
  if (k.matches === false) return `<p class="cant">The desk server runs with ${link(k.server)}, which is not the key on chain.</p>`;
  return '';
}

function renderKeys() {
  const c = st.core?.config;
  const cards = KEYS.map(
    (k) => `<div class="panel"><h3>${k.name}</h3><div>${c ? link(c[k.field]) : '<span class="meta">Not on chain yet</span>'}</div>${c ? keyMatch(k.field) : ''}
      <p class="can">${esc(k.role)}</p><p class="can"><b>Can</b> ${esc(k.can)}</p><p class="cant"><b>Cannot</b> ${esc(k.cant)}</p></div>`,
  );
  const u = st.upgrade;
  if (u?.authority) {
    cards.push(`<div class="panel"><h3>Upgrade key</h3><div>${link(u.authority)}</div>
      <p class="can">Held by the team while the hackathon runs.</p><p class="can"><b>Can</b> replace the program code. This is the biggest trust in the list, which is why the limits are small.</p>
      <p class="cant"><b>Cannot</b> act without a public deploy transaction that anyone can see on Solscan.</p></div>`);
  }
  $('#keys').innerHTML = cards.join('');
}

/* ---------------- desk state ---------------- */

function renderDesk() {
  const el = $('#deskStatePanel');
  const d = st.desk;
  if (!d) {
    el.innerHTML = st.deskErr ? row('Desk bot', "Can't reach the desk right now.") : row('Desk bot', '<span class="skel" style="width:160px;height:14px"></span>');
    $('#ivTable').innerHTML = '';
    return;
  }
  const s = d.status || {};
  const last = Number(s.lastQuoteAt);
  const up = s.uptime24hPct != null ? Number(s.uptime24hPct) : null;
  const STATE = { quoting: 'Quoting', paused: 'Paused by the admin', 'not quoting': "Not quoting: the server's quoter key is not the one on chain", unavailable: "Unavailable: the server can't read the program" };
  el.innerHTML = [
    row('Desk bot', esc(STATE[s.desk] || s.desk || 'Unknown') + (s.reason ? ` <span class="meta">${esc(s.reason)}</span>` : '')),
    row('Last quote', last > 0 ? `${esc(ago(now() - last))} <span class="meta">${esc(dateTimeET(last))}</span>` : 'None yet'),
    row('Quotes in the last 24 hours', s.quotes24h != null ? String(s.quotes24h) : '<span class="meta">Not reported</span>'),
    row('Bot uptime, last 24 hours', up == null ? '<span class="meta">Not reported</span>' : `${up.toFixed(1)}%`),
    row('Pricing model', s.model ? esc(s.model) : '<span class="meta">Not reported</span>'),
    st.cg ? row('CoinGecko price check', `<a class="link" href="/check">${esc(summary(st.cg))}</a>`) : '',
  ].join('');
  const iv = s.iv && typeof s.iv === 'object' ? Object.entries(s.iv) : [];
  const vp = (x) => (x == null || !isFinite(Number(x)) ? '<span class="meta">none</span>' : `${(Number(x) * 100).toFixed(1)}%`);
  $('#ivTable').innerHTML = iv.length
    ? `<table class="t" style="margin-top:16px"><thead><tr><th scope="col">Market</th><th scope="col" class="r">Pool sells at</th><th scope="col" class="r">Pool buys at</th><th scope="col" class="r">Floor</th><th scope="col">Computed</th><th scope="col">Source</th></tr></thead><tbody>${iv
        .map(([sym, v]) => `<tr><td class="id">${esc(sym)}</td><td class="r num">${vp(v.iv)}</td><td class="r num">${vp(v.ivBid)}</td><td class="r num">${vp(v.floor)}</td>
          <td>${v.computedAt ? `${esc(ago(now() - Number(v.computedAt)))}` : '<span class="meta">not yet</span>'}</td>
          <td class="meta">${esc(v.missing || v.lastError || v.source || '')}</td></tr>`)
        .join('')}</tbody></table>`
    : '';
}

/* ---------------- limits ---------------- */

function renderLimits() {
  const c = st.core?.config, p = st.core?.pool;
  const el = $('#limits');
  if (!c) {
    el.innerHTML = row('Limits', st.core ? 'Set when the program is deployed' : st.coreErr ? 'Not loaded' : '<span class="skel" style="width:160px;height:14px"></span>');
    $('#marketLimits').innerHTML = '';
    return;
  }
  const nav = p ? p.navStart : 0n;
  const of = (bps) => (p ? ` <span class="meta">${usdc(u6((nav * BigInt(bps)) / 10000n))} USDC now</span>` : '');
  const capNow = p ? (() => {
    const byNav = (nav * BigInt(c.strikeCapBps)) / 10000n;
    return ` <span class="meta">${usdc(u6(byNav > c.strikeCapMin ? byNav : c.strikeCapMin))} USDC now</span>`;
  })() : '';
  el.innerHTML = [
    row('Fee on an option you sell', `${bpsPct(c.feeBps)} of the premium`),
    row('Notional per position', `the larger of ${usdc(u6(c.strikeCapMin))} USDC and ${bpsPct(c.strikeCapBps)} of pool NAV${capNow}`),
    row('Collateral the pool can lock', `${bpsPct(c.lockedBps)} of NAV at the epoch start${of(c.lockedBps)}`),
    row('Premium the pool can pay per epoch', `${bpsPct(c.premiumBudgetBps)} of NAV at the epoch start${of(c.premiumBudgetBps)}`),
    row('Pool deposits, all wallets', `${usdc(u6(c.seniorCapTotal))} USDC, and at most ${c.seniorRatio} times the team first-loss`),
    row('Pool deposits, one wallet', `${usdc(u6(c.seniorCapWallet))} USDC`),
    row('Rebalance cap', `${usdc(u6(c.rebalanceCap))} USDC`),
    row('Shortest time to expiry', duration(c.minTenorS)),
    row('Close cutoff', `${duration(c.closeCutoffS)} before expiry`),
    row('Exercise window', `${duration(c.exerciseWindowS)} after expiry`),
    row('Extra window after an issuer pause', duration(c.pauseGraceS)),
  ].join('');
  const ms = st.markets;
  if (!ms) {
    $('#marketLimits').innerHTML = '';
    return;
  }
  if (!ms.length) {
    $('#marketLimits').innerHTML = empty('No markets are listed in the program yet.');
    return;
  }
  $('#marketLimits').innerHTML = `<table class="t" style="margin-top:16px"><thead><tr><th scope="col">Market</th><th scope="col">Trading</th><th scope="col" class="r">Size per trade</th><th scope="col" class="r">Calls the pool wrote</th><th scope="col" class="r">Pool inventory</th><th scope="col" class="r">Open interest</th><th scope="col" class="r">Last roll price</th></tr></thead><tbody>${ms
    .map((m) => {
      const inv = st.inventory.get(m.poolVault);
      return `<tr><td class="id">${link(m.mint, symFor(m.mint))}</td><td>${m.enabled ? 'Enabled' : 'Disabled'}</td>
        <td class="r num">${tokens(fromRaw(m.minSizeRaw, 8))} to ${tokens(fromRaw(m.maxSizeRaw, 8))}</td>
        <td class="r num">${tokens(fromRaw(m.writtenCallsRaw, 8))}</td>
        <td class="r num">${inv == null ? '<span class="meta">—</span>' : tokens(fromRaw(inv, 8))}</td>
        <td class="r num">${tokens(fromRaw(m.oiRaw, 8))}</td>
        <td class="r num">${m.lastRollPrice > 0n ? `${usdc(u6(m.lastRollPrice))} USDC` : '<span class="meta">—</span>'}</td></tr>`;
    })
    .join('')}</tbody></table>`;
}

/* ---------------- epochs ---------------- */

const hex = (b) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');

function renderEpochs() {
  const el = $('#epochs');
  const p = st.core?.pool;
  if (!st.core) {
    el.innerHTML = st.coreErr ? empty("Can't reach Solana right now.") : '<span class="skel" style="display:block;height:80px"></span>';
    return;
  }
  if (!p) {
    el.innerHTML = empty('The pool opens when the program is deployed.');
    return;
  }
  const list = (st.epochs || []).slice().reverse();
  if (st.epochs && !list.length) {
    el.innerHTML = empty(`No epoch has rolled yet. Epoch ${p.epoch} rolls after the bell on ${esc(dateET(p.epochEndTs))}.`);
    return;
  }
  if (!st.epochs) {
    el.innerHTML = '<span class="skel" style="display:block;height:80px"></span>';
    return;
  }
  const extra = new Map((st.epochApi || []).map((e) => [Number(e.epoch), e]));
  el.innerHTML = `<table class="t"><thead><tr><th scope="col">Epoch</th><th scope="col">Ran</th><th scope="col" class="r">NAV start</th><th scope="col" class="r">NAV end</th><th scope="col" class="r">Result</th><th scope="col" class="r">Share price</th><th scope="col">Roll prices</th><th scope="col">Roll</th></tr></thead><tbody>${list
    .map((e) => {
      const r = e.navStart > 0n ? Number(e.navEnd) / Number(e.navStart) - 1 : null;
      const x = extra.get(e.epoch) || {};
      const h = hex(e.pricesHash);
      // the snapshot is the exact Jupiter response the roll used; sha256 of its bytes = prices_hash on chain
      const hashCell = /^0+$/.test(h) ? '<span class="meta">—</span>' : x.snapshot ? `<a class="link mono" href="${esc(API_URL + x.snapshot)}" target="_blank" rel="noopener" title="SHA-256 ${h}">${h.slice(0, 8)}…${h.slice(-4)}</a>` : `<span class="mono" title="SHA-256 ${h}. The desk has no snapshot file for it.">${h.slice(0, 8)}…${h.slice(-4)}</span>`;
      return `<tr><td class="id num">${e.epoch}</td><td>${esc(dateET(e.startTs))} to ${esc(dateET(e.endTs))}</td>
        <td class="r num">${usdc(u6(e.navStart))}</td><td class="r num">${usdc(u6(e.navEnd))}</td>
        <td class="r num">${r == null ? '<span class="meta">—</span>' : `${pct(r * 100, 2)} <span class="meta">${signedUsdc(Number(e.result) / 1e6)}</span>`}</td>
        <td class="r num">${e.sharePriceE12 > 0n ? usdc4(Number(e.sharePriceE12) / 1e12) : '<span class="meta">—</span>'}</td>
        <td>${hashCell}</td><td>${x.rollTx ? txLink(x.rollTx) : link(e.address, 'Epoch record')}</td></tr>`;
    })
    .join('')}</tbody></table>`;
}

/* ---------------- receipts and flows ---------------- */

function renderReceipts() {
  const el = $('#receipts');
  if (st.receiptsErr) {
    el.innerHTML = empty("Can't reach the desk right now.");
    return;
  }
  if (!st.receipts) {
    el.innerHTML = '<span class="skel" style="display:block;height:80px"></span>';
    return;
  }
  if (!st.receipts.length) {
    el.innerHTML = empty(`No full option cycle has finished on ${NETWORK} yet.`);
    return;
  }
  // GET /api/receipts: finished positions with the signature of each step the indexer saw
  const ACT = { UserSellsCall: 'user sold a call', UserSellsPut: 'user sold a put', UserBuysCall: 'user bought a call', UserBuysPut: 'user bought a put' };
  const OUT = { Settled: 'Exercised and settled', Expired: 'Expired, collateral returned', Closed: 'Closed before expiry' };
  const STEPS = [['fill', 'Fill'], ['close', 'Close'], ['exercise', 'Exercise'], ['settle', 'Settle'], ['collect', 'Collect']];
  el.innerHTML = `<div class="keys">${st.receipts
    .slice(0, 12)
    .map((r) => {
      const steps = STEPS.filter(([k]) => r.tx?.[k]);
      return `<article class="panel"><h3>${esc(r.market)} ${esc(fmtStrikeNum(r.strike))}, ${esc(ACT[r.action] || r.action)}</h3>
        <p class="can">${esc(OUT[r.state] || r.state)}. ${esc(tokens(Number(r.size)))} tokens, premium ${esc(usdc(Number(r.premium)))} USDC${Number(r.fee) > 0 ? `, fee ${esc(usdc(Number(r.fee)))} USDC` : ''}. Expiry ${esc(dateTimeET(Number(r.expiry)))}.</p>
        ${r.shortVault ? '<p class="cant">The vault held less than recorded when it paid out; the program paid what was there.</p>' : ''}
        <ol class="kink-list">${steps.map(([k, label]) => `<li><span class="id">${label}</span><br>${txLink(r.tx[k])}</li>`).join('') || '<li class="meta">The indexer has no signatures for this position.</li>'}</ol>
        <p>${link(r.position, 'Position account')}</p></article>`;
    })
    .join('')}</div>`;
}

function renderFlows() {
  const el = $('#flows');
  if (st.deskErr) {
    el.innerHTML = empty("Can't reach the desk right now.");
    return;
  }
  if (!st.desk) {
    el.innerHTML = '<span class="skel" style="display:block;height:60px"></span>';
    return;
  }
  // FeeSweep events (amount in USDC raw units, kind 0 = Vita fees, 1 = builder fees) and payouts the team sent
  const mf = st.desk.moneyFlows || {};
  const SWEEP = { 0: 'Fees swept into the pool', 1: 'Builder fees swept into the pool' };
  const f = [
    ...(mf.feeSweeps || []).map((x) => ({ ts: Number(x.ts), what: SWEEP[Number(x.kind)] || 'Fee sweep', amount: Number(x.amount) / 1e6, sig: x.signature })),
    ...(mf.payouts || []).map((x) => ({ ts: Number(x.ts), what: `${x.kind === 'referral' ? 'Referral payout' : x.kind === 'prize' ? 'Leaderboard prize' : 'Payout'} to ${short(x.wallet)}${x.note ? `, ${x.note}` : ''}`, amount: Number(x.amount), sig: x.signature })),
  ].sort((a, b) => b.ts - a.ts);
  if (!f.length) {
    el.innerHTML = empty('No money flows yet.');
    return;
  }
  el.innerHTML = `<table class="t"><thead><tr><th scope="col">Time</th><th scope="col">What</th><th scope="col" class="r">Amount</th><th scope="col">Transaction</th></tr></thead><tbody>${f
    .map((x) => `<tr><td class="num">${esc(dateET(x.ts))}, ${esc(timeET(x.ts))}</td><td class="id">${esc(x.what)}</td><td class="r num">${isFinite(x.amount) ? `${usdc(x.amount)} USDC` : '<span class="meta">not reported</span>'}</td><td>${txLink(x.sig)}</td></tr>`)
    .join('')}</tbody></table>`;
}

function renderKeeper() {
  const el = $('#keeper');
  if (!el) return;
  const k = st.desk?.keeper;
  if (!k) {
    el.innerHTML = st.deskErr ? empty("Can't reach the desk right now.") : '<span class="skel" style="display:block;height:60px"></span>';
    return;
  }
  const head = [
    row('Keeper', k.enabled ? 'Running' : 'Off'),
    row('Last run', k.lastTickAt ? esc(ago(now() - Math.floor(Number(k.lastTickAt) / (Number(k.lastTickAt) > 1e12 ? 1000 : 1)))) : '<span class="meta">not yet</span>'),
    k.rollStatus ? row('Roll', esc(k.rollStatus)) : '',
    k.lastError ? row('Last error', `<span class="cant">${esc(k.lastError)}</span>`) : '',
  ].join('');
  const log = Array.isArray(k.log) ? k.log : [];
  el.innerHTML = `<div class="panel"><dl class="kv">${head}</dl></div>${
    log.length
      ? `<div class="table-wrap" style="margin-top:16px"><table class="t"><thead><tr><th scope="col">Time</th><th scope="col">Action</th><th scope="col">Account</th><th scope="col">Result</th></tr></thead><tbody>${log
          .map((x) => `<tr><td class="num">${esc(dateET(Number(x.ts)))}, ${esc(timeET(Number(x.ts)))}</td><td class="id">${esc(x.action)}</td><td>${x.target ? link(x.target) : ''}</td><td>${x.error ? `<span class="cant">${esc(x.error)}</span>` : txLink(x.signature)}</td></tr>`)
          .join('')}</tbody></table></div>`
      : '<p class="meta">No keeper actions logged yet.</p>'
  }`;
}

const adminCtx = () => ({ core: st.core, upgrade: st.upgrade, markets: st.markets, desk: st.desk, shellMarkets: shell.markets, reload: () => setTimeout(() => { loadChain(); loadDesk(); }, 1200) });
const fmtStrikeNum = (x) => (isFinite(Number(x)) ? `$${Number(x).toFixed(2).replace(/\.00$/, '')}` : '');

function render() {
  renderProgram();
  renderKeys();
  renderDesk();
  renderLimits();
  renderEpochs();
  renderReceipts();
  renderFlows();
  renderKeeper();
  renderAdmin(adminCtx());
}

/* ---------------- data ---------------- */

async function loadChain() {
  try {
    st.core = await loadCore({ fresh: true });
    st.coreErr = false;
  } catch {
    st.coreErr = true;
    render();
    return;
  }
  st.poolVault = st.core.pool?.usdcVault || (await usdcAta(st.core.poolAddress));
  render();
  const [mk, up] = await Promise.allSettled([loadAllMarkets(), loadUpgrade()]);
  st.markets = mk.status === 'fulfilled' ? mk.value : st.markets;
  st.upgrade = up.status === 'fulfilled' ? up.value : st.upgrade;
  if (st.markets?.length) {
    const accs = await getAccounts(st.markets.map((m) => m.poolVault)).catch(() => []);
    accs.forEach((a, i) => {
      if (a && a.data.length >= 72) st.inventory.set(st.markets[i].poolVault, new DataView(a.data.buffer, a.data.byteOffset).getBigUint64(64, true));
    });
  }
  const p = st.core.pool;
  st.epochs = p ? await loadEpochs(Math.max(0, p.epoch - 52), p.epoch).catch(() => st.epochs || []) : [];
  render();
}

async function loadDesk() {
  const [d, e, r, cg] = await Promise.allSettled([api.desk(), api.epochs(), api.receipts(), api.coingecko()]);
  st.cg = cg.status === 'fulfilled' ? cg.value : null;
  st.desk = d.status === 'fulfilled' ? d.value : null;
  st.deskErr = d.status === 'rejected';
  st.epochApi = e.status === 'fulfilled' ? e.value : st.epochApi;
  st.receipts = r.status === 'fulfilled' ? r.value : null;
  st.receiptsErr = r.status === 'rejected';
  render();
}

W.onWallet(() => renderAdmin(adminCtx()));
shell.onData(() => renderAdmin(adminCtx()));
render();
loadChain();
loadDesk();
setInterval(() => document.visibilityState === 'visible' && loadChain(), 60000);
setInterval(() => document.visibilityState === 'visible' && loadDesk(), 30000);
// keeps "last quote" ages current between fetches
setInterval(() => st.desk && renderDesk(), 15000);
