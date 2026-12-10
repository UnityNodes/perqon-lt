// Build-time configuration. Vite replaces import.meta.env at build time; under plain Node
// (unit tests, vite.config.js) it is undefined, so every value falls back to a default.
// With no VITE_ variables set, everything below is Solana mainnet.

const MAINNET_USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const SOLSCAN = 'https://solscan.io';

/** 'devnet' when VITE_NETWORK says so (or VITE_CHAIN is the devnet chain), else 'mainnet'. */
export function networkOf(E = {}) {
  return String(E.VITE_NETWORK || '').trim().toLowerCase() === 'devnet' || String(E.VITE_CHAIN || '').trim() === 'solana:devnet'
    ? 'devnet'
    : 'mainnet';
}

export function brandOf(E = {}) {
  return String(E.VITE_BRAND || '').trim() || 'Perqon';
}

export function filmsOf(E = {}) {
  return String(E.VITE_FILMS || '').trim() !== 'off';
}

export function rebrand(html, brand) {
  return html.replace(/\bPerqon\b/g, () => brand);
}

/** Every deployment setting, computed from a Vite env object. Pure: the tests call it with any env. */
export function resolveEnv(E = {}) {
  const network = networkOf(E);
  const devnet = network === 'devnet';
  const cluster = devnet ? '?cluster=devnet' : '';
  return {
    network,
    brand: brandOf(E),
    /** Origin of the desk server (scheme and host, no path). Paths start with /api. */
    apiUrl: String(E.VITE_API_URL || '').replace(/\/+$/, ''),
    /** The public RPC endpoint is rate limited; set VITE_RPC_URL to your own key. */
    rpcUrl: E.VITE_RPC_URL || (devnet ? 'https://api.devnet.solana.com' : 'https://api.mainnet-beta.solana.com'),
    /** Vita program. Overridable so a devnet or local validator deployment can be pointed at. */
    programId: E.VITE_PROGRAM_ID || 'CwufjafBinx28bbJ6L9MzwmKyyXZ96Fky8YafXuSb82M',
    /** Wallet Standard chain id the wallet must be on and that transactions are signed for. */
    chain: E.VITE_CHAIN || (devnet ? 'solana:devnet' : 'solana:mainnet'),
    /** The USDC the pool holds. On devnet this is the test mint the desk's faucet hands out. */
    usdcMint: E.VITE_USDC_MINT || MAINNET_USDC,
    txUrl: (sig) => `${SOLSCAN}/tx/${sig}${cluster}`,
    accountUrl: (addr) => `${SOLSCAN}/account/${addr}${cluster}`,
  };
}

const R = resolveEnv(import.meta.env || {});

export const NETWORK = R.network;
export const BRAND = R.brand;
export const API_URL = R.apiUrl;
export const RPC_URL = R.rpcUrl;
export const PROGRAM_ID = R.programId;
export const CHAIN = R.chain;
export const USDC_MINT = R.usdcMint;
export { SOLSCAN };
export const txUrl = R.txUrl;
export const accountUrl = R.accountUrl;
