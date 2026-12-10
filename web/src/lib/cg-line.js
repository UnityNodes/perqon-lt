import { api } from './api.js';
import { esc } from './format.js';
import { ticketLine } from './cg-guard.js';

const shown = new Set();
let snap = null;
let timer = null;

async function load() {
  try {
    snap = await api.coingecko();
  } catch {
    snap = null;
  }
  shown.forEach((el) => el.draw());
}

class CgLine extends HTMLElement {
  static observedAttributes = ['symbol'];

  connectedCallback() {
    shown.add(this);
    this.draw();
    if (timer) return;
    load();
    timer = setInterval(() => document.hidden || load(), 30000);
  }

  disconnectedCallback() {
    shown.delete(this);
  }

  attributeChangedCallback() {
    this.draw();
  }

  draw() {
    const line = ticketLine(snap, this.getAttribute('symbol'));
    this.hidden = !line;
    this.classList.toggle('refused', !!line && !line.ok);
    const html = !line ? '' : line.ok
      ? `<a href="/check">CoinGecko check passed</a>: ${esc(line.text)}.`
      : `${esc(line.text)} <a href="/check">Details</a>`;
    if (this.innerHTML !== html) this.innerHTML = html;
  }
}

customElements.define('cg-line', CgLine);
