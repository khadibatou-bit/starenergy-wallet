import test from 'node:test';
import assert from 'node:assert/strict';
import {
  approvePaymentRequest, cancelPaymentRequest, cashTopup, checkIntegrity, closeShift, createPayCode, createPaymentRequest,
  customerHistory, daySummary, declinePaymentRequest, expireStale, ledgerCsv, listPayments, refundPayment, walletView,
} from '../src/ledger.js';
import { setWalletStatus } from '../src/users.js';
import { csvCell } from '../src/util.js';
import { balanceOf, fund, key, ledgerCount, newCustomer, pointsOf, world } from './helpers.js';

const throwsCode = (fn, code) =>
  assert.throws(fn, (e) => {
    assert.equal(e.code, code, `code attendu ${code}, reçu ${e.code} (${e.message})`);
    return true;
  });

async function paid(w, c, amount, cashier = w.cashier) {
  const { code } = createPayCode(w.ctx, c);
  const req = createPaymentRequest(w.ctx, cashier, { code, amount, key: key() });
  const out = approvePaymentRequest(w.ctx, c, req.id);
  const ledgerId = w.ctx.db.prepare('SELECT ledger_id AS id FROM payment_requests WHERE id = ?').get(req.id).id;
  return { req, out, ledgerId };
}

// ------------------------------------------------------------------ recharge en espèces
test('recharge en espèces : solde, journal, clé d’idempotence', async () => {
  const w = await world();
  const c = await newCustomer(w);
  const k = key();
  const r1 = cashTopup(w.ctx, w.cashier, { phone: c.phone, amount: 10000, key: k });
  assert.equal(r1.balance, 10000);
  const r2 = cashTopup(w.ctx, w.cashier, { phone: c.phone, amount: 10000, key: k }); // même clé : pas de double crédit
  assert.equal(r2.replayed, true);
  assert.equal(balanceOf(w.ctx, c.id), 10000);
  assert.equal(ledgerCount(w.ctx, 'topup_cash'), 1);
  throwsCode(() => cashTopup(w.ctx, w.cashier, { phone: c.phone, amount: 5000, key: k }), 'key_reuse');
});

test('recharge : montants invalides refusés', async () => {
  const w = await world();
  const c = await newCustomer(w);
  for (const amount of [0, -5, 1.5, '12abc', null, undefined, NaN, Infinity, 1e12, {}, [100]]) {
    assert.throws(() => cashTopup(w.ctx, w.cashier, { phone: c.phone, amount, key: key() }), (e) => ['bad_amount', 'amount_cap'].includes(e.code), `montant ${String(amount)}`);
  }
  assert.equal(ledgerCount(w.ctx), 0);
});

test('plafonds : par opération, par jour, solde maximum', async () => {
  const w = await world({ caps: { maxTopupSingle: 50000, maxTopupDaily: 80000, maxBalance: 100000 } });
  const c = await newCustomer(w);
  throwsCode(() => cashTopup(w.ctx, w.cashier, { phone: c.phone, amount: 50001, key: key() }), 'amount_cap');
  fund(w, c, 50000);
  throwsCode(() => cashTopup(w.ctx, w.cashier, { phone: c.phone, amount: 40000, key: key() }), 'daily_cap');
  fund(w, c, 30000);
  assert.equal(balanceOf(w.ctx, c.id), 80000);
  w.advance(24 * 3600 * 1000); // le lendemain
  throwsCode(() => cashTopup(w.ctx, w.cashier, { phone: c.phone, amount: 30000, key: key() }), 'balance_cap');
  fund(w, c, 20000);
  assert.equal(balanceOf(w.ctx, c.id), 100000);
});

test('portefeuille bloqué : ni recharge ni code de paiement', async () => {
  const w = await world();
  const c = await newCustomer(w);
  setWalletStatus(w.ctx, w.manager, c.id, 'blocked');
  throwsCode(() => cashTopup(w.ctx, w.cashier, { phone: c.phone, amount: 1000, key: key() }), 'wallet_blocked');
  throwsCode(() => createPayCode(w.ctx, c), 'wallet_blocked');
  setWalletStatus(w.ctx, w.manager, c.id, 'active');
  fund(w, c, 1000);
});

test('recharge d’un client inconnu', async () => {
  const w = await world();
  throwsCode(() => cashTopup(w.ctx, w.cashier, { phone: '+221771119999', amount: 1000, key: key() }), 'no_customer');
});

// ------------------------------------------------------------------ paiement
test('paiement complet : code → demande → approbation, points inclus', async () => {
  const w = await world();
  const c = await newCustomer(w);
  fund(w, c, 20000);
  const { req, out } = await paid(w, c, 7500);
  assert.equal(req.status, 'awaiting');
  assert.equal(out.balance, 12500);
  assert.equal(pointsOf(w.ctx, c.id), 7);
  const h = customerHistory(w.ctx, c.id);
  assert.equal(h[0].kind, 'payment');
  assert.equal(h[0].amount, -7500);
  assert.equal(h[0].station, 'Station Dakar 1');
  assert.equal(walletView(w.ctx, c.id).balance, 12500);
});

test('approbation en double (double clic) : un seul débit', async () => {
  const w = await world();
  const c = await newCustomer(w);
  fund(w, c, 20000);
  const { req } = await paid(w, c, 5000);
  const again = approvePaymentRequest(w.ctx, c, req.id);
  assert.equal(again.replayed, true);
  assert.equal(balanceOf(w.ctx, c.id), 15000);
  assert.equal(ledgerCount(w.ctx, 'payment'), 1);
});

test('le code de paiement ne sert qu’une fois et expire', async () => {
  const w = await world();
  const c = await newCustomer(w);
  fund(w, c, 20000);
  const { code } = createPayCode(w.ctx, c);
  createPaymentRequest(w.ctx, w.cashier, { code, amount: 1000, key: key() });
  throwsCode(() => createPaymentRequest(w.ctx, w.cashier, { code, amount: 1000, key: key() }), 'bad_code');
  const { code: code2 } = createPayCode(w.ctx, c);
  w.advance(121 * 1000);
  throwsCode(() => createPaymentRequest(w.ctx, w.cashier, { code: code2, amount: 1000, key: key() }), 'bad_code');
});

test('un nouveau code annule l’ancien', async () => {
  const w = await world();
  const c = await newCustomer(w);
  fund(w, c, 20000);
  const a = createPayCode(w.ctx, c);
  const b = createPayCode(w.ctx, c);
  throwsCode(() => createPaymentRequest(w.ctx, w.cashier, { code: a.code, amount: 1000, key: key() }), 'bad_code');
  createPaymentRequest(w.ctx, w.cashier, { code: b.code, amount: 1000, key: key() });
});

test('demande expirée : impossible à approuver, aucun débit', async () => {
  const w = await world();
  const c = await newCustomer(w);
  fund(w, c, 20000);
  const { code } = createPayCode(w.ctx, c);
  const req = createPaymentRequest(w.ctx, w.cashier, { code, amount: 3000, key: key() });
  w.advance(91 * 1000);
  throwsCode(() => approvePaymentRequest(w.ctx, c, req.id), 'request_gone');
  assert.equal(balanceOf(w.ctx, c.id), 20000);
  assert.equal(walletView(w.ctx, c.id).pending, null);
  expireStale(w.ctx);
  assert.equal(w.ctx.db.prepare('SELECT status FROM payment_requests WHERE id = ?').get(req.id).status, 'expired');
});

test('refus du client et annulation par le caissier', async () => {
  const w = await world();
  const c = await newCustomer(w);
  fund(w, c, 20000);
  let { code } = createPayCode(w.ctx, c);
  const r1 = createPaymentRequest(w.ctx, w.cashier, { code, amount: 3000, key: key() });
  declinePaymentRequest(w.ctx, c, r1.id);
  throwsCode(() => approvePaymentRequest(w.ctx, c, r1.id), 'request_gone');
  ({ code } = createPayCode(w.ctx, c));
  const r2 = createPaymentRequest(w.ctx, w.cashier, { code, amount: 3000, key: key() });
  assert.equal(cancelPaymentRequest(w.ctx, w.cashier, r2.id).status, 'cancelled');
  throwsCode(() => approvePaymentRequest(w.ctx, c, r2.id), 'request_gone');
  assert.equal(balanceOf(w.ctx, c.id), 20000);
});

test('un autre client ne peut pas approuver ma demande', async () => {
  const w = await world();
  const c = await newCustomer(w);
  const other = await newCustomer(w);
  fund(w, c, 20000);
  fund(w, other, 20000);
  const { code } = createPayCode(w.ctx, c);
  const req = createPaymentRequest(w.ctx, w.cashier, { code, amount: 3000, key: key() });
  throwsCode(() => approvePaymentRequest(w.ctx, other, req.id), 'not_found');
  assert.equal(balanceOf(w.ctx, other.id), 20000);
});

test('solde insuffisant et plafond de paiement', async () => {
  const w = await world();
  const c = await newCustomer(w);
  fund(w, c, 5000);
  const { code } = createPayCode(w.ctx, c);
  assert.throws(
    () => createPaymentRequest(w.ctx, w.cashier, { code, amount: 6000, key: key() }),
    (e) => e.code === 'insufficient_funds' && e.extra.balance === 5000,
  );
  throwsCode(() => createPaymentRequest(w.ctx, w.cashier, { code, amount: 100001, key: key() }), 'amount_cap');
  // le code reste utilisable pour un montant plus petit
  createPaymentRequest(w.ctx, w.cashier, { code, amount: 5000, key: key() });
});

test('le solde baisse entre la demande et l’approbation : refus propre, pas de solde négatif', async () => {
  const w = await world();
  const c = await newCustomer(w);
  fund(w, c, 10000);
  const a = createPayCode(w.ctx, c);
  const r1 = createPaymentRequest(w.ctx, w.cashier, { code: a.code, amount: 8000, key: key() });
  const b = createPayCode(w.ctx, c);
  const r2 = createPaymentRequest(w.ctx, w.cashier, { code: b.code, amount: 8000, key: key() });
  approvePaymentRequest(w.ctx, c, r1.id);
  throwsCode(() => approvePaymentRequest(w.ctx, c, r2.id), 'insufficient_funds');
  assert.equal(balanceOf(w.ctx, c.id), 2000);
  assert.equal(checkIntegrity(w.ctx).ok, true);
});

test('demande de paiement : clé d’idempotence côté caisse', async () => {
  const w = await world();
  const c = await newCustomer(w);
  fund(w, c, 10000);
  const { code } = createPayCode(w.ctx, c);
  const k = key();
  const a = createPaymentRequest(w.ctx, w.cashier, { code, amount: 2000, key: k });
  const b = createPaymentRequest(w.ctx, w.cashier, { code, amount: 2000, key: k }); // réseau lent : renvoi
  assert.equal(a.id, b.id);
  throwsCode(() => createPaymentRequest(w.ctx, w.cashier, { code, amount: 3000, key: k }), 'key_reuse');
});

test('code client mal formé', async () => {
  const w = await world();
  for (const code of ['1234', 'abcdefgh', '', null, '123456789']) {
    throwsCode(() => createPaymentRequest(w.ctx, w.cashier, { code, amount: 1000, key: key() }), 'bad_code');
  }
});

// ------------------------------------------------------------------ remboursements
test('remboursement par le gérant : solde et points rétablis, une seule fois', async () => {
  const w = await world();
  const c = await newCustomer(w);
  fund(w, c, 20000);
  const { ledgerId } = await paid(w, c, 9000);
  assert.equal(balanceOf(w.ctx, c.id), 11000);
  assert.equal(pointsOf(w.ctx, c.id), 9);
  w.advance(3 * 3600 * 1000); // bien après le délai du caissier
  const r = refundPayment(w.ctx, w.manager, { ledgerId, reason: 'Pompe en panne' });
  assert.equal(r.balance, 20000);
  assert.equal(pointsOf(w.ctx, c.id), 0);
  throwsCode(() => refundPayment(w.ctx, w.manager, { ledgerId, reason: 'Encore' }), 'already_refunded');
  assert.equal(balanceOf(w.ctx, c.id), 20000);
  assert.equal(checkIntegrity(w.ctx).ok, true);
});

test('remboursement par un caissier : seulement les siens, dans les 10 minutes', async () => {
  const w = await world();
  const c = await newCustomer(w);
  fund(w, c, 30000);
  const mine = await paid(w, c, 4000, w.cashier);
  const theirs = await paid(w, c, 4000, w.cashier2);
  throwsCode(() => refundPayment(w.ctx, w.cashier, { ledgerId: theirs.ledgerId, reason: 'Erreur de saisie' }), 'forbidden');
  refundPayment(w.ctx, w.cashier, { ledgerId: mine.ledgerId, reason: 'Erreur de saisie' });
  const late = await paid(w, c, 4000, w.cashier);
  w.advance(11 * 60 * 1000);
  throwsCode(() => refundPayment(w.ctx, w.cashier, { ledgerId: late.ledgerId, reason: 'Trop tard' }), 'forbidden');
  refundPayment(w.ctx, w.manager, { ledgerId: late.ledgerId, reason: 'Accord du gérant' });
});

test('remboursement : motif obligatoire, opération inconnue ou non remboursable', async () => {
  const w = await world();
  const c = await newCustomer(w);
  const topup = fund(w, c, 10000);
  throwsCode(() => refundPayment(w.ctx, w.manager, { ledgerId: topup.ledgerId, reason: 'ok ok' }), 'not_found'); // une recharge n'est pas remboursable
  throwsCode(() => refundPayment(w.ctx, w.manager, { ledgerId: 9999, reason: 'ok ok' }), 'not_found');
  const p = await paid(w, c, 1000);
  throwsCode(() => refundPayment(w.ctx, w.manager, { ledgerId: p.ledgerId, reason: '' }), 'bad_reason');
  throwsCode(() => refundPayment(w.ctx, w.manager, { ledgerId: 'x', reason: 'ok ok' }), 'bad_id');
});

test('liste des paiements du jour et droit de remboursement', async () => {
  const w = await world();
  const c = await newCustomer(w);
  fund(w, c, 30000);
  const p = await paid(w, c, 2500, w.cashier);
  const list = listPayments(w.ctx, w.cashier, {});
  assert.equal(list.length, 1);
  assert.equal(list[0].canRefund, true);
  assert.equal(listPayments(w.ctx, w.cashier2, {})[0].canRefund, false);
  assert.equal(listPayments(w.ctx, w.manager, {})[0].canRefund, true);
  refundPayment(w.ctx, w.cashier, { ledgerId: p.ledgerId, reason: 'Erreur de saisie' });
  assert.equal(listPayments(w.ctx, w.manager, {})[0].refunded, true);
});

// ------------------------------------------------------------------ intégrité
test('le journal est protégé (modification et suppression refusées)', async () => {
  const w = await world();
  const c = await newCustomer(w);
  fund(w, c, 10000);
  assert.throws(() => w.ctx.db.prepare('UPDATE ledger SET amount = 999999').run(), /journal protégé/);
  assert.throws(() => w.ctx.db.prepare('DELETE FROM ledger').run(), /journal protégé/);
  assert.throws(() => w.ctx.db.prepare('UPDATE audit_log SET action = ?').run('x'), /audit/);
  assert.throws(() => w.ctx.db.prepare('DELETE FROM audit_log').run(), /audit/);
});

test('un solde négatif est impossible, même par SQL direct', async () => {
  const w = await world();
  const c = await newCustomer(w);
  assert.throws(() => w.ctx.db.prepare('UPDATE wallets SET balance = -1 WHERE user_id = ?').run(c.id), /CHECK/);
});

test('contrôle d’intégrité : détecte un solde trafiqué hors journal', async () => {
  const w = await world();
  const c = await newCustomer(w);
  fund(w, c, 10000);
  assert.equal(checkIntegrity(w.ctx).ok, true);
  w.ctx.db.prepare('UPDATE wallets SET balance = balance + 5000 WHERE user_id = ?').run(c.id);
  const res = checkIntegrity(w.ctx);
  assert.equal(res.ok, false);
  assert.equal(res.problems[0].type, 'balance_mismatch');
});

test('propriété : après 300 opérations aléatoires, tout est cohérent', async () => {
  const w = await world({ caps: { maxBalance: 400000, maxTopupDaily: 400000 } });
  const customers = [await newCustomer(w), await newCustomer(w), await newCustomer(w)];
  let seed = 12345;
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
  const refundable = [];
  for (let i = 0; i < 300; i++) {
    const c = customers[rnd(3)];
    const op = rnd(4);
    try {
      if (op === 0) fund(w, c, (1 + rnd(50)) * 1000);
      else if (op === 1 || op === 2) {
        const r = await paid(w, c, (1 + rnd(30)) * 500);
        refundable.push(r.ledgerId);
      } else if (refundable.length) {
        refundPayment(w.ctx, w.manager, { ledgerId: refundable.splice(rnd(refundable.length), 1)[0], reason: 'test aléatoire' });
      }
    } catch (e) {
      assert.ok(['insufficient_funds', 'daily_cap', 'balance_cap', 'amount_cap', 'bad_code'].includes(e.code), `erreur inattendue ${e.code} ${e.message}`);
    }
    if (rnd(5) === 0) w.advance(rnd(3 * 3600) * 1000);
  }
  const res = checkIntegrity(w.ctx);
  assert.equal(res.ok, true, JSON.stringify(res.problems));
  const sum = w.ctx.db.prepare('SELECT SUM(amount) AS s FROM ledger').get().s;
  const bal = w.ctx.db.prepare('SELECT SUM(balance) AS s FROM wallets').get().s;
  assert.equal(sum, bal);
  assert.ok(ledgerCount(w.ctx) > 50);
  assert.equal(w.ctx.db.prepare('SELECT COUNT(*) AS n FROM wallets WHERE balance < 0').get().n, 0);
});

// ------------------------------------------------------------------ clôture de caisse, rapports
test('clôture de caisse : attendu, compté, écart ; périodes successives', async () => {
  const w = await world();
  const c = await newCustomer(w);
  fund(w, c, 10000);
  fund(w, c, 5000);
  const first = closeShift(w.ctx, w.cashier, { countedCash: 14000 });
  assert.deepEqual([first.expected, first.counted, first.difference, first.operations], [15000, 14000, -1000, 2]);
  fund(w, c, 2000);
  const second = closeShift(w.ctx, w.cashier, { countedCash: 2000 });
  assert.deepEqual([second.expected, second.difference, second.operations], [2000, 0, 1]);
  const other = closeShift(w.ctx, w.cashier2, { countedCash: 0 }); // l'autre caissier n'a rien encaissé
  assert.equal(other.expected, 0);
  throwsCode(() => closeShift(w.ctx, w.cashier, { countedCash: -5 }), 'bad_amount');
  const s = daySummary(w.ctx, null, {});
  assert.equal(s.closings.length, 3);
  assert.equal(s.topups.cash.total, 17000);
});

test('rapport du jour : totaux cohérents avec le journal', async () => {
  const w = await world();
  const c = await newCustomer(w);
  fund(w, c, 30000);
  const p = await paid(w, c, 5000);
  await paid(w, c, 1500);
  refundPayment(w.ctx, w.manager, { ledgerId: p.ledgerId, reason: 'Erreur de pompe' });
  const s = daySummary(w.ctx, null, {});
  assert.equal(s.payments.total, 6500);
  assert.equal(s.refunds.total, 5000);
  assert.equal(s.topups.total, 30000);
  assert.equal(s.outstanding, 30000 - 6500 + 5000);
  assert.equal(s.integrity.ok, true);
});

test('export CSV : en-têtes, séparateur « ; » et neutralisation des formules', async () => {
  const w = await world();
  const c = await newCustomer(w);
  fund(w, c, 10000);
  const csv = ledgerCsv(w.ctx, {});
  assert.ok(csv.startsWith('﻿id;date_utc;type;montant_fcfa'));
  assert.match(csv, /recharge_especes;10000;10000/);
  assert.equal(csvCell('=HYPERLINK("http://x")'), `"'=HYPERLINK(""http://x"")"`);
  assert.equal(csvCell('+1'), "'+1");
  assert.equal(csvCell('-2+3'), "'-2+3");
  assert.equal(csvCell('@SUM(A1)'), "'@SUM(A1)");
  assert.equal(csvCell(-500), '-500');
  assert.equal(csvCell('a;b'), '"a;b"');
  throwsCode(() => ledgerCsv(w.ctx, { fromMs: 0, toMs: 400 * 86400000 }), 'bad_range');
});
