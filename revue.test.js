// Non-régression de la relecture indépendante du 8 décembre 2026 : un test par défaut signalé.
// Les repères [A1]… correspondent au rapport de relecture (voir docs/SECURITE.md, section « Relecture indépendante »).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { clientIp } from '../src/util.js';
import { loadConfig } from '../src/config.js';
import {
  GLOBAL_MAX_FAILED, LOCK_MS, MAX_FAILED, activateCustomer, activateStaff, confirmSecret, hashSecret, initAuth, login,
  setPepper, userFromToken, verifySecret,
} from '../src/auth.js';
import {
  approvePaymentRequest, cashTopup, checkIntegrity, closeShift, createPayCode, createPaymentRequest, daySummary,
  declinePaymentRequest, expireStale, purgeOld, refundPayment,
} from '../src/ledger.js';
import {
  confirmAssistedTopup, declareAssistedTopup, listPendingAssisted, reconcileWave, refreshWaveTopup, startWaveTopup,
} from '../src/topups.js';
import { createCustomer, createStaff, listStaff, resetAllSecrets, resetCustomerAccess, resetStaffAccess, setWalletStatus } from '../src/users.js';
const asSession = (s) => ({ id: s.id, role: s.role, phone: s.phone, name: s.name, station_id: s.stationId ?? null });
import { listPayments } from '../src/ledger.js';
import { DAY_MS } from '../src/util.js';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.js';
import {
  ALL_CFG, balanceOf, bootHttp, deepMerge, fakeWave, fund, key, ledgerCount, makeCtx, newCustomer, world,
} from './helpers.js';

const servers = [];
after(() => { for (const s of servers) s.close(); });
const boot = (overrides) => bootHttp(overrides, servers);

const rejects = (p, code) =>
  assert.rejects(p, (e) => {
    assert.equal(e.code, code, `code attendu ${code}, reçu ${e.code} (${e.message})`);
    return true;
  });
const throwsCode = (fn, code) =>
  assert.throws(fn, (e) => {
    assert.equal(e.code, code, `code attendu ${code}, reçu ${e.code} (${e.message})`);
    return true;
  });
const attempt = (w, phone, secret, ip) => login(w.ctx, { phone, secret, ip }).then(() => 'ok', (e) => e);
const auditCount = (ctx, action) => ctx.db.prepare('SELECT COUNT(*) AS n FROM audit_log WHERE action = ?').get(action).n;

async function paid(w, c, amount, cashier = w.cashier) {
  const { code } = createPayCode(w.ctx, c);
  const req = createPaymentRequest(w.ctx, cashier, { code, amount, key: key() });
  approvePaymentRequest(w.ctx, c, req.id);
  return w.ctx.db.prepare('SELECT ledger_id AS id FROM payment_requests WHERE id = ?').get(req.id).id;
}

// =================================================================== [A1] séparation des pouvoirs
test('[A1] l’administrateur ne bloque pas les portefeuilles et ne relance pas les accès clients', async () => {
  const { call, w, loginAs } = await boot();
  const cashier = await loginAs(w.cashier.phone, w.passwords.cashier);
  const admin = await loginAs(w.admin.phone, w.passwords.admin);
  const manager = await loginAs(w.manager.phone, w.passwords.manager);
  const created = await call('POST', '/api/cashier/customers', { cookie: cashier, body: { phone: '+221775550601', name: 'Awa Diop' } });
  const id = created.json.customer.id;
  for (const status of ['blocked', 'active']) {
    assert.equal((await call('POST', `/api/manager/customers/${id}/status`, { cookie: admin, body: { status } })).status, 403);
  }
  assert.equal((await call('POST', `/api/manager/customers/${id}/reset-access`, { cookie: admin })).status, 403);
  assert.equal(w.ctx.db.prepare('SELECT status FROM wallets WHERE user_id = ?').get(id).status, 'active'); // rien n'a bougé
  // le gérant, lui, le peut
  assert.equal((await call('POST', `/api/manager/customers/${id}/status`, { cookie: manager, body: { status: 'blocked' } })).status, 200);
  assert.equal(w.ctx.db.prepare('SELECT status FROM wallets WHERE user_id = ?').get(id).status, 'blocked');
});

test('[A1] un compte du personnel se crée avec un code d’activation : le créateur ne connaît jamais le mot de passe', async () => {
  const { call, w, loginAs } = await boot();
  const admin = await loginAs(w.admin.phone, w.passwords.admin);
  const body = { role: 'manager', name: 'Nouveau Gérant', phone: '77 600 00 01', stationId: w.station.id };
  const refused = await call('POST', '/api/manager/staff', { cookie: admin, body: { ...body, password: 'Choisi-Par-Admin-1' } });
  assert.equal(refused.status, 400);
  assert.equal(refused.json.error.code, 'password_not_allowed');
  const ok = await call('POST', '/api/manager/staff', { cookie: admin, body });
  assert.equal(ok.status, 201);
  const code = ok.json.activationCode;
  assert.match(code, /^[0-9]{8}$/);
  assert.ok(!('password' in ok.json));
  // avant l'activation, aucune connexion n'est possible, quel que soit le mot de passe essayé
  const early = await call('POST', '/api/login', { body: { phone: '+221776000001', secret: 'Choisi-Par-Admin-1' } });
  assert.equal(early.status, 401);
  // activation : mot de passe faible refusé, mauvais code refusé, puis succès
  const weak = await call('POST', '/api/activate-staff', { body: { phone: '+221776000001', code, password: 'password1234' } });
  assert.equal(weak.json.error.code, 'weak_password');
  const wrong = await call('POST', '/api/activate-staff', { body: { phone: '+221776000001', code: '00000000', password: 'Mon-Mot-De-Passe-2026' } });
  assert.equal(wrong.json.error.code, 'bad_activation');
  const act = await call('POST', '/api/activate-staff', { body: { phone: '+221776000001', code, password: 'Mon-Mot-De-Passe-2026' } });
  assert.equal(act.status, 200);
  assert.equal(act.json.user.role, 'manager');
  assert.equal((await call('POST', '/api/activate-staff', { body: { phone: '+221776000001', code, password: 'Autre-Mot-De-Passe-2026' } })).json.error.code, 'bad_activation'); // usage unique
  await loginAs('+221776000001', 'Mon-Mot-De-Passe-2026');
  // création et activation d'un compte gérant sont signalées en rouge dans le journal
  const actions = (await call('GET', '/api/manager/audit?limit=100', { cookie: admin })).json.items.map((a) => a.action);
  assert.ok(actions.includes('ALERTE_compte_privilegie_cree'));
  assert.ok(actions.includes('ALERTE_compte_privilegie_active'));
});

test('[A1] les codes d’activation du personnel et des clients ne sont pas interchangeables', async () => {
  const { call, w, loginAs } = await boot();
  const manager = await loginAs(w.manager.phone, w.passwords.manager);
  const cashier = await loginAs(w.cashier.phone, w.passwords.cashier);
  const alerts = () => auditCount(w.ctx, 'ALERTE_compte_privilegie_cree'); // la fixture a déjà créé un gérant et un admin
  const ordinary = () => auditCount(w.ctx, 'staff_created');
  const [alertsBefore, ordinaryBefore] = [alerts(), ordinary()];
  const staff = await call('POST', '/api/manager/staff', { cookie: manager, body: { role: 'cashier', name: 'Caissier Trois', phone: '77 600 00 02', stationId: w.station.id } });
  assert.equal(staff.status, 201);
  const cust = await call('POST', '/api/cashier/customers', { cookie: cashier, body: { phone: '+221775550602', name: 'Awa Diop' } });
  // le code d'un caissier ne sert pas à ouvrir un compte « client », et inversement
  assert.equal((await call('POST', '/api/activate', { body: { phone: '+221776000002', code: staff.json.activationCode, pin: '482915' } })).json.error.code, 'bad_activation');
  assert.equal((await call('POST', '/api/activate-staff', { body: { phone: '+221775550602', code: cust.json.customer.activationCode, password: 'Mon-Mot-De-Passe-2026' } })).json.error.code, 'bad_activation');
  // un gérant qui crée un caissier : action ordinaire, non signalée en rouge
  assert.equal(ordinary(), ordinaryBefore + 1);
  assert.equal(alerts(), alertsBefore);
});

test('[A1] relance d’accès du personnel : droits, ancien accès coupé, nouvelle activation, expiration', async () => {
  const w = await world();
  const { session } = await login(w.ctx, { phone: w.cashier.phone, secret: w.passwords.cashier });
  await rejects(resetStaffAccess(w.ctx, w.cashier, w.cashier2.id), 'forbidden');
  await rejects(resetStaffAccess(w.ctx, w.manager, w.manager.id), 'self');
  await rejects(resetStaffAccess(w.ctx, w.manager, w.admin.id), 'forbidden');
  await rejects(resetStaffAccess(w.ctx, w.manager, 999999), 'no_user');
  const r = await resetStaffAccess(w.ctx, w.manager, w.cashier.id);
  assert.match(r.activationCode, /^[0-9]{8}$/);
  assert.equal(userFromToken(w.ctx, session.token), null);
  await rejects(login(w.ctx, { phone: w.cashier.phone, secret: w.passwords.cashier }), 'bad_credentials');
  const staff = listStaff(w.ctx);
  assert.equal(staff.find((s) => s.id === w.cashier.id).activation, 'attente');
  assert.equal(staff.find((s) => s.id === w.manager.id).activation, 'ok');
  await activateStaff(w.ctx, { phone: w.cashier.phone, code: r.activationCode, password: 'Nouveau-Mot-2026' });
  await login(w.ctx, { phone: w.cashier.phone, secret: 'Nouveau-Mot-2026' });
  // l'administrateur relance un gérant : signalé en rouge
  await resetStaffAccess(w.ctx, w.admin, w.manager.id);
  assert.equal(auditCount(w.ctx, 'ALERTE_acces_privilegie_relance'), 1);
  assert.equal(auditCount(w.ctx, 'staff_access_reset'), 1);
  // secours en ligne de commande : l'administrateur lui-même a perdu son accès
  const rescue = await resetStaffAccess(w.ctx, null, w.admin.id);
  await rejects(login(w.ctx, { phone: w.admin.phone, secret: w.passwords.admin }), 'bad_credentials');
  // le code expire au bout de 72 h
  w.advance(73 * 3600 * 1000);
  assert.equal(listStaff(w.ctx).find((s) => s.id === w.admin.id).activation, 'expire');
  await rejects(activateStaff(w.ctx, { phone: w.admin.phone, code: rescue.activationCode, password: 'Nouveau-Mot-2026' }), 'bad_activation');
});

// =================================================================== [A2] recharges assistées
async function assistedSetup(overrides = {}) {
  const w = await world({ ...ALL_CFG, ...overrides });
  const c = await newCustomer(w); // compte créé par w.cashier
  return { w, c };
}
const declare = (w, c, amount, reference) => declareAssistedTopup(w.ctx, c, { provider: 'orange', amount, reference, key: key() });

test('[A2] un caissier ne confirme pas la recharge d’un client dont il a lui-même créé le compte', async () => {
  const { w, c } = await assistedSetup();
  const t = declare(w, c, 5000, 'FAKEREF123456');
  throwsCode(() => confirmAssistedTopup(w.ctx, w.cashier, t.id), 'own_customer');
  assert.equal(balanceOf(w.ctx, c.id), 0);
  const mine = listPendingAssisted(w.ctx, w.cashier)[0];
  assert.equal(mine.canConfirm, false);
  assert.match(mine.whyNot, /créé le compte/);
  assert.equal(listPendingAssisted(w.ctx, w.cashier2)[0].canConfirm, true);
  assert.equal(confirmAssistedTopup(w.ctx, w.cashier2, t.id).balance, 5000);
  assert.equal(checkIntegrity(w.ctx).ok, true);
});

test('[A2] au-delà du plafond, seul le gérant confirme ; limite quotidienne par caissier', async () => {
  const { w, c } = await assistedSetup();
  const big = declare(w, c, 30000, 'BIGREF000001');
  throwsCode(() => confirmAssistedTopup(w.ctx, w.cashier2, big.id), 'needs_manager');
  assert.match(listPendingAssisted(w.ctx, w.cashier2)[0].whyNot, /seul le gérant/);
  assert.equal(confirmAssistedTopup(w.ctx, w.manager, big.id).balance, 30000); // le gérant n'est pas limité par ce plafond
  // trois recharges de 20 000 confirmées par la même caissière (60 000 = sa limite du jour)…
  for (let i = 0; i < 3; i++) {
    const ci = await newCustomer(w);
    confirmAssistedTopup(w.ctx, w.cashier2, declare(w, ci, 20000, `DAYREF00000${i}`).id);
  }
  // …la suivante, même petite, doit être confirmée par le gérant
  const last = await newCustomer(w);
  const small = declare(w, last, 5000, 'DAYREF000009');
  throwsCode(() => confirmAssistedTopup(w.ctx, w.cashier2, small.id), 'needs_manager');
  assert.match(listPendingAssisted(w.ctx, w.cashier2).find((p) => p.id === small.id).whyNot, /déjà confirmé/);
  w.advance(DAY_MS); // le lendemain, la limite repart de zéro
  assert.equal(confirmAssistedTopup(w.ctx, w.cashier2, small.id).balance, 5000);
});

test('[A2] une recharge assistée n’est pas confirmée sur un portefeuille bloqué', async () => {
  const { w, c } = await assistedSetup();
  const t = declare(w, c, 5000, 'BLOCKED00001');
  setWalletStatus(w.ctx, w.manager, c.id, 'blocked');
  throwsCode(() => confirmAssistedTopup(w.ctx, w.manager, t.id), 'wallet_blocked');
  setWalletStatus(w.ctx, w.manager, c.id, 'active');
  assert.equal(confirmAssistedTopup(w.ctx, w.manager, t.id).balance, 5000);
});

test('[A2] limite quotidienne de comptes clients créés par membre du personnel', async () => {
  const w = await world({ customerCreateDaily: 3 });
  const mk = (who, n) => createCustomer(w.ctx, who, { phone: `+22177700${String(n).padStart(4, '0')}`, name: 'Client Test' });
  for (let i = 1; i <= 3; i++) await mk(w.cashier, i);
  await rejects(mk(w.cashier, 4), 'daily_limit');
  await mk(w.cashier2, 5); // un autre membre du personnel n'est pas concerné
  w.advance(DAY_MS);
  await mk(w.cashier, 6); // et le lendemain, c'est reparti
});

test('[B] une même référence ne peut pas être déclarée sous deux opérateurs', async () => {
  const { w, c } = await assistedSetup();
  const other = await newCustomer(w);
  declare(w, c, 5000, 'SAMEREF-0001');
  throwsCode(() => declareAssistedTopup(w.ctx, other, { provider: 'wave', amount: 5000, reference: 'sameref-0001', key: key() }), 'reference_used');
});

// =================================================================== [A3] verrouillage sans fuite ni blocage à distance
test('[A3] un numéro inconnu se verrouille exactement comme un numéro connu (rien ne révèle quels comptes existent)', async () => {
  const w = await world();
  const c = await newCustomer(w);
  const trace = async (phone) => {
    const out = [];
    for (let i = 0; i < MAX_FAILED + 2; i++) {
      const e = await attempt(w, phone, '000111', '10.0.0.1');
      out.push([e.status, e.code, e.message, e.extra?.retryAfterSec]);
    }
    return out;
  };
  const known = await trace(c.phone);
  const unknown = await trace('+221779990000');
  assert.deepEqual(known, unknown);
  assert.equal(known[MAX_FAILED - 1][1], 'bad_credentials');
  assert.equal(known[MAX_FAILED][1], 'too_many_attempts');
});

test('[A3] un inconnu qui s’acharne ne peut pas enfermer le vrai titulaire hors de son compte', async () => {
  const w = await world();
  for (let i = 0; i < MAX_FAILED; i++) await attempt(w, w.manager.phone, 'mauvais-mot-de-passe', '203.0.113.9');
  assert.equal((await attempt(w, w.manager.phone, 'mauvais-mot-de-passe', '203.0.113.9')).code, 'too_many_attempts');
  // le gérant, depuis sa propre adresse, se connecte normalement
  const ok = await login(w.ctx, { phone: w.manager.phone, secret: w.passwords.manager, ip: '198.51.100.7' });
  assert.equal(ok.user.role, 'manager');
  // l'adresse de l'attaquant reste bloquée, même avec le bon mot de passe, puis se libère au bout de 15 minutes
  await rejects(login(w.ctx, { phone: w.manager.phone, secret: w.passwords.manager, ip: '203.0.113.9' }), 'too_many_attempts');
  w.advance(LOCK_MS + 1000);
  await login(w.ctx, { phone: w.manager.phone, secret: w.passwords.manager, ip: '203.0.113.9' });
});

test('[A3] changer d’adresse ne permet pas de deviner un code : plafond global par numéro', async () => {
  const w = await world();
  const c = await newCustomer(w);
  let lockedAt = -1;
  for (let i = 0; i < GLOBAL_MAX_FAILED + 5 && lockedAt < 0; i++) {
    const e = await attempt(w, c.phone, '000111', `192.0.2.${i + 1}`); // une adresse différente à chaque essai
    if (e.code === 'too_many_attempts') lockedAt = i;
  }
  assert.equal(lockedAt, GLOBAL_MAX_FAILED);
  await rejects(login(w.ctx, { phone: c.phone, secret: c.pin, ip: '198.51.100.1' }), 'too_many_attempts'); // même le bon code
  w.advance(LOCK_MS + 1000);
  const ok = await login(w.ctx, { phone: c.phone, secret: c.pin, ip: '198.51.100.1' });
  assert.equal(ok.user.id, c.id);
});

test('[A3] les échecs anciens sont oubliés au bout de 15 minutes ; un succès remet le compteur à zéro', async () => {
  const w = await world();
  const c = await newCustomer(w);
  for (let i = 0; i < MAX_FAILED - 1; i++) await attempt(w, c.phone, '000111', '10.0.0.2');
  w.advance(LOCK_MS + 1000);
  for (let i = 0; i < MAX_FAILED - 1; i++) assert.equal((await attempt(w, c.phone, '000111', '10.0.0.2')).code, 'bad_credentials');
  await login(w.ctx, { phone: c.phone, secret: c.pin, ip: '10.0.0.2' });
  for (let i = 0; i < MAX_FAILED - 1; i++) assert.equal((await attempt(w, c.phone, '000111', '10.0.0.2')).code, 'bad_credentials');
});

test('[A3] le gérant qui relance l’accès d’un client efface aussi le verrou de ce compte', async () => {
  const w = await world();
  const c = await newCustomer(w);
  for (let i = 0; i <= MAX_FAILED; i++) await attempt(w, c.phone, '000111', '10.0.0.3');
  await rejects(login(w.ctx, { phone: c.phone, secret: c.pin, ip: '10.0.0.3' }), 'too_many_attempts');
  const r = await resetCustomerAccess(w.ctx, w.manager, c.id);
  await activateCustomer(w.ctx, { phone: c.phone, code: r.activationCode, pin: '739104', ip: '10.0.0.3' });
  await login(w.ctx, { phone: c.phone, secret: '739104', ip: '10.0.0.3' });
});

test('[A3] par HTTP : même réponse pour un numéro inconnu et pour un numéro connu', async () => {
  const { call, w } = await boot();
  const sixth = async (phone) => {
    let last;
    for (let i = 0; i < MAX_FAILED + 1; i++) last = await call('POST', '/api/login', { body: { phone, secret: 'mauvais' } });
    return [last.status, last.json.error.code, last.json.error.message, last.headers.get('retry-after')];
  };
  const known = await sixth(w.manager.phone);
  const unknown = await sixth('+221779998877');
  assert.deepEqual(known, unknown);
  assert.equal(known[0], 429);
});

// =================================================================== [A4] requêtes simultanées
test('[A4] 80 connexions simultanées : pas plus de 5 essais réellement évalués', async () => {
  const w = await world();
  const c = await newCustomer(w);
  const res = await Promise.allSettled(Array.from({ length: 80 }, () => login(w.ctx, { phone: c.phone, secret: '000111', ip: '10.1.1.1' })));
  const codes = res.map((r) => r.reason.code);
  assert.equal(codes.filter((x) => x === 'bad_credentials').length, MAX_FAILED);
  assert.equal(codes.filter((x) => x === 'too_many_attempts').length, 80 - MAX_FAILED);
  assert.ok(auditCount(w.ctx, 'login_failed') <= MAX_FAILED);
  assert.ok(auditCount(w.ctx, 'account_locked') >= 1);
  await rejects(login(w.ctx, { phone: c.phone, secret: c.pin, ip: '10.1.1.1' }), 'too_many_attempts');
});

test('[A4] un numéro écrit de quatre façons n’a qu’un seul compteur', async () => {
  const w = await world();
  const c = await newCustomer(w, { phone: '+221775550888' });
  const forms = ['775550888', '+221775550888', '221775550888', '00221775550888'];
  const res = await Promise.allSettled(Array.from({ length: 40 }, (_, i) => login(w.ctx, { phone: forms[i % 4], secret: '000111', ip: '10.1.1.2' })));
  assert.equal(res.filter((r) => r.reason.code === 'bad_credentials').length, MAX_FAILED);
});

test('[A4] ressaisie du code secret en parallèle : 5 essais au plus', async () => {
  const w = await world();
  const c = await newCustomer(w);
  const res = await Promise.allSettled(Array.from({ length: 80 }, () => confirmSecret(w.ctx, c.id, '000111', '10.1.1.3')));
  const codes = res.map((r) => r.reason.code);
  assert.equal(codes.filter((x) => x === 'bad_pin').length, MAX_FAILED);
  assert.equal(codes.filter((x) => x === 'too_many_attempts').length, 80 - MAX_FAILED);
});

test('[A4] activation : les essais ratés d’une adresse ne bloquent pas la vraie activation depuis une autre', async () => {
  const w = await world();
  const created = await createCustomer(w.ctx, w.cashier, { phone: '+221775550777', name: 'Awa Diop' });
  const res = await Promise.allSettled(Array.from({ length: 80 }, () => activateCustomer(w.ctx, { phone: created.phone, code: '00000000', pin: '482915', ip: '203.0.113.5' })));
  assert.equal(res.filter((r) => r.reason.code === 'bad_activation').length, MAX_FAILED);
  assert.equal(res.filter((r) => r.reason.code === 'too_many_attempts').length, 80 - MAX_FAILED);
  const ok = await activateCustomer(w.ctx, { phone: created.phone, code: created.activationCode, pin: '482915', ip: '198.51.100.20' });
  assert.ok(ok.session.token);
});

test('[A4] approbation d’un gros paiement : le code secret ne se devine pas par des essais parallèles', async () => {
  const { call, w, loginAs } = await boot();
  const cashier = await loginAs(w.cashier.phone, w.passwords.cashier);
  const created = await call('POST', '/api/cashier/customers', { cookie: cashier, body: { phone: '+221775550999', name: 'Awa Diop' } });
  const cust = (await call('POST', '/api/activate', { body: { phone: '+221775550999', code: created.json.customer.activationCode, pin: '739104' } })).cookie;
  await call('POST', '/api/cashier/topups/cash', { cookie: cashier, body: { phone: '+221775550999', amount: 50000, key: key() } });
  const { code } = (await call('POST', '/api/customer/paycode', { cookie: cust })).json;
  const pr = await call('POST', '/api/cashier/payment-requests', { cookie: cashier, body: { code, amount: 30000, key: key() } });
  const res = await Promise.all(Array.from({ length: 18 }, () => call('POST', `/api/customer/payment-requests/${pr.json.id}/approve`, { cookie: cust, body: { pin: '000111' } })));
  assert.equal(res.filter((r) => r.json.error.code === 'bad_pin').length, MAX_FAILED);
  assert.equal(res.filter((r) => r.status === 429).length, 18 - MAX_FAILED);
  assert.equal(balanceOf(w.ctx, created.json.customer.id), 50000); // rien n'a été débité
});

// =================================================================== [A5]-[A8] argent et journal
test('[A5] un remboursement n’est pas bloqué par le plafond de solde (l’argent est dû au client), mais il est signalé', async () => {
  const w = await world({ caps: { maxTopupSingle: 50000, maxTopupDaily: 200000, maxBalance: 100000 } });
  const c = await newCustomer(w);
  fund(w, c, 50000);
  const ledgerId = await paid(w, c, 50000);
  fund(w, c, 50000);
  fund(w, c, 50000); // solde 100 000 = le plafond
  const r = refundPayment(w.ctx, w.manager, { ledgerId, reason: 'Pompe en panne' });
  assert.equal(r.balance, 150000);
  assert.equal(auditCount(w.ctx, 'ALERTE_solde_au_dessus_du_plafond'), 1);
  assert.equal(checkIntegrity(w.ctx).ok, true);
});

test('[A6] une clé d’opération rejouée pour un autre client, un autre montant ou un autre type est refusée', async () => {
  const w = await world({ ...ALL_CFG });
  const a = await newCustomer(w);
  const b = await newCustomer(w);
  const k = key();
  assert.equal(cashTopup(w.ctx, w.cashier, { phone: a.phone, amount: 10000, key: k }).balance, 10000);
  throwsCode(() => cashTopup(w.ctx, w.cashier, { phone: b.phone, amount: 10000, key: k }), 'key_reuse'); // autre client
  throwsCode(() => cashTopup(w.ctx, w.cashier, { phone: a.phone, amount: 5000, key: k }), 'key_reuse'); // autre montant
  assert.equal(balanceOf(w.ctx, b.id), 0);
  assert.equal(cashTopup(w.ctx, w.cashier, { phone: a.phone, amount: 10000, key: k }).replayed, true); // le vrai rejeu passe
  assert.equal(ledgerCount(w.ctx, 'topup_cash'), 1);
  // demande de paiement : même clé, autre code client
  fund(w, b, 10000);
  const kk = key();
  const req = createPaymentRequest(w.ctx, w.cashier, { code: createPayCode(w.ctx, a).code, amount: 1000, key: kk });
  throwsCode(() => createPaymentRequest(w.ctx, w.cashier, { code: createPayCode(w.ctx, b).code, amount: 1000, key: kk }), 'key_reuse');
  assert.equal(createPaymentRequest(w.ctx, w.cashier, { code: w.ctx.db.prepare('SELECT code FROM pay_codes WHERE id = (SELECT pay_code_id FROM payment_requests WHERE id = ?)').get(req.id).code, amount: 1000, key: kk }).id, req.id);
  // la même clé ne passe pas d'une recharge « à la main » à une recharge Wave, ni l'inverse
  const wave = fakeWave();
  w.ctx.fetch = wave.fetch;
  const k2 = key();
  declareAssistedTopup(w.ctx, a, { provider: 'orange', amount: 5000, reference: 'MIX-REF-0001', key: k2 });
  await rejects(startWaveTopup(w.ctx, a, { amount: 5000, key: k2 }), 'key_reuse');
  const k3 = key();
  await startWaveTopup(w.ctx, b, { amount: 5000, key: k3 });
  throwsCode(() => declareAssistedTopup(w.ctx, b, { provider: 'orange', amount: 5000, reference: 'MIX-REF-0002', key: k3 }), 'key_reuse');
});

test('[A7] la clôture de caisse refuse tout ce qui n’est pas un vrai nombre entier', async () => {
  const w = await world();
  for (const bad of [null, '', ' ', [], false, true, '0x10', '1e3', -1, 1.5, '12abc', {}, undefined, NaN, Infinity, '9'.repeat(12)]) {
    throwsCode(() => closeShift(w.ctx, w.cashier, { countedCash: bad }), 'bad_amount');
  }
  assert.equal(w.ctx.db.prepare('SELECT COUNT(*) AS n FROM shift_closings').get().n, 0);
  assert.equal(closeShift(w.ctx, w.cashier, { countedCash: '0' }).counted, 0);
  assert.equal(closeShift(w.ctx, w.cashier, { countedCash: 5000 }).counted, 5000);
});

test('[A8] la création de codes de paiement est limitée par client', async () => {
  const { call, w, loginAs } = await boot();
  const cashier = await loginAs(w.cashier.phone, w.passwords.cashier);
  const created = await call('POST', '/api/cashier/customers', { cookie: cashier, body: { phone: '+221775550123', name: 'Awa Diop' } });
  const cust = (await call('POST', '/api/activate', { body: { phone: '+221775550123', code: created.json.customer.activationCode, pin: '482915' } })).cookie;
  const statuses = [];
  for (let i = 0; i < 14; i++) statuses.push((await call('POST', '/api/customer/paycode', { cookie: cust })).status);
  assert.equal(statuses.filter((s) => s === 200).length, 10);
  assert.equal(statuses.filter((s) => s === 429).length, 4);
});

test('[A8] approbation : au plus 20 appels par minute et par client, même pour des demandes qui n’existent pas', async () => {
  const { call, w, loginAs } = await boot();
  const cashier = await loginAs(w.cashier.phone, w.passwords.cashier);
  const created = await call('POST', '/api/cashier/customers', { cookie: cashier, body: { phone: '+221775550124', name: 'Awa Diop' } });
  const cust = (await call('POST', '/api/activate', { body: { phone: '+221775550124', code: created.json.customer.activationCode, pin: '482915' } })).cookie;
  const res = [];
  for (let i = 0; i < 24; i++) res.push(await call('POST', '/api/customer/payment-requests/inconnue/approve', { cookie: cust, body: {} }));
  assert.equal(res.filter((r) => r.status === 404).length, 20);
  const limited = res.filter((r) => r.status === 429);
  assert.equal(limited.length, 4);
  assert.ok(limited.every((r) => r.json.error.code === 'rate_limited'));
});

test('[A8] purge : les tables techniques ne grossissent pas sans fin, le journal n’est jamais touché', async () => {
  const w = await world();
  const c = await newCustomer(w);
  fund(w, c, 20000);
  await paid(w, c, 1000); // un paiement accepté : conservé pour toujours
  for (let i = 0; i < 30; i++) createPayCode(w.ctx, c);
  const code = createPayCode(w.ctx, c).code;
  const abandoned = createPaymentRequest(w.ctx, w.cashier, { code, amount: 1000, key: key() });
  declinePaymentRequest(w.ctx, c, abandoned.id);
  w.ctx.db.prepare("INSERT INTO webhook_events (id, provider, received_at) VALUES ('old1', 'wave', ?)").run(w.clock.t);
  const before = { ledger: ledgerCount(w.ctx), audit: w.ctx.db.prepare('SELECT COUNT(*) AS n FROM audit_log').get().n };
  w.advance(100 * DAY_MS);
  w.ctx.db.prepare("INSERT INTO webhook_events (id, provider, received_at) VALUES ('new1', 'wave', ?)").run(w.clock.t);
  expireStale(w.ctx);
  purgeOld(w.ctx);
  const n = (sql) => w.ctx.db.prepare(sql).get().n;
  assert.equal(n('SELECT COUNT(*) AS n FROM pay_codes'), 1); // seul le code du paiement accepté reste
  assert.equal(n('SELECT COUNT(*) AS n FROM payment_requests'), 1);
  assert.equal(n("SELECT COUNT(*) AS n FROM payment_requests WHERE status = 'approved'"), 1);
  assert.deepEqual(w.ctx.db.prepare('SELECT id FROM webhook_events').all().map((r) => r.id), ['new1']);
  assert.equal(ledgerCount(w.ctx), before.ledger);
  assert.equal(n('SELECT COUNT(*) AS n FROM audit_log'), before.audit);
  assert.equal(checkIntegrity(w.ctx).ok, true);
});

test('[journal] « INSERT OR REPLACE » ne peut pas réécrire une ligne du journal des opérations ni de l’audit', async () => {
  const w = await world();
  const c = await newCustomer(w);
  fund(w, c, 5000);
  const row = w.ctx.db.prepare('SELECT * FROM ledger').get();
  assert.throws(
    () => w.ctx.db.prepare('INSERT OR REPLACE INTO ledger (id, wallet_id, kind, amount, balance_after, created_at) VALUES (?,?,?,?,?,?)').run(row.id, row.wallet_id, 'topup_cash', 999999, 999999, 1),
    /journal protégé/,
  );
  const a = w.ctx.db.prepare('SELECT * FROM audit_log ORDER BY id LIMIT 1').get();
  assert.throws(() => w.ctx.db.prepare("INSERT OR REPLACE INTO audit_log (id, at, action) VALUES (?, 1, 'x')").run(a.id), /journal d.audit/);
  assert.deepEqual({ ...w.ctx.db.prepare('SELECT * FROM ledger WHERE id = ?').get(row.id) }, { ...row }); // intact
  assert.equal(checkIntegrity(w.ctx).ok, true);
});

test('[tableau de bord] espèces encaissées et pas encore clôturées, par caissier', async () => {
  const w = await world();
  const c = await newCustomer(w);
  cashTopup(w.ctx, w.cashier, { phone: c.phone, amount: 10000, key: key() });
  cashTopup(w.ctx, w.cashier2, { phone: c.phone, amount: 5000, key: key() });
  let open = daySummary(w.ctx, null, {}).openCash;
  assert.deepEqual(open.map((o) => [o.cashier, o.amount]).sort(), [['Caissier Deux', 5000], ['Caissier Un', 10000]]);
  closeShift(w.ctx, w.cashier, { countedCash: 10000 });
  open = daySummary(w.ctx, null, {}).openCash;
  assert.deepEqual(open.map((o) => [o.cashier, o.amount]), [['Caissier Deux', 5000]]);
});

// =================================================================== poivre des codes secrets
test('[B] poivre : le code est haché avec un secret du serveur ; un autre poivre, ou aucun, ne le reconnaît pas', async () => {
  setPepper('x'.repeat(40));
  try {
    const h = await hashSecret('482915');
    assert.ok(h.startsWith('scryptp$'));
    assert.equal(await verifySecret('482915', h), true);
    assert.equal(await verifySecret('000111', h), false);
    setPepper('y'.repeat(40));
    assert.equal(await verifySecret('482915', h), false);
    setPepper('');
    assert.equal(await verifySecret('482915', h), false); // jamais « ouvert » faute de poivre
  } finally {
    setPepper('');
  }
});

test('[B] poivre ajouté après coup : les anciens codes restent valables et sont renforcés à la connexion suivante', async () => {
  const w = await world();
  const c = await newCustomer(w);
  assert.ok(w.ctx.db.prepare('SELECT secret_hash FROM users WHERE id = ?').get(c.id).secret_hash.startsWith('scrypt$'));
  setPepper('z'.repeat(40));
  try {
    await login(w.ctx, { phone: c.phone, secret: c.pin });
    assert.ok(w.ctx.db.prepare('SELECT secret_hash FROM users WHERE id = ?').get(c.id).secret_hash.startsWith('scryptp$'));
    await login(w.ctx, { phone: c.phone, secret: c.pin });
    await rejects(login(w.ctx, { phone: c.phone, secret: '000111' }), 'bad_credentials');
  } finally {
    setPepper('');
  }
});

test('[B] démarrage : poivre obligatoire en https, 32 caractères minimum, jamais changé en silence', () => {
  try {
    const mk = (over) => makeCtx(over).ctx;
    assert.throws(() => initAuth(mk({ publicUrl: 'https://wallet.example.sn' })), /PIN_PEPPER est obligatoire/);
    assert.throws(() => initAuth(mk({ pinPepper: 'court' })), /trop court/);
    const ctx = mk({ publicUrl: 'https://wallet.example.sn', pinPepper: 'a'.repeat(40) });
    initAuth(ctx);
    initAuth(ctx); // même poivre : rien à signaler
    ctx.cfg.pinPepper = 'b'.repeat(40);
    assert.throws(() => initAuth(ctx), /n’est plus celui utilisé à l’installation/);
    ctx.cfg.pinPepper = '';
    ctx.cfg.publicUrl = 'http://localhost:3000';
    assert.throws(() => initAuth(ctx), /n’est plus celui utilisé à l’installation/); // poivre retiré : refusé aussi
    // base créée sans poivre, puis poivre ajouté : autorisé (mise à niveau)
    const c2 = mk({});
    initAuth(c2);
    c2.cfg.pinPepper = 'c'.repeat(40);
    initAuth(c2);
    c2.cfg.pinPepper = '';
    assert.throws(() => initAuth(c2), /n’est plus celui utilisé à l’installation/);
  } finally {
    setPepper('');
  }
});

test('[B] poivre perdu : la procédure de secours remet tous les accès à zéro, puis chacun se réactive', async () => {
  const A = 'a'.repeat(40);
  const B = 'b'.repeat(40);
  const w = await world();
  try {
    w.ctx.cfg.pinPepper = A;
    initAuth(w.ctx);
    const c = await newCustomer(w); // code secret haché avec le poivre A
    const { session } = await login(w.ctx, { phone: c.phone, secret: c.pin });
    // le poivre est perdu et remplacé : le démarrage est refusé tant que la procédure de secours n'a pas été lancée
    w.ctx.cfg.pinPepper = B;
    assert.throws(() => initAuth(w.ctx), /n’est plus celui utilisé à l’installation.*--new-pepper/s);
    // procédure de « npm run seed -- --new-pepper --confirm=REINITIALISER »
    w.ctx.db.prepare("DELETE FROM meta WHERE key = 'pepper_check'").run();
    initAuth(w.ctx);
    const issued = await resetAllSecrets(w.ctx);
    assert.equal(issued.length, 4); // administrateur, gérant, deux caissiers
    assert.ok(issued.every((s) => /^[0-9]{8}$/.test(s.activationCode)));
    assert.equal(userFromToken(w.ctx, session.token), null); // toutes les sessions sont fermées
    assert.equal(w.ctx.db.prepare('SELECT COUNT(*) AS n FROM users WHERE secret_hash IS NOT NULL').get().n, 0); // plus aucun code secret conservé
    assert.equal(w.ctx.db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'customer' AND activation_hash IS NOT NULL").get().n, 0); // les clients attendent le code du gérant
    await rejects(login(w.ctx, { phone: c.phone, secret: c.pin }), 'bad_credentials'); // l'ancien code client ne marche plus
    await rejects(login(w.ctx, { phone: w.manager.phone, secret: w.passwords.manager }), 'bad_credentials');
    assert.equal(auditCount(w.ctx, 'ALERTE_tous_les_acces_reinitialises'), 1);
    initAuth(w.ctx); // le nouveau poivre est désormais celui de l'installation : le redémarrage est accepté
    // le gérant se réactive avec son nouveau code puis redonne un code au client
    const mgr = issued.find((s) => s.id === w.manager.id);
    await activateStaff(w.ctx, { phone: mgr.phone, code: mgr.activationCode, password: 'Nouveau-Mot-Gerant-26' });
    await login(w.ctx, { phone: mgr.phone, secret: 'Nouveau-Mot-Gerant-26' });
    assert.ok(w.ctx.db.prepare('SELECT secret_hash FROM users WHERE id = ?').get(w.manager.id).secret_hash.startsWith('scryptp$'));
    const rc = await resetCustomerAccess(w.ctx, w.manager, c.id);
    await activateCustomer(w.ctx, { phone: c.phone, code: rc.activationCode, pin: '739104' });
    await login(w.ctx, { phone: c.phone, secret: '739104' });
  } finally {
    setPepper('');
  }
});

test('[B] poivre perdu : « npm run seed -- --new-pepper » exige une confirmation explicite, puis réinitialise', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sw-pepper-'));
  const A = 'a'.repeat(40);
  const B = 'b'.repeat(40);
  const dbPath = join(dir, 'wallet.db');
  const env = (pepper) => ({ ...process.env, DB_PATH: dbPath, PIN_PEPPER: pepper, PUBLIC_URL: 'http://localhost:3000' });
  const run = (pepper, ...args) => execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'scripts/seed.js', ...args], { env: env(pepper), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const runFails = (pepper, ...args) => {
    try { run(pepper, ...args); } catch (e) { return `${e.stderr}${e.stdout}`; }
    return assert.fail('la commande aurait dû échouer');
  };
  const open = (pepper) => {
    const cfg = loadConfig({ DB_PATH: dbPath, PIN_PEPPER: pepper, PUBLIC_URL: 'http://localhost:3000' });
    const db = openDb(cfg.dbPath);
    return { db, ctx: { db, cfg, now: () => Date.now(), fetch: globalThis.fetch } };
  };
  try {
    const first = run(A, '--admin-phone=770001234', '--admin-name=Admin Secours');
    const code = /Code d'activation\s*:\s*(\d{4}) (\d{4})/.exec(first).slice(1).join('');
    let o = open(A);
    initAuth(o.ctx);
    await activateStaff(o.ctx, { phone: '+221770001234', code, password: 'Mot-De-Passe-Secours-26' });
    o.db.close();
    // le poivre a changé : les commandes ordinaires refusent, et la commande de secours exige sa confirmation
    assert.match(runFails(B, '--reset-access=770001234'), /n’est plus celui utilisé à l’installation/);
    assert.match(runFails(B, '--new-pepper'), /--confirm=REINITIALISER/);
    // avec la confirmation : tout est remis à zéro, un nouveau code est affiché pour chaque membre du personnel
    const out = run(B, '--new-pepper', '--confirm=REINITIALISER');
    const code2 = /\+221770001234\s+code : (\d{4}) (\d{4})/.exec(out).slice(1).join('');
    o = open(B);
    initAuth(o.ctx);
    await rejects(login(o.ctx, { phone: '+221770001234', secret: 'Mot-De-Passe-Secours-26' }), 'bad_credentials');
    await activateStaff(o.ctx, { phone: '+221770001234', code: code2, password: 'Nouveau-Mot-Secours-26' });
    await login(o.ctx, { phone: '+221770001234', secret: 'Nouveau-Mot-Secours-26' });
    o.db.close();
  } finally {
    setPepper('');
    rmSync(dir, { recursive: true, force: true });
  }
});

// =================================================================== hachage, proxy, Wave
test('[B] une rafale de hachages ne bloque pas le serveur : file d’attente bornée, puis tout repart', async () => {
  const res = await Promise.allSettled(Array.from({ length: 100 }, () => hashSecret('482915')));
  const busy = res.filter((r) => r.status === 'rejected' && r.reason.code === 'busy');
  assert.ok(busy.length > 0 && busy.length < 100, `${busy.length} refus « serveur occupé »`);
  assert.ok(res.some((r) => r.status === 'fulfilled'));
  assert.ok((await hashSecret('482915')).startsWith('scrypt'));
});

test('[B] TRUST_PROXY exige un serveur joignable seulement par le proxy ; X-Forwarded-For n’est cru que dans ce cas', () => {
  assert.equal(loadConfig({}).host, '127.0.0.1');
  assert.throws(() => loadConfig({ TRUST_PROXY: 'oui', HOST: '0.0.0.0' }), /TRUST_PROXY=oui exige HOST=127.0.0.1/);
  assert.equal(loadConfig({ TRUST_PROXY: 'oui', HOST: '127.0.0.1' }).trustProxy, true);
  assert.equal(loadConfig({ HOST: '0.0.0.0' }).trustProxy, false);
  const req = { headers: { 'x-forwarded-for': '6.6.6.6, 1.2.3.4' }, socket: { remoteAddress: '9.9.9.9' } };
  assert.equal(clientIp(req, false), '9.9.9.9'); // un en-tête forgé est ignoré
  assert.equal(clientIp(req, true), '1.2.3.4'); // derrière le proxy : la dernière valeur est celle qu'il a ajoutée
});

async function waveSetup() {
  const w = await world(ALL_CFG);
  const wave = fakeWave();
  w.ctx.fetch = wave.fetch;
  return { w, wave };
}

test('[B] rattrapage Wave : des recharges en échec permanent ne monopolisent pas les passages suivants', async () => {
  const { w, wave } = await waveSetup();
  for (let i = 0; i < 9; i++) {
    const c = await newCustomer(w);
    for (let j = 0; j < 3; j++) await startWaveTopup(w.ctx, c, { amount: 5000, key: key() });
  }
  const pending = w.ctx.db.prepare("SELECT id, provider_ref FROM topups WHERE status = 'pending' ORDER BY id").all();
  assert.equal(pending.length, 27);
  for (const t of pending.slice(0, 20)) wave.state.failIds.add(t.provider_ref); // Wave répond en erreur pour les 20 premières
  for (const t of pending.slice(20)) wave.pay(t.provider_ref); // les 7 dernières sont payées
  w.advance(2 * 60_000);
  assert.equal((await reconcileWave(w.ctx)).checked, 0); // 1er passage : les 20 premières échouent
  assert.equal((await reconcileWave(w.ctx)).checked, 7); // 2e passage : le curseur a avancé, les 7 payées sont créditées
  assert.equal(ledgerCount(w.ctx, 'topup_wave'), 7);
  assert.equal(checkIntegrity(w.ctx).ok, true);
});

test('[B] un paiement Wave crédité automatiquement ne peut pas être crédité une 2e fois « à la main »', async () => {
  const { w, wave } = await waveSetup();
  const c = await newCustomer(w);
  const t1 = await startWaveTopup(w.ctx, c, { amount: 5000, key: key() });
  const s1 = w.ctx.db.prepare('SELECT provider_ref FROM topups WHERE id = ?').get(t1.id).provider_ref;
  wave.pay(s1);
  await refreshWaveTopup(w.ctx, c, t1.id);
  const txn = wave.sessions.get(s1).transaction_id;
  assert.equal(w.ctx.db.prepare('SELECT txn_ref FROM topups WHERE id = ?').get(t1.id).txn_ref, txn);
  assert.equal(balanceOf(w.ctx, c.id), 5000);
  // le client déclare ensuite la même transaction « à la main » (même en minuscules) : refusé
  throwsCode(() => declareAssistedTopup(w.ctx, c, { provider: 'wave', amount: 5000, reference: txn.toLowerCase(), key: key() }), 'reference_used');

  // dans l'autre ordre : déclaration d'abord, crédit automatique ensuite → la déclaration est écartée toute seule
  const t2 = await startWaveTopup(w.ctx, c, { amount: 5000, key: key() });
  const s2 = w.ctx.db.prepare('SELECT provider_ref FROM topups WHERE id = ?').get(t2.id).provider_ref;
  wave.pay(s2);
  const txn2 = wave.sessions.get(s2).transaction_id;
  const manual = declareAssistedTopup(w.ctx, c, { provider: 'wave', amount: 5000, reference: txn2, key: key() });
  await refreshWaveTopup(w.ctx, c, t2.id);
  assert.equal(balanceOf(w.ctx, c.id), 10000);
  throwsCode(() => confirmAssistedTopup(w.ctx, w.manager, manual.id), 'not_pending');
  assert.equal(w.ctx.db.prepare('SELECT note FROM topups WHERE id = ?').get(manual.id).note, 'Déjà créditée automatiquement par Wave');

  // dernier garde-fou : même si une déclaration passait entre les mailles, la confirmation vérifie encore
  const sneaky = declareAssistedTopup(w.ctx, c, { provider: 'orange', amount: 5000, reference: 'T_SNEAKY0001', key: key() });
  w.ctx.db.prepare('UPDATE topups SET txn_ref = ? WHERE id = ?').run('T_SNEAKY0001', t1.id);
  throwsCode(() => confirmAssistedTopup(w.ctx, w.manager, sneaky.id), 'already_credited');
  assert.equal(balanceOf(w.ctx, c.id), 10000);
  assert.equal(checkIntegrity(w.ctx).ok, true);
});

// =========================================================================== cloisonnement par station (version 3.5)
test('cloisonnement par station : gérant forcé sur sa station, administrateur vue globale avec filtre optionnel', async () => {
  const w = await world();
  // Station 2 : deuxième gérant et deuxième caissier pour y tenir une caisse parallèle.
  const mgr2 = asSession(await createStaff(w.ctx, null, { role: 'manager', phone: '+221770000911', name: 'Gérant 2', password: 'Manager2-pass-2026!', stationId: w.station2.id }));
  const cash2 = asSession(await createStaff(w.ctx, null, { role: 'cashier', phone: '+221770000912', name: 'Caissier 2', password: 'Cashier2-pass-2026!', stationId: w.station2.id }));
  // Un gérant doit avoir une station : il est désormais interdit de le créer sans.
  await rejects(createStaff(w.ctx, null, { role: 'manager', phone: '+221770000920', name: 'Hors station', password: 'ok-password-2026!' }), 'station_required');

  const a = await newCustomer(w, { phone: '+221774444001', name: 'Client A' });
  const b = await newCustomer(w, { phone: '+221774444002', name: 'Client B' });
  fund(w, a, 20000); fund(w, b, 20000);

  // Un paiement dans chaque station.
  const codeA = createPayCode(w.ctx, a).code;
  const reqA = createPaymentRequest(w.ctx, w.cashier, { code: codeA, amount: 3000, key: key() });
  await approvePaymentRequest(w.ctx, a, reqA.id);
  const codeB = createPayCode(w.ctx, b).code;
  const reqB = createPaymentRequest(w.ctx, cash2, { code: codeB, amount: 7000, key: key() });
  await approvePaymentRequest(w.ctx, b, reqB.id);

  // Gérant de la station 1 : ne voit que son paiement ; même limite dans le résumé de la journée.
  const mgr1Payments = listPayments(w.ctx, w.manager, {});
  assert.deepEqual(mgr1Payments.map((p) => p.amount).sort(), [3000]);
  const mgr1Sum = daySummary(w.ctx, w.manager, {});
  assert.equal(mgr1Sum.payments.total, 3000);

  // Gérant de la station 2 : ne voit que le sien.
  const mgr2Payments = listPayments(w.ctx, mgr2, {});
  assert.deepEqual(mgr2Payments.map((p) => p.amount).sort(), [7000]);
  assert.equal(daySummary(w.ctx, mgr2, {}).payments.total, 7000);

  // Administrateur : par défaut, tout est visible.
  const admAll = listPayments(w.ctx, w.admin, {});
  assert.deepEqual(admAll.map((p) => p.amount).sort((x, y) => x - y), [3000, 7000]);
  assert.equal(daySummary(w.ctx, w.admin, {}).payments.total, 10000);
  // Administrateur : filtré sur la station 2, il ne voit que celle-ci.
  const admSt2 = listPayments(w.ctx, w.admin, { stationId: w.station2.id });
  assert.deepEqual(admSt2.map((p) => p.amount), [7000]);
  assert.equal(daySummary(w.ctx, w.admin, { stationId: w.station2.id }).payments.total, 7000);
});
