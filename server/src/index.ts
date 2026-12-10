// Entry point. Every part starts on its own and degrades when its setting is missing:
//   no SOLANA_RPC_URL      -> public mainnet RPC, read-mostly, warning
//   no QUOTER_SECRET_KEY   -> /api/quote answers 503 with the reason
//   no OPERATOR_SECRET_KEY -> keeper off (roll, exercise for the pool, notes, collect, settle are not sent)
//   no JUPITER_API_KEY     -> spot and cash still answer, at Jupiter's keyless rate
//   no PHOENIX_BUILDER_*   -> /api/perps/order answers 503, perps attribution off
//   no FAUCET_SECRET_KEY   -> /api/faucet answers 503 (the faucet exists on devnet only, see TOKENS_FILE)
import './env.ts';
import {
  PORT, RPC_IS_PUBLIC, RPC_URL, PROGRAM_ID, NETWORK, KEEPER_DISABLED, INDEXER_DISABLED, QUOTE_AUTH, CORS_ORIGINS, DATA_DIR,
} from './config.ts';
import { parseSecretKey, type Ed25519Key } from './keys.ts';
import { openDb } from './db.ts';
import { initQuotes } from './quotes.ts';
import { initPerp } from './perpopt.ts';
import { startPrices } from './prices.ts';
import { startChain } from './risk.ts';
import { startVol } from './vol.ts';
import { cg, startCoingecko } from './coingecko.ts';
import { Indexer } from './indexer.ts';
import { Keeper } from './keeper.ts';
import { signerFromKey } from './tx.ts';
import { builderConfigured } from './phoenix.ts';
import { jupiterKeyed } from './jupiter.ts';
import { createFaucet } from './faucet.ts';
import { startApi } from './api.ts';

const warn = (s: string) => console.warn(`[warn] ${s}`);
const info = (s: string) => console.log(`[vita] ${s}`);

async function loadKey(name: 'QUOTER_SECRET_KEY' | 'OPERATOR_SECRET_KEY' | 'FAUCET_SECRET_KEY'): Promise<Ed25519Key | null> {
  const raw = process.env[name];
  if (!raw) return null;
  try {
    return await parseSecretKey(raw, name);
  } catch (e: any) {
    warn(`${e.message}; treated as not set`); // message never contains the key
    return null;
  }
}

async function main() {
  info(`network ${NETWORK}, program ${PROGRAM_ID}, data in ${DATA_DIR}`);
  if (RPC_IS_PUBLIC) warn(`SOLANA_RPC_URL not set: using the public RPC ${RPC_URL} (rate-limited; getProgramAccounts and logsSubscribe may be refused)`);

  const quoter = await loadKey('QUOTER_SECRET_KEY');
  const operator = await loadKey('OPERATOR_SECRET_KEY');
  const faucetKey = await loadKey('FAUCET_SECRET_KEY');
  if (!quoter) warn('QUOTER_SECRET_KEY not set: /api/quote answers 503');
  else info(`quoter ${quoter.address}`);
  if (quoter && operator && quoter.address === operator.address) warn('quoter and operator are the same key; the docs keep them separate');
  if (NETWORK === 'devnet') {
    if (!faucetKey) warn('FAUCET_SECRET_KEY not set: /api/faucet answers 503 (the mock mints cannot be minted from the site)');
    else info(`faucet on, mint authority and rent payer ${faucetKey.address}`);
  } else if (faucetKey) warn('FAUCET_SECRET_KEY is set but the desk runs on mainnet (no TOKENS_FILE): the faucet stays off');
  if (QUOTE_AUTH === 'off') warn('QUOTE_AUTH=off: quotes are signed without a wallet sign-in (local testing only)');
  if (!CORS_ORIGINS.length) warn('CORS_ORIGINS not set: any origin may call the API');
  if (!jupiterKeyed()) warn('JUPITER_API_KEY not set: spot and cash run at Jupiter\'s keyless rate (4 calls per 10 s each)');
  if (!builderConfigured()) warn('PHOENIX_BUILDER_AUTHORITY / PHOENIX_FEE_COLLECTOR_TRADER not set: perps orders answer 503, attribution off');

  const db = openDb();
  initQuotes(db, quoter);
  initPerp(quoter); // perp desk signs quotes with the quoter
  const ctx = { db, startedAt: Math.floor(Date.now() / 1000), faucet: createFaucet({ db, key: faucetKey }) };
  const server = startApi(ctx, PORT);
  server.on('listening', () => info(`API on http://localhost:${PORT}/api/health`));

  const beat = () => db.prepare('INSERT OR IGNORE INTO heartbeat (minute) VALUES (?)').run(Math.floor(Date.now() / 60_000));
  beat();
  setInterval(beat, 60_000).unref();

  // background loops; each logs its own failures into its health object (see /api/health)
  startPrices().catch((e) => warn(`prices: ${e.message}`));
  startChain().catch((e) => warn(`chain: ${e.message}`));
  startVol();
  if (cg.mode === 'off') warn('CoinGecko guard off: set COINGECKO_PRO_API_KEY (or COINGECKO_DEMO_API_KEY) to turn it on');
  startCoingecko().catch((e) => warn(`coingecko: ${e.message}`));

  let indexer: Indexer | null = null;
  if (INDEXER_DISABLED) warn('INDEXER_DISABLED=1: no event indexing, positions table and leaderboard stay as they are');
  else {
    indexer = new Indexer(db);
    indexer.start().catch((e) => warn(`indexer: ${e.message}`));
  }

  if (!operator) warn('OPERATOR_SECRET_KEY not set: keeper off');
  else if (KEEPER_DISABLED) warn('KEEPER_DISABLED=1: keeper off');
  else {
    const signer = await signerFromKey(operator);
    info(`keeper on, operator ${signer.address}`);
    new Keeper(db, signer).start();
  }

  const stop = (sig: string) => {
    info(`${sig}: shutting down`);
    indexer?.stop();
    server.close();
    try {
      db.close();
    } catch {}
    process.exit(0);
  };
  process.on('SIGINT', () => stop('SIGINT'));
  process.on('SIGTERM', () => stop('SIGTERM'));
}

main().catch((e) => {
  console.error('[fatal]', e);
  process.exit(1);
});
