import test from 'node:test';
import assert from 'node:assert/strict';
import { checkIntegrity } from '../src/ledger.js';
import {
  confirmAssistedTopup, declareAssistedTopup, expireAssisted, listCustomerTopups, listPendingAssisted, rejectAssistedTopup, topupOptions,
} from '../src/topups.js';
import { ALL_CFG, balanceOf, key, ledgerCount, newCustomer, world } from './helpers.js';

const throwsCode = (fn, code) =>
  assert.throws(fn, (e) => {
    assert.equal(e.code, code, `code attendu ${code}, reçu ${e.code} (${e.message})`);
    return true;
  });

async function setup(overrides) {
  const w = await world({ ...ALL_CFG, ...overrides });
  const c = await newCustomer(w);
  return { w, c };
}

test('Orange Money assisté : déclaration → confirmation par le personnel → crédit', async () => {
  const { w, c } = await setup();
  const t = declareAssistedTopup(w.ctx, c, { provider: 'orange', amount: 10000, reference: 'mp261208.1200.a12345', key: key() });
  assert.equal(t.status, 'pending');
  assert.equal(t.reference, 'MP261208.1200.A12345'); // normalisée
  assert.equal(balanceOf(w.ctx, c.id), 0); // rien tant que personne n'a vérifié
  const pending = listPendingAssisted(w.ctx);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].provider, 'orange');
  assert.ok(!pending[0].phone.includes(c.phone.slice(5, 10)));
  // le caissier qui a créé le compte du client ne peut pas confirmer lui-même (voir revue.test.js) : sa collègue le fait
  const r = confirmAssistedTopup(w.ctx, w.cashier2, t.id);
  assert.equal(r.balance, 10000);
  const row = w.ctx.db.prepare("SELECT kind, provider, ref, actor_id FROM ledger WHERE kind = 'topup_assisted'").get();
  assert.deepEqual({ ...row }, { kind: 'topup_assisted', provider: 'orange', ref: 'MP261208.1200.A12345', actor_id: w.cashier2.id });
  assert.equal(confirmAssistedTopup(w.ctx, w.manager, t.id).replayed, true); // double clic : pas de double crédit
  assert.equal(balanceOf(w.ctx, c.id), 10000);
  assert.equal(ledgerCount(w.ctx, 'topup_assisted'), 1);
  assert.equal(listPendingAssisted(w.ctx).length, 0);
  assert.equal(checkIntegrity(w.ctx).ok, true);
});

test('une même référence ne peut servir qu’une fois (même après confirmation)', async () => {
  const { w, c } = await setup();
  const other = await newCustomer(w);
  const t = declareAssistedTopup(w.ctx, c, { provider: 'orange', amount: 5000, reference: 'REF-123456', key: key() });
  throwsCode(() => declareAssistedTopup(w.ctx, other, { provider: 'orange', amount: 5000, reference: 'ref-123456', key: key() }), 'reference_used');
  confirmAssistedTopup(w.ctx, w.manager, t.id);
  throwsCode(() => declareAssistedTopup(w.ctx, other, { provider: 'orange', amount: 5000, reference: 'REF-123456', key: key() }), 'reference_used');
  // la même chaîne chez un autre opérateur est refusée aussi : une référence = un seul paiement
  throwsCode(() => declareAssistedTopup(w.ctx, other, { provider: 'wave', amount: 5000, reference: 'REF-123456', key: key() }), 'reference_used');
});

test('référence refusée par le personnel : le client peut corriger une faute de frappe', async () => {
  const { w, c } = await setup();
  const t = declareAssistedTopup(w.ctx, c, { provider: 'orange', amount: 5000, reference: 'FAUTE-0001', key: key() });
  throwsCode(() => rejectAssistedTopup(w.ctx, w.cashier, t.id, ''), 'bad_reason');
  rejectAssistedTopup(w.ctx, w.cashier, t.id, 'Référence introuvable dans le relevé');
  throwsCode(() => confirmAssistedTopup(w.ctx, w.cashier, t.id), 'not_pending');
  throwsCode(() => rejectAssistedTopup(w.ctx, w.cashier, t.id, 'encore une fois'), 'not_pending');
  assert.equal(balanceOf(w.ctx, c.id), 0);
  const again = declareAssistedTopup(w.ctx, c, { provider: 'orange', amount: 5000, reference: 'BONNE-0001', key: key() });
  assert.equal(again.status, 'pending');
  const mine = listCustomerTopups(w.ctx, c.id);
  assert.deepEqual(mine.map((x) => x.status).sort(), ['pending', 'rejected']);
  assert.equal(mine.find((x) => x.status === 'rejected').note, 'Référence introuvable dans le relevé');
});

test('déclaration : références, montants, plafonds, disponibilité', async () => {
  const { w, c } = await setup();
  for (const reference of ['', 'abc', '<script>', 'a'.repeat(41), 'ref avec \u0000 nul', null, undefined]) {
    throwsCode(() => declareAssistedTopup(w.ctx, c, { provider: 'orange', amount: 5000, reference, key: key() }), 'bad_reference');
  }
  throwsCode(() => declareAssistedTopup(w.ctx, c, { provider: 'orange', amount: 50001, reference: 'REF-AAAAAA', key: key() }), 'amount_cap');
  throwsCode(() => declareAssistedTopup(w.ctx, c, { provider: 'orange', amount: 0, reference: 'REF-AAAAAA', key: key() }), 'bad_amount');
  throwsCode(() => declareAssistedTopup(w.ctx, c, { provider: 'free', amount: 5000, reference: 'REF-AAAAAA', key: key() }), 'bad_provider');
  const w2 = await world({ orange: { merchantCode: '' } }); // pas de code marchand configuré
  const c2 = await newCustomer(w2);
  throwsCode(() => declareAssistedTopup(w2.ctx, c2, { provider: 'orange', amount: 5000, reference: 'REF-AAAAAA', key: key() }), 'provider_unavailable');
  assert.equal(ledgerCount(w.ctx), 0);
});

test('au plus 3 recharges assistées en attente par client', async () => {
  const { w, c } = await setup();
  for (let i = 0; i < 3; i++) declareAssistedTopup(w.ctx, c, { provider: 'orange', amount: 1000, reference: `REF-00000${i}`, key: key() });
  throwsCode(() => declareAssistedTopup(w.ctx, c, { provider: 'orange', amount: 1000, reference: 'REF-000009', key: key() }), 'too_many_pending');
});

test('déclaration : même clé = même demande (renvoi réseau), clé réutilisée avec un autre montant refusée', async () => {
  const { w, c } = await setup();
  const k = key();
  const a = declareAssistedTopup(w.ctx, c, { provider: 'wave', amount: 5000, reference: 'WAVE-REF-1', key: k });
  const b = declareAssistedTopup(w.ctx, c, { provider: 'wave', amount: 5000, reference: 'WAVE-REF-1', key: k });
  assert.equal(a.id, b.id);
  throwsCode(() => declareAssistedTopup(w.ctx, c, { provider: 'wave', amount: 7000, reference: 'WAVE-REF-2', key: k }), 'key_reuse');
});

test('les plafonds journaliers incluent les recharges en attente', async () => {
  const { w, c } = await setup({ caps: { maxTopupDaily: 60000 } });
  declareAssistedTopup(w.ctx, c, { provider: 'orange', amount: 40000, reference: 'REF-D00001', key: key() });
  throwsCode(() => declareAssistedTopup(w.ctx, c, { provider: 'orange', amount: 30000, reference: 'REF-D00002', key: key() }), 'daily_cap');
});

test('recharge non confirmée sous 7 jours : expirée, plus confirmable', async () => {
  const { w, c } = await setup();
  const t = declareAssistedTopup(w.ctx, c, { provider: 'orange', amount: 5000, reference: 'REF-OLD001', key: key() });
  w.advance(8 * 86400 * 1000);
  expireAssisted(w.ctx);
  throwsCode(() => confirmAssistedTopup(w.ctx, w.manager, t.id), 'not_pending');
  assert.equal(balanceOf(w.ctx, c.id), 0);
});

test('options de recharge affichées au client', async () => {
  const { w } = await setup();
  const o = topupOptions(w.ctx);
  assert.equal(o.wave.api, true);
  assert.equal(o.wave.merchantCode, 'WAVE-MARCHAND-1');
  assert.equal(o.orange.assisted, true);
  assert.equal(o.orange.merchantCode, 'OM-MARCHAND-1');
  assert.ok(!JSON.stringify(o).includes('TESTKEY'), 'la clé API ne doit jamais apparaître');
  assert.ok(!JSON.stringify(o).includes('whsec'), 'le secret de webhook ne doit jamais apparaître');
});
