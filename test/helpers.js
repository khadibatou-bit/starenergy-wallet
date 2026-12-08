// Outils communs aux tests : base en mémoire, horloge contrôlée, faux serveur Wave.
import { createHmac } from 'node:crypto';
import { openDb } from '../src/db.js';
import { loadConfig } from '../src/config.js';
import { activateCustomer, setScryptCostForTests } from '../src/auth.js';
import { cashTopup } from '../src/ledger.js';
import { createCustomer, createStaff, createStation } from '../src/users.js';
import { createApp } from '../src/app.js';

setScryptCostForTests(1024); // hachage rapide UNIQUEMENT pour les tests

let keyCounter = 0;
export const key = () => `test-key-${String(++keyCounter).padStart(8, '0')}`;

export function makeCtx(overrides = {}) {
  const clock = { t: Date.UTC(2026, 11, 8, 12, 0, 0) };
  const cfg = loadConfig({}, overrides);
  const db = openDb(':memory:');
  const ctx = {
    db,
    cfg,
    now: () => clock.t,
    fetch: async () => {
      throw new Error('fetch non simulé dans ce test');
    },
  };
  return { ctx, clock, advance: (ms) => (clock.t += ms) };
}

const asSession = (s) => ({ id: s.id, role: s.role, phone: s.phone, name: s.name, station_id: s.stationId ?? null });

export async function world(overrides = {}) {
  const base = makeCtx(overrides);
  const { ctx } = base;
  const station = createStation(ctx, null, { code: 'DK1', name: 'Station Dakar 1' });
  const station2 = createStation(ctx, null, { code: 'DK2', name: 'Station Dakar 2' });
  const admin = asSession(await createStaff(ctx, null, { role: 'admin', phone: '+221770000900', name: 'Admin Test', password: 'Admin-pass-2026!' }));
  const manager = asSession(await createStaff(ctx, null, { role: 'manager', phone: '+221770000901', name: 'Gérant Test', password: 'Manager-pass-2026!', stationId: station.id }));
  const cashier = asSession(await createStaff(ctx, null, { role: 'cashier', phone: '+221770000902', name: 'Caissier Un', password: 'Cashier-pass-2026!', stationId: station.id }));
  const cashier2 = asSession(await createStaff(ctx, null, { role: 'cashier', phone: '+221770000903', name: 'Caissier Deux', password: 'Cashier2-pass-2026!', stationId: station.id }));
  return { ...base, station, station2, admin, manager, cashier, cashier2, passwords: { admin: 'Admin-pass-2026!', manager: 'Manager-pass-2026!', cashier: 'Cashier-pass-2026!' } };
}

let phoneCounter = 0;
export async function newCustomer(w, { phone, name = 'Awa Diop', pin = '482915' } = {}) {
  const p = phone ?? `+22177${String(1000000 + ++phoneCounter).slice(-7)}`;
  const c = await createCustomer(w.ctx, w.cashier, { phone: p, name });
  const { user } = await activateCustomer(w.ctx, { phone: p, code: c.activationCode, pin });
  return { id: user.id, role: 'customer', phone: p, name, station_id: null, pin };
}

export function fund(w, customer, amount) {
  return cashTopup(w.ctx, w.cashier, { phone: customer.phone, amount, key: key() });
}

export const balanceOf = (ctx, userId) => ctx.db.prepare('SELECT balance FROM wallets WHERE user_id = ?').get(userId).balance;
export const pointsOf = (ctx, userId) => ctx.db.prepare('SELECT points FROM wallets WHERE user_id = ?').get(userId).points;
export const ledgerCount = (ctx, kind) =>
  ctx.db.prepare(kind ? 'SELECT COUNT(*) AS n FROM ledger WHERE kind = ?' : 'SELECT COUNT(*) AS n FROM ledger').get(...(kind ? [kind] : [])).n;

// ------------------------------------------------------------------ faux Wave
export function fakeWave() {
  const sessions = new Map();
  const calls = [];
  const state = { failCreate: false, failGet: false, badLaunchUrl: false, failIds: new Set() };
  const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });
  const fetch = async (url, opts = {}) => {
    const u = new URL(url);
    const body = opts.body ? JSON.parse(opts.body) : null;
    calls.push({ url, method: opts.method, headers: opts.headers, body });
    if (opts.method === 'POST' && u.pathname === '/v1/checkout/sessions') {
      if (state.failCreate) return json({ code: 'unauthorized-wallet', message: 'API non activée' }, 403);
      const id = `cos-${String(sessions.size + 1).padStart(6, '0')}test`;
      const s = {
        id, amount: body.amount, currency: body.currency, client_reference: body.client_reference,
        checkout_status: 'open', payment_status: 'processing',
        wave_launch_url: state.badLaunchUrl ? 'https://evil.example.com/pay' : `https://pay.wave.com/c/${id}`,
      };
      sessions.set(id, s);
      return json(s);
    }
    const m = u.pathname.match(/^\/v1\/checkout\/sessions\/(.+)$/);
    if (opts.method === 'GET' && m) {
      if (state.failGet) throw new Error('réseau coupé');
      if (state.failIds.has(decodeURIComponent(m[1]))) return json({ code: 'internal' }, 500);
      const s = sessions.get(decodeURIComponent(m[1]));
      return s ? json(s) : json({ code: 'not-found' }, 404);
    }
    return json({}, 404);
  };
  // Comme chez Wave, un paiement réussi porte l'identifiant de la transaction (visible aussi dans l'application du client).
  const pay = (id, patch = {}) =>
    Object.assign(sessions.get(id), { checkout_status: 'complete', payment_status: 'succeeded', transaction_id: `T_${id.replace(/[^a-z0-9]/gi, '').toUpperCase()}` }, patch);
  const expire = (id) => Object.assign(sessions.get(id), { checkout_status: 'expired' });
  return { fetch, calls, sessions, state, pay, expire };
}

export function signWebhook(body, secret, nowMs, { t } = {}) {
  const raw = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  const ts = String(t ?? Math.floor(nowMs / 1000));
  const sig = createHmac('sha256', secret).update(ts).update(raw).digest('hex');
  return { rawBody: raw, headers: { 'wave-signature': `t=${ts},v1=${sig}` } };
}

export function completedEvent(eventId, session) {
  return {
    id: eventId,
    type: 'checkout.session.completed',
    data: {
      id: session.id, amount: session.amount, currency: session.currency, client_reference: session.client_reference,
      checkout_status: 'complete', payment_status: 'succeeded',
    },
  };
}

export function deepMerge(a, b) {
  const out = { ...a };
  for (const [k, v] of Object.entries(b ?? {})) {
    out[k] = v && typeof v === 'object' && !Array.isArray(v) ? deepMerge(a?.[k] ?? {}, v) : v;
  }
  return out;
}

export const WAVE_CFG = { wave: { apiKey: 'wave_sn_prod_TESTKEY', webhookSecret: 'whsec_test_secret', merchantCode: 'WAVE-MARCHAND-1' } };
export const ALL_CFG = { ...WAVE_CFG, orange: { merchantCode: 'OM-MARCHAND-1' }, publicUrl: 'https://wallet.example.sn' };

// ------------------------------------------------------------------ serveur HTTP de test (vrai serveur, port libre)
export async function bootHttp(overrides = {}, servers = []) {
  const w = await world(deepMerge({ publicUrl: 'http://127.0.0.1', secureCookies: false, ...ALL_CFG }, overrides));
  const wave = fakeWave();
  w.ctx.fetch = wave.fetch;
  const app = createApp(w.ctx);
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  servers.push(app.server);
  const base = `http://127.0.0.1:${app.server.address().port}`;
  async function call(method, path, { body, cookie, headers = {}, csrf = true, raw } = {}) {
    const h = { ...headers };
    if (csrf && method !== 'GET') h['X-Requested-With'] = 'star-wallet';
    if (cookie) h.Cookie = cookie;
    if (body !== undefined || raw !== undefined) h['Content-Type'] = 'application/json';
    const res = await fetch(base + path, { method, headers: h, body: raw ?? (body !== undefined ? JSON.stringify(body) : undefined) });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* pas du JSON */ }
    const setCookie = res.headers.getSetCookie?.() ?? [];
    return { status: res.status, json, text, headers: res.headers, cookie: setCookie.map((c) => c.split(';')[0]).join('; '), setCookie };
  }
  async function loginAs(phone, secret) {
    const r = await call('POST', '/api/login', { body: { phone, secret } });
    if (r.status !== 200) throw new Error(`connexion refusée (${r.status}) : ${r.text}`);
    return r.cookie;
  }
  return { w, wave, app, base, call, loginAs };
}
