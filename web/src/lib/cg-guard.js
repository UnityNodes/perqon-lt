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
    const { aggregate, cex, vol, ok, reason } = m.verdict;
    return {
      symbol: m.symbol,
      coinId: m.coinId,
      state: off ? 'off' : ok ? 'open' : 'refused',
      reason: off ? null : reason,
      desk: money(m.deskUsd),
      aggregate: aggregate ? { price: money(aggregate.usd), gap: percent(aggregate.bps), read: since(m.priceFetchedAt, nowS) } : null,
      exchanges: cex ? { price: money(cex.usd), gap: percent(cex.bps), venues: cex.venues.join(', '), read: since(m.tickersFetchedAt, nowS) } : null,
      vol: vol ? { desk: `${(vol.desk * 100).toFixed(1)}%`, cg: `${(vol.cg * 100).toFixed(1)}%`, gap: `${vol.gapPct.toFixed(1)}%` } : null,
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
  return `${open} of ${snap.markets.length} markets can open a new position.`;
}
