// Petits outils d'interface. Aucun innerHTML : tout le texte passe par textContent / createTextNode (pas de XSS).
import { clock } from './api.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

function append(el, children) {
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
}

export function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else if (k === 'value') el.value = v;
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  append(el, children);
  return el;
}

// Remplace le contenu d'un élément. Contrairement à replaceChildren natif, ignore null / undefined / false
// (sinon le navigateur écrit le mot « null » dans la page).
export function fill(el, ...children) {
  el.replaceChildren(...children.flat(Infinity)
    .filter((c) => c !== null && c !== undefined && c !== false)
    .map((c) => (c instanceof Node ? c : document.createTextNode(String(c)))));
  return el;
}

export function svg(tag, attrs = {}, ...children) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) if (v !== undefined && v !== null) el.setAttribute(k, String(v));
  append(el, children);
  return el;
}

// ------------------------------------------------------------------ formats
const nf = new Intl.NumberFormat('fr-FR');
export const fmt = (n) => nf.format(n).replace(/[  ]/g, ' ');
export const money = (n) => `${fmt(n)} FCFA`;
const TZ = 'Africa/Dakar';
export const fmtTime = (ms) => new Date(ms).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit', timeZone: TZ });
export const fmtDateTime = (ms) =>
  new Date(ms).toLocaleString('fr-FR', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: TZ });
export const fmtDay = (ms) => new Date(ms).toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: TZ });
export const todayIso = () => new Date(clock.now()).toISOString().slice(0, 10);
export const mmss = (sec) => `${Math.floor(sec / 60)}:${String(Math.floor(sec % 60)).padStart(2, '0')}`;

// ------------------------------------------------------------------ icônes (traits simples, 24 × 24)
const ICONS = {
  home: [['path', { d: 'M3 11l9-8 9 8M5 10v10h14V10' }]],
  plus: [['circle', { cx: 12, cy: 12, r: 9 }], ['path', { d: 'M12 8v8M8 12h8' }]],
  list: [['path', { d: 'M4 6h16M4 12h16M4 18h10' }]],
  user: [['circle', { cx: 12, cy: 8, r: 4 }], ['path', { d: 'M4 21c0-4.4 3.6-7 8-7s8 2.6 8 7' }]],
  pump: [['path', { d: 'M4 21V5a2 2 0 012-2h6a2 2 0 012 2v16M2 21h14' }], ['path', { d: 'M7 7h4v3H7zM14 9h2.5a1.5 1.5 0 011.5 1.5V16a1.5 1.5 0 003 0V8l-3-3' }]],
  cash: [['rect', { x: 3, y: 6, width: 18, height: 12, rx: 2 }], ['circle', { cx: 12, cy: 12, r: 2.5 }]],
  userplus: [['circle', { cx: 10, cy: 8, r: 4 }], ['path', { d: 'M2 21c0-4 3.6-6.5 8-6.5M18 8v6M15 11h6' }]],
  check: [['circle', { cx: 12, cy: 12, r: 9 }], ['path', { d: 'M8 12.5l3 3 5-6' }]],
  clock: [['circle', { cx: 12, cy: 12, r: 9 }], ['path', { d: 'M12 7v5l3 2' }]],
  lock: [['rect', { x: 5, y: 11, width: 14, height: 10, rx: 2 }], ['path', { d: 'M8 11V8a4 4 0 018 0v3' }]],
  chart: [['path', { d: 'M4 20V10M10 20V4M16 20v-8M2 20h20' }]],
  logout: [['path', { d: 'M9 21H5a2 2 0 01-2-2V5a2 2 0 012-2h4M16 17l5-5-5-5M21 12H9' }]],
  shield: [['path', { d: 'M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z' }]],
  download: [['path', { d: 'M12 4v11M7 11l5 5 5-5M5 20h14' }]],
  close: [['path', { d: 'M6 6l12 12M18 6L6 18' }]],
  refresh: [['path', { d: 'M20 11a8 8 0 10-2.3 5.7M20 4v7h-7' }]],
  back: [['path', { d: 'M15 5l-7 7 7 7' }]],
  users: [['circle', { cx: 9, cy: 8, r: 3.5 }], ['path', { d: 'M2 20c0-3.8 3.1-6 7-6s7 2.2 7 6M16 4.5a3.5 3.5 0 010 7M18 14.3c2.3.6 4 2.3 4 5.7' }]],
  warn: [['path', { d: 'M12 3l10 18H2z' }], ['path', { d: 'M12 10v5M12 18v.01' }]],
  bell: [['path', { d: 'M6 9a6 6 0 0112 0c0 6 2.5 7.5 2.5 7.5h-17S6 15 6 9zM10 20a2 2 0 004 0' }]],
  pin: [['path', { d: 'M12 21s7-6.2 7-11.5a7 7 0 10-14 0C5 14.8 12 21 12 21z' }], ['circle', { cx: 12, cy: 9.5, r: 2.5 }]],
  gift: [['rect', { x: 3, y: 8, width: 18, height: 4, rx: 1 }], ['path', { d: 'M5 12v8h14v-8M12 8v12M12 8C9.5 8 8 7 8 5.5S9.5 3 12 8c2.5-5 4-3.5 4-2.5S14.5 8 12 8z' }]],
  flag: [['path', { d: 'M5 21V4M5 4h12l-2.5 4L17 12H5' }]],
  phone: [['path', { d: 'M5 4h4l2 5-2.5 1.5a11 11 0 005 5L15 13l5 2v4a2 2 0 01-2 2A15 15 0 013 6a2 2 0 012-2z' }]],
};

export function icon(name, size = 24) {
  const s = svg('svg', {
    viewBox: '0 0 24 24', width: size, height: size, fill: 'none', stroke: 'currentColor', 'stroke-width': 2,
    'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true', focusable: 'false', class: 'icon',
  });
  for (const [tag, attrs] of ICONS[name] ?? []) s.append(svg(tag, attrs));
  return s;
}

// ------------------------------------------------------------------ afficheur à 7 segments (comme une pompe)
const DW = 14, DH = 25, T = 3.4, G = 0.6, ADV = 3.4, SPACE = 7, SKEW = 0.1;
const hexH = (yc) => {
  const x1 = T / 2 + G, x2 = DW - T / 2 - G;
  return [[x1, yc], [x1 + T / 2, yc - T / 2], [x2 - T / 2, yc - T / 2], [x2, yc], [x2 - T / 2, yc + T / 2], [x1 + T / 2, yc + T / 2]];
};
const hexV = (xc, y1, y2) => [[xc, y1], [xc + T / 2, y1 + T / 2], [xc + T / 2, y2 - T / 2], [xc, y2], [xc - T / 2, y2 - T / 2], [xc - T / 2, y1 + T / 2]];
const SEG = {
  a: hexH(T / 2), g: hexH(DH / 2), d: hexH(DH - T / 2),
  f: hexV(T / 2, T / 2 + G, DH / 2 - G), b: hexV(DW - T / 2, T / 2 + G, DH / 2 - G),
  e: hexV(T / 2, DH / 2 + G, DH - T / 2 - G), c: hexV(DW - T / 2, DH / 2 + G, DH - T / 2 - G),
};
const LIT = { 0: 'abcdef', 1: 'bc', 2: 'abdeg', 3: 'abcdg', 4: 'bcfg', 5: 'acdfg', 6: 'acdefg', 7: 'abc', 8: 'abcdefg', 9: 'abcdfg', '-': 'g' };
const pathOf = (names, dx) =>
  [...names].map((n) => `M${SEG[n].map(([x, y]) => `${(x + dx).toFixed(2)} ${y.toFixed(2)}`).join('L')}Z`).join('');

export function sevenSeg(text, label, align = 'xMaxYMid') {
  const str = String(text);
  let x = 0;
  let ghost = '';
  let lit = '';
  for (const ch of str) {
    if (ch === ' ' || ch === ' ' || ch === ' ') { x += SPACE; continue; }
    if (!(ch in LIT)) continue;
    ghost += pathOf('abcdefg', x);
    lit += pathOf(LIT[ch], x);
    x += DW + ADV;
  }
  const width = Math.max(x - ADV, DW) + DH * SKEW;
  return svg(
    'svg',
    { viewBox: `0 0 ${width.toFixed(2)} ${DH}`, preserveAspectRatio: `${align} meet`, role: 'img', 'aria-label': label ?? str, class: 'seg' },
    svg('g', { transform: `translate(${(DH * SKEW).toFixed(2)} 0) skewX(-5.7)` },
      svg('path', { d: ghost, class: 'seg__off' }), svg('path', { d: lit, class: 'seg__on' })),
  );
}

// Afficheur de montant : l'ancien chiffre « défile » jusqu'au nouveau (une seule animation dans toute l'application).
export function balanceLcd(value, { small = false, unit = 'FCFA' } = {}) {
  const box = h('div', { class: `lcd${small ? ' lcd--sm' : ''}` });
  const unitEl = unit ? h('span', { class: 'lcd__unit' }, unit) : null;
  let shown = value;
  const spoken = unit === 'FCFA' ? 'francs CFA' : unit ?? ''; // lecteur d'écran : « 12 points », « 5 000 francs CFA »
  const draw = (n) => { shown = n; fill(box, sevenSeg(fmt(n), `${fmt(n)} ${spoken}`.trim()), unitEl ?? ''); };
  draw(value);
  return {
    el: box,
    set(n) { draw(n); },
    tickTo(n, ms = 900) {
      const from = shown;
      if (from === n) return;
      if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) { draw(n); return; }
      const t0 = performance.now();
      const step = (t) => {
        const p = Math.min(1, (t - t0) / ms);
        draw(Math.round(from + (n - from) * (1 - (1 - p) ** 3)));
        if (p < 1) requestAnimationFrame(step);
      };
      requestAnimationFrame(step);
    },
  };
}

export function codeLcd(code) {
  const c = String(code).replace(/\D/g, '');
  return h('div', { class: 'lcd lcd--code' }, sevenSeg(`${c.slice(0, 4)} ${c.slice(4)}`, `Code ${c.split('').join(' ')}`, 'xMidYMid'));
}

// ------------------------------------------------------------------ composants
export function button(label, { variant = 'sea', block = false, small = false, onClick, type = 'button', iconName, disabled = false } = {}) {
  const b = h('button', { type, class: ['btn', `btn--${variant}`, block && 'btn--block', small && 'btn--sm'].filter(Boolean).join(' ') },
    iconName && icon(iconName, 22), h('span', {}, label));
  b.disabled = disabled;
  if (onClick) {
    b.addEventListener('click', async (e) => {
      if (b.disabled) return;
      b.disabled = true;
      b.setAttribute('aria-busy', 'true');
      try { await onClick(e); } finally { b.disabled = false; b.removeAttribute('aria-busy'); }
    });
  }
  return b;
}

let uid = 0;
export function field(label, input, hint) {
  const id = `f${++uid}`;
  input.id = id;
  return h('div', { class: 'field' }, h('label', { for: id }, label), input, hint && h('p', { class: 'hint' }, hint));
}

export function textInput({ type = 'text', placeholder = '', inputmode, autocomplete = 'off', maxlength, value } = {}) {
  return h('input', { class: 'input', type, placeholder, inputmode, autocomplete, maxlength, value, spellcheck: 'false', autocapitalize: 'off' });
}

export function moneyInput({ placeholder = '0', onChange } = {}) {
  const input = h('input', { class: 'input input--num', type: 'text', inputmode: 'numeric', autocomplete: 'off', placeholder, enterkeyhint: 'done' });
  const read = () => Number(input.value.replace(/\D/g, '') || 0);
  input.addEventListener('input', () => {
    const d = input.value.replace(/\D/g, '').slice(0, 9);
    input.value = d ? fmt(Number(d)) : '';
    onChange?.(read());
  });
  return { input, get value() { return read(); }, set(v) { input.value = v ? fmt(v) : ''; onChange?.(read()); } };
}

export function digitsInput({ length, group = 0, placeholder = '', autocomplete = 'off', onChange } = {}) {
  const input = h('input', { class: 'input input--num input--code', type: 'text', inputmode: 'numeric', autocomplete, placeholder, enterkeyhint: 'done' });
  const read = () => input.value.replace(/\D/g, '');
  input.addEventListener('input', () => {
    const d = read().slice(0, length);
    input.value = group ? d.replace(new RegExp(`(\\d{${group}})(?=\\d)`, 'g'), '$1 ') : d;
    onChange?.(d);
  });
  return { input, get value() { return read(); }, clear() { input.value = ''; onChange?.(''); } };
}

export function chips(values, onPick) {
  const wrap = h('div', { class: 'chips', role: 'group' });
  for (const v of values) {
    const b = h('button', { type: 'button', class: 'chip', 'aria-pressed': 'false' }, fmt(v));
    b.addEventListener('click', () => { onPick(v); });
    wrap.append(b);
  }
  return wrap;
}

export function highlightChips(wrap, current) {
  for (const b of wrap.children) b.setAttribute('aria-pressed', String(Number(b.textContent.replace(/\D/g, '')) === current));
}

export function pill(text, kind = 'muted') {
  return h('span', { class: `pill pill--${kind}` }, text);
}

export function banner(kind, ...content) {
  return h('div', { class: `banner banner--${kind}`, role: kind === 'bad' ? 'alert' : undefined }, ...content);
}

export function toast(message, kind = '') {
  const box = document.getElementById('toasts');
  const t = h('div', { class: `toast${kind ? ` toast--${kind}` : ''}`, role: 'status' }, message);
  box.append(t);
  setTimeout(() => t.remove(), kind === 'bad' ? 7000 : 4500);
}

export function disposer() {
  const fns = [];
  return {
    add(fn) { fns.push(fn); },
    every(fn, ms) { const id = setInterval(fn, ms); fns.push(() => clearInterval(id)); return id; },
    after(fn, ms) { const id = setTimeout(fn, ms); fns.push(() => clearTimeout(id)); return id; },
    run() { while (fns.length) { try { fns.pop()(); } catch { /* ignoré */ } } },
  };
}

// ------------------------------------------------------------------ fenêtre (feuille du bas)
export function openSheet({ title, content, onClose, dismissible = true }) {
  const previous = document.activeElement;
  let closed = false;
  const body = h('div', { class: 'stack' }, content);
  const titleEl = h('h2', { class: 'sheet__title' }, title);
  const closeBtn = dismissible
    ? h('button', { class: 'iconbtn', type: 'button', 'aria-label': 'Fermer', onClick: () => ctl.close() }, icon('close'))
    : null;
  const sheet = h('div', { class: 'sheet', role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
    h('div', { class: 'sheet__head' }, titleEl, closeBtn), body);
  const scrim = h('div', { class: 'scrim' }, sheet);
  const onKey = (e) => { if (e.key === 'Escape' && dismissible) ctl.close(); };
  const ctl = {
    el: body,
    setContent(node) { fill(body, node); },
    setTitle(t) { titleEl.textContent = t; sheet.setAttribute('aria-label', t); },
    close() {
      if (closed) return;
      closed = true;
      document.removeEventListener('keydown', onKey);
      scrim.remove();
      if (!document.querySelector('.scrim')) document.body.classList.remove('noscroll');
      if (previous && previous.isConnected) previous.focus?.();
      onClose?.();
    },
  };
  document.addEventListener('keydown', onKey);
  document.body.append(scrim);
  document.body.classList.add('noscroll');
  (body.querySelector('input, button') ?? closeBtn)?.focus?.();
  return ctl;
}

export function confirmSheet({ title, message, confirmLabel = 'Confirmer', cancelLabel = 'Annuler', danger = false }) {
  return new Promise((resolve) => {
    let answered = false;
    const answer = (v) => { answered = true; sheet.close(); resolve(v); };
    const sheet = openSheet({
      title,
      content: h('div', { class: 'stack' },
        h('p', { class: 'lead' }, message),
        button(confirmLabel, { variant: danger ? 'danger' : 'primary', block: true, onClick: () => answer(true) }),
        button(cancelLabel, { variant: 'ghost', block: true, onClick: () => answer(false) })),
      onClose: () => { if (!answered) resolve(false); },
    });
  });
}

// ------------------------------------------------------------------ structure de page
export function appBar({ title, subtitle, left, right }) {
  return h('header', { class: 'bar' }, left ?? null,
    h('h1', { class: 'bar__title' }, title, subtitle ? h('small', {}, subtitle) : null), right ?? null);
}

// Un onglet peut porter une pastille de comptage (badge: true) : le code de la page la remplit (voir setBadge).
export function tabBar(tabs, current) {
  return h('nav', { class: 'tabs', 'aria-label': 'Navigation principale' },
    tabs.map((t) => h('a', { class: 'tab', href: `#/${t.id}`, 'aria-current': t.id === current ? 'page' : undefined },
      h('span', { class: 'tab__icon' }, icon(t.icon, 24), t.badge ? h('b', { class: 'tab__badge hide', 'data-badge': t.id }) : null),
      h('span', {}, t.label))));
}

export function setBadge(nav, id, count, label) {
  const b = nav.querySelector(`[data-badge="${id}"]`);
  if (!b) return;
  b.textContent = count > 99 ? '99+' : String(count);
  b.setAttribute('aria-label', label ? label(count) : String(count));
  b.classList.toggle('hide', !(count > 0));
}

// Routeur par ancre (#/accueil…) : chaque vue renvoie { el, dispose }.
export function mountRouter({ container, routes, fallback, onRoute }) {
  let current = null;
  const go = () => {
    const path = location.hash.replace(/^#\/?/, '') || fallback;
    const key = path in routes ? path : fallback;
    current?.dispose?.();
    current = routes[key]();
    fill(container, current.el);
    window.scrollTo(0, 0);
    onRoute?.(key);
  };
  window.addEventListener('hashchange', go);
  go();
  return { go, stop() { window.removeEventListener('hashchange', go); current?.dispose?.(); current = null; } };
}

export function showError(e) {
  toast(e?.message ?? 'Une erreur est survenue. Réessayez.', 'bad');
}
