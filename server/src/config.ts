// Every setting comes from the environment. Nothing here is a secret; keys are parsed in keys.ts.
import { readFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseTokens, applyTokens, type Network, type Tokens } from './tokens.ts';

const env = process.env;
const num = (v: string | undefined, d: number) => (v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Number(v) : d);

export const SERVER_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const PORT = num(env.PORT, 8790);
export const DATA_DIR = env.DATA_DIR || join(SERVER_ROOT, 'data');

export const PUBLIC_RPC = 'https://api.mainnet-beta.solana.com';
export const RPC_URL = env.SOLANA_RPC_URL || PUBLIC_RPC;
/** True when no private RPC is configured: the server runs, but the public endpoint rate-limits hard. */
export const RPC_IS_PUBLIC = !env.SOLANA_RPC_URL;
export const WS_URL = env.SOLANA_WS_URL || RPC_URL.replace(/^http/, 'ws');

/** From program/INTERFACE.md. */
export const PROGRAM_ID = env.PROGRAM_ID || 'CwufjafBinx28bbJ6L9MzwmKyyXZ96Fky8YafXuSb82M';
/** Real USDC on mainnet. The only USDC Jupiter (spot, Lend) knows, whatever mint the desk uses on chain. */
export const MAINNET_USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

export const PHOENIX_API = (env.PHOENIX_API_URL || 'https://perp-api.phoenix.trade').replace(/\/$/, '');
/** Vita's Phoenix builder authority (Flight) and the trader account that collects the fee. Both public keys. */
export const PHOENIX_BUILDER_AUTHORITY = env.PHOENIX_BUILDER_AUTHORITY || '';
export const PHOENIX_FEE_COLLECTOR_TRADER = env.PHOENIX_FEE_COLLECTOR_TRADER || '';
export const FLIGHT_PROGRAM_ID = 'F1ightu9cujFYo34k9CabifLrJT8qzfDVM2Q7BqhJn2W';
/** Decimals of Y in the Flight log "collected fee: Y". NOT VERIFIED: assumed USDC native units (6). */
export const FLIGHT_FEE_DECIMALS = num(env.FLIGHT_FEE_DECIMALS, 6);

export const JUPITER_PRICE_URL = env.JUPITER_PRICE_URL || 'https://lite-api.jup.ag/price/v3';
export const JUPITER_SWAP_URL = (env.JUPITER_SWAP_URL || 'https://api.jup.ag/swap/v2').replace(/\/$/, '');
export const JUPITER_LEND_URL = (env.JUPITER_LEND_URL || 'https://api.jup.ag/lend/v1').replace(/\/$/, '');
/** Optional. Without it api.jup.ag still answers, at a lower rate (measured 2026-12-03: 5 requests per 10 s on lend). */
export const JUPITER_API_KEY = env.JUPITER_API_KEY || '';

export const COINGECKO_PRO_API_KEY = env.COINGECKO_PRO_API_KEY || '';
export const COINGECKO_DEMO_API_KEY = env.COINGECKO_DEMO_API_KEY || '';
export const COINGECKO_GUARD = env.COINGECKO_GUARD || '';
export const CG_MAX_DIVERGENCE_BPS = num(env.CG_MAX_DIVERGENCE_BPS, 150);
export const CG_MAX_AGE_S = num(env.CG_MAX_AGE_S, 300);
export const CG_MAX_VOL_GAP_PCT = num(env.CG_MAX_VOL_GAP_PCT, 25);
export const CG_MIN_POOL_LIQUIDITY_USD = num(env.CG_MIN_POOL_LIQUIDITY_USD, 100_000);

/** Comma-separated origins allowed by CORS; empty = any origin (`*`). */
export const CORS_ORIGINS = (env.CORS_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
/** Header your proxy sets with the client address (e.g. cf-connecting-ip). Unset = socket address only. */
export const CLIENT_IP_HEADER = (env.CLIENT_IP_HEADER || '').toLowerCase();
/** `required` (default): a quote request must carry the wallet's sign-in signature (session.ts). `off`: no check. */
export const QUOTE_AUTH: 'required' | 'off' = env.QUOTE_AUTH === 'off' ? 'off' : 'required';
/** Optional priority fee for keeper transactions, micro-lamports per CU. */
export const PRIORITY_FEE_MICROLAMPORTS = num(env.PRIORITY_FEE_MICROLAMPORTS, 0);
export const KEEPER_DISABLED = env.KEEPER_DISABLED === '1';
export const INDEXER_DISABLED = env.INDEXER_DISABLED === '1';
export const INDEXER_BACKFILL_MAX = num(env.INDEXER_BACKFILL_MAX, 5000);
/** How often the pool state is re-read (one getMultipleAccounts call). Quotes need a state younger than 30 s, so at most 15 s. */
export const CHAIN_REFRESH_S = Math.min(15, Math.max(2, num(env.CHAIN_REFRESH_S, 5)));

/* ---------------- desk constants (from Vita config.ts and docs/03_ПУЛ.md §11) ---------------- */
export const TOKEN_DECIMALS = 8;
export const RAW_PER_TOKEN = 100_000_000n;
export const SIZE_STEP_RAW = 1_000_000n; // 0.01 token
export const MIN_PREMIUM = 10_000n; // 0.01 USDC (Vita)
export const QUOTE_TTL_S = 45;
export const FEED_MAX_AGE_S = 120;
export const MAX_LIVE_QUOTES = 4;
/** Most premium (USDC) the pool pays one wallet over a rolling 24 h. */
export const TAKER_PREMIUM_24H = num(env.TAKER_PREMIUM_24H, 5);
export const IV_RV_MULT = 1.15;
export const EXERCISE_ITM_MIN = 0.005;
export const MULT_BLACKOUT_S = 15 * 60;
/** Strikes listed around spot: ±12.5% (docs/01_ВКЛАДКИ.md, Earn). */
export const STRIKE_BAND = 0.125;
/** Quote requests accept strikes slightly outside the listed band, so a move between chain fetch and quote does not reject. */
export const STRIKE_BAND_ACCEPT = 0.15;

export type MarketDef = {
  symbol: string; // xStock symbol, e.g. NVDAx
  ticker: string; // share ticker, also the Phoenix perp symbol
  name: string;
  /** The mint on the chain the desk runs on (the real xStock on mainnet, the mock on devnet). */
  mint: string;
  /** The real mainnet mint. Used only to ask Jupiter for a price (jupiter.ts); equals `mint` on mainnet. */
  priceMint: string;
  options: boolean;
  /** Lowest model IV. Source in `ivFloorSource`. null = no floor known: the market quotes only off realized vol. */
  ivFloor: number | null;
  ivFloorSource: string;
};

/** Vita (EVM) config.ts MARKETS had IV for NVDA, AAPL, TSLA, MSFT, AMZN only. */
const VITA_IV: Record<string, number> = { NVDA: 0.55, AAPL: 0.3, TSLA: 0.62, MSFT: 0.27, AMZN: 0.36 };
function floor(ticker: string): { ivFloor: number | null; ivFloorSource: string } {
  const e = env[`IV_FLOOR_${ticker}`];
  if (e !== undefined && e !== '' && Number.isFinite(Number(e))) return { ivFloor: Number(e), ivFloorSource: `env IV_FLOOR_${ticker}` };
  if (VITA_IV[ticker] !== undefined) return { ivFloor: VITA_IV[ticker], ivFloorSource: 'Vita config.ts MARKETS' };
  return { ivFloor: null, ivFloorSource: 'none (not in Vita config; set IV_FLOOR_' + ticker + ')' };
}
const m = (symbol: string, ticker: string, name: string, mint: string, options: boolean): MarketDef => ({ symbol, ticker, name, mint, priceMint: mint, options, ...floor(ticker) });

/** xStocks mints (Token-2022, 8 decimals), checked by the caller on mainnet. Options v1: NVDAx AAPLx TSLAx SPYx QQQx. */
const MAINNET_MARKETS: MarketDef[] = [
  m('NVDAx', 'NVDA', 'NVIDIA', 'Xsc9qvGR1efVDFGLrVsmkzv3qi45LTBjeUKSPmx9qEh', true),
  m('AAPLx', 'AAPL', 'Apple', 'XsbEhLAtcf6HdfpFZ5xEMdqW8nfAvcsP5bdudRLJzJp', true),
  m('TSLAx', 'TSLA', 'Tesla', 'XsDoVfqeBukxuZHWhdvWHBhgEHjGNst4MLodqsJHzoB', true),
  m('SPYx', 'SPY', 'S&P 500 ETF', 'XsoCS1TfEyfFhfvj8EtZ528L3CaKBDBRqRapnBbDF2W', true),
  m('QQQx', 'QQQ', 'Nasdaq-100 ETF', 'Xs8S1uUs1zvS2p7iwtsG3b6fkhpvmwz4GYU3gWAmWHZ', true),
  m('MSFTx', 'MSFT', 'Microsoft', 'XspzcW1PRtgf6Wj92HCiZdjzKCyFekVD8P5Ueh3dRMX', false),
  m('AMZNx', 'AMZN', 'Amazon', 'Xs3eBt7uRfJX8QUs4suhyU8p2M6DoUDrJyWBa8LLZsg', false),
  m('METAx', 'META', 'Meta', 'Xsa62P5mvPszXL1krVUnU5ar38bBSVcWAB6fmPCo5Zu', false),
  m('GOOGLx', 'GOOGL', 'Alphabet', 'XsCPL9dNWBMvFtTmwcCA5v3xWPSMEBCszbQdiLLq6aN', false),
];

/**
 * TOKENS_FILE (optional): the token set of a non-mainnet network, e.g. the devnet mock mints (see tokens.ts and
 * scripts/devnet). Read once, here, so every module sees the same mints. A bad or unreadable file stops the start.
 * A relative path is resolved against the working directory.
 */
function loadTokens(): Tokens | null {
  if (!env.TOKENS_FILE) return null;
  const path = resolve(env.TOKENS_FILE);
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (e: any) {
    throw new Error(`TOKENS_FILE ${path}: cannot read (${e.code || e.message})`);
  }
  return parseTokens(text, path, MAINNET_MARKETS.map((x) => x.symbol));
}
const TOKENS = loadTokens();
/** `mainnet` unless TOKENS_FILE says otherwise. The faucet exists only on `devnet`. */
export const NETWORK: Network = TOKENS?.network ?? 'mainnet';
/** The USDC mint the program and the pool use: the file's mock USDC, else real USDC. */
export const USDC_MINT = TOKENS?.usdc ?? MAINNET_USDC_MINT;

/** With TOKENS_FILE: only the markets the file lists, on the file's mints. */
export const MARKETS: MarketDef[] = TOKENS ? applyTokens(MAINNET_MARKETS, TOKENS) : MAINNET_MARKETS;

/** Accepts `NVDAx`, `nvdax`, `NVDA` or the mint. */
export function findMarket(q: string | undefined | null): MarketDef | undefined {
  if (!q) return undefined;
  const s = q.trim();
  const u = s.toUpperCase();
  return MARKETS.find((x) => x.mint === s || x.symbol.toUpperCase() === u || x.ticker === u);
}
export const marketByMint = (mint: string) => MARKETS.find((x) => x.mint === mint);

/** A refusal the user should read as is. */
export class QuoteError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}
/** A subsystem or input the server does not have: answered with 503 and an explicit reason. */
export class Unavailable extends QuoteError {
  constructor(message: string) {
    super(message, 503);
  }
}
