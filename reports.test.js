// Version 3 : signalements des clients (un problème décrit par le client, une réponse du gérant).
// Un signalement ne touche jamais un solde, ne se supprime pas et ne se modifie pas : seule la réponse s'ajoute, une fois.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import {
  approvePaymentRequest, checkIntegrity, createPayCode, createPaymentRequest, daySummary,
} from '../src/ledger.js';
import { listNotifications } from '../src/notify.js';
import { MAX_OPEN_REPORTS, answerReport, createReport, customerReports, listReports, openReportsCount } from '../src/reports.js';
import { setWalletStatus } from '../src/users.js';
import { bootHttp, fund, key, newCustomer, world } from './helpers.js';

const servers = [];
after(() => { for (const s of servers) s.close(); });
const boot = (overrides) => bootHttp(overrides, servers);

const throwsCode = (fn, code) =>
  assert.throws(fn, (e) => {
    assert.equal(e.code, code, `code attendu ${code}, reçu ${e.code} (${e.message})`);
    return true;
  });
const auditCount = (ctx, action) => ctx.db.prepare('SELECT COUNT(*) AS n FROM audit_log WHERE action = ?').get(action).n;
const GOOD = 'Mon paiement a été débité deux fois à la station.';
const send = (w, c, extra = {}) => createReport(w.ctx, c, { category: 'payment', message: GOOD, ip: '10.0.0.1', ...extra });

function pay(w, c, amount) {
  const { code } = createPayCode(w.ctx, c);
  const req = createPaymentRequest(w.ctx, w.cashier, { code, amount, key: key() });
  approvePaymentRequest(w.ctx, c, req.id);
  return w.ctx.db.prepare('SELECT ledger_id AS id FROM payment_requests WHERE id = ?').get(req.id).id;
}

// =================================================================== côté client
test('signalement : création, texte nettoyé, trace au journal, aucun effet sur l’argent', async () => {
  const w = await world();
  const c = await newCustomer(w);
  fund(w, c, 10000);
  const before = w.ctx.db.prepare('SELECT balance, points FROM wallets WHERE user_id = ?').get(c.id);
  const ledgerBefore = w.ctx.db.prepare('SELECT COUNT(*) AS n FROM ledger').get().n;
  const out = send(w, c, { message: '  Bonjour,\r\nmon paiement   a été <b>débité</b> deux fois.\u0007  ' });
  assert.equal(out.replayed, false);
  const r = out.report;
  assert.deepEqual([r.category, r.categoryLabel, r.status, r.response, r.closedAt, r.operation], ['payment', 'Un paiement', 'open', null, null, null]);
  assert.equal(r.message, 'Bonjour,\nmon paiement a été b débité /b deux fois.'); // chevrons et caractères de contrôle retirés, espaces réduits
  assert.ok(!/[<>]/.test(r.message));
  assert.equal(auditCount(w.ctx, 'report_created'), 1);
  assert.match(w.ctx.db.prepare("SELECT details FROM audit_log WHERE action = 'report_created'").get().details, /"category":"payment"/);
  assert.deepEqual(customerReports(w.ctx, c).map((x) => x.id), [r.id]);
  assert.deepEqual({ ...w.ctx.db.prepare('SELECT balance, points FROM wallets WHERE user_id = ?').get(c.id) }, { ...before });
  assert.equal(w.ctx.db.prepare('SELECT COUNT(*) AS n FROM ledger').get().n, ledgerBefore);
  assert.equal(checkIntegrity(w.ctx).ok, true);
});

test('signalement : sujet, message et opération sont contrôlés', async () => {
  const w = await world();
  const c = await newCustomer(w);
  for (const category of [undefined, null, '', 'inconnu', 'constructor', '__proto__', 'toString', 'hasOwnProperty', 5, ['payment'], { a: 1 }]) {
    throwsCode(() => send(w, c, { category }), 'bad_category');
  }
  for (const message of [undefined, null, '', 'trop bref', '   court   ', 'x'.repeat(501), 12345678901234, ['Un message assez long'], { a: 'Un message assez long' }, true]) {
    throwsCode(() => send(w, c, { message }), 'bad_text');
  }
  for (const ledgerId of [0, -1, 1.5, 'abc', '1e3', {}, [1], true, Number.MAX_SAFE_INTEGER + 2, '1234567890123']) {
    throwsCode(() => send(w, c, { ledgerId }), 'bad_id');
  }
  assert.equal(send(w, c, { message: 'a'.repeat(500) }).report.message.length, 500); // les bornes sont incluses
  assert.equal(send(w, c, { category: 'app', message: 'b'.repeat(10), ledgerId: null }).replayed, false);
  assert.equal(send(w, c, { category: 'other', message: 'Un message assez long', ledgerId: '' }).replayed, false);
  assert.equal(w.ctx.db.prepare('SELECT COUNT(*) AS n FROM reports').get().n, 3); // les refus n'ont rien enregistré
  assert.ok(customerReports(w.ctx, c).every((r) => r.operation === null));
});

test('signalement : une opération jointe doit appartenir au client, sans jamais révéler celles des autres', async () => {
  const w = await world();
  const a = await newCustomer(w);
  const b = await newCustomer(w);
  fund(w, a, 10000);
  fund(w, b, 10000);
  const aPay = pay(w, a, 3000);
  const bPay = pay(w, b, 4000);
  const own = send(w, a, { ledgerId: aPay }).report;
  assert.equal(own.operation.id, aPay);
  assert.equal(own.operation.kind, 'payment');
  assert.equal(own.operation.amount, -3000);
  assert.equal(own.operation.station, 'Station Dakar 1');
  assert.equal(typeof own.operation.createdAt, 'number');
  // l'opération d'un autre client, ou une opération qui n'existe pas : même réponse
  throwsCode(() => send(w, a, { message: 'Autre message assez long', ledgerId: bPay }), 'no_operation');
  let e1; let e2;
  try { send(w, a, { message: 'Un autre message long', ledgerId: bPay }); } catch (e) { e1 = e; }
  try { send(w, a, { message: 'Un autre message long', ledgerId: 999999 }); } catch (e) { e2 = e; }
  assert.deepEqual([e1.code, e1.message, e1.status], [e2.code, e2.message, e2.status]);
  assert.equal(w.ctx.db.prepare('SELECT COUNT(*) AS n FROM reports').get().n, 1);
});

test('signalement : le même texte envoyé deux fois n’est enregistré qu’une fois ; au plus 3 en attente', async () => {
  const w = await world();
  const c = await newCustomer(w);
  const a = send(w, c);
  const again = send(w, c);
  assert.equal(again.replayed, true);
  assert.equal(again.report.id, a.report.id);
  assert.equal(w.ctx.db.prepare('SELECT COUNT(*) AS n FROM reports').get().n, 1);
  assert.equal(auditCount(w.ctx, 'report_created'), 1);
  assert.equal(send(w, c, { category: 'topup' }).replayed, false); // autre sujet : nouveau signalement
  send(w, c, { message: 'Une troisième question à poser.' });
  assert.equal(MAX_OPEN_REPORTS, 3);
  throwsCode(() => send(w, c, { message: 'Une quatrième question à poser.' }), 'too_many_reports');
  assert.equal(send(w, c).replayed, true); // même texte en attente : renvoie l'existant, pas d'erreur
  assert.equal(w.ctx.db.prepare('SELECT COUNT(*) AS n FROM reports').get().n, 3);
  answerReport(w.ctx, w.manager, a.report.id, 'Nous avons vérifié, tout est en ordre.', '10.0.0.3');
  assert.equal(send(w, c, { message: 'Une quatrième question à poser.' }).replayed, false); // une place s'est libérée
  const topup = customerReports(w.ctx, c).find((r) => r.category === 'topup');
  answerReport(w.ctx, w.manager, topup.id, 'Une autre réponse valable.', '10.0.0.3');
  assert.equal(send(w, c).replayed, false); // le premier est clos : le même texte peut être renvoyé
});

test('signalement : chacun ne voit que les siens, même bloqué', async () => {
  const w = await world();
  const a = await newCustomer(w);
  const b = await newCustomer(w);
  send(w, a, { message: 'Message secret de la cliente A.' });
  send(w, b, { message: 'Message de la cliente B, plus long.' });
  assert.deepEqual(customerReports(w.ctx, a).map((r) => r.message), ['Message secret de la cliente A.']);
  assert.deepEqual(customerReports(w.ctx, b).map((r) => r.message), ['Message de la cliente B, plus long.']);
  setWalletStatus(w.ctx, w.manager, a.id, 'blocked', '10.0.0.5');
  assert.equal(send(w, a, { category: 'other', message: 'Mon portefeuille est bloqué à tort.' }).replayed, false); // le client bloqué peut écrire
  assert.equal(customerReports(w.ctx, a).length, 2);
});

// =================================================================== côté gestion
test('gestion : liste triée (à traiter : plus ancien d’abord ; traités : plus récent d’abord), avec le contexte', async () => {
  const w = await world();
  const a = await newCustomer(w, { name: 'Awa Diop' });
  const b = await newCustomer(w, { name: 'Moussa Ndiaye' });
  fund(w, a, 10000);
  const op = pay(w, a, 2500);
  const r1 = send(w, a, { message: 'Premier signalement de la liste.', ledgerId: op }).report;
  w.advance(60_000);
  const r2 = send(w, b, { category: 'topup', message: 'Deuxième signalement de la liste.' }).report;
  w.advance(60_000);
  const r3 = send(w, b, { category: 'app', message: 'Troisième signalement de la liste.' }).report;
  w.advance(60_000);
  const r4 = send(w, a, { category: 'points', message: 'Quatrième signalement de la liste.' }).report;
  assert.equal(openReportsCount(w.ctx), 4);
  assert.deepEqual(listReports(w.ctx).map((r) => r.id), [r1.id, r2.id, r3.id, r4.id]);
  answerReport(w.ctx, w.manager, r2.id, 'Votre recharge est bien arrivée.', '10.0.0.3');
  w.advance(60_000);
  answerReport(w.ctx, w.manager, r3.id, 'Mise à jour en cours, merci.', '10.0.0.3');
  assert.deepEqual(listReports(w.ctx).map((r) => r.id), [r1.id, r4.id, r3.id, r2.id]); // ouverts anciens d'abord, puis traités récents d'abord
  assert.deepEqual(listReports(w.ctx, { status: 'open' }).map((r) => r.id), [r1.id, r4.id]);
  assert.deepEqual(listReports(w.ctx, { status: 'closed' }).map((r) => r.id), [r3.id, r2.id]);
  assert.equal(listReports(w.ctx, { limit: 1 }).length, 1);
  assert.equal(listReports(w.ctx, { limit: -3 }).length, 1);
  throwsCode(() => listReports(w.ctx, { status: 'autre' }), 'bad_status');
  const first = listReports(w.ctx)[0];
  assert.deepEqual([first.customer, first.phone, first.categoryLabel, first.status, first.answeredBy], ['Awa Diop', a.phone, 'Un paiement', 'open', null]);
  assert.deepEqual([first.operation.kind, first.operation.amount, first.operation.station], ['payment', -2500, 'Station Dakar 1']);
  const done = listReports(w.ctx, { status: 'closed' }).find((r) => r.id === r2.id);
  assert.deepEqual([done.response, done.answeredBy, typeof done.closedAt], ['Votre recharge est bien arrivée.', 'Gérant Test', 'number']);
});

test('gestion : la réponse clôt le dossier, prévient le client, et ne se donne qu’une fois', async () => {
  const w = await world();
  const c = await newCustomer(w);
  const r = send(w, c).report;
  for (const response of [undefined, null, '', 'ok', '  a ', 'x'.repeat(501), 42, ['Une réponse valable'], { a: 1 }]) {
    throwsCode(() => answerReport(w.ctx, w.manager, r.id, response, '10.0.0.3'), 'bad_text');
  }
  throwsCode(() => answerReport(w.ctx, w.manager, 9999, 'Une réponse valable.', '10.0.0.3'), 'no_report');
  assert.equal(customerReports(w.ctx, c)[0].status, 'open'); // rien n'a changé
  assert.deepEqual(answerReport(w.ctx, w.manager, r.id, 'Nous avons vérifié : un seul débit apparaît.', '10.0.0.3'), { id: r.id, status: 'closed' });
  const seen = customerReports(w.ctx, c)[0];
  assert.deepEqual([seen.status, seen.response, typeof seen.closedAt], ['closed', 'Nous avons vérifié : un seul débit apparaît.', 'number']);
  throwsCode(() => answerReport(w.ctx, w.manager, r.id, 'Une seconde réponse.', '10.0.0.3'), 'report_closed');
  assert.equal(customerReports(w.ctx, c)[0].response, 'Nous avons vérifié : un seul débit apparaît.'); // la première réponse reste
  assert.equal(auditCount(w.ctx, 'report_answered'), 1);
  const msg = listNotifications(w.ctx, c.id, {}).items.find((m) => m.kind === 'report');
  assert.equal(msg.title, 'Réponse à votre signalement');
  assert.match(msg.body, /\(paiement\) a reçu une réponse/);
  assert.equal(openReportsCount(w.ctx), 0);
  assert.equal(checkIntegrity(w.ctx).ok, true);
});

test('gestion : une panne d’écriture du message n’empêche pas de répondre', async () => {
  const w = await world();
  const c = await newCustomer(w);
  const r = send(w, c).report;
  w.ctx.db.exec("CREATE TRIGGER panne BEFORE INSERT ON notifications BEGIN SELECT RAISE(ABORT, 'panne simulée'); END;");
  const realError = console.error;
  console.error = () => {}; // l'erreur est volontairement consignée : on la tait pendant ce test
  try { assert.equal(answerReport(w.ctx, w.manager, r.id, 'Une réponse valable.', '10.0.0.3').status, 'closed'); } finally { console.error = realError; }
  assert.equal(customerReports(w.ctx, c)[0].status, 'closed');
});

test('le tableau de bord compte les signalements à traiter', async () => {
  const w = await world();
  const a = await newCustomer(w);
  assert.equal(daySummary(w.ctx, null, {}).openReports, 0);
  const r = send(w, a).report;
  send(w, a, { category: 'topup' });
  assert.equal(daySummary(w.ctx, null, {}).openReports, 2);
  answerReport(w.ctx, w.manager, r.id, 'Une réponse valable.', '10.0.0.3');
  assert.equal(daySummary(w.ctx, null, {}).openReports, 1);
});

test('protection de la base : un signalement ne se supprime pas ni ne se réécrit', async () => {
  const w = await world();
  const c = await newCustomer(w);
  const open = send(w, c).report;
  const closed = send(w, c, { category: 'topup' }).report;
  answerReport(w.ctx, w.manager, closed.id, 'Une réponse valable.', '10.0.0.3');
  const { db } = w.ctx;
  for (const id of [open.id, closed.id]) assert.throws(() => db.prepare('DELETE FROM reports WHERE id = ?').run(id), /protégé/);
  for (const sql of [
    "UPDATE reports SET message = 'Message réécrit après coup.' WHERE id = ?",
    "UPDATE reports SET category = 'other' WHERE id = ?",
    'UPDATE reports SET user_id = user_id + 1 WHERE id = ?',
    'UPDATE reports SET created_at = created_at + 1 WHERE id = ?',
  ]) assert.throws(() => db.prepare(sql).run(open.id), /protégé/, sql);
  // un signalement traité ne change plus du tout (même pas sa réponse)
  assert.throws(() => db.prepare("UPDATE reports SET response = 'Réponse réécrite.' WHERE id = ?").run(closed.id), /protégé/);
  assert.throws(() => db.prepare("UPDATE reports SET status = 'open', response = NULL, closed_at = NULL, closed_by = NULL WHERE id = ?").run(closed.id), /protégé/);
  // états incohérents refusés par la base
  assert.throws(() => db.prepare("UPDATE reports SET status = 'closed' WHERE id = ?").run(open.id), /CHECK/);
  assert.throws(() => db.prepare("UPDATE reports SET response = 'Réponse sans clôture.' WHERE id = ?").run(open.id), /CHECK/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM reports').get().n, 2);
});

// =================================================================== API
test('API signalements : chaque rôle ne fait que ce qui le concerne', async () => {
  const { call, w, loginAs } = await boot();
  const a = await newCustomer(w);
  const b = await newCustomer(w);
  fund(w, a, 10000);
  const op = pay(w, a, 2000);
  const ca = await loginAs(a.phone, a.pin);
  const cb = await loginAs(b.phone, b.pin);
  const cashier = await loginAs(w.cashier.phone, w.passwords.cashier);
  const manager = await loginAs(w.manager.phone, w.passwords.manager);
  const admin = await loginAs(w.admin.phone, w.passwords.admin);
  const st = async (method, path, who, body, extra = {}) => (await call(method, path, { cookie: who, body, ...extra })).status;
  const good = { category: 'payment', message: GOOD, ledgerId: op };

  assert.equal(await st('GET', '/api/customer/reports'), 401);
  assert.equal(await st('POST', '/api/customer/reports', undefined, good), 401);
  for (const who of [cashier, manager, admin]) {
    assert.equal(await st('GET', '/api/customer/reports', who), 403);
    assert.equal(await st('POST', '/api/customer/reports', who, good), 403);
  }
  assert.equal(await st('POST', '/api/customer/reports', ca, good, { csrf: false }), 403); // protection CSRF
  const made = await call('POST', '/api/customer/reports', { cookie: ca, body: good });
  assert.equal(made.status, 201);
  assert.equal(made.json.report.operation.amount, -2000);
  const replay = await call('POST', '/api/customer/reports', { cookie: ca, body: good });
  assert.deepEqual([replay.status, replay.json.replayed, replay.json.report.id], [200, true, made.json.report.id]);
  assert.equal((await call('POST', '/api/customer/reports', { cookie: cb, body: { ...good, message: 'Un autre message assez long.' } })).json.error.code, 'no_operation'); // l'opération de A, vue par B
  assert.equal((await call('POST', '/api/customer/reports', { cookie: ca, body: { ...good, category: 'zzz' } })).json.error.code, 'bad_category');
  assert.equal((await call('POST', '/api/customer/reports', { cookie: ca, body: { ...good, message: 'court' } })).json.error.code, 'bad_text');
  assert.equal((await call('POST', '/api/customer/reports', { cookie: ca, body: { ...good, ledgerId: 'x' } })).json.error.code, 'bad_id');
  assert.equal((await call('GET', '/api/customer/reports', { cookie: ca })).json.items.length, 1);
  assert.equal((await call('GET', '/api/customer/reports', { cookie: cb })).json.items.length, 0);

  for (const who of [undefined, ca, cashier]) assert.ok([401, 403].includes(await st('GET', '/api/manager/reports', who)));
  for (const who of [manager, admin]) assert.equal(await st('GET', '/api/manager/reports', who), 200);
  const list = (await call('GET', '/api/manager/reports', { cookie: manager })).json;
  assert.equal(list.items.length, 1);
  assert.equal(list.items[0].customer, 'Awa Diop');
  assert.equal(await st('GET', '/api/manager/reports?status=zzz', manager), 400);
  assert.equal((await call('GET', '/api/manager/reports?status=closed', { cookie: manager })).json.items.length, 0);

  const answer = `/api/manager/reports/${made.json.report.id}/answer`;
  for (const who of [undefined, ca, cashier, admin]) assert.ok([401, 403].includes(await st('POST', answer, who, { response: 'Une réponse valable.' })));
  assert.equal(await st('POST', answer, manager, { response: 'Une réponse valable.' }, { csrf: false }), 403);
  assert.equal((await call('POST', answer, { cookie: manager, body: { response: 'ok' } })).json.error.code, 'bad_text');
  assert.equal(await st('POST', '/api/manager/reports/99999/answer', manager, { response: 'Une réponse valable.' }), 404);
  assert.equal(await st('POST', '/api/manager/reports/abc/answer', manager, { response: 'Une réponse valable.' }), 400);
  assert.equal(await st('POST', answer, manager, { response: 'Une réponse valable.' }), 200);
  assert.equal((await call('POST', answer, { cookie: manager, body: { response: 'Encore une réponse.' } })).json.error.code, 'report_closed');
  const mine = (await call('GET', '/api/customer/reports', { cookie: ca })).json.items[0];
  assert.deepEqual([mine.status, mine.response], ['closed', 'Une réponse valable.']);
  const summary = (await call('GET', '/api/manager/summary', { cookie: admin })).json;
  assert.equal(summary.openReports, 0);
  assert.equal(checkIntegrity(w.ctx).ok, true);
});

test('API signalements : un texte piégé est rendu inoffensif, et trop d’envois sont freinés', async () => {
  const { call, w, loginAs } = await boot();
  const c = await newCustomer(w);
  const cookie = await loginAs(c.phone, c.pin);
  const trap = await call('POST', '/api/customer/reports', { cookie, body: { category: 'app', message: '<img src=x onerror=alert(1)> le texte est bien reçu' } });
  assert.equal(trap.status, 201);
  assert.ok(!/[<>]/.test(trap.json.report.message));
  const seen = [trap.status];
  for (let i = 0; i < 7; i++) seen.push((await call('POST', '/api/customer/reports', { cookie, body: { category: 'other', message: `Question numéro ${i}, assez longue.` } })).status);
  assert.deepEqual(seen, [201, 201, 201, 409, 409, 409, 429, 429]); // 3 en attente au plus, puis 6 envois par heure au plus
});
