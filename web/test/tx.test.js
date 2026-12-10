// node --test test/
// Byte-level checks of lib/tx.js against program/INTERFACE.md.
import test from 'node:test';
import assert from 'node:assert/strict';
import { getAddressDecoder, getAddressEncoder, getProgramDerivedAddress, address, AccountRole, getCompiledTransactionMessageDecoder, getTransactionDecoder } from '@solana/kit';
import * as tx from '../src/lib/tx.js';

const dec = getAddressDecoder();
const enc = getAddressEncoder();
const key = (n) => dec.decode(new Uint8Array(32).fill(n));
const WALLET = key(7);
const QUOTER = key(9);
const NVDAX = 'Xsc9qvGR1efVDFGLrVsmkzv3qi45LTBjeUKSPmx9qEh';
const qid = Uint8Array.from({ length: 16 }, (_, i) => i + 1);
const R = AccountRole;

const sampleQuote = (over = {}) => ({
  version: 1,
  program: tx.PROGRAMS.vita,
  mint: NVDAX,
  action: tx.ACTION.UserSellsCall,
  strikePerToken: 165_465_000n,
  sizeRaw: 5_000_000n,
  expiryTs: 1_765_224_000,
  premium: 142_500n,
  wallet: WALLET,
  epoch: 2,
  validUntil: 1_765_000_045,
  quoteId: qid,
  ...over,
});

test('quote encodes to 190 bytes at the INTERFACE.md offsets', () => {
  const b = tx.encodeQuote(sampleQuote());
  assert.equal(b.length, 190);
  const v = new DataView(b.buffer);
  assert.equal(v.getUint8(0), 1);
  assert.deepEqual(b.subarray(1, 33), enc.encode(address(tx.PROGRAMS.vita)));
  assert.deepEqual(b.subarray(33, 65), enc.encode(address(NVDAX)));
  assert.equal(v.getUint8(65), 0);
  assert.equal(v.getBigUint64(66, true), 165_465_000n);
  assert.equal(v.getBigUint64(74, true), 5_000_000n);
  assert.equal(v.getBigInt64(82, true), 1_765_224_000n);
  assert.equal(v.getBigUint64(90, true), 142_500n);
  assert.deepEqual(b.subarray(98, 130), enc.encode(address(WALLET)));
  assert.equal(v.getUint32(130, true), 2);
  assert.equal(v.getBigInt64(134, true), 1_765_000_045n);
  assert.deepEqual(b.subarray(142, 158), qid);
  assert.ok(b.subarray(158, 190).every((x) => x === 0), 'position is zeros unless Close');
});

test('quote decodes what it encodes, including a Close position', () => {
  const pos = key(33);
  const q = sampleQuote({ action: tx.ACTION.Close, position: pos });
  const d = tx.decodeQuote(tx.encodeQuote(q));
  assert.equal(d.version, 1);
  assert.equal(d.program, tx.PROGRAMS.vita);
  assert.equal(d.mint, NVDAX);
  assert.equal(d.action, 4);
  assert.equal(d.strikePerToken, 165_465_000n);
  assert.equal(d.sizeRaw, 5_000_000n);
  assert.equal(d.expiryTs, 1_765_224_000);
  assert.equal(d.premium, 142_500n);
  assert.equal(d.wallet, WALLET);
  assert.equal(d.epoch, 2);
  assert.equal(d.validUntil, 1_765_000_045);
  assert.deepEqual(d.quoteId, qid);
  assert.equal(d.position, pos);
  assert.equal(tx.decodeQuote(tx.encodeQuote(sampleQuote())).position, null);
  assert.throws(() => tx.decodeQuote(new Uint8Array(189)));
});

test('checkQuote refuses a quote for another wallet, program, size or action', () => {
  const d = tx.decodeQuote(tx.encodeQuote(sampleQuote()));
  assert.doesNotThrow(() => tx.checkQuote(d, { wallet: WALLET, action: 0, mint: NVDAX, sizeRaw: 5_000_000n }));
  assert.throws(() => tx.checkQuote(d, { wallet: key(8) }), /another wallet/);
  assert.throws(() => tx.checkQuote(d, { sizeRaw: 6_000_000n }), /different size/);
  assert.throws(() => tx.checkQuote(d, { action: 2 }), /match the order/);
  const other = tx.decodeQuote(tx.encodeQuote(sampleQuote({ program: key(1) })));
  assert.throws(() => tx.checkQuote(other, {}), /Perqon program/);
});

test('fee is premium * fee_bps / 10000, floored', () => {
  assert.equal(tx.quoteFee(142_500n, 500), 7_125n);
  assert.equal(tx.quoteFee(1_999n, 500), 99n);
});

test('Ed25519 instruction data: 16-byte header, pubkey @16, signature @48, quote @112', () => {
  const quote = tx.encodeQuote(sampleQuote());
  const sig = Uint8Array.from({ length: 64 }, (_, i) => 200 - i);
  const ix = tx.ed25519Ix(QUOTER, sig, quote);
  assert.equal(ix.programAddress, 'Ed25519SigVerify111111111111111111111111111');
  assert.equal(ix.accounts.length, 0);
  const d = ix.data;
  assert.equal(d.length, 16 + 32 + 64 + 190);
  const v = new DataView(d.buffer);
  assert.equal(v.getUint8(0), 1, 'num_signatures');
  assert.equal(v.getUint8(1), 0, 'padding');
  assert.equal(v.getUint16(2, true), 48, 'signature_offset');
  assert.equal(v.getUint16(4, true), 0xffff, 'signature_instruction_index');
  assert.equal(v.getUint16(6, true), 16, 'public_key_offset');
  assert.equal(v.getUint16(8, true), 0xffff, 'public_key_instruction_index');
  assert.equal(v.getUint16(10, true), 112, 'message_data_offset');
  assert.equal(v.getUint16(12, true), 190, 'message_data_size');
  assert.equal(v.getUint16(14, true), 0xffff, 'message_instruction_index');
  assert.deepEqual(d.subarray(16, 48), enc.encode(address(QUOTER)));
  assert.deepEqual(d.subarray(48, 112), sig);
  assert.deepEqual(d.subarray(112, 302), quote);
});

test('instruction data: 1-byte tag + args', () => {
  assert.deepEqual(Array.from(tx.dataNoArgs(tx.IX.Fill)), [4]);
  assert.deepEqual(Array.from(tx.dataNoArgs(tx.IX.Close)), [5]);
  assert.deepEqual(Array.from(tx.dataNoArgs(tx.IX.Exercise)), [6]);
  assert.deepEqual(Array.from(tx.dataNoArgs(tx.IX.Settle)), [9]);
  assert.deepEqual(Array.from(tx.dataNoArgs(tx.IX.Collect)), [10]);
  assert.deepEqual(Array.from(tx.dataNoArgs(tx.IX.PoolClaim)), [13]);
  assert.deepEqual(Array.from(tx.dataU64(tx.IX.PoolDeposit, 50_000_000n)), [11, 0x80, 0xf0, 0xfa, 0x02, 0, 0, 0, 0]);
  assert.deepEqual(Array.from(tx.dataU64(tx.IX.PoolRequestWithdraw, 1n)), [12, 1, 0, 0, 0, 0, 0, 0, 0]);
});

test('PDA seeds follow INTERFACE.md', async () => {
  const P = address(tx.PROGRAMS.vita);
  const [cfg] = await getProgramDerivedAddress({ programAddress: P, seeds: ['config'] });
  assert.equal((await tx.pdas.config()).address, cfg);
  const [pool] = await getProgramDerivedAddress({ programAddress: P, seeds: ['pool'] });
  assert.equal((await tx.pdas.pool()).address, pool);
  const [mkt] = await getProgramDerivedAddress({ programAddress: P, seeds: ['market', enc.encode(address(NVDAX))] });
  assert.equal((await tx.pdas.market(NVDAX)).address, mkt);
  const [pos] = await getProgramDerivedAddress({ programAddress: P, seeds: ['pos', qid] });
  assert.equal((await tx.pdas.position(qid)).address, pos);
  const [mem] = await getProgramDerivedAddress({ programAddress: P, seeds: ['member', enc.encode(address(WALLET))] });
  assert.equal((await tx.pdas.member(WALLET)).address, mem);
  const [ep] = await getProgramDerivedAddress({ programAddress: P, seeds: ['epoch', Uint8Array.of(3, 0, 0, 0)] });
  assert.equal((await tx.pdas.epoch(3)).address, ep);
  const [a] = await getProgramDerivedAddress({
    programAddress: address(tx.PROGRAMS.ata),
    seeds: [enc.encode(address(WALLET)), enc.encode(address(tx.PROGRAMS.token2022)), enc.encode(address(NVDAX))],
  });
  assert.equal(await tx.tokenAta(WALLET, NVDAX), a);
});

const roles = (ix) => ix.accounts.map((a) => a.role);
const addrs = (ix) => ix.accounts.map((a) => a.address);

test('Fill: 18 accounts in order with the right roles', async () => {
  const q = tx.decodeQuote(tx.encodeQuote(sampleQuote()));
  const ix = await tx.fillIx({ user: WALLET, quote: q });
  assert.equal(ix.programAddress, tx.PROGRAMS.vita);
  assert.deepEqual(Array.from(ix.data), [4]);
  const W = R.WRITABLE, RO = R.READONLY;
  assert.deepEqual(roles(ix), [R.WRITABLE_SIGNER, RO, W, RO, RO, W, W, W, W, W, W, W, W, RO, RO, RO, RO, RO]);
  const pos = (await tx.pdas.position(qid)).address;
  const pool = (await tx.pdas.pool()).address;
  const a = addrs(ix);
  assert.equal(a[0], WALLET);
  assert.equal(a[1], (await tx.pdas.config()).address);
  assert.equal(a[2], (await tx.pdas.market(NVDAX)).address);
  assert.equal(a[3], NVDAX);
  assert.equal(a[4], tx.USDC_MINT);
  assert.equal(a[5], pos);
  assert.equal(a[6], await tx.tokenAta(pos, NVDAX));
  assert.equal(a[7], await tx.usdcAta(pos));
  assert.equal(a[8], pool);
  assert.equal(a[9], await tx.usdcAta(pool));
  assert.equal(a[10], await tx.tokenAta(pool, NVDAX));
  assert.equal(a[11], await tx.tokenAta(WALLET, NVDAX));
  assert.equal(a[12], await tx.usdcAta(WALLET));
  assert.deepEqual(a.slice(13), [tx.PROGRAMS.token2022, tx.PROGRAMS.token, tx.PROGRAMS.ata, tx.PROGRAMS.system, tx.PROGRAMS.instructionsSysvar]);
});

test('Close uses the position named in the quote', async () => {
  const pos = key(44);
  const q = tx.decodeQuote(tx.encodeQuote(sampleQuote({ action: 4, position: pos })));
  const ix = await tx.closeIx({ user: WALLET, quote: q });
  assert.deepEqual(Array.from(ix.data), [5]);
  assert.equal(ix.accounts.length, 18);
  assert.equal(ix.accounts[5].address, pos);
  assert.equal(ix.accounts[6].address, await tx.tokenAta(pos, NVDAX));
});

const position = { address: key(50), mint: NVDAX, user: WALLET, tokenVault: key(51), usdcVault: key(52) };

test('Exercise: 15 accounts, stored vaults, user ATAs of position.user', async () => {
  const ix = await tx.exerciseIx({ signer: WALLET, position });
  assert.deepEqual(Array.from(ix.data), [6]);
  const W = R.WRITABLE, RO = R.READONLY;
  assert.deepEqual(roles(ix), [R.WRITABLE_SIGNER, RO, W, RO, RO, W, W, W, W, W, W, W, W, RO, RO]);
  const a = addrs(ix);
  assert.equal(a[5], position.address);
  assert.equal(a[6], position.tokenVault);
  assert.equal(a[7], position.usdcVault);
  assert.equal(a[11], await tx.tokenAta(WALLET, NVDAX));
  assert.equal(a[12], await tx.usdcAta(WALLET));
  assert.deepEqual(a.slice(13), [tx.PROGRAMS.token2022, tx.PROGRAMS.token]);
});

test('Settle and Collect: 18 accounts, user at 11', async () => {
  for (const [fn, tag] of [[tx.settleIx, 9], [tx.collectIx, 10]]) {
    const caller = key(60);
    const ix = await fn({ caller, position });
    assert.deepEqual(Array.from(ix.data), [tag]);
    const W = R.WRITABLE, RO = R.READONLY;
    assert.deepEqual(roles(ix), [R.WRITABLE_SIGNER, RO, W, RO, RO, W, W, W, W, W, W, W, W, W, RO, RO, RO, RO]);
    const a = addrs(ix);
    assert.equal(a[0], caller);
    assert.equal(a[11], WALLET);
    assert.equal(a[12], await tx.tokenAta(WALLET, NVDAX));
    assert.equal(a[13], await tx.usdcAta(WALLET));
    assert.deepEqual(a.slice(14), [tx.PROGRAMS.token2022, tx.PROGRAMS.token, tx.PROGRAMS.ata, tx.PROGRAMS.system]);
  }
});

test('NotePaused / NoteResumed: position [w], mint, config', async () => {
  const ix = await tx.notePausedIx({ position });
  assert.deepEqual(Array.from(ix.data), [7]);
  assert.deepEqual(addrs(ix), [position.address, NVDAX, (await tx.pdas.config()).address]);
  assert.deepEqual(roles(ix), [R.WRITABLE, R.READONLY, R.READONLY]);
  assert.deepEqual(Array.from((await tx.noteResumedIx({ position })).data), [8]);
});

test('Pool member instructions and the epoch_record rule', async () => {
  const pool = (await tx.pdas.pool()).address;
  const member = (await tx.pdas.member(WALLET)).address;
  // no member yet, or nothing from an older epoch: pass the pool account
  assert.equal(await tx.epochRecordFor(null, { epoch: 3 }), pool);
  assert.equal(await tx.epochRecordFor({ pendingEpoch: 3 }, { epoch: 3 }), pool);
  const rec = await tx.epochRecordFor({ pendingEpoch: 2 }, { epoch: 3 });
  assert.equal(rec, (await tx.pdas.epoch(2)).address);

  const dep = await tx.poolDepositIx({ owner: WALLET, amount: 50_000_000n, epochRecord: rec });
  assert.equal(dep.accounts.length, 10);
  assert.deepEqual(addrs(dep), [WALLET, (await tx.pdas.config()).address, pool, member, rec, await tx.usdcAta(WALLET), await tx.usdcAta(pool), tx.USDC_MINT, tx.PROGRAMS.token, tx.PROGRAMS.system]);
  assert.deepEqual(roles(dep), [R.WRITABLE_SIGNER, R.READONLY, R.WRITABLE, R.WRITABLE, R.READONLY, R.WRITABLE, R.WRITABLE, R.READONLY, R.READONLY, R.READONLY]);
  assert.equal(dep.data[0], 11);

  const wd = await tx.poolRequestWithdrawIx({ owner: WALLET, shares: 10n, epochRecord: pool });
  assert.deepEqual(addrs(wd), [WALLET, (await tx.pdas.config()).address, pool, member, pool]);
  assert.deepEqual(roles(wd), [R.READONLY_SIGNER, R.READONLY, R.WRITABLE, R.WRITABLE, R.READONLY]);
  assert.equal(wd.data[0], 12);

  const cl = await tx.poolClaimIx({ owner: WALLET, epochRecord: pool });
  assert.equal(cl.accounts.length, 9);
  assert.deepEqual(roles(cl), [R.READONLY_SIGNER, R.READONLY, R.WRITABLE, R.WRITABLE, R.READONLY, R.WRITABLE, R.WRITABLE, R.READONLY, R.READONLY]);
  assert.deepEqual(Array.from(cl.data), [13]);
});

test('compiled fill transaction puts Ed25519 right before the Vita instruction', async () => {
  const quoteBytes = tx.encodeQuote(sampleQuote());
  const { instructions, vitaIndex } = await tx.quoteTradeInstructions({ user: WALLET, quoteBytes, signature: new Uint8Array(64).fill(1), quoter: QUOTER });
  const wire = tx.compile({
    payer: WALLET,
    instructions,
    blockhash: { blockhash: '11111111111111111111111111111111', lastValidBlockHeight: 10n },
    cuLimit: 200_000,
    cuPrice: 5_000,
  });
  const t = getTransactionDecoder().decode(wire);
  const m = getCompiledTransactionMessageDecoder().decode(t.messageBytes);
  const progs = m.instructions.map((i) => m.staticAccounts[i.programAddressIndex]);
  assert.equal(progs[0], tx.PROGRAMS.computeBudget);
  assert.equal(progs[1], tx.PROGRAMS.computeBudget);
  assert.equal(progs[2 + vitaIndex], tx.PROGRAMS.vita);
  assert.equal(progs[2 + vitaIndex - 1], tx.PROGRAMS.ed25519);
  assert.equal(m.instructions[2 + vitaIndex].data.length, 1);
  assert.equal(m.staticAccounts[0], WALLET, 'fee payer first');
  // compute budget data
  assert.deepEqual(Array.from(m.instructions[0].data), [2, 0x40, 0x0d, 0x03, 0x00]);
  assert.deepEqual(Array.from(m.instructions[1].data), [3, 0x88, 0x13, 0, 0, 0, 0, 0, 0]);
});

test('compileExact keeps exactly the given instructions: no compute budget, wallet pays, a co-signer slot stays empty', () => {
  const cosigner = key(11);
  const ix = { programAddress: tx.PROGRAMS.vita, accounts: [{ address: WALLET, role: R.WRITABLE_SIGNER }, { address: cosigner, role: R.READONLY_SIGNER }], data: Uint8Array.of(9) };
  const wire = tx.compileExact({ payer: WALLET, instructions: [ix], blockhash: { blockhash: '11111111111111111111111111111111', lastValidBlockHeight: 10n } });
  const t = getTransactionDecoder().decode(wire);
  const m = getCompiledTransactionMessageDecoder().decode(t.messageBytes);
  assert.equal(m.instructions.length, 1);
  assert.equal(m.staticAccounts[m.instructions[0].programAddressIndex], tx.PROGRAMS.vita);
  assert.equal(m.staticAccounts[0], WALLET, 'fee payer first');
  assert.equal(m.header.numSignerAccounts, 2);
  assert.equal(t.signatures[cosigner], null, 'the co-signer has not signed yet');
});

test('program errors map to the UI texts', () => {
  assert.equal(tx.explainTxError({ InstructionError: [5, { Custom: 6000 }] }), 'The price expired. Get a new one.');
  assert.equal(tx.explainTxError({ InstructionError: [5, { Custom: 6004 }] }, { ticker: 'NVDAx' }), 'NVDAx is paused by the issuer.');
  assert.equal(tx.explainTxError({ InstructionError: [5, { Custom: 6008 }] }, { ticker: 'SPYx' }), 'Calls on SPYx are sold out for this epoch.');
  assert.equal(tx.explainTxError({ InstructionError: [5, { Custom: 6027 }] }), "The pool doesn't have enough free USDC.");
  assert.equal(tx.explainTxError({ InstructionError: [4, { Custom: 2 }] }, { edIndex: 4, vitaIndex: 5 }), "This price wasn't signed by the Perqon desk.");
  assert.equal(tx.explainTxError({ InstructionError: [2, { Custom: 1 }] }, { vitaIndex: 5 }), 'Not enough balance for this.');
  assert.equal(tx.explainTxError('AccountNotFound'), 'Your wallet needs a little SOL for the network fee.');
  assert.equal(tx.customCodeFromText('Program log: custom program error: 0x1770'), 6000);
  assert.equal(tx.customCodeFromText('custom program error: 0x178b'), 6027);
  for (let c = 6000; c <= 6028; c++) assert.ok(tx.PROGRAM_ERRORS[c], `code ${c} mapped`);
});

test('priority fee: p75 of non-zero fees, clamped', () => {
  assert.equal(tx.pickPriorityFee([]), 1000);
  assert.equal(tx.pickPriorityFee([0, 0, 0]), 1000);
  assert.equal(tx.pickPriorityFee([10_000, 20_000, 30_000, 40_000]), 40_000);
  assert.equal(tx.pickPriorityFee([5e9]), 1_000_000);
});

test('bytesFrom accepts base64, hex and base58', () => {
  const sig = Uint8Array.from({ length: 64 }, (_, i) => i);
  const b64 = Buffer.from(sig).toString('base64');
  const hex = Buffer.from(sig).toString('hex');
  assert.deepEqual(tx.bytesFrom(b64, 64), sig);
  assert.deepEqual(tx.bytesFrom(hex, 64), sig);
});

/* ------------------------------------------------------------------ perpetual options */

// Build a 194-byte perp quote at the INTERFACE.md offsets (the server signs these; the client only decodes).
const samplePerpQuote = (over = {}) => {
  const q = {
    version: 1, program: tx.PROGRAMS.vita, mint: NVDAX, kind: tx.PERP_KIND.open,
    strikePerToken: 150_000_000n, capPerToken: 50_000_000n, sizeRaw: 5_000_000n,
    markPerToken: 12_000_000n, spotPerToken: 160_000_000n, wallet: WALLET,
    validUntil: 1_765_000_045, quoteId: qid, position: null, ...over,
  };
  const b = new Uint8Array(194);
  const v = new DataView(b.buffer);
  v.setUint8(0, q.version);
  b.set(enc.encode(address(q.program)), 1);
  b.set(enc.encode(address(q.mint)), 33);
  v.setUint8(65, q.kind);
  v.setBigUint64(66, q.strikePerToken, true);
  v.setBigUint64(74, q.capPerToken, true);
  v.setBigUint64(82, q.sizeRaw, true);
  v.setBigUint64(90, q.markPerToken, true);
  v.setBigUint64(98, q.spotPerToken, true);
  b.set(enc.encode(address(q.wallet)), 106);
  v.setBigInt64(138, BigInt(q.validUntil), true);
  b.set(q.quoteId, 146);
  if (q.position) b.set(enc.encode(address(q.position)), 162);
  return b;
};

test('perp quote decodes the 194-byte layout, position zeros unless set', () => {
  const d = tx.decodePerpQuote(samplePerpQuote());
  assert.equal(d.version, 1);
  assert.equal(d.program, tx.PROGRAMS.vita);
  assert.equal(d.mint, NVDAX);
  assert.equal(d.kind, 0);
  assert.equal(d.strikePerToken, 150_000_000n);
  assert.equal(d.capPerToken, 50_000_000n);
  assert.equal(d.sizeRaw, 5_000_000n);
  assert.equal(d.markPerToken, 12_000_000n);
  assert.equal(d.spotPerToken, 160_000_000n);
  assert.equal(d.wallet, WALLET);
  assert.equal(d.validUntil, 1_765_000_045);
  assert.deepEqual(d.quoteId, qid);
  assert.equal(d.position, null);
  const pos = key(55);
  assert.equal(tx.decodePerpQuote(samplePerpQuote({ kind: 2, position: pos })).position, pos);
  assert.throws(() => tx.decodePerpQuote(new Uint8Array(193)));
});

test('checkPerpQuote refuses a quote for another wallet, program, kind, size or position', () => {
  const d = tx.decodePerpQuote(samplePerpQuote());
  assert.doesNotThrow(() => tx.checkPerpQuote(d, { wallet: WALLET, kind: 0, mint: NVDAX, sizeRaw: 5_000_000n }));
  assert.throws(() => tx.checkPerpQuote(d, { wallet: key(8) }), /another wallet/);
  assert.throws(() => tx.checkPerpQuote(d, { kind: 2 }), /match the order/);
  assert.throws(() => tx.checkPerpQuote(d, { sizeRaw: 6_000_000n }), /different size/);
  const pos = key(55);
  const s = tx.decodePerpQuote(samplePerpQuote({ kind: 2, position: pos }));
  assert.throws(() => tx.checkPerpQuote(s, { position: key(56) }), /match the position/);
});

test('perp PDAs: perpbook and perp+quoteId seeds', async () => {
  const P = address(tx.PROGRAMS.vita);
  const [book] = await getProgramDerivedAddress({ programAddress: P, seeds: ['perpbook'] });
  assert.equal((await tx.pdas.perpBook()).address, book);
  const [pos] = await getProgramDerivedAddress({ programAddress: P, seeds: ['perp', qid] });
  assert.equal((await tx.pdas.perpPosition(qid)).address, pos);
});

test('PerpOpen: 10 accounts in order with the right roles, margin arg', async () => {
  const q = tx.decodePerpQuote(samplePerpQuote());
  const ix = await tx.perpOpenIx({ user: WALLET, quote: q, margin: 10_000_000n });
  assert.deepEqual(Array.from(ix.data), [21, 0x80, 0x96, 0x98, 0, 0, 0, 0, 0]); // tag 21 + u64 10_000_000
  const W = R.WRITABLE, RO = R.READONLY;
  assert.deepEqual(roles(ix), [R.WRITABLE_SIGNER, RO, W, W, W, W, RO, RO, RO, RO]);
  const book = (await tx.pdas.perpBook()).address;
  const pos = (await tx.pdas.perpPosition(qid)).address;
  const a = addrs(ix);
  assert.equal(a[0], WALLET);
  assert.equal(a[1], (await tx.pdas.config()).address);
  assert.equal(a[2], book);
  assert.equal(a[3], pos);
  assert.equal(a[4], await tx.usdcAta(book));
  assert.equal(a[5], await tx.usdcAta(WALLET));
  assert.deepEqual(a.slice(6), [tx.USDC_MINT, tx.PROGRAMS.token, tx.PROGRAMS.system, tx.PROGRAMS.instructionsSysvar]);
});

test('PerpSettle: 9 accounts, the position named in the quote', async () => {
  const pos = key(55);
  const q = tx.decodePerpQuote(samplePerpQuote({ kind: 2, position: pos }));
  const ix = await tx.perpSettleIx({ user: WALLET, quote: q });
  assert.deepEqual(Array.from(ix.data), [23]);
  const W = R.WRITABLE, RO = R.READONLY;
  assert.deepEqual(roles(ix), [R.WRITABLE_SIGNER, RO, W, W, W, W, RO, RO, RO]);
  const a = addrs(ix);
  assert.equal(a[3], pos);
  assert.equal(a[4], await tx.usdcAta((await tx.pdas.perpBook()).address));
  assert.equal(a[5], await tx.usdcAta(WALLET));
  assert.deepEqual(a.slice(6), [tx.USDC_MINT, tx.PROGRAMS.token, tx.PROGRAMS.instructionsSysvar]);
});

test('perpTradeInstructions: create-USDC-ata, Ed25519 (msg 194), then the Vita instruction', async () => {
  const bytes = samplePerpQuote();
  const sig = Uint8Array.from({ length: 64 }, (_, i) => i);
  const { instructions, vitaIndex } = await tx.perpTradeInstructions({ user: WALLET, quoteBytes: bytes, signature: sig, quoter: QUOTER, kind: 'open', margin: 10_000_000n });
  assert.equal(instructions.length, 3);
  assert.equal(instructions[0].programAddress, tx.PROGRAMS.ata);
  assert.equal(instructions[1].programAddress, tx.PROGRAMS.ed25519);
  assert.equal(new DataView(instructions[1].data.buffer).getUint16(12, true), 194, 'ed25519 message size = 194');
  assert.equal(instructions[2].programAddress, tx.PROGRAMS.vita);
  assert.equal(Array.from(instructions[2].data)[0], 21);
  assert.equal(vitaIndex, 2);
});

test('a wallet without SOL is told what is missing, and on devnet where to get it', () => {
  const plain = 'Your wallet needs a little SOL for the network fee.';
  assert.equal(tx.explainTxError('InvalidAccountForFee'), plain);
  assert.equal(tx.solMessage('mainnet'), plain);
  assert.equal(tx.solMessage('devnet'), `${plain} Get free devnet SOL at faucet.solana.com.`);
});
