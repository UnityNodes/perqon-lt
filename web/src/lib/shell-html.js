// Static markup of the app shell: top bar with the menus, the market bar, the ticker strip and
// the mobile tab bar. vite.config.js injects it into every app page at build time, so the shell is in
// the HTML before any script runs.
// Plain ES module with no browser APIs: it runs inside the Vite config under Node.

export const LOGO = `<img class="logo" src="/logo.png" width="28" height="28" alt="">`;

export const NAV = [
  { group: 'Trade', items: [['perpetual', 'Perp options'], ['options', 'Options']] },
  { group: 'Earn', items: [['earn', 'Covered calls and puts'], ['pool', 'Pool']] },
  { group: 'You', items: [['portfolio', 'Portfolio'], ['leaderboard', 'Leaderboard'], ['invite', 'Invite']] },
  { group: 'Desk', items: [['desk', 'Transparency'], ['check', 'Price check'], ['demo', 'Demo'], ['docs', 'Docs']] },
];

// 24px line icons, drawn for Vita
const ICON = {
  earn: '<path d="M12 21V11"/><path d="M12 13c0-4 3-6 7-6 0 4-3 6-7 6z"/><path d="M12 15c0-3-2-5-6-5 0 3 2 5 6 5z"/>',
  pool: '<path d="M12 3c3.5 4 6 7 6 10a6 6 0 0 1-12 0c0-3 2.5-6 6-10z"/>',
  desk: '<path d="M12 3l8 3v6c0 4.5-3.2 7.8-8 9-4.8-1.2-8-4.5-8-9V6z"/><path d="M9 12l2.2 2.2L15.5 10"/>',
  check: '<path d="M4 8h13l-3-3"/><path d="M20 16H7l3 3"/>',
  demo: '<circle cx="12" cy="12" r="9"/><path d="M10 8.5l5.5 3.5-5.5 3.5z"/>',
  docs: '<path d="M6 3h9l4 4v14H6z"/><path d="M14 3v5h5"/><path d="M9 13h7M9 17h7"/>',
  faucet: '<circle cx="12" cy="12" r="8"/><path d="M12 8v6"/><path d="M9.5 11.5L12 14l2.5-2.5"/>',
};
const ico = (id) =>
  `<svg class="mi" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON[id] || ''}</svg>`;

/** Menus of the top bar: id, label and [page, title, one-line note]. */
const MENUS = [
  { id: 'earn', label: 'Earn', items: [
    ['earn', 'Covered calls and puts', 'The premium lands now'],
    ['pool', 'Pool', 'Deposit USDC, weekly epochs'],
  ] },
];
/** Plain links between the menus. */
const LINKS = [['portfolio', 'Portfolio'], ['leaderboard', 'Leaderboard'], ['invite', 'Invite']];
const MORE = { id: 'more', label: 'More', items: [
  ['desk', 'Transparency', 'Program, keys and limits'],
  ['check', 'Price check', 'The desk price against CoinGecko'],
  ['demo', 'Demo', 'The CoinGecko check in 90 seconds'],
  ['docs', 'Docs', 'Reference and risks'],
  ['pitch', 'Pitch video', 'A 28-second film'],
  ['tech', 'Under the hood', 'Quotes, funding and the evidence'],
] };

/** Devnet only: where a wallet gets the SOL for fees (the desk's own faucet hands out test tokens, not SOL). */
const FAUCET_URL = 'https://faucet.solana.com';
const isOutside = (id) => /^https:\/\//.test(id);
const moreOf = (network) => (network === 'devnet' ? { ...MORE, items: [...MORE.items, [FAUCET_URL, 'Faucet', 'Free devnet SOL for fees']] } : MORE);

const TABBAR = [['earn', 'Earn'], ['options', 'Options'], ['perpetual', 'Perp'], ['portfolio', 'Portfolio']];

/** The permanent label that tells devnet apart from the real thing. Nothing on mainnet. */
export const netTag = (network) =>
  network === 'devnet'
    ? '<span class="pill warn net-tag" title="Solana devnet. These are test tokens and have no value."><span class="net-text">Devnet</span></span>'
    : '';

/** Devnet only: where a wallet asks the desk for test tokens. Stays hidden until /api/config says the faucet is on. */
export const faucetButton = (network) =>
  network === 'devnet' ? '<button id="faucetBtn" class="btn btn-secondary btn-sm faucet-btn" type="button" hidden>Get test tokens</button>' : '';

const CHEV = '<svg class="chev" width="10" height="6" viewBox="0 0 10 6" aria-hidden="true"><path d="M1 1l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';

const link = (page, id, label) =>
  isOutside(id)
    ? `<a href="${id}" target="_blank" rel="noopener noreferrer">${label}</a>`
    : `<a href="/${id}"${page === id ? ' aria-current="page"' : ''}>${label}</a>`;

const menu = (page, m) => {
  const on = m.items.some(([id]) => id === page);
  // a menu left with one entry is just that link
  if (m.items.length === 1) return `<a class="nav-a" href="/${m.items[0][0]}"${on ? ' aria-current="page"' : ''}>${m.items[0][1]}</a>`;
  return `<div class="nav-grp" data-menu>
        <button class="nav-btn" type="button" aria-expanded="false" aria-haspopup="true" aria-controls="menu-${m.id}"${on ? ' aria-current="page"' : ''}>${m.label}${CHEV}</button>
        <div class="mega" id="menu-${m.id}">
          ${m.items.map(([id, title, note]) => `<a href="${isOutside(id) ? id : `/${id}`}"${isOutside(id) ? ' target="_blank" rel="noopener noreferrer"' : page === id ? ' aria-current="page"' : ''}><span class="mi-tile">${ico(isOutside(id) ? 'faucet' : id)}</span><span class="mi-txt"><b>${title}</b><span>${note}</span></span></a>`).join('')}
        </div>
      </div>`;
};

/** `network` is 'mainnet' (default) or 'devnet'; vite.config.js passes the build's VITE_NETWORK. */
const FILMS = ['pitch', 'tech'];
const withFilms = (items, films) => (films ? items : items.filter(([id]) => !FILMS.includes(id)));

export function shellStart(page, { network = 'mainnet', films = true } = {}) {
  const menus = MENUS;
  return `<a class="skip" href="#main">Skip to content</a>
<div class="shell" data-page="${page}">
  <header class="topbar">
    <a class="brand" href="/" aria-label="Perqon home">${LOGO}<span>Perqon</span></a>
    <nav class="main-nav" aria-label="App">
      <a class="nav-a" href="/perpetual"${page === 'perpetual' ? ' aria-current="page"' : ''}>Perp options</a>
      <a class="nav-a" href="/options"${page === 'options' ? ' aria-current="page"' : ''}>Options</a>
      ${menus.map((m) => menu(page, m)).join('\n      ')}
      ${LINKS.map(([id, l]) => `<a class="nav-a" href="/${id}"${page === id ? ' aria-current="page"' : ''}>${l}</a>`).join('\n      ')}
      ${menu(page, { ...moreOf(network), items: withFilms(moreOf(network).items, films) })}
    </nav>
    <span class="top-sp"></span>${netTag(network)}${faucetButton(network)}
    <div class="top-wallet">
      <button id="walletBtn" class="btn btn-secondary btn-sm wallet-btn" type="button">Connect wallet</button>
    </div>
  </header>
  <div class="mbar">
    <div class="mkt">
      <button id="mktBtn" class="mkt-btn" type="button" aria-haspopup="listbox" aria-expanded="false">
        <span id="mktIcon" class="tki-slot"></span>
        <span id="mktSym" class="mkt-sym">Market</span>
        <svg width="10" height="6" viewBox="0 0 10 6" aria-hidden="true"><path d="M1 1l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.5"/></svg>
      </button>
      <span id="mktPrice" class="mkt-price num"></span>
      <span id="mktChg" class="mkt-chg num"></span>
    </div>
  </div>
  <div class="content">
    <div id="banner" class="banner" role="status" hidden></div>`;
}

export function shellEnd(page, { network = 'mainnet', films = true } = {}) {
  const tabs = TABBAR;
  const nav = NAV.map((g) => ({ ...g, items: [...withFilms(g.items, films)] }));
  if (network === 'devnet') nav.find((g) => g.group === 'Desk')?.items.push([FAUCET_URL, 'Faucet']);
  const more = !tabs.some(([id]) => id === page);
  return `
    <p class="cg-credit"><a href="https://www.coingecko.com/en/api" target="_blank" rel="noopener noreferrer">Data by Coingecko API</a><a href="/check">Price check</a></p>
  </div>
  <footer class="ticker" aria-label="Markets">
    <span class="tk-state" id="tkState"><i class="tk-dot"></i><span>Checking</span></span>
    <div class="tk-track" id="tkTrack" tabindex="-1"></div>
  </footer>
</div>
<nav class="tabbar" aria-label="App">
  ${tabs.map(([id, l]) => link(page, id, l)).join('')}
  <button id="moreBtn" type="button" class="tabbar-more"${more ? ' aria-current="page"' : ''} aria-expanded="false" aria-controls="moreSheet">More</button>
</nav>
<div id="moreSheet" class="more-sheet" hidden>
  <div class="more-inner">
    ${nav.map((g) => `<div class="side-group"><p class="side-label">${g.group}</p>${g.items.map(([id, l]) => link(page, id, l)).join('')}</div>`).join('')}
    <button id="moreClose" type="button" class="btn btn-secondary btn-block">Close</button>
  </div>
</div>
<div id="toasts" class="toasts" aria-live="polite"></div>`;
}
