import { api } from './api.js';
import { esc } from './format.js';
import { ticketLine, lineHtml } from './cg-guard.js';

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
    const html = lineHtml(line, esc);
    if (this.innerHTML !== html) this.innerHTML = html;
  }
}

customElements.define('cg-line', CgLine);
