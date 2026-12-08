// Version 3 : messages dans l'application, blocage du portefeuille par le client, fiche des stations.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { activateCustomer, userFromToken } from '../src/auth.js';
import {
  approvePaymentRequest, checkIntegrity, createPayCode, createPaymentRequest, purgeOld, refundPayment, walletView,
} from '../src/ledger.js';
import { listNotifications, markNotificationsRead, notify, unreadCount } from '../src/notify.js';
import { confirmAssistedTopup, declareAssistedTopup, refreshWaveTopup, startWaveTopup } from '../src/topups.js';
import { blockOwnWallet, createCustomer, createStation, listPublicStations, setWalletStatus, updateStation } from '../src/users.js';
import { DAY_MS } from '../src/util.js';
import { ALL_CFG, bootHttp, fakeWave, fund, key, newCustomer, world } from './helpers.js';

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
const auditCount = (ctx, action) => ctx.db.prepare('SELECT COUNT(*) AS n FROM audit_log WHERE action = ?').get(action).n;
const messages = (w, c) => listNotifications(w.ctx, c.id, {}).items.slice().reverse(); // du plus ancien au plus récent

function pay(w, c, amount, cashier = w.cashier) {
  const { code } = createPayCode(w.ctx, c);
  const req = createPaymentRequest(w.ctx, cashier, { code, amount, key: key() });
  approvePaymentRequest(w.ctx, c, req.id);
  return w.ctx.db.prepare('SELECT ledger_id AS id FROM payment_requests WHERE id = ?').get(req.id).id;
}

// =================================================================== messages
test('messages : une recharge en espèces, un paiement et un remboursement donnent chacun un message juste', async () => {
  const w = await world();
  const c = await newCustomer(w);
  fund(w, c, 10000);
  const ledgerId = pay(w, c, 3000);
  refundPayment(w.ctx, w.manager, { ledgerId, reason: 'Erreur de saisie du montant' });
  const m = messages(w, c);
  assert.deepEqual(m.map((x) => x.kind), ['topup', 'payment', 'refund']);
  assert.equal(m[0].title, 'Recharge reçue');
  assert.match(m[0].body, /\+10[  ]000 FCFA/);
  assert.match(m[0].body, /Nouveau solde : 10[  ]000 FCFA/);
  assert.equal(m[1].title, 'Paiement accepté');
  assert.match(m[1].body, /3[  ]000 FCFA payés à Station Dakar 1/);
  assert.match(m[1].body, /\+3 points fidélité/);
  assert.match(m[1].body, /Nouveau solde : 7[  ]000 FCFA/);
  assert.equal(m[2].title, 'Remboursement');
  assert.match(m[2].body, /3[  ]000 FCFA vous ont été remboursés/);
  assert.match(m[2].body, /Nouveau solde : 10[  ]000 FCFA/);
  assert.ok(m.every((x) => x.read === false));
  assert.equal(listNotifications(w.ctx, c.id, {}).unread, 3);
  assert.equal(walletView(w.ctx, c.id).unread, 3);
});

test('messages : la recharge confirmée par la station et la recharge Wave en produisent aussi', async () => {
  const w = await world(ALL_CFG);
  const wave = fakeWave();
  w.ctx.fetch = wave.fetch;
  const c = await newCustomer(w);
  const assisted = declareAssistedTopup(w.ctx, c, { provider: 'orange', amount: 6000, reference: 'MP261208.0001.A1', key: key() });
  assert.equal(messages(w, c).length, 0); // une simple déclaration n'est pas encore de l'argent
  confirmAssistedTopup(w.ctx, w.manager, assisted.id);
  const t = await startWaveTopup(w.ctx, c, { amount: 4000, key: key() });
  const sessionId = w.ctx.db.prepare('SELECT provider_ref FROM topups WHERE id = ?').get(t.id).provider_ref;
  wave.pay(sessionId);
  await refreshWaveTopup(w.ctx, c, t.id);
  const m = messages(w, c);
  assert.equal(m.length, 2);
  assert.match(m[0].body, /\+6[  ]000 FCFA/);
  assert.match(m[1].body, /\+4[  ]000 FCFA/);
  assert.match(m[1].body, /Nouveau solde : 10[  ]000 FCFA/);
  await refreshWaveTopup(w.ctx, c, t.id); // actualisation répétée : pas de message en double
  assert.equal(messages(w, c).length, 2);
});

test('messages : « solde bas » seulement quand un paiement fait passer le solde sous le seuil, une seule fois', async () => {
  const w = await world();
  const c = await newCustomer(w);
  fund(w, c, 10000);
  pay(w, c, 5000); // 5 000 restants : au-dessus du seuil de 2 000
  assert.equal(messages(w, c).filter((x) => x.kind === 'low_balance').length, 0);
  pay(w, c, 4000); // 1 000 restants : on passe sous le seuil
  pay(w, c, 500); // déjà sous le seuil : pas de second avertissement
  const low = messages(w, c).filter((x) => x.kind === 'low_balance');
  assert.equal(low.length, 1);
  assert.match(low[0].body, /Il vous reste 1[  ]000 FCFA/);
  fund(w, c, 5000);
  pay(w, c, 4400); // 1 100 restants : nouveau passage sous le seuil, nouveau message
  assert.equal(messages(w, c).filter((x) => x.kind === 'low_balance').length, 2);
});

test('messages : le seuil « solde bas » se règle, et 0 le désactive', async () => {
  const off = await world({ lowBalanceThreshold: 0 });
  const a = await newCustomer(off);
  fund(off, a, 5000);
  pay(off, a, 4900);
  assert.equal(messages(off, a).filter((x) => x.kind === 'low_balance').length, 0);
  const high = await world({ lowBalanceThreshold: 10000 });
  const b = await newCustomer(high);
  fund(high, b, 20000);
  pay(high, b, 12000);
  assert.equal(messages(high, b).filter((x) => x.kind === 'low_balance').length, 1);
});

test('messages : chacun ne voit que les siens, « lu » ne touche pas un message arrivé entre-temps', async () => {
  const w = await world();
  const a = await newCustomer(w);
  const b = await newCustomer(w);
  fund(w, a, 5000);
  fund(w, b, 7000);
  assert.equal(messages(w, a).length, 1);
  assert.match(messages(w, a)[0].body, /5[  ]000/);
  assert.equal(listNotifications(w.ctx, b.id, {}).items.length, 1);
  // le client affiche ses messages (numéro le plus grand = 1), puis un nouveau message arrive avant l'envoi de « lu »
  const seen = listNotifications(w.ctx, a.id, {}).items[0].id;
  fund(w, a, 1000);
  markNotificationsRead(w.ctx, a.id, seen);
  assert.equal(unreadCount(w.ctx, a.id), 1); // le message arrivé entre-temps reste non lu
  assert.equal(unreadCount(w.ctx, b.id), 1); // celui de l'autre client n'a pas bougé
  markNotificationsRead(w.ctx, a.id); // sans numéro : tout
  assert.equal(unreadCount(w.ctx, a.id), 0);
  assert.equal(unreadCount(w.ctx, b.id), 1);
});

test('messages : pagination et bornes', async () => {
  const w = await world();
  const c = await newCustomer(w);
  for (let i = 0; i < 7; i++) notify(w.ctx, c.id, { kind: 'info', title: `Message ${i}`, body: 'x' });
  const first = listNotifications(w.ctx, c.id, { limit: 3 });
  assert.deepEqual(first.items.map((x) => x.title), ['Message 6', 'Message 5', 'Message 4']);
  const next = listNotifications(w.ctx, c.id, { before: first.items[2].id, limit: 3 });
  assert.deepEqual(next.items.map((x) => x.title), ['Message 3', 'Message 2', 'Message 1']);
  assert.equal(listNotifications(w.ctx, c.id, { limit: 100000 }).items.length, 7); // borné à 100
  assert.equal(listNotifications(w.ctx, c.id, { before: 'abc', limit: 'xyz' }).items.length, 7);
});

test('messages : une panne d’écriture du message n’annule JAMAIS l’opération d’argent', async () => {
  const w = await world();
  const c = await newCustomer(w);
  w.ctx.db.exec("CREATE TRIGGER panne BEFORE INSERT ON notifications BEGIN SELECT RAISE(ABORT, 'panne simulée'); END;");
  const realError = console.error;
  console.error = () => {}; // l'erreur est volontairement consignée : on la tait pendant ce test
  try {
    fund(w, c, 8000);
    pay(w, c, 2500);
  } finally {
    console.error = realError;
  }
  const row = w.ctx.db.prepare('SELECT balance FROM wallets WHERE user_id = ?').get(c.id);
  assert.equal(row.balance, 5500);
  assert.equal(w.ctx.db.prepare('SELECT COUNT(*) AS n FROM ledger').get().n, 2);
  assert.equal(w.ctx.db.prepare('SELECT COUNT(*) AS n FROM notifications').get().n, 0);
  assert.equal(checkIntegrity(w.ctx).ok, true);
});

test('messages : un type inconnu n’est pas écrit ; titre et texte sont bornés', async () => {
  const w = await world();
  const c = await newCustomer(w);
  const realError = console.error;
  console.error = () => {};
  try {
    assert.equal(notify(w.ctx, c.id, { kind: 'pirate', title: 't', body: 'b' }), false);
  } finally {
    console.error = realError;
  }
  notify(w.ctx, c.id, { kind: 'info', title: 'T'.repeat(500), body: 'B'.repeat(5000) });
  const [m] = listNotifications(w.ctx, c.id, {}).items;
  assert.equal(m.title.length, 80);
  assert.equal(m.body.length, 300);
});

test('messages : effacés après 90 jours, sans toucher au journal des opérations', async () => {
  const w = await world();
  const c = await newCustomer(w);
  fund(w, c, 5000);
  w.advance(89 * DAY_MS);
  purgeOld(w.ctx);
  assert.equal(unreadCount(w.ctx, c.id), 1);
  w.advance(2 * DAY_MS);
  purgeOld(w.ctx);
  assert.equal(unreadCount(w.ctx, c.id), 0);
  assert.equal(w.ctx.db.prepare('SELECT COUNT(*) AS n FROM ledger').get().n, 1);
});

// =================================================================== blocage par le client
test('blocage par le client : code secret exact → portefeuille bloqué, demandes en cours annulées, message et journal', async () => {
  const w = await world();
  const c = await newCustomer(w);
  fund(w, c, 9000);
  const { code } = createPayCode(w.ctx, c);
  const req = createPaymentRequest(w.ctx, w.cashier, { code, amount: 2000, key: key() });
  const r = await blockOwnWallet(w.ctx, c, { pin: c.pin, ip: '10.0.0.7' });
  assert.deepEqual(r, { status: 'blocked', already: false });
  const wallet = w.ctx.db.prepare('SELECT status, blocked_by, blocked_at, balance FROM wallets WHERE user_id = ?').get(c.id);
  assert.deepEqual({ ...wallet }, { status: 'blocked', blocked_by: 'customer', blocked_at: w.clock.t, balance: 9000 });
  assert.equal(w.ctx.db.prepare("SELECT COUNT(*) AS n FROM pay_codes WHERE status = 'active'").get().n, 0);
  assert.equal(w.ctx.db.prepare('SELECT status FROM payment_requests WHERE id = ?').get(req.id).status, 'cancelled');
  assert.throws(() => approvePaymentRequest(w.ctx, c, req.id), (e) => e.code === 'request_gone');
  assert.equal(w.ctx.db.prepare('SELECT balance FROM wallets WHERE user_id = ?').get(c.id).balance, 9000); // rien débité
  throwsCode(() => createPayCode(w.ctx, c), 'wallet_blocked');
  assert.equal(walletView(w.ctx, c.id).blockedBy, 'customer');
  assert.equal(auditCount(w.ctx, 'wallet_self_blocked'), 1);
  assert.equal(messages(w, c).at(-1).title, 'Portefeuille bloqué');
  assert.equal(checkIntegrity(w.ctx).ok, true);
});

test('blocage par le client : sans code secret ou avec un mauvais code, rien ne change et l’essai est compté', async () => {
  const w = await world();
  const c = await newCustomer(w);
  for (const pin of [undefined, null, '', '000000', 123456]) {
    await rejects(blockOwnWallet(w.ctx, c, { pin, ip: '10.0.0.8' }), 'bad_pin');
  }
  assert.equal(w.ctx.db.prepare('SELECT status FROM wallets WHERE user_id = ?').get(c.id).status, 'active');
  assert.equal(auditCount(w.ctx, 'wallet_self_blocked'), 0);
  // comme pour la connexion : après 5 essais ratés depuis une adresse, même le bon code est refusé un moment
  await rejects(blockOwnWallet(w.ctx, c, { pin: c.pin, ip: '10.0.0.8' }), 'too_many_attempts');
  assert.equal(w.ctx.db.prepare('SELECT status FROM wallets WHERE user_id = ?').get(c.id).status, 'active');
  // un code qui n'est pas exactement le bon (liste, espace en trop) est refusé aussi
  for (const pin of [[c.pin], `${c.pin} `]) await rejects(blockOwnWallet(w.ctx, c, { pin, ip: '10.0.0.20' }), 'bad_pin');
  assert.equal(w.ctx.db.prepare('SELECT status FROM wallets WHERE user_id = ?').get(c.id).status, 'active');
  const good = await blockOwnWallet(w.ctx, c, { pin: c.pin, ip: '10.0.0.9' }); // depuis une autre adresse : le propriétaire peut agir
  assert.equal(good.status, 'blocked');
});

test('blocage par le client : refaire l’opération ne change rien (date et auteur conservés)', async () => {
  const w = await world();
  const c = await newCustomer(w);
  await blockOwnWallet(w.ctx, c, { pin: c.pin });
  const before = w.ctx.db.prepare('SELECT blocked_by, blocked_at FROM wallets WHERE user_id = ?').get(c.id);
  w.advance(60_000);
  const again = await blockOwnWallet(w.ctx, c, { pin: c.pin });
  assert.deepEqual(again, { status: 'blocked', already: true });
  assert.deepEqual({ ...w.ctx.db.prepare('SELECT blocked_by, blocked_at FROM wallets WHERE user_id = ?').get(c.id) }, { ...before });
  assert.equal(auditCount(w.ctx, 'wallet_self_blocked'), 1);
});

test('blocage par le gérant : enregistré comme tel, demandes annulées, message ; le déblocage efface la trace', async () => {
  const w = await world();
  const c = await newCustomer(w);
  fund(w, c, 5000);
  const { code } = createPayCode(w.ctx, c);
  const req = createPaymentRequest(w.ctx, w.cashier, { code, amount: 1000, key: key() });
  setWalletStatus(w.ctx, w.manager, c.id, 'blocked');
  assert.equal(w.ctx.db.prepare('SELECT status FROM payment_requests WHERE id = ?').get(req.id).status, 'cancelled');
  assert.equal(walletView(w.ctx, c.id).blockedBy, 'staff');
  assert.match(messages(w, c).at(-1).body, /bloqué par la station/);
  w.advance(1000);
  setWalletStatus(w.ctx, w.manager, c.id, 'blocked'); // déjà bloqué : la date d'origine reste
  assert.equal(w.ctx.db.prepare('SELECT blocked_at FROM wallets WHERE user_id = ?').get(c.id).blocked_at, w.clock.t - 1000);
  setWalletStatus(w.ctx, w.manager, c.id, 'active');
  const row = w.ctx.db.prepare('SELECT status, blocked_by, blocked_at FROM wallets WHERE user_id = ?').get(c.id);
  assert.deepEqual({ ...row }, { status: 'active', blocked_by: null, blocked_at: null });
  assert.equal(walletView(w.ctx, c.id).blockedBy, null);
  assert.equal(messages(w, c).at(-1).title, 'Portefeuille débloqué');
  throwsCode(() => setWalletStatus(w.ctx, w.manager, c.id, 'gelé'), 'bad_status');
  throwsCode(() => setWalletStatus(w.ctx, w.manager, w.cashier.id, 'blocked'), 'no_customer'); // jamais un compte du personnel
});

test('blocage via HTTP : réservé au client, code secret exigé, la connexion utilisée reste ouverte et les autres se ferment', async () => {
  const { call, w, loginAs } = await boot();
  const c = await newCustomer(w);
  fund(w, c, 4000);
  const lost = await loginAs(c.phone, c.pin); // le téléphone perdu
  const mine = await loginAs(c.phone, c.pin); // le nouveau téléphone
  const staff = await loginAs(w.manager.phone, w.passwords.manager);
  // personnel : refusé
  assert.equal((await call('POST', '/api/customer/block', { cookie: staff, body: { pin: c.pin } })).status, 403);
  // sans en-tête de l'application : refusé (CSRF) ; sans session : 401
  assert.equal((await call('POST', '/api/customer/block', { cookie: mine, body: { pin: c.pin }, csrf: false })).status, 403);
  assert.equal((await call('POST', '/api/customer/block', { body: { pin: c.pin } })).status, 401);
  // mauvais code : refusé, rien ne bouge
  const bad = await call('POST', '/api/customer/block', { cookie: mine, body: { pin: '111111' } });
  assert.equal(bad.status, 403);
  assert.equal(bad.json.error.code, 'bad_pin');
  assert.equal((await call('GET', '/api/customer/wallet', { cookie: lost })).json.status, 'active');
  // bon code
  const ok = await call('POST', '/api/customer/block', { cookie: mine, body: { pin: c.pin } });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.status, 'blocked');
  assert.equal((await call('GET', '/api/me', { cookie: lost })).status, 401); // l'appareil perdu est déconnecté
  const view = await call('GET', '/api/customer/wallet', { cookie: mine });
  assert.equal(view.status, 200); // l'appareil du client reste connecté et voit l'état
  assert.equal(view.json.status, 'blocked');
  assert.equal(view.json.blockedBy, 'customer');
  assert.equal((await call('POST', '/api/customer/paycode', { cookie: mine })).status, 409);
  // le client ne peut pas se débloquer lui-même : aucune route pour cela, et celle du gérant lui est fermée
  assert.equal((await call('POST', `/api/manager/customers/${c.id}/status`, { cookie: mine, body: { status: 'active' } })).status, 403);
  assert.equal(w.ctx.db.prepare('SELECT status FROM wallets WHERE user_id = ?').get(c.id).status, 'blocked');
  // le gérant débloque
  assert.equal((await call('POST', `/api/manager/customers/${c.id}/status`, { cookie: staff, body: { status: 'active' } })).status, 200);
  assert.equal((await call('POST', '/api/customer/paycode', { cookie: mine })).status, 200);
});

test('blocage via HTTP : essais limités par heure', async () => {
  const { call, w, loginAs } = await boot();
  const c = await newCustomer(w);
  const cookie = await loginAs(c.phone, c.pin);
  const codes = [];
  for (let i = 0; i < 8; i++) codes.push((await call('POST', '/api/customer/block', { cookie, body: { pin: '999999' } })).status);
  assert.ok(codes.includes(429), `aucun 429 dans ${codes}`);
});

test('blocage via HTTP : même avec le bon code, des appels répétés sont freinés par la route elle-même', async () => {
  // Le verrouillage du code secret ne se déclenche qu'après des codes ratés : seul le frein de la route arrête
  // quelqu'un qui rejoue l'opération avec le bon code (téléphone volé encore déverrouillé, script, etc.).
  const { call, w, loginAs } = await boot();
  const c = await newCustomer(w);
  const cookie = await loginAs(c.phone, c.pin);
  const seen = [];
  for (let i = 0; i < 9; i++) {
    const r = await call('POST', '/api/customer/block', { cookie, body: { pin: c.pin } });
    seen.push([r.status, r.json.error?.code ?? 'ok']);
  }
  assert.deepEqual(seen[0], [200, 'ok']);
  assert.ok(seen.some(([s, code]) => s === 429 && code === 'rate_limited'), `aucun frein de la route dans ${JSON.stringify(seen)}`);
  assert.ok(seen.every(([s, code]) => code !== 'bad_pin' && code !== 'too_many_attempts'), 'le bon code ne doit jamais être traité comme un échec');
  assert.equal(w.ctx.db.prepare('SELECT status FROM wallets WHERE user_id = ?').get(c.id).status, 'blocked');
});

test('messages via HTTP : lecture, pagination, « lu » ; un autre client ou le personnel n’y accède pas', async () => {
  const { call, w, loginAs } = await boot();
  const a = await newCustomer(w);
  const b = await newCustomer(w);
  fund(w, a, 5000);
  fund(w, b, 1000);
  const ca = await loginAs(a.phone, a.pin);
  const cb = await loginAs(b.phone, b.pin);
  const staff = await loginAs(w.cashier.phone, w.passwords.cashier);
  assert.equal((await call('GET', '/api/customer/notifications')).status, 401);
  assert.equal((await call('GET', '/api/customer/notifications', { cookie: staff })).status, 403);
  const list = await call('GET', '/api/customer/notifications', { cookie: ca });
  assert.equal(list.status, 200);
  assert.equal(list.json.unread, 1);
  assert.equal(list.json.items.length, 1);
  assert.deepEqual(Object.keys(list.json.items[0]).sort(), ['body', 'createdAt', 'id', 'kind', 'read', 'title']);
  assert.equal((await call('GET', '/api/customer/wallet', { cookie: ca })).json.unread, 1);
  const read = await call('POST', '/api/customer/notifications/read', { cookie: cb, body: { upTo: list.json.items[0].id } }); // « lu » de B ne touche pas A
  assert.equal(read.status, 200);
  assert.equal((await call('GET', '/api/customer/wallet', { cookie: ca })).json.unread, 1);
  const mine = await call('POST', '/api/customer/notifications/read', { cookie: ca, body: { upTo: list.json.items[0].id } });
  assert.equal(mine.json.unread, 0);
  assert.equal((await call('GET', '/api/customer/wallet', { cookie: ca })).json.unread, 0);
  assert.equal((await call('POST', '/api/customer/notifications/read', { cookie: ca, body: { upTo: 'n’importe quoi' } })).status, 200);
});

// =================================================================== stations
test('stations : fiche créée par l’administrateur, mise à jour, coordonnées arrondies', async () => {
  const w = await world();
  const s = createStation(w.ctx, w.admin, {
    code: 'TH1', name: 'Station Thiès', address: '  Route de Dakar,   Thiès ', phone: '33 951 00 00', hours: 'Ouvert 24h/24', lat: '14,7910', lng: -16.9359123456,
  });
  assert.equal(s.address, 'Route de Dakar, Thiès');
  assert.equal(s.lat, 14.791);
  assert.equal(s.lng, -16.935912);
  const up = updateStation(w.ctx, w.admin, s.id, { name: 'Station Thiès Centre', address: 'Avenue Caporal Alioune Sarr', phone: '', hours: '', lat: 14.79, lng: -16.93 });
  assert.equal(up.phone, null);
  assert.equal(up.hours, null);
  const row = w.ctx.db.prepare('SELECT code, name, address, phone, lat, lng FROM stations WHERE id = ?').get(s.id);
  assert.deepEqual({ ...row }, { code: 'TH1', name: 'Station Thiès Centre', address: 'Avenue Caporal Alioune Sarr', phone: null, lat: 14.79, lng: -16.93 });
  assert.equal(auditCount(w.ctx, 'station_updated'), 1);
  throwsCode(() => updateStation(w.ctx, w.admin, 99999, { name: 'Inconnue' }), 'no_station');
});

test('stations : coordonnées, téléphone et textes invalides refusés', async () => {
  const w = await world();
  const base = { code: 'ZZ9', name: 'Station Test' };
  const bad = (extra, code) => throwsCode(() => createStation(w.ctx, w.admin, { ...base, ...extra }), code);
  bad({ lat: 14.7 }, 'bad_coordinates'); // une seule des deux
  bad({ lng: -17.4 }, 'bad_coordinates');
  bad({ lat: 91, lng: 0 }, 'bad_coordinates');
  bad({ lat: 0, lng: 181 }, 'bad_coordinates');
  bad({ lat: 'abc', lng: 0 }, 'bad_coordinates');
  bad({ lat: [14.7], lng: -17.4 }, 'bad_coordinates');
  bad({ lat: Infinity, lng: 0 }, 'bad_coordinates');
  bad({ phone: 'appelez-moi' }, 'bad_phone');
  bad({ phone: '12' }, 'bad_phone');
  bad({ address: 'x'.repeat(121) }, 'bad_text');
  bad({ hours: { a: 1 } }, 'bad_text');
  bad({ address: ['une', 'liste'] }, 'bad_text');
  assert.equal(w.ctx.db.prepare("SELECT COUNT(*) AS n FROM stations WHERE code = 'ZZ9'").get().n, 0);
  // la base refuse aussi des coordonnées impossibles écrites en SQL direct
  assert.throws(() => w.ctx.db.prepare("UPDATE stations SET lat = 120 WHERE code = 'DK1'").run(), /CHECK/);
});

test('stations : le texte est nettoyé (pas de balises ni de caractères de contrôle)', async () => {
  const w = await world();
  const s = createStation(w.ctx, w.admin, { code: 'XS1', name: 'Station <b>XS</b>', address: '<img src=x onerror=alert(1)>\u0007 Rue 5', hours: 'Lun–Sam\n8h–20h' });
  assert.ok(!/[<>\u0007\n]/.test(`${s.name}${s.address}${s.hours}`));
  assert.match(s.address, /Rue 5$/);
});

test('stations : le client voit les stations actives, sans code interne ; l’administrateur seul les modifie', async () => {
  const { call, w, loginAs } = await boot();
  updateStation(w.ctx, w.admin, w.station.id, { name: 'Station Dakar 1', address: 'Avenue Cheikh Anta Diop', phone: '33 800 00 00', hours: '24h/24', lat: 14.69, lng: -17.46 });
  w.ctx.db.prepare('UPDATE stations SET active = 0 WHERE id = ?').run(w.station2.id);
  const c = await newCustomer(w);
  const cust = await loginAs(c.phone, c.pin);
  const admin = await loginAs(w.admin.phone, w.passwords.admin);
  const manager = await loginAs(w.manager.phone, w.passwords.manager);
  const list = await call('GET', '/api/customer/stations', { cookie: cust });
  assert.equal(list.status, 200);
  assert.equal(list.json.items.length, 1);
  assert.deepEqual(Object.keys(list.json.items[0]).sort(), ['address', 'hours', 'id', 'lat', 'lng', 'name', 'phone']);
  assert.equal(list.json.items[0].lat, 14.69);
  assert.equal((await call('GET', '/api/customer/stations')).status, 401);
  assert.equal((await call('GET', '/api/customer/stations', { cookie: manager })).status, 403);
  const body = { name: 'Station Dakar 1 bis', address: 'Autre adresse', lat: 14.7, lng: -17.4 };
  assert.equal((await call('POST', `/api/manager/stations/${w.station.id}`, { cookie: manager, body })).status, 403);
  assert.equal((await call('POST', `/api/manager/stations/${w.station.id}`, { cookie: cust, body })).status, 403);
  assert.equal((await call('POST', `/api/manager/stations/${w.station.id}`, { cookie: admin, body, csrf: false })).status, 403);
  const ok = await call('POST', `/api/manager/stations/${w.station.id}`, { cookie: admin, body });
  assert.equal(ok.status, 200);
  assert.equal((await call('POST', '/api/manager/stations/abc', { cookie: admin, body })).status, 400);
  assert.equal((await call('POST', '/api/manager/stations/99999', { cookie: admin, body })).status, 404);
  assert.equal((await call('POST', `/api/manager/stations/${w.station.id}`, { cookie: admin, body: { name: 'Station', lat: 14.7 } })).status, 400);
  assert.equal(listPublicStations(w.ctx)[0].name, 'Station Dakar 1 bis');
  // création complète par l'administrateur
  const created = await call('POST', '/api/manager/stations', { cookie: admin, body: { code: 'MB1', name: 'Station Mbour', address: 'Route de Saly', lat: 14.42, lng: -16.96 } });
  assert.equal(created.status, 201);
  assert.equal(created.json.lat, 14.42);
});

test('migration : une base de la version 2 se met à niveau sans rien perdre', async () => {
  // On simule une base « version 2 » : on rejoue uniquement les deux premières migrations sur une base vide.
  const { openDb } = await import('../src/db.js');
  const { DatabaseSync } = await import('node:sqlite');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'sw-mig-'));
  try {
    const path = join(dir, 'v.db');
    const db3 = openDb(path); // base complète : on en déduit les instructions des migrations 1 et 2 via le code source
    db3.close();
    const src = (await import('node:fs')).readFileSync(new URL('../src/db.js', import.meta.url), 'utf8');
    const blocks = [...src.matchAll(/^ {2}`\n([\s\S]*?)\n`,/gm)].map((m) => m[1]);
    assert.equal(blocks.length, 3, 'trois migrations attendues');
    const old = join(dir, 'old.db');
    const raw = new DatabaseSync(old);
    raw.exec('PRAGMA foreign_keys = ON');
    raw.exec(blocks[0]);
    raw.exec(blocks[1]);
    raw.exec('PRAGMA user_version = 2');
    raw.exec("INSERT INTO stations (code, name) VALUES ('DK1', 'Station Dakar 1')");
    raw.exec("INSERT INTO users (role, phone, name, created_at) VALUES ('customer', '+221771000001', 'Awa Diop', 1)");
    raw.exec('INSERT INTO wallets (user_id, balance, points, created_at) VALUES (1, 5000, 3, 1)');
    raw.exec("INSERT INTO ledger (wallet_id, kind, amount, balance_after, points_delta, created_at) VALUES (1, 'topup_cash', 5000, 5000, 3, 1)");
    raw.close();
    // « npm run check » ne met jamais la base à jour : sur une base de l'ancienne version il refuse clairement (code 2, pas « anomalie »).
    const { spawnSync } = await import('node:child_process');
    const script = fileURLToPath(new URL('../scripts/integrity.js', import.meta.url));
    const early = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', script], { env: { ...process.env, DB_PATH: old }, encoding: 'utf8' });
    assert.equal(early.status, 2);
    assert.match(early.stderr, /schéma 2 et ce programme attend le schéma \d+/);
    assert.doesNotMatch(early.stderr, /at .*ledger\.js/); // pas de trace d'erreur technique
    const peek = new DatabaseSync(old, { readOnly: true });
    assert.equal(peek.prepare('PRAGMA user_version').get().user_version, 2); // et il n'a rien modifié
    peek.close();
    const up = openDb(old);
    assert.ok(up.prepare('PRAGMA user_version').get().user_version >= 3);
    assert.equal(up.prepare('SELECT balance, points, status, blocked_by FROM wallets').get().balance, 5000);
    assert.equal(up.prepare('SELECT address, lat FROM stations').get().address, null);
    assert.equal(up.prepare('SELECT COUNT(*) AS n FROM ledger').get().n, 1);
    assert.equal(checkIntegrity({ db: up }).ok, true);
    up.close();
    // Après la mise à jour, le contrôle fonctionne et renvoie 0.
    const late = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', script], { env: { ...process.env, DB_PATH: old }, encoding: 'utf8' });
    assert.equal(late.status, 0, late.stdout + late.stderr);
    // Une ancienne version du code ne doit pas ouvrir une base plus récente qu'elle.
    const future = new DatabaseSync(old);
    future.exec('PRAGMA user_version = 99');
    future.close();
    assert.throws(() => openDb(old), /plus récent que ce programme/);
    const refused = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', script], { env: { ...process.env, DB_PATH: old }, encoding: 'utf8' });
    assert.equal(refused.status, 2);
    assert.match(refused.stderr, /plus récent que ce programme/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
