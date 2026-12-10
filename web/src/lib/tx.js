// Transactions for the Vita program, built byte for byte from program/INTERFACE.md:
// PDAs and ATAs, the 190-byte quote, the Ed25519 verify instruction that must sit right
// before fill/close, every user-facing instruction, and a send pipeline (priority fee from
// getRecentPrioritizationFees, simulation for the compute limit and early errors, wallet
// signature, send, confirm) with the program's error codes mapped to the UI texts.
import {
  address,
  getAddressEncoder,
  getAddressDecoder,
  getProgramDerivedAddress,
  getBase58Encoder,
  AccountRole,
  pipe,
  createTransactionMessage,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  appendTransactionMessageInstructions,
  compileTransaction,
  getTransactionEncoder,
  getTransactionDecoder,
  getSignatureFromTransaction,
} from '@solana/kit';
import { PROGRAM_ID, USDC_MINT, NETWORK } from './env.js';
import * as rpc from './rpc.js';

/* ------------------------------------------------------------------ constants */

export const PROGRAMS = {
  vita: PROGRAM_ID,
  token2022: 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb',
  token: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
  ata: 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL',
  ed25519: 'Ed25519SigVerify111111111111111111111111111',
  instructionsSysvar: 'Sysvar1nstructions1111111111111111111111111',
  system: '11111111111111111111111111111111',
  computeBudget: 'ComputeBudget111111111111111111111111111111',
  bpfLoader: 'BPFLoaderUpgradeab1e11111111111111111111111',
};
// mainnet USDC unless the build sets VITE_USDC_MINT (devnet: the desk faucet's test mint)
export { USDC_MINT };

export const IX = {
  InitConfig: 0,
  SetConfig: 1,
  SetMarket: 2,
  SetDeskPaused: 3,
  Fill: 4,
  Close: 5,
  Exercise: 6,
  NotePaused: 7,
  NoteResumed: 8,
  Settle: 9,
  Collect: 10,
  PoolDeposit: 11,
  PoolRequestWithdraw: 12,
  PoolClaim: 13,
  JuniorDeposit: 14,
  JuniorWithdrawRequest: 15,
  JuniorClaim: 16,
  PerpSeed: 20,
  PerpOpen: 21,
  PerpFunding: 22,
  PerpSettle: 23,
  PerpLiquidate: 24,
};
export const ACTION = { UserSellsCall: 0, UserSellsPut: 1, UserBuysCall: 2, UserBuysPut: 3, Close: 4 };
export const QUOTE_SIZE = 190;
export const QUOTE_VERSION = 1;
// Perpetual (everlasting) options: a 194-byte quote and its own book (INTERFACE.md "Perpetual options").
export const PERP_QUOTE_SIZE = 194;
export const PERP_KIND = { open: 0, funding: 1, settle: 2 };

const R = AccountRole;
const addrEnc = getAddressEncoder();
const addrDec = getAddressDecoder();
const b58 = getBase58Encoder();
const pk = (a) => addrEnc.encode(address(String(a)));
const meta = (addr, role) => ({ address: address(String(addr)), role });

/* ------------------------------------------------------------------ PDAs and ATAs */

const pdaCache = new Map();
async function pda(seeds, programId = PROGRAMS.vita) {
  const key = programId + '|' + seeds.map((s) => (typeof s === 'string' ? s : Array.from(s).join(','))).join('/');
  if (!pdaCache.has(key)) pdaCache.set(key, getProgramDerivedAddress({ programAddress: address(programId), seeds }));
  const [addr, bump] = await pdaCache.get(key);
  return { address: addr, bump };
}

export const u32le = (n) => {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, Number(n), true);
  return b;
};

export const pdas = {
  config: () => pda(['config']),
  pool: () => pda(['pool']),
  market: (mint) => pda(['market', pk(mint)]),
  position: (quoteId) => pda(['pos', Uint8Array.from(quoteId)]),
  member: (owner) => pda(['member', pk(owner)]),
  epoch: (n) => pda(['epoch', u32le(n)]),
  perpBook: () => pda(['perpbook']),
  perpPosition: (quoteId) => pda(['perp', Uint8Array.from(quoteId)]),
  /** ProgramData of the upgradeable program: seeds [program_id] under the BPF upgradeable loader. */
  programData: () => pda([pk(PROGRAMS.vita)], PROGRAMS.bpfLoader),
};

/** Associated token account. xStocks live under Token-2022, USDC under SPL Token. */
export async function ata(owner, mint, tokenProgram) {
  const r = await pda([pk(owner), pk(tokenProgram), pk(mint)], PROGRAMS.ata);
  return r.address;
}
export const tokenAta = (owner, mint) => ata(owner, mint, PROGRAMS.token2022);
export const usdcAta = (owner) => ata(owner, USDC_MINT, PROGRAMS.token);

/* ------------------------------------------------------------------ quote (190 bytes) */

const toBig = (v) => (typeof v === 'bigint' ? v : BigInt(Math.trunc(Number(v))));

export function encodeQuote(q) {
  const b = new Uint8Array(QUOTE_SIZE);
  const v = new DataView(b.buffer);
  v.setUint8(0, q.version ?? QUOTE_VERSION);
  b.set(pk(q.program ?? PROGRAMS.vita), 1);
  b.set(pk(q.mint), 33);
  v.setUint8(65, q.action);
  v.setBigUint64(66, toBig(q.strikePerToken), true);
  v.setBigUint64(74, toBig(q.sizeRaw), true);
  v.setBigInt64(82, toBig(q.expiryTs), true);
  v.setBigUint64(90, toBig(q.premium), true);
  b.set(pk(q.wallet), 98);
  v.setUint32(130, Number(q.epoch), true);
  v.setBigInt64(134, toBig(q.validUntil), true);
  if (!q.quoteId || q.quoteId.length !== 16) throw new Error('quoteId must be 16 bytes');
  b.set(q.quoteId, 142);
  if (q.position) b.set(pk(q.position), 158); // Close only, zeros otherwise
  return b;
}

export function decodeQuote(bytes) {
  if (!bytes || bytes.length !== QUOTE_SIZE) throw new Error(`Quote must be ${QUOTE_SIZE} bytes, got ${bytes ? bytes.length : 0}`);
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const posBytes = bytes.subarray(158, 190);
  const hasPos = posBytes.some((x) => x !== 0);
  return {
    version: v.getUint8(0),
    program: addrDec.decode(bytes.subarray(1, 33)),
    mint: addrDec.decode(bytes.subarray(33, 65)),
    action: v.getUint8(65),
    strikePerToken: v.getBigUint64(66, true),
    sizeRaw: v.getBigUint64(74, true),
    expiryTs: Number(v.getBigInt64(82, true)),
    premium: v.getBigUint64(90, true),
    wallet: addrDec.decode(bytes.subarray(98, 130)),
    epoch: v.getUint32(130, true),
    validUntil: Number(v.getBigInt64(134, true)),
    quoteId: bytes.slice(142, 158),
    position: hasPos ? addrDec.decode(posBytes) : null,
  };
}

/** Fee the program charges on a quote: only when the user sells (or closes a position the user holds). */
export const quoteFee = (premium, feeBps) => (toBig(premium) * BigInt(feeBps)) / 10000n;

/**
 * Checks a desk quote before the wallet is asked to sign it, so the user signs exactly what
 * the screen shows. Throws an Error with a UI sentence when something does not match.
 */
export function checkQuote(q, { wallet, action, mint, sizeRaw, position } = {}) {
  if (q.version !== QUOTE_VERSION) throw new Error('The desk sent a quote this site does not understand. Refresh and try again.');
  if (q.program !== PROGRAMS.vita) throw new Error("This price wasn't made for the Perqon program.");
  if (wallet && q.wallet !== wallet) throw new Error('This price was made for another wallet.');
  if (action != null && q.action !== action) throw new Error("This price doesn't match the order. Get a new one.");
  if (mint && q.mint !== mint) throw new Error("This price is for a different token. Get a new one.");
  if (sizeRaw != null && q.sizeRaw !== toBig(sizeRaw)) throw new Error("This price is for a different size. Get a new one.");
  if (position && q.position !== position) throw new Error("This price doesn't match the position.");
  return q;
}

/* ------------------------------------------------------------------ byte helpers */

const HEX = /^(0x)?[0-9a-fA-F]+$/;
export function hexToBytes(h) {
  const s = h.replace(/^0x/, '');
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.slice(i * 2, i * 2 + 2), 16);
  return out;
}
/** Bytes from the desk: base64 (the documented format), hex, or base58. */
export function bytesFrom(value, expectLen) {
  if (value instanceof Uint8Array) return value;
  if (Array.isArray(value)) return Uint8Array.from(value);
  const s = String(value || '');
  if (expectLen && HEX.test(s) && s.replace(/^0x/, '').length === expectLen * 2) return hexToBytes(s);
  try {
    const b = rpc.b64ToBytes(s);
    if (!expectLen || b.length === expectLen) return b;
  } catch {}
  try {
    const b = b58.encode(s);
    if (!expectLen || b.length === expectLen) return new Uint8Array(b);
  } catch {}
  throw new Error('The desk sent data in an unexpected format.');
}

/* ------------------------------------------------------------------ Ed25519 verify instruction */

export const ED25519_PUBKEY_OFFSET = 16;
export const ED25519_SIG_OFFSET = 48;
export const ED25519_MSG_OFFSET = 112;

/** Data of the Ed25519SigVerify instruction: 16-byte header, pubkey, signature, quote. */
export function ed25519Data(pubkey32, signature64, message) {
  if (pubkey32.length !== 32) throw new Error('pubkey must be 32 bytes');
  if (signature64.length !== 64) throw new Error('signature must be 64 bytes');
  const d = new Uint8Array(ED25519_MSG_OFFSET + message.length);
  const v = new DataView(d.buffer);
  v.setUint8(0, 1); // num_signatures
  v.setUint8(1, 0); // padding
  v.setUint16(2, ED25519_SIG_OFFSET, true);
  v.setUint16(4, 0xffff, true); // signature_instruction_index: this instruction
  v.setUint16(6, ED25519_PUBKEY_OFFSET, true);
  v.setUint16(8, 0xffff, true);
  v.setUint16(10, ED25519_MSG_OFFSET, true);
  v.setUint16(12, message.length, true);
  v.setUint16(14, 0xffff, true);
  d.set(pubkey32, ED25519_PUBKEY_OFFSET);
  d.set(signature64, ED25519_SIG_OFFSET);
  d.set(message, ED25519_MSG_OFFSET);
  return d;
}

export function ed25519Ix(quoterAddress, signature64, quoteBytes) {
  return { programAddress: address(PROGRAMS.ed25519), accounts: [], data: ed25519Data(pk(quoterAddress), signature64, quoteBytes) };
}

/* ------------------------------------------------------------------ instruction data */

export const dataNoArgs = (tag) => Uint8Array.of(tag);
export function dataU64(tag, n) {
  const d = new Uint8Array(9);
  d[0] = tag;
  new DataView(d.buffer).setBigUint64(1, toBig(n), true);
  return d;
}

const vitaIx = (accounts, data) => ({ programAddress: address(PROGRAMS.vita), accounts, data });

/* ------------------------------------------------------------------ account lists */

/** Accounts shared by Fill (4) and Close (5), in INTERFACE.md order. */
export async function fillCloseAccounts({ user, mint, position }) {
  const [config, market, pool] = await Promise.all([pdas.config(), pdas.market(mint), pdas.pool()]);
  const [pTok, pUsdc, poolUsdc, poolTok, uTok, uUsdc] = await Promise.all([
    tokenAta(position, mint),
    usdcAta(position),
    usdcAta(pool.address),
    tokenAta(pool.address, mint),
    tokenAta(user, mint),
    usdcAta(user),
  ]);
  return [
    meta(user, R.WRITABLE_SIGNER),
    meta(config.address, R.READONLY),
    meta(market.address, R.WRITABLE),
    meta(mint, R.READONLY),
    meta(USDC_MINT, R.READONLY),
    meta(position, R.WRITABLE),
    meta(pTok, R.WRITABLE),
    meta(pUsdc, R.WRITABLE),
    meta(pool.address, R.WRITABLE),
    meta(poolUsdc, R.WRITABLE),
    meta(poolTok, R.WRITABLE),
    meta(uTok, R.WRITABLE),
    meta(uUsdc, R.WRITABLE),
    meta(PROGRAMS.token2022, R.READONLY),
    meta(PROGRAMS.token, R.READONLY),
    meta(PROGRAMS.ata, R.READONLY),
    meta(PROGRAMS.system, R.READONLY),
    meta(PROGRAMS.instructionsSysvar, R.READONLY),
  ];
}

/** Fill (4). The position PDA comes from the quote id. */
export async function fillIx({ user, quote }) {
  const position = (await pdas.position(quote.quoteId)).address;
  return vitaIx(await fillCloseAccounts({ user, mint: quote.mint, position }), dataNoArgs(IX.Fill));
}

/** Close (5). The position is the one named inside the Close quote. */
export async function closeIx({ user, quote }) {
  if (!quote.position) throw new Error('A close quote must name its position.');
  return vitaIx(await fillCloseAccounts({ user, mint: quote.mint, position: quote.position }), dataNoArgs(IX.Close));
}

/** Vaults of a position: the stored ones when we have the account, derived otherwise. */
async function positionVaults(p) {
  return {
    tokenVault: p.tokenVault || (await tokenAta(p.address, p.mint)),
    usdcVault: p.usdcVault || (await usdcAta(p.address)),
  };
}

/** Exercise (6). `position` is a decoded Position plus its `address`. */
export async function exerciseIx({ signer, position: p }) {
  const [config, market, pool, v] = await Promise.all([pdas.config(), pdas.market(p.mint), pdas.pool(), positionVaults(p)]);
  const [poolUsdc, poolTok, uTok, uUsdc] = await Promise.all([usdcAta(pool.address), tokenAta(pool.address, p.mint), tokenAta(p.user, p.mint), usdcAta(p.user)]);
  return vitaIx(
    [
      meta(signer, R.WRITABLE_SIGNER),
      meta(config.address, R.READONLY),
      meta(market.address, R.WRITABLE),
      meta(p.mint, R.READONLY),
      meta(USDC_MINT, R.READONLY),
      meta(p.address, R.WRITABLE),
      meta(v.tokenVault, R.WRITABLE),
      meta(v.usdcVault, R.WRITABLE),
      meta(pool.address, R.WRITABLE),
      meta(poolUsdc, R.WRITABLE),
      meta(poolTok, R.WRITABLE),
      meta(uTok, R.WRITABLE),
      meta(uUsdc, R.WRITABLE),
      meta(PROGRAMS.token2022, R.READONLY),
      meta(PROGRAMS.token, R.READONLY),
    ],
    dataNoArgs(IX.Exercise),
  );
}

async function settleCollectAccounts(caller, p) {
  const [config, market, pool, v] = await Promise.all([pdas.config(), pdas.market(p.mint), pdas.pool(), positionVaults(p)]);
  const [poolUsdc, poolTok, uTok, uUsdc] = await Promise.all([usdcAta(pool.address), tokenAta(pool.address, p.mint), tokenAta(p.user, p.mint), usdcAta(p.user)]);
  return [
    meta(caller, R.WRITABLE_SIGNER),
    meta(config.address, R.READONLY),
    meta(market.address, R.WRITABLE),
    meta(p.mint, R.READONLY),
    meta(USDC_MINT, R.READONLY),
    meta(p.address, R.WRITABLE),
    meta(v.tokenVault, R.WRITABLE),
    meta(v.usdcVault, R.WRITABLE),
    meta(pool.address, R.WRITABLE),
    meta(poolUsdc, R.WRITABLE),
    meta(poolTok, R.WRITABLE),
    meta(p.user, R.WRITABLE),
    meta(uTok, R.WRITABLE),
    meta(uUsdc, R.WRITABLE),
    meta(PROGRAMS.token2022, R.READONLY),
    meta(PROGRAMS.token, R.READONLY),
    meta(PROGRAMS.ata, R.READONLY),
    meta(PROGRAMS.system, R.READONLY),
  ];
}

/** Settle (9): anyone, once the position is Exercised. */
export async function settleIx({ caller, position }) {
  return vitaIx(await settleCollectAccounts(caller, position), dataNoArgs(IX.Settle));
}

/** Collect (10): anyone, once the exercise window has passed unexercised. */
export async function collectIx({ caller, position }) {
  return vitaIx(await settleCollectAccounts(caller, position), dataNoArgs(IX.Collect));
}

/** NotePaused (7) / NoteResumed (8): anyone. Accounts: position [w], mint, config. */
async function noteIx(tag, position) {
  const config = await pdas.config();
  return vitaIx([meta(position.address, R.WRITABLE), meta(position.mint, R.READONLY), meta(config.address, R.READONLY)], dataNoArgs(tag));
}
export const notePausedIx = ({ position }) => noteIx(IX.NotePaused, position);
export const noteResumedIx = ({ position }) => noteIx(IX.NoteResumed, position);

/**
 * The epoch_record account member instructions need: the Epoch record of
 * member.pending_epoch when that epoch has rolled, otherwise the pool account itself.
 */
export async function epochRecordFor(member, pool) {
  if (member && pool && member.pendingEpoch < pool.epoch) return (await pdas.epoch(member.pendingEpoch)).address;
  return (await pdas.pool()).address;
}

/** PoolDeposit (11): amount in USDC raw units (6 dp). */
export async function poolDepositIx({ owner, amount, epochRecord }) {
  const [config, pool, member] = await Promise.all([pdas.config(), pdas.pool(), pdas.member(owner)]);
  const [ownerUsdc, poolUsdc] = await Promise.all([usdcAta(owner), usdcAta(pool.address)]);
  return vitaIx(
    [
      meta(owner, R.WRITABLE_SIGNER),
      meta(config.address, R.READONLY),
      meta(pool.address, R.WRITABLE),
      meta(member.address, R.WRITABLE),
      meta(epochRecord || pool.address, R.READONLY),
      meta(ownerUsdc, R.WRITABLE),
      meta(poolUsdc, R.WRITABLE),
      meta(USDC_MINT, R.READONLY),
      meta(PROGRAMS.token, R.READONLY),
      meta(PROGRAMS.system, R.READONLY),
    ],
    dataU64(IX.PoolDeposit, amount),
  );
}

/** PoolRequestWithdraw (12): shares in raw units (6 dp). */
export async function poolRequestWithdrawIx({ owner, shares, epochRecord }) {
  const [config, pool, member] = await Promise.all([pdas.config(), pdas.pool(), pdas.member(owner)]);
  return vitaIx(
    [
      meta(owner, R.READONLY_SIGNER),
      meta(config.address, R.READONLY),
      meta(pool.address, R.WRITABLE),
      meta(member.address, R.WRITABLE),
      meta(epochRecord || pool.address, R.READONLY),
    ],
    dataU64(IX.PoolRequestWithdraw, shares),
  );
}

/** PoolClaim (13). */
export async function poolClaimIx({ owner, epochRecord }) {
  const [config, pool, member] = await Promise.all([pdas.config(), pdas.pool(), pdas.member(owner)]);
  const [ownerUsdc, poolUsdc] = await Promise.all([usdcAta(owner), usdcAta(pool.address)]);
  return vitaIx(
    [
      meta(owner, R.READONLY_SIGNER),
      meta(config.address, R.READONLY),
      meta(pool.address, R.WRITABLE),
      meta(member.address, R.WRITABLE),
      meta(epochRecord || pool.address, R.READONLY),
      meta(ownerUsdc, R.WRITABLE),
      meta(poolUsdc, R.WRITABLE),
      meta(USDC_MINT, R.READONLY),
      meta(PROGRAMS.token, R.READONLY),
    ],
    dataNoArgs(IX.PoolClaim),
  );
}

/* ------------------------------------------------------------------ admin instructions */

/** Little-endian argument writer, same layout as server/src/program.ts Args. */
class Args {
  constructor(tag) {
    this.parts = [Uint8Array.of(tag)];
  }
  num(n, f) {
    const b = new Uint8Array(n);
    f(new DataView(b.buffer));
    this.parts.push(b);
    return this;
  }
  u8(v) { return this.num(1, (d) => d.setUint8(0, Number(v))); }
  u16(v) { return this.num(2, (d) => d.setUint16(0, Number(v), true)); }
  u64(v) { return this.num(8, (d) => d.setBigUint64(0, toBig(v), true)); }
  i64(v) { return this.num(8, (d) => d.setBigInt64(0, toBig(v), true)); }
  pubkey(a) { this.parts.push(Uint8Array.from(pk(a))); return this; }
  done() {
    const out = new Uint8Array(this.parts.reduce((a, b) => a + b.length, 0));
    let o = 0;
    for (const b of this.parts) { out.set(b, o); o += b.length; }
    return out;
  }
}

/** Bounds the program enforces (program/src/admin.rs set_config, init_config, set_market). */
export const ADMIN_BOUNDS = {
  feeBps: [0, 1000],
  lockedBps: [0, 10000],
  premiumBudgetBps: [0, 10000],
  strikeCapBps: [0, 10000],
  seniorRatio: [1, 20],
  exerciseWindowS: [1800, 7200],
  minTenorS: [300, 86400],
  closeCutoffS: [0, 86400],
  pauseGraceS: [3600, 604800],
};

/** InitConfig (0): 9 accounts, the 9th is the ProgramData account whose upgrade authority must sign as admin. */
export async function initConfigIx({ admin, quoter, operator, feeBps, epochEndTs }) {
  const [config, pool, programData] = await Promise.all([pdas.config(), pdas.pool(), pdas.programData()]);
  const poolUsdc = await usdcAta(pool.address);
  return vitaIx(
    [
      meta(admin, R.WRITABLE_SIGNER),
      meta(config.address, R.WRITABLE),
      meta(pool.address, R.WRITABLE),
      meta(USDC_MINT, R.READONLY),
      meta(poolUsdc, R.WRITABLE),
      meta(PROGRAMS.token, R.READONLY),
      meta(PROGRAMS.ata, R.READONLY),
      meta(PROGRAMS.system, R.READONLY),
      meta(programData.address, R.READONLY),
    ],
    new Args(IX.InitConfig).pubkey(quoter).pubkey(operator).u16(feeBps).i64(epochEndTs).done(),
  );
}

/** Field order of SetConfig (1) arguments. */
export const SET_CONFIG_FIELDS = [
  ['newAdmin', 'pubkey'], ['quoter', 'pubkey'], ['operator', 'pubkey'],
  ['feeBps', 'u16'], ['lockedBps', 'u16'], ['premiumBudgetBps', 'u16'], ['strikeCapBps', 'u16'], ['seniorRatio', 'u16'],
  ['strikeCapMin', 'u64'], ['seniorCapTotal', 'u64'], ['seniorCapWallet', 'u64'], ['rebalanceCap', 'u64'],
  ['exerciseWindowS', 'i64'], ['minTenorS', 'i64'], ['closeCutoffS', 'i64'], ['pauseGraceS', 'i64'],
];

/** SetConfig (1): admin [s], config [w]; every field is written, so pass the current value of fields you keep. */
export async function setConfigIx({ admin, ...a }) {
  const config = await pdas.config();
  const w = new Args(IX.SetConfig);
  for (const [k, t] of SET_CONFIG_FIELDS) {
    if (a[k] == null) throw new Error(`SetConfig needs ${k}`);
    w[t](a[k]);
  }
  return vitaIx([meta(admin, R.READONLY_SIGNER), meta(config.address, R.WRITABLE)], w.done());
}

/** SetMarket (2): creates the Market and the pool's token vault on first use; sizes in raw units (8 dp). */
export async function setMarketIx({ admin, mint, enabled, minSizeRaw, maxSizeRaw }) {
  const [config, market, pool] = await Promise.all([pdas.config(), pdas.market(mint), pdas.pool()]);
  const poolTok = await tokenAta(pool.address, mint);
  return vitaIx(
    [
      meta(admin, R.WRITABLE_SIGNER),
      meta(config.address, R.WRITABLE),
      meta(market.address, R.WRITABLE),
      meta(mint, R.READONLY),
      meta(pool.address, R.READONLY),
      meta(poolTok, R.WRITABLE),
      meta(PROGRAMS.token2022, R.READONLY),
      meta(PROGRAMS.ata, R.READONLY),
      meta(PROGRAMS.system, R.READONLY),
    ],
    new Args(IX.SetMarket).u8(enabled ? 1 : 0).u64(minSizeRaw).u64(maxSizeRaw).done(),
  );
}

/** SetDeskPaused (3): admin [s], config [w]; one u8. */
export async function setDeskPausedIx({ admin, paused }) {
  const config = await pdas.config();
  return vitaIx([meta(admin, R.READONLY_SIGNER), meta(config.address, R.WRITABLE)], new Args(IX.SetDeskPaused).u8(paused ? 1 : 0).done());
}

async function juniorAccounts(admin) {
  const [config, pool] = await Promise.all([pdas.config(), pdas.pool()]);
  const [adminUsdc, poolUsdc] = await Promise.all([usdcAta(admin), usdcAta(pool.address)]);
  return [
    meta(admin, R.READONLY_SIGNER),
    meta(config.address, R.READONLY),
    meta(pool.address, R.WRITABLE),
    meta(adminUsdc, R.WRITABLE),
    meta(poolUsdc, R.WRITABLE),
    meta(USDC_MINT, R.READONLY),
    meta(PROGRAMS.token, R.READONLY),
  ];
}
/** JuniorDeposit (14): USDC raw units (6 dp), more than zero. */
export async function juniorDepositIx({ admin, amount }) {
  return vitaIx(await juniorAccounts(admin), dataU64(IX.JuniorDeposit, amount));
}
/** JuniorWithdrawRequest (15): sets the junior withdraw request (USDC raw), paid at the next roll. */
export async function juniorWithdrawRequestIx({ admin, amount }) {
  const [config, pool] = await Promise.all([pdas.config(), pdas.pool()]);
  return vitaIx(
    [meta(admin, R.READONLY_SIGNER), meta(config.address, R.READONLY), meta(pool.address, R.WRITABLE)],
    dataU64(IX.JuniorWithdrawRequest, amount),
  );
}
/** JuniorClaim (16): pays the junior tranche's own claimable USDC to the admin. */
export async function juniorClaimIx({ admin }) {
  return vitaIx(await juniorAccounts(admin), dataNoArgs(IX.JuniorClaim));
}

/* ------------------------------------------------------------------ helper instructions */

/** Associated Token Account program, CreateIdempotent (data [1]): a no-op when the account exists. */
export async function createAtaIdempotentIx({ payer, owner, mint, tokenProgram }) {
  const ataAddr = await ata(owner, mint, tokenProgram);
  return {
    programAddress: address(PROGRAMS.ata),
    accounts: [
      meta(payer, R.WRITABLE_SIGNER),
      meta(ataAddr, R.WRITABLE),
      meta(owner, R.READONLY),
      meta(mint, R.READONLY),
      meta(PROGRAMS.system, R.READONLY),
      meta(tokenProgram, R.READONLY),
    ],
    data: Uint8Array.of(1),
  };
}

export function computeUnitLimitIx(units) {
  const d = new Uint8Array(5);
  d[0] = 2;
  new DataView(d.buffer).setUint32(1, units, true);
  return { programAddress: address(PROGRAMS.computeBudget), accounts: [], data: d };
}

export function computeUnitPriceIx(microLamports) {
  const d = new Uint8Array(9);
  d[0] = 3;
  new DataView(d.buffer).setBigUint64(1, toBig(microLamports), true);
  return { programAddress: address(PROGRAMS.computeBudget), accounts: [], data: d };
}

/* ------------------------------------------------------------------ composed flows */

/**
 * Instructions for a quote-based trade (Fill or Close): make sure the user's USDC and
 * xStock accounts exist (idempotent, no-op when they do), then Ed25519 verify, then the
 * Vita instruction right after it. Returns { instructions, vitaIndex }.
 */
export async function quoteTradeInstructions({ user, quoteBytes, signature, quoter, kind = 'fill' }) {
  const quote = decodeQuote(quoteBytes);
  const pre = [
    await createAtaIdempotentIx({ payer: user, owner: user, mint: USDC_MINT, tokenProgram: PROGRAMS.token }),
    await createAtaIdempotentIx({ payer: user, owner: user, mint: quote.mint, tokenProgram: PROGRAMS.token2022 }),
  ];
  const verify = ed25519Ix(quoter, signature, quoteBytes);
  const main = kind === 'close' ? await closeIx({ user, quote }) : await fillIx({ user, quote });
  const instructions = [...pre, verify, main];
  return { instructions, vitaIndex: instructions.length - 1, quote };
}

/* ------------------------------------------------------------------ perpetual options (194-byte quote) */

const PERP_OFF = { version: 0, program: 1, mint: 33, kind: 65, strikePerToken: 66, capPerToken: 74, sizeRaw: 82, markPerToken: 90, spotPerToken: 98, wallet: 106, validUntil: 138, quoteId: 146, position: 162 };

export function decodePerpQuote(bytes) {
  if (!bytes || bytes.length !== PERP_QUOTE_SIZE) throw new Error(`Perp quote must be ${PERP_QUOTE_SIZE} bytes, got ${bytes ? bytes.length : 0}`);
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const posBytes = bytes.subarray(162, 194);
  const hasPos = posBytes.some((x) => x !== 0);
  return {
    version: v.getUint8(PERP_OFF.version),
    program: addrDec.decode(bytes.subarray(1, 33)),
    mint: addrDec.decode(bytes.subarray(33, 65)),
    kind: v.getUint8(PERP_OFF.kind),
    strikePerToken: v.getBigUint64(PERP_OFF.strikePerToken, true),
    capPerToken: v.getBigUint64(PERP_OFF.capPerToken, true),
    sizeRaw: v.getBigUint64(PERP_OFF.sizeRaw, true),
    markPerToken: v.getBigUint64(PERP_OFF.markPerToken, true),
    spotPerToken: v.getBigUint64(PERP_OFF.spotPerToken, true),
    wallet: addrDec.decode(bytes.subarray(106, 138)),
    validUntil: Number(v.getBigInt64(PERP_OFF.validUntil, true)),
    quoteId: bytes.slice(146, 162),
    position: hasPos ? addrDec.decode(posBytes) : null,
  };
}

/** Checks a perp quote before the wallet signs it, so the user signs exactly what the screen shows. */
export function checkPerpQuote(q, { wallet, kind, mint, sizeRaw, position } = {}) {
  if (q.version !== QUOTE_VERSION) throw new Error('The desk sent a quote this site does not understand. Refresh and try again.');
  if (q.program !== PROGRAMS.vita) throw new Error("This price wasn't made for the Perqon program.");
  if (kind != null && q.kind !== kind) throw new Error("This price doesn't match the order. Get a new one.");
  if (wallet && q.wallet !== wallet) throw new Error('This price was made for another wallet.');
  if (mint && q.mint !== mint) throw new Error("This price is for a different token. Get a new one.");
  if (sizeRaw != null && q.sizeRaw !== toBig(sizeRaw)) throw new Error("This price is for a different size. Get a new one.");
  if (position && q.position !== position) throw new Error("This price doesn't match the position.");
  return q;
}

/** PerpOpen (21): holder posts `margin` USDC; the signed quote travels in the preceding Ed25519 instruction. */
export async function perpOpenIx({ user, quote, margin }) {
  const [config, book] = await Promise.all([pdas.config(), pdas.perpBook()]);
  const position = (await pdas.perpPosition(quote.quoteId)).address;
  const [bookUsdc, userUsdc] = await Promise.all([usdcAta(book.address), usdcAta(user)]);
  return vitaIx([
    meta(user, R.WRITABLE_SIGNER), meta(config.address, R.READONLY), meta(book.address, R.WRITABLE), meta(position, R.WRITABLE),
    meta(bookUsdc, R.WRITABLE), meta(userUsdc, R.WRITABLE), meta(USDC_MINT, R.READONLY),
    meta(PROGRAMS.token, R.READONLY), meta(PROGRAMS.system, R.READONLY), meta(PROGRAMS.instructionsSysvar, R.READONLY),
  ], dataU64(IX.PerpOpen, margin));
}

/** PerpSettle (23): the holder closes and is paid; the signed spot travels in the preceding Ed25519 instruction. */
export async function perpSettleIx({ user, quote }) {
  if (!quote.position) throw new Error('A settle quote must name its position.');
  const [config, book] = await Promise.all([pdas.config(), pdas.perpBook()]);
  const [bookUsdc, userUsdc] = await Promise.all([usdcAta(book.address), usdcAta(user)]);
  return vitaIx([
    meta(user, R.WRITABLE_SIGNER), meta(config.address, R.READONLY), meta(book.address, R.WRITABLE), meta(quote.position, R.WRITABLE),
    meta(bookUsdc, R.WRITABLE), meta(userUsdc, R.WRITABLE), meta(USDC_MINT, R.READONLY),
    meta(PROGRAMS.token, R.READONLY), meta(PROGRAMS.instructionsSysvar, R.READONLY),
  ], dataNoArgs(IX.PerpSettle));
}

/** Open or settle a perpetual option: make the user's USDC account exist, Ed25519 verify, then the Vita instruction. */
export async function perpTradeInstructions({ user, quoteBytes, signature, quoter, kind, margin }) {
  const quote = decodePerpQuote(quoteBytes);
  const pre = [await createAtaIdempotentIx({ payer: user, owner: user, mint: USDC_MINT, tokenProgram: PROGRAMS.token })];
  const verify = ed25519Ix(quoter, signature, quoteBytes);
  const main = kind === 'settle' ? await perpSettleIx({ user, quote }) : await perpOpenIx({ user, quote, margin });
  const instructions = [...pre, verify, main];
  return { instructions, vitaIndex: instructions.length - 1, quote };
}

/* ------------------------------------------------------------------ errors */

export const PROGRAM_ERRORS = {
  6000: ['QuoteExpired', 'The price expired. Get a new one.'],
  6001: ['BadQuoteSignature', "This price wasn't signed by the Perqon desk."],
  6002: ['WrongWallet', 'This price was made for another wallet.'],
  6003: ['DeskPaused', 'Desk paused by our team. Exercise, close and collect still work.'],
  6004: ['MintPaused', '{TICKER} is paused by the issuer.'],
  6005: ['TransferHookSet', '{TICKER} now has a transfer hook. New positions are off.'],
  6006: ['CapReached', "The pool's limit for this strike is full."],
  6007: ['PoolBudgetReached', 'The pool has paid its premium budget for this epoch.'],
  6008: ['NoInventory', 'Calls on {TICKER} are sold out for this epoch.'],
  6009: ['OutsideWindow', 'This can only happen inside the exercise window, which opens at expiry.'],
  6010: ['TooCloseToExpiry', 'Too close to expiry for this. New positions and closes stop shortly before it.'],
  6011: ['RollNotReady', 'Some positions are not settled yet.'],
  6012: ['Unauthorized', "This wallet can't do that."],
  6013: ['BadAccount', 'Wrong account passed. Refresh and try again.'],
  6014: ['BadState', "This position can't do that in its current state."],
  6015: ['MarketDisabled', 'This market is off for now.'],
  6016: ['SizeOutOfRange', "Size is outside the desk's range."],
  6017: ['WrongEpoch', 'The pool rolled to a new week. Get a new price.'],
  6018: ['TrancheLimit', 'The pool is full for now.'],
  6019: ['MathOverflow', 'Amount too large.'],
  6020: ['BadPrices', 'Roll prices are missing or invalid.'],
  6021: ['InsufficientShares', "You don't have that many shares."],
  6022: ['NothingToClaim', 'Nothing to claim yet.'],
  6023: ['BadQuote', "This price doesn't match the position."],
  6024: ['NotPaused', "The token isn't paused."],
  6025: ['StillPaused', 'The token is still paused.'],
  6026: ['RollTooEarly', "The epoch hasn't ended yet."],
  6027: ['InsufficientFunds', "The pool doesn't have enough free USDC."],
  6028: ['InsufficientMargin', 'Margin is below one hour of funding for this position. Post more margin.'],
};

export class TxError extends Error {
  constructor(text, extra = {}) {
    super(text);
    this.name = 'TxError';
    Object.assign(this, extra);
  }
}

const fillTicker = (s, ticker) => s.replace(/\{TICKER\}/g, ticker || 'This token');

/** UI text for a program error code, or null when the code is not Vita's. */
// The fixed texts above assume the default config; once the page knows the on-chain config
// (exercise window 1800 s, min tenor 300 s, close cutoff 60 s on the live program) it passes
// it here so 6009 and 6010 state the real times.
let errCfg = null;
export const setErrorConfig = (cfg) => {
  errCfg = cfg || null;
};
const mins = (s) => `${Math.round(Number(s) / 60)} minute${Math.round(Number(s) / 60) === 1 ? '' : 's'}`;
export function programErrorText(code, ticker, cfg = errCfg) {
  if (cfg && code === 6009 && cfg.exerciseWindowS != null) return `Outside the exercise window: it opens at expiry (3:00 PM ET) and lasts ${mins(cfg.exerciseWindowS)}.`;
  if (cfg && code === 6010 && cfg.minTenorS != null && cfg.closeCutoffS != null)
    return `Too close to expiry. New positions need at least ${mins(cfg.minTenorS)} left, and closing stops ${mins(cfg.closeCutoffS)} before expiry.`;
  const e = PROGRAM_ERRORS[code];
  return e ? fillTicker(e[1], ticker) : null;
}

/** Custom code from "custom program error: 0x1770" style log or message text. */
export function customCodeFromText(text) {
  const m = /custom program error: 0x([0-9a-f]+)/i.exec(String(text || ''));
  return m ? parseInt(m[1], 16) : null;
}

export const solMessage = (network = NETWORK) =>
  `Your wallet needs a little SOL for the network fee.${network === 'devnet' ? ' Get free devnet SOL at faucet.solana.com.' : ''}`;

/**
 * Turns a transaction error (simulation `err`, preflight error data, or confirmed status err)
 * into one sentence. `layout` says where the Vita and Ed25519 instructions sit.
 */
export function explainTxError(err, { logs = [], ticker, vitaIndex = -1, edIndex = -1 } = {}) {
  if (err == null) return null;
  if (typeof err === 'string') {
    if (err === 'BlockhashNotFound') return 'The network moved on before this landed. Try again.';
    if (err === 'AccountNotFound' || err === 'InvalidAccountForFee') return solMessage();
    if (err === 'InsufficientFundsForFee') return 'Not enough SOL for the network fee.';
    if (err === 'InsufficientFundsForRent') return 'Not enough SOL to open the accounts this needs.';
    if (err === 'AlreadyProcessed') return 'This transaction was already sent.';
    return `The network rejected this transaction (${err}).`;
  }
  const ie = err.InstructionError;
  if (Array.isArray(ie)) {
    const [idx, detail] = ie;
    const code = detail && typeof detail === 'object' && 'Custom' in detail ? detail.Custom : null;
    if (code != null && PROGRAM_ERRORS[code]) return programErrorText(code, ticker);
    if (idx === edIndex) return "This price wasn't signed by the Perqon desk.";
    if (code === 1 && idx !== vitaIndex) return 'Not enough balance for this.';
    if (code != null) {
      const fromLogs = logs.map(customCodeFromText).find((c) => c != null && PROGRAM_ERRORS[c]);
      if (fromLogs) return programErrorText(fromLogs, ticker);
      if (logs.some((l) => /insufficient funds/i.test(l))) return 'Not enough balance for this.';
      return `The program rejected this transaction (error ${code}).`;
    }
    if (detail === 'InsufficientFunds' || logs.some((l) => /insufficient (funds|lamports)/i.test(l))) return 'Not enough balance for this.';
    if (detail === 'InvalidAccountData' || detail === 'InvalidArgument' || detail === 'IncorrectProgramId') return 'Wrong account passed. Refresh and try again.';
    if (detail === 'ProgramFailedToComplete' || detail === 'ComputationalBudgetExceeded') return 'The transaction ran out of compute. Try again.';
    return `The transaction failed (${typeof detail === 'string' ? detail : 'instruction ' + idx}).`;
  }
  if (err.InsufficientFundsForRent) return 'Not enough SOL to open the accounts this needs.';
  return 'The transaction failed.';
}

/* ------------------------------------------------------------------ send pipeline */

const DEFAULT_CU = 400_000;
const MIN_PRICE = 1_000; // micro-lamports per CU
const MAX_PRICE = 1_000_000;

/** 75th percentile of recent non-zero fees, clamped. */
export function pickPriorityFee(fees) {
  const nz = (fees || []).filter((f) => f > 0).sort((a, b) => a - b);
  if (!nz.length) return MIN_PRICE;
  const p75 = nz[Math.min(nz.length - 1, Math.floor(nz.length * 0.75))];
  return Math.max(MIN_PRICE, Math.min(MAX_PRICE, p75));
}

export function compile({ payer, instructions, blockhash, cuLimit, cuPrice }) {
  const all = [computeUnitLimitIx(cuLimit), computeUnitPriceIx(cuPrice), ...instructions];
  const msg = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(address(payer), m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
    (m) => appendTransactionMessageInstructions(all, m),
  );
  const tx = compileTransaction(msg);
  return new Uint8Array(getTransactionEncoder().encode(tx));
}

/**
 * A v0 transaction with exactly these instructions: no compute budget, no priority fee. For a transaction that a
 * service co-signs and checks before it sends it (Phoenix registration), where extra instructions could be refused.
 */
export function compileExact({ payer, instructions, blockhash }) {
  const msg = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(address(payer), m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
    (m) => appendTransactionMessageInstructions(instructions, m),
  );
  return new Uint8Array(getTransactionEncoder().encode(compileTransaction(msg)));
}

const writableOf = (instructions) => {
  const s = new Set();
  for (const ix of instructions) for (const a of ix.accounts || []) if (a.role === R.WRITABLE || a.role === R.WRITABLE_SIGNER) s.add(a.address);
  return [...s];
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Sends instructions with the connected wallet.
 *   sign(bytes) -> signed bytes  (Wallet Standard solana:signTransaction)
 *   onStep('check' | 'wallet' | 'sending' | 'confirmed', signature?)
 *   layout: { vitaIndex, edIndex } positions inside `instructions` for error mapping
 * Returns the signature once the transaction is confirmed. Throws TxError with a UI sentence.
 */
export async function sendInstructions({ payer, instructions, sign, onStep = () => {}, ticker, layout = {} }) {
  const shift = 2; // the two compute budget instructions go first
  const map = {
    ticker,
    vitaIndex: layout.vitaIndex != null ? layout.vitaIndex + shift : -1,
    edIndex: layout.edIndex != null ? layout.edIndex + shift : -1,
  };
  onStep('check');
  let blockhash, fees;
  try {
    [blockhash, fees] = await Promise.all([rpc.getLatestBlockhash(), rpc.getRecentPrioritizationFees(writableOf(instructions)).catch(() => [])]);
  } catch (e) {
    throw new TxError(e.message || "Can't reach Solana right now.", { unreachable: true });
  }
  const cuPrice = pickPriorityFee(fees);

  // simulate first: a failing trade is explained before the wallet opens, and the compute
  // limit is set from what the transaction really uses
  let cuLimit = DEFAULT_CU;
  try {
    const sim = await rpc.simulate(rpc.bytesToB64(compile({ payer, instructions, blockhash, cuLimit: 1_400_000, cuPrice })));
    if (sim.err) throw new TxError(explainTxError(sim.err, { ...map, logs: sim.logs || [] }), { logs: sim.logs, simulated: true });
    if (sim.unitsConsumed) cuLimit = Math.min(1_400_000, Math.max(20_000, Math.ceil(Number(sim.unitsConsumed) * 1.2) + 5_000));
  } catch (e) {
    if (e instanceof TxError) throw e;
    if (e instanceof rpc.RpcError && e.unreachable) throw new TxError(e.message, { unreachable: true });
    // simulation unavailable on this RPC: carry on with the default limit
  }

  const wire = compile({ payer, instructions, blockhash, cuLimit, cuPrice });
  onStep('wallet');
  const signed = await sign(wire);

  let sig;
  try {
    sig = getSignatureFromTransaction(getTransactionDecoder().decode(signed));
  } catch {
    throw new TxError('The wallet returned a transaction we could not read.');
  }
  onStep('sending', sig);
  const b64 = rpc.bytesToB64(signed);
  try {
    await rpc.sendRaw(b64);
  } catch (e) {
    const d = e.data || {};
    const text = d.err ? explainTxError(d.err, { ...map, logs: d.logs || [] }) : programErrorText(customCodeFromText(e.message), ticker) || e.message;
    throw new TxError(text || 'Sending failed.', { logs: d.logs });
  }

  // confirm: poll the status, re-send every few seconds until the blockhash expires
  for (let i = 0; ; i++) {
    await sleep(1500);
    let st = null;
    try {
      st = await rpc.getSignatureStatus(sig);
    } catch {}
    if (st?.err) throw new TxError(explainTxError(st.err, map), { signature: sig });
    if (st && (st.confirmationStatus === 'confirmed' || st.confirmationStatus === 'finalized')) {
      onStep('confirmed', sig);
      return sig;
    }
    if (i % 3 === 2) {
      try {
        const h = await rpc.getBlockHeight();
        if (h > blockhash.lastValidBlockHeight) throw new TxError('The transaction expired before it landed. Try again.', { signature: sig });
      } catch (e) {
        if (e instanceof TxError) throw e;
      }
      rpc.sendRaw(b64).catch(() => {});
    }
  }
}
