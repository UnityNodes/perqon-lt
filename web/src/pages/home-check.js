import { api } from '../lib/api.js';
import { esc } from '../lib/format.js';
import { marketCards, summary } from '../lib/cg-guard.js';

const STATE = { open: ['up', 'Passes'], refused: ['down', 'Refused'], off: ['', 'Not checked'] };
const sum = document.getElementById('cgSum');
const table = document.getElementById('cgTable');

const row = (c) => `<tr><th scope="row">${esc(c.symbol)}</th><td>${c.desk}</td><td>${c.aggregate ? c.aggregate.price : '-'}</td><td>${c.aggregate ? c.aggregate.gap : '-'}</td><td class="${STATE[c.state][0]}">${STATE[c.state][1]}</td></tr>`;

async function load() {
  try {
    const snap = await api.coingecko();
    sum.textContent = summary(snap);
    table.tBodies[0].innerHTML = marketCards(snap, Math.floor(Date.now() / 1000)).map(row).join('');
    table.hidden = false;
  } catch {
    sum.textContent = 'The desk is not answering, so no check results are shown.';
    table.hidden = true;
  }
}

if (sum && table) {
  load();
  setInterval(() => document.hidden || load(), 30000);
}
