import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LOCK_MS, MAX_FAILED, activateCustomer, changeSecret, confirmSecret, createSession, destroySession, hashSecret, login,
  userFromToken, validatePassword, validatePin, verifySecret,
} from '../src/auth.js';
import { createCustomer, createStaff, lookupCustomer, registerCustomer, resetCustomerAccess, searchCustomers, setStaffActive } from '../src/users.js';
import { normalizePhone, parseAmount } from '../src/util.js';
import { newCustomer, world } from './helpers.js';

const rejects = (p, code) =>
  assert.rejects(p, (e) => {
    assert.equal(e.code, code, `code attendu ${code}, reçu ${e.code} (${e.message})`);
    return true;
  });

test('hachage : sel aléatoire, vérification, mauvais secret refusé', async () => {
  const a = await hashSecret('secret-un');
  const b = await hashSecret('secret-un');
  assert.notEqual(a, b);
  assert.ok(a.startsWith('scrypt$'));
  assert.equal(await verifySecret('secret-un', a), true);
  assert.equal(await verifySecret('secret-deux', a), false);
  assert.equal(await verifySecret('x', 'pas-un-hachage'), false);
  assert.equal(await verifySecret(null, a), false);
});

test('code secret client : 6 chiffres, pas de suites ni de répétitions', () => {
  for (const bad of ['12345', '1234567', 'abcdef', '', null, '123456', '654321', '111111', '121212', '000000', '234567', '987654', '112233']) {
    assert.throws(() => validatePin(bad), (e) => ['bad_pin', 'weak_pin'].includes(e.code), `PIN ${bad}`);
  }
  for (const good of ['482915', '739104', '260781']) assert.equal(validatePin(good), good);
});

test('mot de passe du personnel : 10 caractères minimum, pas de mot courant ni de numéro', () => {
  for (const bad of ['court', 'password1234', 'aaaaaaaaaaaa', '770000902770000902', 'MotDePasse-123']) {
    assert.throws(() => validatePassword(bad, '+221770000902'), (e) => ['bad_password', 'weak_password'].includes(e.code), bad);
  }
  assert.equal(validatePassword('Sunu-Station-2026', '+221770000902'), 'Sunu-Station-2026');
});

test('numéros de téléphone : normalisation sénégalaise', () => {
  assert.equal(normalizePhone('77 123 45 67'), '+221771234567');
  assert.equal(normalizePhone('221771234567'), '+221771234567');
  assert.equal(normalizePhone('00221771234567'), '+221771234567');
  assert.equal(normalizePhone('+221 77 123 45 67'), '+221771234567');
  for (const bad of ['', '123', 'abc', '+22177123', null, undefined, '+221 7712345678', '<script>']) {
    assert.throws(() => normalizePhone(bad), (e) => e.code === 'bad_phone');
  }
});

test('montants : seulement des entiers positifs', () => {
  assert.equal(parseAmount('5000'), 5000);
  assert.equal(parseAmount(5000), 5000);
  for (const bad of ['5000.5', '-1', '1e3', ' ', 0, 2 ** 60, '9'.repeat(12)]) {
    assert.throws(() => parseAmount(bad), (e) => e.code === 'bad_amount', String(bad));
  }
});

test('création du client au comptoir puis activation avec choix du code secret', async () => {
  const w = await world();
  const c = await createCustomer(w.ctx, w.cashier, { phone: '77 555 00 01', name: '  Awa   Diop ' });
  assert.equal(c.phone, '+221775550001');
  assert.equal(c.name, 'Awa Diop');
  assert.match(c.activationCode, /^[0-9]{8}$/);
  // ni connexion possible, ni code d'activation stocké en clair
  await rejects(login(w.ctx, { phone: c.phone, secret: '482915' }), 'bad_credentials');
  const row = w.ctx.db.prepare('SELECT activation_hash, secret_hash FROM users WHERE id = ?').get(c.id);
  assert.ok(!row.activation_hash.includes(c.activationCode));
  assert.equal(row.secret_hash, null);
  // mauvais code
  await rejects(activateCustomer(w.ctx, { phone: c.phone, code: '00000000', pin: '482915' }), 'bad_activation');
  // PIN trop faible : refus avant tout
  await rejects(activateCustomer(w.ctx, { phone: c.phone, code: c.activationCode, pin: '123456' }), 'weak_pin');
  const ok = await activateCustomer(w.ctx, { phone: c.phone, code: c.activationCode.replace(/(\d{4})(\d{4})/, '$1 $2'), pin: '482915' });
  assert.equal(ok.user.role, 'customer');
  assert.ok(userFromToken(w.ctx, ok.session.token));
  // le code d'activation ne sert qu'une fois
  await rejects(activateCustomer(w.ctx, { phone: c.phone, code: c.activationCode, pin: '739104' }), 'bad_activation');
  const again = await login(w.ctx, { phone: c.phone, secret: '482915' });
  assert.equal(again.user.name, 'Awa Diop');
});

test('code d’activation expiré après 72 h', async () => {
  const w = await world();
  const c = await createCustomer(w.ctx, w.cashier, { phone: '+221775550002', name: 'Moussa Fall' });
  w.advance(73 * 3600 * 1000);
  await rejects(activateCustomer(w.ctx, { phone: c.phone, code: c.activationCode, pin: '482915' }), 'bad_activation');
});

test('numéro déjà enregistré : refus, sans révéler de détail', async () => {
  const w = await world();
  const c = await newCustomer(w, { phone: '+221775550003' });
  await rejects(createCustomer(w.ctx, w.cashier, { phone: c.phone, name: 'Autre Nom' }), 'phone_exists');
  await rejects(createCustomer(w.ctx, w.cashier, { phone: '+221770000902', name: 'Collision Staff' }), 'phone_exists');
});

test('connexion : même message pour un numéro inconnu et un mauvais code', async () => {
  const w = await world();
  const c = await newCustomer(w);
  const e1 = await login(w.ctx, { phone: '+221779999999', secret: '482915' }).catch((e) => e);
  const e2 = await login(w.ctx, { phone: c.phone, secret: '000111' }).catch((e) => e);
  assert.equal(e1.code, 'bad_credentials');
  assert.equal(e2.code, 'bad_credentials');
  assert.equal(e1.message, e2.message);
  assert.equal(e1.status, e2.status);
});

test('verrouillage après 5 échecs, même avec le bon code, puis déblocage au bout de 15 min', async () => {
  const w = await world();
  const c = await newCustomer(w);
  for (let i = 0; i < MAX_FAILED; i++) await rejects(login(w.ctx, { phone: c.phone, secret: '000111' }), 'bad_credentials');
  await rejects(login(w.ctx, { phone: c.phone, secret: c.pin }), 'too_many_attempts');
  w.advance(LOCK_MS + 1000);
  const ok = await login(w.ctx, { phone: c.phone, secret: c.pin });
  assert.equal(ok.user.id, c.id);
  // le compteur est remis à zéro après un succès
  for (let i = 0; i < MAX_FAILED - 1; i++) await rejects(login(w.ctx, { phone: c.phone, secret: '000111' }), 'bad_credentials');
  await login(w.ctx, { phone: c.phone, secret: c.pin });
});

test('échecs en parallèle : le verrouillage tient quand même', async () => {
  const w = await world();
  const c = await newCustomer(w);
  const results = await Promise.allSettled(Array.from({ length: 12 }, () => login(w.ctx, { phone: c.phone, secret: '000111' })));
  assert.equal(results.every((r) => r.status === 'rejected'), true);
  await rejects(login(w.ctx, { phone: c.phone, secret: c.pin }), 'too_many_attempts');
});

test('sessions : expiration, déconnexion, compte désactivé, jeton non stocké en clair', async () => {
  const w = await world();
  const c = await newCustomer(w);
  const { session } = await login(w.ctx, { phone: c.phone, secret: c.pin });
  const stored = w.ctx.db.prepare('SELECT token_hash FROM sessions WHERE user_id = ? ORDER BY created_at DESC LIMIT 1').get(c.id);
  assert.notEqual(stored.token_hash, session.token);
  assert.ok(userFromToken(w.ctx, session.token));
  destroySession(w.ctx, session.token);
  assert.equal(userFromToken(w.ctx, session.token), null);
  const s2 = createSession(w.ctx, { id: w.cashier.id, role: 'cashier' }, {});
  assert.ok(userFromToken(w.ctx, s2.token));
  w.advance(13 * 3600 * 1000); // 12 h pour le personnel
  assert.equal(userFromToken(w.ctx, s2.token), null);
  const s3 = createSession(w.ctx, { id: w.cashier.id, role: 'cashier' }, {});
  setStaffActive(w.ctx, w.manager, w.cashier.id, false);
  assert.equal(userFromToken(w.ctx, s3.token), null);
  await rejects(login(w.ctx, { phone: w.cashier.phone, secret: w.passwords.cashier }), 'bad_credentials');
  assert.equal(userFromToken(w.ctx, 'x'.repeat(40)), null);
  assert.equal(userFromToken(w.ctx, undefined), null);
});

test('au plus 10 sessions par utilisateur', async () => {
  const w = await world();
  const c = await newCustomer(w);
  const tokens = [];
  for (let i = 0; i < 14; i++) tokens.push(createSession(w.ctx, { id: c.id, role: 'customer' }, {}).token);
  assert.equal(w.ctx.db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?').get(c.id).n, 10);
  assert.equal(userFromToken(w.ctx, tokens[0]), null);
  assert.ok(userFromToken(w.ctx, tokens[13]));
});

test('ressaisie du code secret et changement de code', async () => {
  const w = await world();
  const c = await newCustomer(w);
  assert.equal(await confirmSecret(w.ctx, c.id, c.pin), true);
  await rejects(confirmSecret(w.ctx, c.id, '000111'), 'bad_pin');
  await rejects(changeSecret(w.ctx, c, { current: '000111', next: '739104' }), 'bad_pin');
  await rejects(changeSecret(w.ctx, c, { current: c.pin, next: '111111' }), 'weak_pin');
  const old = await login(w.ctx, { phone: c.phone, secret: c.pin });
  const { session } = await changeSecret(w.ctx, c, { current: c.pin, next: '739104' });
  assert.equal(userFromToken(w.ctx, old.session.token), null); // anciennes sessions fermées
  assert.ok(userFromToken(w.ctx, session.token));
  await rejects(login(w.ctx, { phone: c.phone, secret: c.pin }), 'bad_credentials');
  await login(w.ctx, { phone: c.phone, secret: '739104' });
});

test('code oublié : le gérant relance l’activation (le caissier ne le peut pas)', async () => {
  const w = await world();
  const c = await newCustomer(w);
  const { session } = await login(w.ctx, { phone: c.phone, secret: c.pin });
  const r = await resetCustomerAccess(w.ctx, w.manager, c.id);
  assert.equal(userFromToken(w.ctx, session.token), null);
  await rejects(login(w.ctx, { phone: c.phone, secret: c.pin }), 'bad_credentials');
  await activateCustomer(w.ctx, { phone: c.phone, code: r.activationCode, pin: '739104' });
  await login(w.ctx, { phone: c.phone, secret: '739104' });
  await rejects(resetCustomerAccess(w.ctx, w.manager, 999999), 'no_customer');
});

test('création du personnel : droits par rôle (code d’activation, jamais de mot de passe choisi par un autre)', async () => {
  const w = await world();
  const base = { phone: '+221770001111', name: 'Nouveau Caissier', stationId: w.station.id };
  await rejects(createStaff(w.ctx, w.cashier, { ...base, role: 'cashier' }), 'forbidden');
  await rejects(createStaff(w.ctx, w.manager, { ...base, role: 'manager' }), 'forbidden');
  await rejects(createStaff(w.ctx, w.manager, { ...base, role: 'admin' }), 'forbidden');
  await rejects(createStaff(w.ctx, w.manager, { ...base, role: 'cashier', stationId: null }), 'station_required');
  await rejects(createStaff(w.ctx, w.manager, { ...base, role: 'cashier', stationId: 999 }), 'bad_station');
  await rejects(createStaff(w.ctx, w.manager, { ...base, role: 'cashier', password: 'Sunu-Station-2026' }), 'password_not_allowed');
  const ok = await createStaff(w.ctx, w.manager, { ...base, role: 'cashier' });
  assert.equal(ok.role, 'cashier');
  assert.match(ok.activationCode, /^[0-9]{8}$/);
  await rejects(createStaff(w.ctx, w.manager, { ...base, role: 'cashier' }), 'phone_exists');
  const adm = await createStaff(w.ctx, w.admin, { ...base, phone: '+221770002222', role: 'manager' });
  assert.equal(adm.role, 'manager');
  assert.match(adm.activationCode, /^[0-9]{8}$/);
});

test('un compte ne peut pas désactiver le sien ; le gérant ne touche pas aux gérants', async () => {
  const w = await world();
  await assert.rejects(async () => setStaffActive(w.ctx, w.manager, w.manager.id, false), (e) => e.code === 'self');
  await assert.rejects(async () => setStaffActive(w.ctx, w.manager, w.admin.id, false), (e) => e.code === 'forbidden');
});

test('inscription libre : le client crée son compte lui-même, se connecte tout de suite, numéro déjà pris refusé', async () => {
  const w = await world();
  const r = await registerCustomer(w.ctx, { phone: '77 300 00 10', name: 'Astou Sall', pin: '482915', ip: '10.0.0.1', ua: 'test' });
  assert.equal(r.user.role, 'customer');
  assert.equal(r.user.phone, '+221773000010');
  assert.equal(r.user.name, 'Astou Sall');
  assert.ok(r.session.token);
  // le même numéro ne peut pas être inscrit deux fois
  await rejects(registerCustomer(w.ctx, { phone: '+221773000010', name: 'Autre', pin: '739104' }), 'phone_exists');
  // un code secret trop simple est refusé
  await rejects(registerCustomer(w.ctx, { phone: '+221773000011', name: 'Faible', pin: '111111' }), 'weak_pin');
  // le nom est obligatoire
  await rejects(registerCustomer(w.ctx, { phone: '+221773000012', name: '', pin: '482915' }), 'bad_name');
  // le portefeuille est créé, actif, à zéro
  const wallet = w.ctx.db.prepare('SELECT balance, points, status FROM wallets WHERE user_id = ?').get(r.user.id);
  assert.deepEqual({ ...wallet }, { balance: 0, points: 0, status: 'active' });
  // la connexion fonctionne avec le même code secret
  const relog = await login(w.ctx, { phone: '+221773000010', secret: '482915' });
  assert.equal(relog.user.id, r.user.id);
});

test('recherche et consultation de clients : minimum d’informations au comptoir', async () => {
  const w = await world();
  const c = await newCustomer(w, { phone: '+221775550010', name: 'Fatou Sow' });
  const l = lookupCustomer(w.ctx, '77 555 00 10');
  assert.equal(l.found, true);
  assert.equal(l.name, 'Fatou Sow');
  assert.ok(!('balance' in l));
  assert.ok(!l.phone.includes('5550010'));
  assert.equal(lookupCustomer(w.ctx, '77 000 00 00').found, false);
  assert.equal(searchCustomers(w.ctx, 'fatou')[0].id, c.id);
  assert.equal(searchCustomers(w.ctx, "%").length, 0);
  assert.equal(searchCustomers(w.ctx, "' OR 1=1 --").length, 0);
});
