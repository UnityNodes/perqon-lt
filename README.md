<p align="center">
  <img src="web/public/logo-128.png" width="72" alt="Perqon">
</p>

<h1 align="center">Perqon</h1>

<p align="center"><b>Perpetual capped-call options on tokenized US stocks, on Solana.</b><br>
Post USDC margin, pay funding by the day, lose at most the margin. There is no price liquidation.</p>

<p align="center"><b>Coingecko track entry (Perqon LT):</b> a price and volatility check against Coingecko before every new position.<br>
<a href="https://perqon-lt.unitynodes.com/check">See it live</a> · <a href="https://perqon-lt.unitynodes.com/demo">90-second demo</a> · <a href="#how-coingecko-api-is-used">How Coingecko API is used</a> · <a href="#how-solana-is-used">How Solana is used</a></p>

<p align="center">
  <a href="https://perqon.unitynodes.com">Base desk (no Coingecko check)</a> ·
  <a href="https://perqon.unitynodes.com/pitch">Pitch film</a> ·
  <a href="https://perqon.unitynodes.com/tech">Technical film and evidence</a> ·
  <a href="https://perqon.unitynodes.com/docs">Docs</a> ·
  <a href="https://perqon.unitynodes.com/desk">Desk transparency page</a>
</p>

<p align="center"><i>Solana devnet, test tokens only. Not audited.</i></p>

<p align="center"><i>The two films were made for the base desk, before the CoinGecko check existed, and play on its main site.</i></p>

<table>
  <tr>
    <td width="50%"><a href="https://perqon.unitynodes.com/pitch"><img src="web/public/demo/pitch-poster.jpg" alt="Pitch film"></a></td>
    <td width="50%"><a href="https://perqon.unitynodes.com/tech"><img src="web/public/demo/tech-poster.jpg" alt="Technical film"></a></td>
  </tr>
  <tr>
    <td align="center"><b>Pitch film</b>, 28 seconds</td>
    <td align="center"><b>Technical film</b>, 1 min 22 s</td>
  </tr>
</table>

The films use an illustrated scenario with simulated prices. The real run, with transactions, is under [Proof it works](#proof-it-works).

## What it is

Perqon lets you go long a tokenized US stock (xStocks on Solana, for example NVDAx) with USDC margin and no expiry.

- You pay **funding** by the day instead of an expiry date. Funding is the option's time value: `mark - intrinsic`, never negative.
- The payoff is **capped**, so the other side can always pay. At open the cap is set to the current price, which makes the book reserve the position's notional up front.
- There is **no price liquidation**. A price fall never forces the position out. Only funding can, once it has used up the margin, and then anyone can end the position. You can close at any time and get the remaining margin back.

This is an everlasting (perpetual) capped call in the sense of Paradigm's [Everlasting Options](https://www.paradigm.xyz/2021/05/everlasting-options). It lives in its own USDC book, separate from the weekly option pool, so a position with no expiry never blocks the weekly roll.

The same desk and program also write plain covered calls and cash-secured puts on the same stocks, and the site has a stock-perp page that reads Phoenix.

## The trade in one transaction

The price never reaches the chain on its own. The desk signs it, the user's transaction carries the signature, and the program checks it in the same transaction that moves the money.

```mermaid
sequenceDiagram
    participant W as Wallet
    participant D as Desk server
    participant P as Perqon program
    participant B as Perp book (USDC vault)
    W->>D: quote request (wallet signed in once)
    D-->>W: 194-byte quote, ed25519 signature, valid 45 s
    W->>P: one transaction: Ed25519 precompile, then PerpOpen(margin)
    P->>P: read the quote through the instructions sysvar<br/>check signer, wallet, expiry, book can cover the cap
    P->>B: margin in, cap x size reserved
    Note over D,P: keeper: PerpFunding on a schedule<br/>PerpLiquidate when margin is zero
    W->>D: settle quote
    D-->>W: signed price
    W->>P: Ed25519 precompile, then PerpSettle
    P->>B: funding owed, capped payoff to the holder, margin back
```

The desk prices with Black-Scholes on the total-return price (share price times the token's UI multiplier). If it has no volatility estimate it refuses to sign instead of signing a zero mark.

## Instruments

| | Perp options (flagship) | Options (Earn and Options pages) | Perps |
|---|---|---|---|
| What | Capped call, no expiry | Call or put with an expiry | Phoenix stock perps |
| Other side | Perp book, seeded by the team | The weekly USDC pool (senior and junior tranches) | Phoenix order book |
| Cost | Funding by the day | Premium (5% of it stays in the pool when you sell) | Phoenix fee, plus Perqon 5 bps once its builder code is registered |
| Settles | In USDC, any time you close | Physically: strike USDC for the xStock, in the exercise window after 3:00 PM ET | On Phoenix |
| Status | Live on devnet | Live on devnet | Orders off until the builder code is registered. Phoenix is invite-only for new accounts at the moment |

Plain options: expiry is 3:00 PM ET. The holder can exercise for the window set on chain (30 minutes on the live program, so until 3:30 PM ET; the admin can set it between 30 minutes and 2 hours) by paying the strike (call) or delivering the xStock (put). Nothing exercises for you. `settle` swaps the two legs, and unexercised options return collateral to the writer through `collect`. Anyone can call both.

## Funding and rounding

All amounts are USDC with six decimals.

```
intrinsic = min(max(0, spot - strike), cap)
funding   = max(0, mark - intrinsic) x size x dt / 86,400 s
```

- Minimum margin at open is one hour of funding, rounded up to the next unit. Settle charges what has accrued, rounded up, capped at the remaining margin.
- The keeper rounds down and never charges twice: a charge that rounds to zero changes nothing, and the clock moves only by the time the paid units cover.
- Result: holding for a few seconds costs at least 0.000001 USDC.

## Token-2022 safeguards for xStocks

xStocks are Token-2022 tokens with live issuer controls (layout checked on the mainnet NVDAx mint).

- The program uses `transfer_checked` only.
- New positions are refused while the issuer has paused the token or set a transfer hook.
- Vault payouts pay `min(recorded, actual)`, because the issuer's permanent delegate can move tokens out of any account, vaults included.
- An issuer pause during the exercise window keeps the window open until 24 hours after the resume.

## Proof it works

| | |
|---|---|
| Program | [`CwufjafBinx28bbJ6L9MzwmKyyXZ96Fky8YafXuSb82M`](https://explorer.solana.com/address/CwufjafBinx28bbJ6L9MzwmKyyXZ96Fky8YafXuSb82M?cluster=devnet), Solana devnet, SBPF v3, 145,864 bytes, 25 instructions (0 to 24) |
| Binary | sha256 `890d1f4131a1bcd2911286a01ace04956127d3ab07cf474d4a497641727a6c84`, built from this source with `cargo build-sbf --arch v3` |
| Perp book | [`9puefZZQ4Mbk8bFskEaFdP2HJTyURVxSvRQUe5Gkibwr`](https://explorer.solana.com/address/9puefZZQ4Mbk8bFskEaFdP2HJTyURVxSvRQUe5Gkibwr?cluster=devnet) |
| Real open | [`Cm1FH1sM...HNVJQ`](https://explorer.solana.com/tx/Cm1FH1sMUWKRNHcjpzrkTPheGsNEMwEYZtdJJNNz1eWZmtNV1hmJJCtiGveSqBJ8Hrt1gVUWxKJCFeo6USHNVJQ?cluster=devnet) |
| Real settle, 92 s later | [`3b7CmNs7...GuGyy7`](https://explorer.solana.com/tx/3b7CmNs7VSZyrNvdxZLg3MTRNF9r5psoKELP7aJdPr22BqBCVqHR1GCNjW19K7h7pZpJgfjeCbqPZ3JG32SuGyy7?cluster=devnet): funding charged 0.000001 USDC, position closed, margin returned |
| Program tests | 34, native Rust, [LiteSVM](https://github.com/LiteSVM/litesvm) against mainnet Token-2022 fixtures. They also pass against the bytes of the binary on chain |
| Server tests | 178 (`cd server && npm test`) |
| Web tests | 121 (`cd server && npm install`, then `cd web && npm install && npm test`) |

Every perpetual position is also listed on the [technical page](https://perqon.unitynodes.com/tech), read live from the desk.

## Try it

The instance with the Coingecko check is [perqon-lt.unitynodes.com](https://perqon-lt.unitynodes.com). The main site, [perqon.unitynodes.com](https://perqon.unitynodes.com), is the base desk without it.

**Without a wallet:** open the [price check page](https://perqon-lt.unitynodes.com/check), the [site](https://perqon-lt.unitynodes.com), the [desk page](https://perqon-lt.unitynodes.com/desk) (program accounts, which key can do what, limits, every finished position) and the [docs](https://perqon-lt.unitynodes.com/docs).

**With a wallet:**
1. Switch a Solana wallet that supports the Wallet Standard (for example Solflare) to devnet and get a little devnet SOL for fees at [faucet.solana.com](https://faucet.solana.com).
2. Press **Get test tokens** in the top bar. The desk mints test USDC and test xStocks to your wallet.
3. Open **Perp options** on [perqon-lt.unitynodes.com](https://perqon-lt.unitynodes.com/perpetual). The order form shows what the Coingecko check found. Pick a margin and leverage, and sign the one-time sign-in message (no fee). Then open, watch funding accrue and close.

## How Coingecko API is used

Perqon signs prices that open real positions, and it took them from one source: Jupiter. CoinGecko is the second source that has to agree before a new position opens.

For each of the nine xStocks, the desk:

1. **Finds the coin by mint address.** `/coins/list?include_platform=true` maps the Solana mint the desk prices to a CoinGecko coin id, so no ticker name is trusted.
2. **Reads the price and its update time.** `/simple/price?include_last_updated_at=true`.
3. **Reads exchange tickers.** `/coins/{id}/tickers`. The aggregated price is mostly decided by the same Solana pools Jupiter routes through, so on its own it is not an independent check. The desk also takes the median of centralized exchange tickers that are fresh, liquid and tight.
4. **Checks the volatility it prices with.** `/coins/{id}/market_chart?days=30`. Premiums start from the 30-day realized volatility of the Phoenix perp on the underlying stock; the desk sells above it (a markup and a floor) and buys at a separate jump-robust figure, neither of which is compared. The desk measures the same figure from CoinGecko's hourly prices of the token itself, and refuses to open when the two differ by more than 25%. On 10 December 2026 they were within 4% of each other on all five options markets.
5. **Reads how deep the price is.** `/onchain/networks/solana/tokens/{mint}/pools`. The desk price is a Jupiter route through Solana pools, so a thin pool is a price that one trade can push. The desk adds up the stock's pools against USDC, USDT and SOL (pools paired with memecoins or other stocks are left out) and refuses to open under $100,000. On 10 December 2026 the nine stocks held between about $590,000 and $3.5 million.

A new position is refused, with the reason shown to the user, when:

| Refusal | When |
|---|---|
| No data | CoinGecko has no price for the mint |
| Stale | The CoinGecko price is older than 300 s |
| Diverged | The desk price is more than 1.50% from the CoinGecko price |
| Exchanges not read | Tickers were never read, or the last read is older than 900 s |
| Exchanges diverged | The desk price is more than 1.50% from the exchange median |
| Volatility not read | The 30-day price history was never read, or the last read is older than 2 h |
| Volatility diverged | The desk's 30-day realized volatility is more than 25% away from CoinGecko's |
| Pools not read | The pool list was never read, or the last read is older than 900 s |
| Pools too thin | The pools against USDC, USDT and SOL hold less than $100,000 |

Closing, settling and funding are never blocked. A market with no usable exchange ticker is judged on the aggregated price alone, and the page says so.

![Price check page: desk price, CoinGecko price and exchange median for each xStock](docs/img/check-desktop.png)

<img src="docs/img/check-mobile-ticket.png" width="320" alt="The check result inside the order form, on a phone">

Both screenshots are live data from 10 December 2026, read with an Analyst-plan key. A refused market shows its reason in the same two places, and the signing request returns it.

Where to see it: each order form (perp option, options, earn) says whether the check passed and with what numbers, before anything is signed. The **Price check** page (`/check`) shows both references, the gaps, the venues, the volatility, the pool depth and the age of every read; `GET /api/coingecko` returns the same as JSON; `cd server && npm run guard` prints it for all nine markets from live data.

A separate instance of this branch runs at [perqon-lt.unitynodes.com](https://perqon-lt.unitynodes.com/check), apart from the main desk. The check is on there, with an Analyst-plan key held only on the server, for the five markets that desk lists.

Settings are in [`server/.env.example`](server/.env.example):

```
COINGECKO_PRO_API_KEY=
COINGECKO_DEMO_API_KEY=
COINGECKO_GUARD=
CG_MAX_DIVERGENCE_BPS=150
CG_MAX_AGE_S=300
CG_MAX_VOL_GAP_PCT=25
CG_MIN_POOL_LIQUIDITY_USD=100000
```

With `COINGECKO_GUARD` empty the check is required with a Pro key and off otherwise, because continuous polling does not fit the public or demo limits. `npm run guard` needs a key to give a usable answer (run here with an Analyst-plan key). Without one the pool endpoint answers 401 and the other reads are throttled, so every market is refused.

[Data by Coingecko API](https://www.coingecko.com/en/api).

## How Solana is used

- **The trade itself.** A native Solana program holds the margin, the pool and the perpetual book. A signed quote is verified by the Ed25519 precompile and read through the instructions sysvar, in the same transaction that moves the money.
- **The assets.** xStocks are Token-2022 tokens. The program reads the mint's pause flag and transfer hook before it fills an option. Perpetual options move USDC only, so there the desk checks both before it signs the quote.
- **The join with CoinGecko.** The check is matched by Solana mint address. The comparison runs on the desk before it signs, so a refused quote never reaches the chain. The program itself does not know about CoinGecko.

## Why Solana

- **One-transaction fills.** The Ed25519 precompile plus instruction introspection lets a signed off-chain quote and the on-chain trade travel in a single transaction of about one kilobyte.
- **Real stocks to deliver.** xStocks are Token-2022 tokens. The program reads them directly instead of mirroring prices.
- **Native venues.** Phoenix stock perps with on-chain builder fees (Flight), and Jupiter prices for the xStock share price and its UI multiplier.

## What is new in this hackathon, and what is not

**New for the Coingecko track (from 2026-12-10):** the CoinGecko price check and nothing else. That is `server/src/coingecko.ts`, `server/src/guard.ts`, `server/src/guard-check.ts`, `GET /api/coingecko`, the refusal on option and perpetual opens, the `/check` page, the check line in the order forms, its section on the landing page and in the docs, and the attribution line. The desk, the program and the site it plugs into already existed and were submitted to the Solana Perps and Prediction Markets hackathon. The on-chain program is unchanged.

**About the base project:** the repository's first commit is from 2026-12-03, after the Solana Foundation Perps and Prediction Markets hackathon opened (2026-12-01). Everything here was written during it: the Solana program, the quote introspection, the tranched pool, the perpetual-option book, the keeper, the indexer, the Phoenix and Jupiter integrations, the site and the tests.

Carried over from Vita, an earlier EVM version of the options desk by the same author (Base Sepolia, not part of this submission):
- the Black-Scholes pricing module and the US market calendar (`server/src/pricing.ts`, `server/src/calendar.ts`; the pricing file is copied unchanged);
- the implied-volatility floors for NVDA, AAPL, TSLA, MSFT and AMZN;
- the product idea and the visual language of the site.

The repository is still called `vita-solana` in places and some code identifiers still say Vita. The product is Perqon.

## AI assistance

Much of this code was written with Claude Code (Anthropic) under the authors' direction, and many commits in the history carry a `Co-Authored-By: Claude` trailer. The product decisions, the deployment and the live devnet runs are the authors'. The tests, the on-chain transactions and the binary hash above are there so you can check the result instead of taking our word for it.

## Honest limits

- Devnet only, test tokens only. Not audited. The program upgrade authority is a team key.
- The perpetual book is small and seeded by the team. It pays only what it holds.
- Prices come from a model. If the model is wrong, the book or the pool loses, and the first-loss tranche covers only up to its size.
- Phoenix perp orders from this desk are off until Perqon's builder code is registered with Phoenix.
- The desk can be offline. Then there are no new quotes and no early close. Exercise, settle and collect do not need the desk.

## Repository

| Path | What |
|---|---|
| `program/` | Native Solana program (Rust, pinocchio 0.9, no Anchor). Interface and account layouts: [`program/INTERFACE.md`](program/INTERFACE.md). Perpetual book: `program/src/perp.rs` |
| `server/` | Desk bot (Node 22, TypeScript): prices, volatility, signed quotes, keeper, indexer, HTTP API, Phoenix and Jupiter proxies. See [`server/README.md`](server/README.md) |
| `web/` | The site (Vite, vanilla JS, Wallet Standard). See [`web/README.md`](web/README.md) |
| `scripts/` | Build, tests, mainnet-clone fixtures, local validator, end-to-end scripts |
| `docs/` | Specification and deploy runbook (Ukrainian) |

### Run

- **CoinGecko check only:** `cd server && npm install && COINGECKO_PRO_API_KEY=<your key> npm run guard`. It reads live prices, tickers and 30-day history for the nine xStocks and prints each verdict. No wallet and no Solana key is needed. A CoinGecko key is: without one the pool endpoint answers 401 and every market is refused.
- **Site:** `cd web && npm install && npm run build` (`npm run dev` for development). Network and RPC are set with `VITE_` variables, see [`web/README.md`](web/README.md).
- **Desk server:** `cd server && npm install && npm start`, configured through `server/.env` (copy `server/.env.example`). Needs Node 22.13 or newer.
- **Program:** build with `cargo build-sbf --arch v3` (devnet refuses older SBPF versions). Tests need the mainnet fixtures from `scripts/fixtures.sh`, then `VITA_FIXTURES=<fixtures dir> VITA_SO=<path to the built .so> cargo test --test vita`. The scripts in `scripts/` use the author's WSL layout and are a reference for the exact steps.
- **Deploy:** `docs/05_ДЕПЛОЙ.md`.

## License

[MIT](LICENSE).
