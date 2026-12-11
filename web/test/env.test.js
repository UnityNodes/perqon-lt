// node --test test/
// Build settings: with no VITE_ variables everything is mainnet; devnet changes the chain, the
// explorer links, the USDC mint and the default RPC, and nothing else.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as env from '../src/lib/env.js';
import { resolveEnv, networkOf, brandOf, filmsOf, rebrand } from '../src/lib/env.js';
import * as tx from '../src/lib/tx.js';
import { shellStart, shellEnd } from '../src/lib/shell-html.js';

const MAINNET_USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const TEST_USDC = 'TestUsdc1111111111111111111111111111111111';

test('brand is Perqon unless VITE_BRAND names another one', () => {
  assert.equal(brandOf({}), 'Perqon');
  assert.equal(brandOf({ VITE_BRAND: '  ' }), 'Perqon');
  assert.equal(brandOf({ VITE_BRAND: ' Perqon LT ' }), 'Perqon LT');
  assert.equal(resolveEnv({ VITE_BRAND: 'Perqon LT' }).brand, 'Perqon LT');
});

test('rebrand renames the visible name and leaves addresses alone', () => {
  const html = '<title>Desk | Perqon</title><a aria-label="Perqon home" href="https://perqon.unitynodes.com">Perqon</a>';
  assert.equal(rebrand(html, 'Perqon'), html);
  assert.equal(
    rebrand(html, 'Perqon LT'),
    '<title>Desk | Perqon LT</title><a aria-label="Perqon LT home" href="https://perqon.unitynodes.com">Perqon LT</a>',
  );
  assert.ok(rebrand(shellStart('earn'), 'Perqon LT').includes('<span>Perqon LT</span>'));
});

test('no env: every value is the mainnet default', () => {
  const r = resolveEnv({});
  assert.equal(r.network, 'mainnet');
  assert.equal(r.chain, 'solana:mainnet');
  assert.equal(r.rpcUrl, 'https://api.mainnet-beta.solana.com');
  assert.equal(r.programId, 'CwufjafBinx28bbJ6L9MzwmKyyXZ96Fky8YafXuSb82M');
  assert.equal(r.usdcMint, MAINNET_USDC);
  assert.equal(r.apiUrl, '');
  assert.equal(r.txUrl('SIG'), 'https://solscan.io/tx/SIG');
  assert.equal(r.accountUrl('ADDR'), 'https://solscan.io/account/ADDR');
});

test('the module itself (no import.meta.env under Node) is mainnet, and tx.js reads its USDC from it', () => {
  assert.equal(env.NETWORK, 'mainnet');
  assert.equal(env.CHAIN, 'solana:mainnet');
  assert.equal(env.USDC_MINT, MAINNET_USDC);
  assert.equal(env.txUrl('SIG'), 'https://solscan.io/tx/SIG');
  assert.equal(tx.USDC_MINT, env.USDC_MINT);
});

test('empty strings (an untouched .env copy) still mean mainnet', () => {
  const r = resolveEnv({ VITE_NETWORK: '', VITE_CHAIN: '', VITE_USDC_MINT: '', VITE_RPC_URL: '', VITE_PROGRAM_ID: '' });
  assert.equal(r.network, 'mainnet');
  assert.equal(r.chain, 'solana:mainnet');
  assert.equal(r.usdcMint, MAINNET_USDC);
  assert.equal(r.rpcUrl, 'https://api.mainnet-beta.solana.com');
});

test('devnet: chain, explorer cluster, test USDC and the devnet RPC', () => {
  const r = resolveEnv({ VITE_NETWORK: 'devnet', VITE_USDC_MINT: TEST_USDC });
  assert.equal(r.network, 'devnet');
  assert.equal(r.chain, 'solana:devnet');
  assert.equal(r.usdcMint, TEST_USDC);
  assert.equal(r.rpcUrl, 'https://api.devnet.solana.com');
  assert.equal(r.txUrl('SIG'), 'https://solscan.io/tx/SIG?cluster=devnet');
  assert.equal(r.accountUrl('ADDR'), 'https://solscan.io/account/ADDR?cluster=devnet');
});

test('devnet: explicit RPC, chain and program id win over the defaults', () => {
  const r = resolveEnv({ VITE_NETWORK: 'DevNet', VITE_RPC_URL: 'https://rpc.example/key', VITE_CHAIN: 'solana:devnet', VITE_PROGRAM_ID: 'Prog1111111111111111111111111111111111111111', VITE_API_URL: 'https://desk.example///' });
  assert.equal(r.network, 'devnet');
  assert.equal(r.rpcUrl, 'https://rpc.example/key');
  assert.equal(r.programId, 'Prog1111111111111111111111111111111111111111');
  assert.equal(r.apiUrl, 'https://desk.example');
});

test('the devnet chain id alone is enough to know the network; anything else is mainnet', () => {
  assert.equal(networkOf({ VITE_CHAIN: 'solana:devnet' }), 'devnet');
  assert.equal(networkOf({ VITE_NETWORK: 'testnet' }), 'mainnet');
  assert.equal(networkOf({ VITE_CHAIN: 'solana:mainnet' }), 'mainnet');
  assert.equal(networkOf(), 'mainnet');
});

test('shell: the devnet label is there on devnet and nowhere on mainnet', () => {
  const dev = shellStart('earn', { network: 'devnet' });
  assert.match(dev, /class="pill warn net-tag"[^>]*><span class="net-text">Devnet<\/span><\/span>/); // the gradient lives on the inner text, so the pill keeps its background
  assert.equal(dev.includes('net-more'), false);
  assert.match(dev, /title="[^"]*test/); // the explanation moves into the tooltip
  assert.equal(shellStart('earn').includes('net-tag'), false);
  assert.equal(shellStart('earn', { network: 'mainnet' }).includes('net-tag'), false);
  assert.equal(shellStart('earn'), shellStart('earn', { network: 'mainnet' }));
  assert.equal(shellEnd('earn'), shellEnd('earn', { network: 'mainnet' }));
});

test('shell: Perp options and Options are the two Trade tabs; Phoenix Perps is not in the nav', () => {
  const count = (html, href) => [...html.matchAll(new RegExp(`href="${href}"`, 'g'))].length;
  for (const opts of [undefined, { network: 'mainnet' }, { network: 'devnet' }]) {
    const top = shellStart('earn', opts);
    const end = shellEnd('earn', opts);
    // the two Trade tabs are top-level links up top, plus the tab bar and the More sheet below
    assert.equal(count(top, '/perpetual'), 1); // the top-level Perp options link
    assert.equal(count(end, '/perpetual'), 2); // tab bar and the More sheet
    assert.equal(count(top, '/options'), 1); // the top-level Options link
    assert.equal(count(end, '/options'), 2); // tab bar and the More sheet
    // Phoenix linear perps is gone from the navigation on every network
    assert.equal(count(top, '/perps'), 0);
    assert.equal(count(end, '/perps'), 0);
  }
  const tabs = shellEnd('earn', { network: 'devnet' }).match(/<nav class="tabbar"[\s\S]*?<\/nav>/)[0];
  assert.equal([...tabs.matchAll(/<a /g)].length, 4);
});

test('shell: devnet builds link to the Solana devnet faucet in the More menu and the phone sheet; mainnet has no faucet', () => {
  const FAUCET = 'https://faucet.solana.com';
  const top = shellStart('earn', { network: 'devnet' });
  const more = top.slice(top.indexOf('id="menu-more"'), top.indexOf('</nav>'));
  assert.match(more, new RegExp(`<a href="${FAUCET}" target="_blank" rel="noopener noreferrer">`));
  assert.match(more, /<b>Faucet<\/b>/);
  assert.equal(more.includes('aria-current'), false); // an outside link is never the current page
  assert.match(shellEnd('earn', { network: 'devnet' }), new RegExp(`<a href="${FAUCET}" target="_blank" rel="noopener noreferrer">Faucet</a>`));
  for (const html of [shellStart('earn'), shellEnd('earn'), shellStart('earn', { network: 'mainnet' }), shellEnd('earn', { network: 'mainnet' })]) {
    assert.equal(/faucet/i.test(html), false);
  }
});

test('shell: devnet builds have a Get test tokens button in the top bar (hidden until the desk says the faucet is on); mainnet builds have none', () => {
  const dev = shellStart('portfolio', { network: 'devnet' });
  assert.match(dev, /<button id="faucetBtn"[^>]*\bhidden\b[^>]*>Get test tokens<\/button>/);
  assert.ok(dev.indexOf('id="faucetBtn"') < dev.indexOf('id="walletBtn"'), 'it sits before the wallet button');
  assert.equal(shellStart('portfolio').includes('faucetBtn'), false);
  assert.equal(shellStart('portfolio', { network: 'mainnet' }).includes('faucetBtn'), false);
});

test('the films can be left out of every menu, and are in by default', () => {
  assert.equal(filmsOf({}), true);
  assert.equal(filmsOf({ VITE_FILMS: ' off ' }), false);
  const menus = (opts) => shellStart('earn', opts) + shellEnd('earn', opts);
  assert.match(menus({}), /href="\/pitch"/);
  assert.doesNotMatch(menus({ films: false }), /href="\/(pitch|tech)"/);
  assert.match(menus({ films: false }), /href="\/docs"/);
});

test('the demo page is in both menus, also where the other films are left out, and its chapters fit the film', async () => {
  const menus = (opts) => shellStart('earn', opts) + shellEnd('earn', opts);
  assert.equal(menus({ films: false }).match(/href="\/demo"/g).length, 2);
  const { readFile, stat } = await import('node:fs/promises');
  const root = new URL('../public', import.meta.url);
  const { demo } = JSON.parse(await readFile(`${root.pathname}/demo/video.json`, 'utf8'));
  assert.ok(demo.duration <= 180);
  assert.ok((await stat(`${root.pathname}${demo.src}`)).size > 0);
  assert.ok((await stat(`${root.pathname}${demo.poster}`)).size > 0);
  const t = demo.chapters.map((c) => c.t);
  assert.equal(t[0], 0);
  assert.ok(t.every((x, i) => x < demo.duration && (i === 0 || x > t[i - 1])));
});
