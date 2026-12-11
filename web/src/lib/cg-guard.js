const money = (x) => (Number.isFinite(x) ? `$${x.toFixed(2)}` : '-');
const percent = (bps) => `${(bps / 100).toFixed(2)}%`;
const since = (at, nowS) => {
  if (!at) return 'not read yet';
  const s = Math.max(0, Math.floor(nowS - at));
  return s < 60 ? `${s} s ago` : `${Math.floor(s / 60)} min ago`;
};

export function marketCards(snap, nowS) {
  const off = snap.mode === 'off';
  return snap.markets.map((m) => {
    const { aggregate, cex, vol, liquidity, ok, reason } = m.verdict;
    return {
      symbol: m.symbol,
      coinId: m.coinId,
      state: off ? 'off' : ok ? 'open' : 'refused',
      reason: off ? null : reason,
      desk: money(m.deskUsd),
      aggregate: aggregate ? { price: money(aggregate.usd), gap: percent(aggregate.bps), read: since(m.priceFetchedAt, nowS) } : null,
      exchanges: cex ? { price: money(cex.usd), gap: percent(cex.bps), venues: cex.venues.join(', '), read: since(m.tickersFetchedAt, nowS) } : null,
      vol: vol ? { desk: `${(vol.desk * 100).toFixed(1)}%`, cg: `${(vol.cg * 100).toFixed(1)}%`, gap: `${vol.gapPct.toFixed(1)}%` } : null,
      iv: m.deskIv ? { sells: `${(m.deskIv.ask * 100).toFixed(1)}%`, buys: `${(m.deskIv.bid * 100).toFixed(1)}%` } : null,
      liquidity: liquidity ? `$${Math.round(liquidity.usd).toLocaleString('en-US')}` : null,
      noExchanges: cex ? null : m.tickersFetchedAt ? 'No exchange ticker is fresh and liquid enough.' : 'Exchange tickers are not read yet.',
    };
  });
}

export function errorNote(error) {
  if (!error) return null;
  return error.includes('429') ? 'CoinGecko is rate limiting this desk.' : 'The last CoinGecko read failed.';
}

export function summary(snap) {
  if (snap.mode === 'off') return 'The CoinGecko check is off on this server.';
  const open = snap.markets.filter((m) => m.verdict.ok).length;
  return `${open} of ${snap.markets.length} markets pass the CoinGecko check.`;
}

const shortUsd = (x) => (x >= 1e6 ? `$${(x / 1e6).toFixed(1)}M` : `$${Math.round(x / 1e3)}k`);

export function ticketLine(snap, symbol) {
  const m = snap && snap.mode !== 'off' ? snap.markets.find((x) => x.symbol === symbol) : null;
  if (!m) return null;
  const { ok, reason, aggregate, vol, liquidity } = m.verdict;
  if (!ok) return { ok, text: reason };
  const parts = [
    aggregate && `price gap ${percent(aggregate.bps)}`,
    vol && `volatility gap ${vol.gapPct.toFixed(1)}%`,
    liquidity && `pools ${shortUsd(liquidity.usd)}`,
  ];
  return { ok, text: parts.filter(Boolean).join(', ') };
}

export const isRefusal = (reason) => !!reason?.startsWith('CoinGecko check:');

export const shortReason = (reason, short) => (isRefusal(reason) ? short : reason);

const CREDIT = '<a class="cg-credit-line" href="https://www.coingecko.com/en/api" target="_blank" rel="noopener noreferrer">Data by Coingecko API</a>';

export function lineHtml(line, esc) {
  if (!line) return '';
  const body = line.ok
    ? `<a href="/check">CoinGecko check passed</a>: ${esc(line.text)}.`
    : `${esc(line.text)} <a href="/check">Details</a>`;
  return body + CREDIT;
}
