import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { LOCK_MS } from '../src/auth.js';
import { ALL_CFG, completedEvent, deepMerge, fakeWave, key, signWebhook, world } from './helpers.js';

const servers = [];
after(() => { for (const s of servers) s.close(); });

async function boot(overrides = {}) {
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
    assert.equal(r.status, 200, r.text);
    return r.cookie;
  }
  return { w, wave, app, base, call, loginAs };
}

// ------------------------------------------------------------------ protections de base
test('API : en-têtes de sécurité, pas de cache, 404 propres', async () => {
  const { call } = await boot();
  const r = await call('GET', '/api/health');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-security-policy'), /default-src 'self'/);
  assert.match(r.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(r.headers.get('cache-control'), 'no-store');
  assert.equal(r.headers.get('x-frame-options'), 'DENY');
  assert.equal((await call('GET', '/api/n-existe-pas')).status, 404);
  assert.equal((await call('GET', '/api/me')).status, 401);
  assert.equal((await call('DELETE', '/api/health')).status, 405);
});

test('CSRF : une requête POST sans l’en-tête de l’application, ou venant d’un autre site, est refusée', async () => {
  const { call, w } = await boot();
  const c = w.cashier;
  const noHeader = await call('POST', '/api/login', { body: { phone: c.phone, secret: 'x' }, csrf: false });
  assert.equal(noHeader.status, 403);
  assert.equal(noHeader.json.error.code, 'csrf');
  const cross = await call('POST', '/api/login', { body: { phone: c.phone, secret: 'x' }, headers: { 'Sec-Fetch-Site': 'cross-site' } });
  assert.equal(cross.status, 403);
  const evil = await call('POST', '/api/login', { body: { phone: c.phone, secret: 'x' }, headers: { Origin: 'https://evil.example' } });
  assert.equal(evil.status, 403);
  const same = await call('POST', '/api/login', { body: { phone: c.phone, secret: 'x' }, headers: { 'Sec-Fetch-Site': 'same-origin' } });
  assert.equal(same.status, 401); // arrive jusqu'à la vérification du mot de passe
});

test('corps invalides : JSON cassé, tableau, trop gros', async () => {
  const { call } = await boot();
  assert.equal((await call('POST', '/api/login', { raw: '{pas du json' })).json.error.code, 'bad_json');
  assert.equal((await call('POST', '/api/login', { raw: '[1,2]' })).json.error.code, 'bad_json');
  const big = await call('POST', '/api/login', { raw: JSON.stringify({ phone: 'x'.repeat(100_000) }) });
  assert.equal(big.status, 413);
});

test('fichiers statiques : pas de sortie du dossier public, pas de fichiers cachés', async () => {
  const { call, base } = await boot();
  for (const p of ['/..%2f..%2fpackage.json', '/%2e%2e/package.json', '/../package.json', '/.env', '/src/db.js', '/data/wallet.db', '/%00', '/public/../package.json']) {
    const res = await fetch(base + p);
    assert.ok([400, 404].includes(res.status), `${p} → ${res.status}`);
    await res.text();
  }
  assert.equal((await call('POST', '/index.html', { body: {} })).status, 405);
});

// ------------------------------------------------------------------ connexion et cookies
test('connexion : cookie HttpOnly + SameSite=Strict, jeton absent du corps JSON', async () => {
  const { call, w } = await boot();
  const r = await call('POST', '/api/login', { body: { phone: w.cashier.phone, secret: w.passwords.cashier } });
  assert.equal(r.status, 200);
  const sc = r.setCookie[0];
  assert.match(sc, /HttpOnly/);
  assert.match(sc, /SameSite=Strict/);
  assert.match(sc, /Path=\//);
  const token = decodeURIComponent(sc.split(';')[0].split('=')[1]);
  assert.ok(!r.text.includes(token));
  assert.equal(r.json.user.role, 'cashier');
  assert.equal(r.json.user.station.code, 'DK1');
  assert.ok(!('secret_hash' in r.json.user));
  const me = await call('GET', '/api/me', { cookie: r.cookie });
  assert.equal(me.json.user.name, 'Caissier Un');
  const out = await call('POST', '/api/logout', { cookie: r.cookie });
  assert.equal(out.status, 200);
  assert.match(out.setCookie[0], /Max-Age=0/);
  assert.equal((await call('GET', '/api/me', { cookie: r.cookie })).status, 401);
});

test('cookie « Secure » et préfixe __Host- en HTTPS', async () => {
  const { call, w } = await boot({ publicUrl: 'https://wallet.example.sn', secureCookies: true });
  const r = await call('POST', '/api/login', { body: { phone: w.cashier.phone, secret: w.passwords.cashier } });
  assert.match(r.setCookie[0], /^__Host-sw=/);
  assert.match(r.setCookie[0], /Secure/);
  assert.match(r.headers.get('strict-transport-security'), /max-age=/);
});

test('verrouillage de compte via HTTP, puis déblocage', async () => {
  const { call, w } = await boot();
  const c = w.cashier;
  for (let i = 0; i < 5; i++) assert.equal((await call('POST', '/api/login', { body: { phone: c.phone, secret: 'mauvais-mot-de-passe' } })).status, 401);
  const locked = await call('POST', '/api/login', { body: { phone: c.phone, secret: w.passwords.cashier } });
  assert.equal(locked.status, 429);
  assert.ok(locked.headers.get('retry-after'));
  w.advance(LOCK_MS + 1000);
  const ok = await call('POST', '/api/login', { body: { phone: c.phone, secret: w.passwords.cashier } });
  assert.equal(ok.status, 200);
});

test('limite de tentatives par numéro (même sans compte)', async () => {
  const { call } = await boot();
  let last;
  for (let i = 0; i < 12; i++) last = await call('POST', '/api/login', { body: { phone: '+221771110000', secret: 'x' } });
  assert.equal(last.status, 429);
});

// ------------------------------------------------------------------ droits par rôle
test('chaque rôle n’accède qu’à ses routes', async () => {
  const { call, w, loginAs } = await boot();
  const cashier = await loginAs(w.cashier.phone, w.passwords.cashier);
  const manager = await loginAs(w.manager.phone, w.passwords.manager);
  const admin = await loginAs(w.admin.phone, w.passwords.admin);
  const created = await call('POST', '/api/cashier/customers', { cookie: cashier, body: { phone: '+221775550101', name: 'Awa Diop' } });
  assert.equal(created.status, 201);
  const act = await call('POST', '/api/activate', { body: { phone: '+221775550101', code: created.json.customer.activationCode, pin: '482915' } });
  assert.equal(act.status, 200);
  const customer = act.cookie;

  // le client n'a accès à rien du personnel
  for (const [m, p] of [['GET', '/api/manager/summary'], ['GET', '/api/staff/payments'], ['GET', '/api/manager/audit'], ['GET', '/api/manager/ledger.csv'], ['GET', '/api/manager/customers?q=awa']]) {
    assert.equal((await call(m, p, { cookie: customer })).status, 403, `${m} ${p}`);
  }
  assert.equal((await call('POST', '/api/cashier/topups/cash', { cookie: customer, body: { phone: '+221775550101', amount: 5000, key: key() } })).status, 403);
  assert.equal((await call('POST', '/api/cashier/payment-requests', { cookie: customer, body: { code: '12345678', amount: 100, key: key() } })).status, 403);
  // le personnel n'a pas d'espace client
  assert.equal((await call('GET', '/api/customer/wallet', { cookie: cashier })).status, 403);
  assert.equal((await call('POST', '/api/customer/paycode', { cookie: manager })).status, 403);
  // le caissier n'a pas accès au back-office ni aux actions du gérant
  assert.equal((await call('GET', '/api/manager/summary', { cookie: cashier })).status, 403);
  assert.equal((await call('POST', `/api/manager/customers/${created.json.customer.id}/reset-access`, { cookie: cashier })).status, 403);
  assert.equal((await call('POST', `/api/manager/customers/${created.json.customer.id}/status`, { cookie: cashier, body: { status: 'blocked' } })).status, 403);
  assert.equal((await call('POST', '/api/manager/staff', { cookie: cashier, body: {} })).status, 403);
  // l'administrateur lit les rapports mais ne touche pas à l'argent ni aux accès clients (ni blocage, ni code d'accès)
  assert.equal((await call('GET', '/api/manager/summary', { cookie: admin })).status, 200);
  assert.equal((await call('POST', `/api/manager/customers/${created.json.customer.id}/status`, { cookie: admin, body: { status: 'blocked' } })).status, 403);
  assert.equal((await call('POST', '/api/cashier/topups/cash', { cookie: admin, body: { phone: '+221775550101', amount: 5000, key: key() } })).status, 403);
  assert.equal((await call('POST', '/api/staff/refunds', { cookie: admin, body: { ledgerId: 1, reason: 'test' } })).status, 403);
  assert.equal((await call('POST', `/api/manager/customers/${created.json.customer.id}/reset-access`, { cookie: admin })).status, 403);
  assert.equal((await call('POST', '/api/staff/topups/tp_x/confirm', { cookie: admin })).status, 403);
  // seul l'administrateur crée des stations
  assert.equal((await call('POST', '/api/manager/stations', { cookie: manager, body: { code: 'DK9', name: 'Station 9' } })).status, 403);
  assert.equal((await call('POST', '/api/manager/stations', { cookie: admin, body: { code: 'DK9', name: 'Station 9' } })).status, 201);
});

// ------------------------------------------------------------------ scénario complet
test('scénario complet par HTTP : création, recharge, paiement avec confirmation du code secret, remboursement', async () => {
  const { call, w, loginAs } = await boot();
  const cashier = await loginAs(w.cashier.phone, w.passwords.cashier);
  const manager = await loginAs(w.manager.phone, w.passwords.manager);

  const created = await call('POST', '/api/cashier/customers', { cookie: cashier, body: { phone: '77 555 02 02', name: 'Moussa Ndiaye' } });
  assert.equal(created.status, 201);
  const lookup = await call('GET', '/api/cashier/customers/lookup?phone=775550202', { cookie: cashier });
  assert.equal(lookup.json.found, true);
  assert.equal(lookup.json.activated, false);
  const cust = (await call('POST', '/api/activate', { body: { phone: '775550202', code: created.json.customer.activationCode, pin: '739104' } })).cookie;

  const k = key();
  const top = await call('POST', '/api/cashier/topups/cash', { cookie: cashier, body: { phone: '775550202', amount: 40000, key: k } });
  assert.equal(top.status, 200);
  assert.equal(top.json.balance, 40000);
  assert.equal((await call('POST', '/api/cashier/topups/cash', { cookie: cashier, body: { phone: '775550202', amount: 40000, key: k } })).json.replayed, true);
  assert.equal((await call('GET', '/api/customer/wallet', { cookie: cust })).json.balance, 40000);

  // paiement de 30 000 (≥ 25 000) : le code secret est redemandé
  const { code } = (await call('POST', '/api/customer/paycode', { cookie: cust })).json;
  assert.match(code, /^[0-9]{8}$/);
  const pr = await call('POST', '/api/cashier/payment-requests', { cookie: cashier, body: { code, amount: 30000, key: key() } });
  assert.equal(pr.status, 201);
  assert.equal(pr.json.customer, 'Moussa N.');
  const seen = (await call('GET', '/api/customer/wallet', { cookie: cust })).json;
  assert.equal(seen.pending.id, pr.json.id);
  assert.equal(seen.pending.amount, 30000);
  assert.equal(seen.pending.needsPin, true);
  assert.equal(seen.pending.station, 'Station Dakar 1');
  const noPin = await call('POST', `/api/customer/payment-requests/${pr.json.id}/approve`, { cookie: cust, body: {} });
  assert.equal(noPin.status, 403);
  const badPin = await call('POST', `/api/customer/payment-requests/${pr.json.id}/approve`, { cookie: cust, body: { pin: '000111' } });
  assert.equal(badPin.json.error.code, 'bad_pin');
  assert.equal((await call('GET', `/api/cashier/payment-requests/${pr.json.id}`, { cookie: cashier })).json.status, 'awaiting');
  const ok = await call('POST', `/api/customer/payment-requests/${pr.json.id}/approve`, { cookie: cust, body: { pin: '739104' } });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.balance, 10000);
  assert.equal(ok.json.pointsEarned, 30);
  const done = (await call('GET', `/api/cashier/payment-requests/${pr.json.id}`, { cookie: cashier })).json;
  assert.equal(done.status, 'approved');

  // l'autre caissier ne voit pas la demande du premier ; le gérant, si
  const other = await loginAs(w.cashier2.phone, 'Cashier2-pass-2026!');
  assert.equal((await call('GET', `/api/cashier/payment-requests/${pr.json.id}`, { cookie: other })).status, 404);
  assert.equal((await call('GET', `/api/cashier/payment-requests/${pr.json.id}`, { cookie: manager })).status, 200);

  // petit paiement (< 25 000) sans code secret
  const c2 = (await call('POST', '/api/customer/paycode', { cookie: cust })).json.code;
  const pr2 = await call('POST', '/api/cashier/payment-requests', { cookie: cashier, body: { code: c2, amount: 4000, key: key() } });
  const ok2 = await call('POST', `/api/customer/payment-requests/${pr2.json.id}/approve`, { cookie: cust, body: {} });
  assert.equal(ok2.json.balance, 6000);

  // remboursement du premier paiement par le gérant
  const list = (await call('GET', '/api/staff/payments', { cookie: manager })).json.items;
  assert.equal(list.length, 2);
  const big = list.find((p) => p.amount === 30000);
  const refund = await call('POST', '/api/staff/refunds', { cookie: manager, body: { ledgerId: big.id, reason: 'Pompe en panne' } });
  assert.equal(refund.status, 200);
  assert.equal(refund.json.balance, 36000);
  assert.equal((await call('POST', '/api/staff/refunds', { cookie: manager, body: { ledgerId: big.id, reason: 'Deuxième fois' } })).json.error.code, 'already_refunded');

  const hist = (await call('GET', '/api/customer/history', { cookie: cust })).json.items;
  assert.deepEqual(hist.map((h) => h.kind), ['refund', 'payment', 'payment', 'topup_cash']);

  const sum = (await call('GET', '/api/manager/summary', { cookie: manager })).json;
  assert.equal(sum.payments.total, 34000);
  assert.equal(sum.refunds.total, 30000);
  assert.equal(sum.outstanding, 36000);
  assert.equal(sum.integrity.ok, true);
  const csv = await call('GET', '/api/manager/ledger.csv', { cookie: manager });
  assert.equal(csv.status, 200);
  assert.match(csv.headers.get('content-type'), /text\/csv/);
  assert.match(csv.headers.get('content-disposition'), /attachment; filename="journal-\d{4}-\d{2}-\d{2}\.csv"/);
  assert.ok(csv.text.includes('remboursement'));
  const audit = (await call('GET', '/api/manager/audit', { cookie: manager })).json.items;
  assert.ok(audit.some((a) => a.action === 'payment_refunded'));
  assert.ok(!JSON.stringify(audit).includes('739104'), 'aucun code secret dans le journal d’audit');
});

test('un client ne peut pas deviner le code d’un autre : le caissier est bloqué après des essais ratés', async () => {
  const { call, w, loginAs } = await boot();
  const cashier = await loginAs(w.cashier.phone, w.passwords.cashier);
  let last;
  for (let i = 0; i < 8; i++) last = await call('POST', '/api/cashier/payment-requests', { cookie: cashier, body: { code: String(10000000 + i), amount: 1000, key: key() } });
  assert.equal(last.status, 429);
});

test('webhook Wave par HTTP : signature obligatoire, crédit une seule fois', async () => {
  const { call, w, wave, loginAs } = await boot();
  const cashier = await loginAs(w.cashier.phone, w.passwords.cashier);
  const created = await call('POST', '/api/cashier/customers', { cookie: cashier, body: { phone: '+221775550303', name: 'Awa Diop' } });
  const cust = (await call('POST', '/api/activate', { body: { phone: '+221775550303', code: created.json.customer.activationCode, pin: '482915' } })).cookie;

  const opts = (await call('GET', '/api/customer/topups/options', { cookie: cust })).json;
  assert.equal(opts.wave.api, true);
  assert.equal(opts.orange.merchantCode, 'OM-MARCHAND-1');
  assert.ok(!JSON.stringify(opts).includes('TESTKEY'));

  const start = await call('POST', '/api/customer/topups/wave', { cookie: cust, body: { amount: 5000, key: key() } });
  assert.equal(start.status, 201);
  const topup = start.json.topup;
  assert.match(topup.launchUrl, /^https:\/\/pay\.wave\.com\//);
  const sessionId = w.ctx.db.prepare('SELECT provider_ref FROM topups WHERE id = ?').get(topup.id).provider_ref;
  wave.pay(sessionId);
  const event = completedEvent('AE_HTTP_1', wave.sessions.get(sessionId));

  const unsigned = await call('POST', '/webhooks/wave', { raw: JSON.stringify(event), csrf: false });
  assert.equal(unsigned.status, 401);
  assert.equal((await call('GET', '/api/customer/wallet', { cookie: cust })).json.balance, 0);

  const signed = signWebhook(event, ALL_CFG.wave.webhookSecret, w.clock.t);
  const good = await call('POST', '/webhooks/wave', { raw: signed.rawBody.toString(), headers: signed.headers, csrf: false });
  assert.equal(good.status, 200);
  assert.equal(good.json.outcome, 'credited');
  const again = await call('POST', '/webhooks/wave', { raw: signed.rawBody.toString(), headers: signed.headers, csrf: false });
  assert.equal(again.json.duplicate, true);
  assert.equal((await call('GET', '/api/customer/wallet', { cookie: cust })).json.balance, 5000);
  assert.equal((await call('GET', '/webhooks/wave')).status, 405);
});

test('recharge assistée Orange par HTTP : le client déclare, le caissier confirme', async () => {
  const { call, w, loginAs } = await boot();
  const cashier = await loginAs(w.cashier.phone, w.passwords.cashier);
  const created = await call('POST', '/api/cashier/customers', { cookie: cashier, body: { phone: '+221775550404', name: 'Awa Diop' } });
  const cust = (await call('POST', '/api/activate', { body: { phone: '+221775550404', code: created.json.customer.activationCode, pin: '482915' } })).cookie;
  const decl = await call('POST', '/api/customer/topups/assisted', { cookie: cust, body: { provider: 'orange', amount: 8000, reference: 'MP261208.1111.B22222', key: key() } });
  assert.equal(decl.status, 201);
  const pending = (await call('GET', '/api/staff/topups/pending', { cookie: cashier })).json.items;
  assert.equal(pending.length, 1);
  assert.equal((await call('POST', `/api/staff/topups/${pending[0].id}/confirm`, { cookie: cust })).status, 403);
  // le caissier a créé ce compte : il ne peut pas confirmer lui-même sa recharge ; le gérant, si
  const own = await call('POST', `/api/staff/topups/${pending[0].id}/confirm`, { cookie: cashier });
  assert.equal(own.status, 403);
  assert.equal(own.json.error.code, 'own_customer');
  const manager = await loginAs(w.manager.phone, w.passwords.manager);
  assert.equal((await call('POST', `/api/staff/topups/${pending[0].id}/confirm`, { cookie: manager })).status, 200);
  assert.equal((await call('GET', '/api/customer/wallet', { cookie: cust })).json.balance, 8000);
});

test('compte bloqué : plus de session client, plus de paiement', async () => {
  const { call, w, loginAs } = await boot();
  const cashier = await loginAs(w.cashier.phone, w.passwords.cashier);
  const manager = await loginAs(w.manager.phone, w.passwords.manager);
  const created = await call('POST', '/api/cashier/customers', { cookie: cashier, body: { phone: '+221775550505', name: 'Awa Diop' } });
  const cust = (await call('POST', '/api/activate', { body: { phone: '+221775550505', code: created.json.customer.activationCode, pin: '482915' } })).cookie;
  const blocked = await call('POST', `/api/manager/customers/${created.json.customer.id}/status`, { cookie: manager, body: { status: 'blocked' } });
  assert.equal(blocked.status, 200);
  assert.equal((await call('GET', '/api/customer/wallet', { cookie: cust })).status, 401);
  const relog = await call('POST', '/api/login', { body: { phone: '+221775550505', secret: '482915' } });
  assert.equal(relog.status, 200); // il peut se reconnecter pour voir son solde…
  assert.equal((await call('POST', '/api/customer/paycode', { cookie: relog.cookie })).json.error.code, 'wallet_blocked'); // …mais plus payer
});
