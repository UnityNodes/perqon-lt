# A second opinion before every quote: a CoinGecko price check for tokenized-stock options on Solana

*Written 19 December 2026. Code shown is from commit `f5a93c4` of [perqon-lt](https://github.com/UnityNodes/perqon-lt). We built this for the CoinGecko x Superteam Long Tail hackathon, and this post is our entry in its bonus bounty. CoinGecko sponsors both.*

Perqon is an options desk for tokenized stocks (xStocks) on Solana. The desk signs a price, and one transaction verifies that signature and moves USDC. A signed price is money, and ours came from a single source, Jupiter. So before the desk signs a quote that opens a new position, it asks CoinGecko whether it agrees. This is what that check looks like, what surprised us while building it, and where it stops.

Here is one verdict, as the desk returned it for NVDAx on 19 December 2026 at 10:24 UTC (trimmed):

```json
{
  "symbol": "NVDAx",
  "deskUsd": 141.42,
  "verdict": {
    "ok": true,
    "code": "ok",
    "aggregate": { "usd": 141.32, "ageS": 19, "bps": 7 },
    "cex": { "usd": 141.435, "venues": 10, "bps": 1 },
    "vol": { "desk": 0.944, "cg": 0.902, "gapPct": 4.7 },
    "liquidity": { "usd": 4078494 }
  }
}
```

The desk price is 7 basis points from CoinGecko's aggregated price and 1 from the median of ten exchanges. Its 30-day volatility is 4.7% away from CoinGecko's, and the Solana pools behind the price hold about $4.1 million. The rest of this post explains where each of those four numbers comes from and what happens when one of them is bad.

![Cover: a second opinion before every quote](https://raw.githubusercontent.com/UnityNodes/perqon-lt/main/docs/img/lt-cover.png)

## What runs before a new position opens

![One NVDAx verdict read by read: the five CoinGecko reads, what each returned and the limit it is held to](https://raw.githubusercontent.com/UnityNodes/perqon-lt/main/docs/img/lt-gates.png)

Any failed read refuses the quote, and the user sees the reason before signing anything. Closing a position, settling and funding are never blocked by it, because a broken feed should not trap someone in a trade.

The price of that design is that the check lives off chain. The program does not know about CoinGecko, so users trust the desk to apply it. We say so in the README.

![The price check page: for each xStock the desk price, the CoinGecko price, the exchange median and the verdict](https://raw.githubusercontent.com/UnityNodes/perqon-lt/main/docs/img/check-desktop.png)

The same numbers appear in the order form before anything is signed:

![The check result inside the order form on a phone](https://raw.githubusercontent.com/UnityNodes/perqon-lt/main/docs/img/check-mobile-ticket.png)

## Match by mint address

We did not want "NVDAx" on our desk to be matched to "nvidia-xstock" by name. `/coins/list?include_platform=true` returns the contract address of each coin per chain, so the desk maps the Solana mint it prices to a CoinGecko coin id and nothing else. If there is no match, there is no quote.

One detail of our setup: the demo runs on devnet with test tokens, while prices come from mainnet. The lookup therefore uses the real mainnet xStock mint, not the devnet one. It found all nine stocks we track.

## The aggregated price shares its source with ours

The first read is `/simple/price`, which returns a price and a `last_updated_at`. We refuse when it is older than 300 seconds.

The weakness shows when you ask what that price is made of. For these tokens CoinGecko's aggregate is mostly decided by the same Solana pools that Jupiter routes through. If a pool is pushed, both of our sources move together and agree on a wrong number. Two feeds that read the same pools are one opinion.

So the desk also reads `/coins/{id}/tickers` and builds a second reference from centralized exchanges only:

```ts
export const isCentralized = (t: { base: string }) => t.base.length < 20;

export function cexReference(tickers: CexTicker[], nowS: number, limits: GuardLimits = GUARD_LIMITS): CexReference | null {
  const usable = tickers.filter((t) =>
    isCentralized(t) && !t.stale && !t.anomaly && positive(t.usd)
    && nowS - t.tradedAt <= limits.maxCexAgeS
    && t.volumeUsd >= limits.minCexVolumeUsd
    && (t.spreadPct === null || t.spreadPct <= limits.maxCexSpreadPct));
  if (!usable.length) return null;
  return { usd: median(usable.map((t) => t.usd)), venues: [...new Set(usable.map((t) => t.venue))] };
}
```

`median` and `positive` are two small helpers from the same file, left out here. CoinGecko lists DEX pool tickers in the same response, and their `base` is a contract address. A Solana address is 32 to 44 characters and an exchange symbol is short, so the length test drops the pool tickers. It is a rough rule, and a symbol of 20 characters or more would be dropped too. What remains must have traded within 15 minutes, carry at least $10,000 of volume and have a spread of at most 2%. The desk refuses when its price is more than 1.5% from the median.

How many venues survive varies by stock. On 19 December it ranged from two for SPYx to twelve for TSLAx. A stock with no usable exchange ticker is judged on the aggregate alone, and the check page says so.

## Volatility is a price too

Option premiums start from volatility, so a wrong volatility is a wrong price. The desk measures 30-day realized volatility from the Phoenix perp on the underlying stock. We compute the same figure from CoinGecko's hourly history of the token (`/coins/{id}/market_chart`, 30 days). The desk refuses to open when the two differ by more than 25%.

On 10 December 2026 they were within 4% of each other on all five options markets. On 19 December the widest gap was AAPLx at 5.5%, still far from the limit.

![For each of the five markets, the price gap to CoinGecko, the gap to exchanges and the volatility gap, as a share of the refusal limit](https://raw.githubusercontent.com/UnityNodes/perqon-lt/main/docs/img/lt-gaps.png)

The chart shows all five public-desk markets on one read. We have not measured how often the limits would trip over a longer period, so 1.5% and 25% are our starting values.

## Pool depth: how hard one trade can push the price

The desk price is a Jupiter route through Solana pools, and a thin pool is a price that one trade can move. CoinGecko's onchain endpoint (`/onchain/networks/solana/tokens/{mint}/pools`) lists the pools for a token with their reserves in USD. The desk adds up the pools where the stock is paired with USDC, USDT or SOL and refuses to open below $100,000. Pools against memecoins or other stocks are left out, because their reserves say little about how a USD trade would fill.

On 10 December the nine stocks held between about $590,000 and $3.5 million. On 19 December the five public-desk stocks held between $606,000 (AAPLx) and $4.1 million (NVDAx), as the left chart below shows. The limit is a setting, `CG_MIN_POOL_LIQUIDITY_USD`.

## Fail closed, and budget the calls

A missing read is a refusal. If the desk treated silence as fine, the check would fail open exactly when it was needed. Each read has an age limit: 300 seconds for the price, 15 minutes for tickers and pools, two hours for history. The last good value counts until its limit passes, then new positions stop.

That is an availability cost we accepted. A long outage on any of the five reads blocks new positions on the affected markets.

The desk polls on a schedule instead of calling CoinGecko inside a quote request. With the Analyst-plan key it reads prices every 30 seconds, tickers every 2 minutes, pools every 5 minutes and history every 30 minutes. For the five markets on the public desk that is about 8,160 calls a day, computed from those intervals.

![Left: Solana pool depth behind each desk price against the $100,000 minimum. Right: CoinGecko calls per day by endpoint](https://raw.githubusercontent.com/UnityNodes/perqon-lt/main/docs/img/lt-depth-calls.png)

Tickers are the largest line, because that endpoint takes one call per coin. If you add a market, tickers are the cost that grows fastest.

Without a key the check does not work. The pools endpoint answers 401, the other reads are throttled, and every market is refused. A keyless run of our check script took 649 seconds to refuse all nine stocks. The desk therefore requires the check only when a key for CoinGecko's paid API is configured.

## What I would tell someone starting out

1. Match assets by contract address from the first line of code.
2. Ask what each of your independent sources is made of. If two feeds read the same pools, you have one.
3. Treat every input to a price as a price, volatility included, and give each one a second source.
4. Decide what a missing read means before you write the happy path. We chose refusal.
5. Work out the daily call count from your poll intervals before you pick a plan.
6. Show the reason for a refusal. Our order form prints the numbers behind the verdict, and the same data is at `/api/coingecko`.

## Limits and what we have not tested

The desk runs on devnet with test tokens and has no real users, so we cannot say how these thresholds behave under real flow. The refusal paths are covered by unit tests with synthetic data (178 server tests). In the live reads we took for this post every market passed, and we have not studied how often a real market would trip a limit.

CoinGecko is one data family, so a check against it shares failures with it. The 1.5% and 25% limits are ours and will need tuning. The check is off chain, so the program trusts the desk to apply it.

## Try it

- Live price check: https://perqon-lt.unitynodes.com/check. It runs on a hackathon key that ends on 31 December 2026, after which the check is switched off. The screenshots above show it as it ran.
- Code and README: https://github.com/UnityNodes/perqon-lt
- Demo video: https://x.com/UnityNodes/status/2131770485625262243

Data by [Coingecko API](https://www.coingecko.com/en/api).
