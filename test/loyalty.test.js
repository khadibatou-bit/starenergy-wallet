// Version 3 : récompenses de fidélité (points → bon à présenter en station).
// Règle vérifiée partout : un bon n'est jamais de l'argent, et   points = points gagnés − coût des bons non annulés.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import {
  approvePaymentRequest, checkIntegrity, createPayCode, createPaymentRequest, purgeOld, refundPayment,
} from '../src/ledger.js';
import {
  cancelVoucher, createReward, customerRewards, listRewardsAdmin, listVouchers, lookupVoucher, redeemReward, updateReward, useVoucher,
} from '../src/loyalty.js';
import { listNotifications } from '../src/notify.js';
import { setWalletStatus } from '../src/users.js';
import { DAY_MS } from '../src/util.js';
import { bootHttp, fund, key, newCustomer, pointsOf, world } from './helpers.js';

const servers = [];
after(() => { for (const s of servers) s.close(); });
const boot = (overrides) => bootHttp({ pointsPer1000: 10, ...overrides }, servers);

const throwsCode = (fn, code) =>
  assert.throws(fn, (e) => {
    assert.equal(e.code, code, `code attendu ${code}, reçu ${e.code} (${e.message})`);
    return true;
  });
const auditCount = (ctx, action) => ctx.db.prepare('SELECT COUNT(*) AS n FROM audit_log WHERE action = ?').get(action).n;
const messages = (w, c) => listNotifications(w.ctx, c.id, {}).items.slice().reverse(); // du plus ancien au plus récent
const rawCode = (w, id) => w.ctx.db.prepare('SELECT code FROM vouchers WHERE id = ?').get(id).code;
const CODE_FORMAT = /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{4}-[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{4}$/;

function pay(w, c, amount) {
  const { code } = createPayCode(w.ctx, c);
  const req = createPaymentRequest(w.ctx, w.cashier, { code, amount, key: key() });
  approvePaymentRequest(w.ctx, c, req.id);
  return w.ctx.db.prepare('SELECT ledger_id AS id FROM payment_requests WHERE id = ?').get(req.id).id;
}

// Avec POINTS_PER_1000 = 10 : payer 1 000 FCFA donne 10 points.
function earn(w, c, points) {
  const amount = (points / 10) * 1000;
  fund(w, c, amount);
  return pay(w, c, amount);
}

async function setup(extra = {}) {
  const w = await world({ pointsPer1000: 10, ...extra });
  const c = await newCustomer(w);
  const wash = createReward(w.ctx, w.admin, { name: 'Lavage auto', description: 'Lavage extérieur complet', cost: 50 });
  const coffee = createReward(w.ctx, w.admin, { name: 'Café offert', cost: 20 });
  return { w, c, wash, coffee };
}

const redeem = (w, c, reward, k = key()) => redeemReward(w.ctx, c, reward.id, { key: k, ip: '10.0.0.1' });

// =================================================================== catalogue
test('catalogue : l’administrateur crée et modifie ; nom, coût et description sont contrôlés', async () => {
  const w = await world();
  const r = createReward(w.ctx, w.admin, { name: '  Lavage   auto ', description: 'Lavage <b>complet</b>', cost: '50' });
  assert.equal(r.name, 'Lavage auto');
  assert.equal(r.description, 'Lavage b complet /b'); // les chevrons < > sont remplacés par des espaces : jamais de balise
  assert.ok(!/[<>]/.test(r.description));
  assert.equal(r.cost, 50);
  assert.equal(r.active, true);
  assert.equal(auditCount(w.ctx, 'reward_created'), 1);

  for (const cost of [0, -5, 1.5, 100_001, null, undefined, '', 'abc', '1e3', true, [50], { a: 1 }]) {
    throwsCode(() => createReward(w.ctx, w.admin, { name: 'Test', cost }), 'bad_cost');
  }
  throwsCode(() => createReward(w.ctx, w.admin, { name: 'x', cost: 10 }), 'bad_name');
  throwsCode(() => createReward(w.ctx, w.admin, { name: 'Test', cost: 10, description: 'd'.repeat(121) }), 'bad_text');
  throwsCode(() => createReward(w.ctx, w.admin, { name: 'Test', cost: 10, description: { a: 1 } }), 'bad_text');
  assert.equal(createReward(w.ctx, w.admin, { name: 'Sans description', cost: 5 }).description, null);

  const u = updateReward(w.ctx, w.admin, r.id, { name: 'Lavage premium', description: '', cost: 80, active: false });
  assert.deepEqual([u.name, u.cost, u.active, u.description], ['Lavage premium', 80, false, null]);
  throwsCode(() => updateReward(w.ctx, w.admin, r.id, { name: 'Lavage', cost: 80 }), 'bad_status'); // « proposée ou non » obligatoire
  throwsCode(() => updateReward(w.ctx, w.admin, r.id, { name: 'Lavage', cost: 80, active: 'oui' }), 'bad_status');
  throwsCode(() => updateReward(w.ctx, w.admin, 9999, { name: 'Lavage', cost: 80, active: true }), 'no_reward');
  assert.equal(auditCount(w.ctx, 'reward_updated'), 1);
  const list = listRewardsAdmin(w.ctx);
  assert.equal(list.find((x) => x.id === r.id).active, false);
  assert.equal(list.find((x) => x.id === r.id).issued, 0);
});

test('catalogue : le client ne voit que les récompenses proposées, et si ses points suffisent', async () => {
  const { w, c, wash, coffee } = await setup();
  const hidden = createReward(w.ctx, w.admin, { name: 'Retirée', cost: 5 });
  updateReward(w.ctx, w.admin, hidden.id, { name: 'Retirée', cost: 5, active: false });
  let v = customerRewards(w.ctx, c);
  assert.equal(v.points, 0);
  assert.equal(v.status, 'active');
  assert.equal(v.validDays, 30);
  assert.deepEqual(v.rewards.map((r) => r.name), ['Café offert', 'Lavage auto']); // du moins cher au plus cher
  assert.ok(v.rewards.every((r) => r.affordable === false));
  earn(w, c, 30);
  v = customerRewards(w.ctx, c);
  assert.equal(v.points, 30);
  assert.deepEqual(v.rewards.map((r) => [r.name, r.affordable]), [['Café offert', true], ['Lavage auto', false]]);
  assert.equal(coffee.cost, 20);
  assert.equal(wash.cost, 50);
});

// =================================================================== échange
test('échange : les points sont retirés, le bon porte un code lisible, un message et une trace sont écrits', async () => {
  const { w, c, wash } = await setup();
  earn(w, c, 120);
  assert.equal(pointsOf(w.ctx, c.id), 120);
  const out = redeem(w, c, wash);
  assert.equal(out.replayed, false);
  assert.equal(out.points, 70);
  assert.equal(pointsOf(w.ctx, c.id), 70);
  assert.match(out.voucher.code, CODE_FORMAT);
  assert.equal(out.voucher.reward, 'Lavage auto');
  assert.equal(out.voucher.cost, 50);
  assert.equal(out.voucher.status, 'active');
  assert.equal(out.voucher.expiresAt - out.voucher.createdAt, 30 * DAY_MS);
  assert.equal(rawCode(w, out.voucher.id), out.voucher.code.replace('-', ''));
  assert.equal(auditCount(w.ctx, 'voucher_issued'), 1);
  const m = messages(w, c).filter((x) => x.kind === 'reward');
  assert.equal(m.length, 1);
  assert.equal(m[0].title, 'Bon de fidélité');
  assert.ok(m[0].body.includes(out.voucher.code));
  assert.match(m[0].body, /Lavage auto : présentez le code .{9} à la caisse avant le \d{1,2} \S+/);
  // aucun argent n'a bougé : seul le solde de points change
  assert.equal(w.ctx.db.prepare('SELECT COUNT(*) AS n FROM ledger WHERE kind = ?').get('refund').n, 0);
  assert.equal(w.ctx.db.prepare('SELECT balance FROM wallets WHERE user_id = ?').get(c.id).balance, 0);
  assert.equal(checkIntegrity(w.ctx).ok, true);
  const list = listRewardsAdmin(w.ctx).find((x) => x.id === wash.id);
  assert.equal(list.issued, 1);
});

test('échange : points insuffisants, récompense retirée ou inconnue → refusé sans rien retirer', async () => {
  const { w, c, wash } = await setup();
  earn(w, c, 40);
  throwsCode(() => redeem(w, c, wash), 'not_enough_points'); // 40 < 50
  try { redeem(w, c, wash); } catch (e) { assert.match(e.message, /Il vous manque 10 points/); }
  assert.equal(pointsOf(w.ctx, c.id), 40);
  assert.equal(w.ctx.db.prepare('SELECT COUNT(*) AS n FROM vouchers').get().n, 0);
  updateReward(w.ctx, w.admin, wash.id, { name: 'Lavage auto', cost: 10, active: false });
  throwsCode(() => redeem(w, c, wash), 'reward_unavailable'); // retirée du catalogue
  throwsCode(() => redeemReward(w.ctx, c, 424242, { key: key() }), 'reward_unavailable');
  assert.equal(pointsOf(w.ctx, c.id), 40);
  // la clé d'opération est obligatoire
  throwsCode(() => redeemReward(w.ctx, c, wash.id, {}), 'key_required');
  throwsCode(() => redeemReward(w.ctx, c, wash.id, { key: 'court' }), 'key_required');
  assert.equal(checkIntegrity(w.ctx).ok, true);
});

test('échange : un double clic (même clé) ne retire les points qu’une fois ; deux clés = deux bons', async () => {
  const { w, c, wash, coffee } = await setup();
  earn(w, c, 200);
  const k = key();
  const a = redeem(w, c, wash, k);
  const b = redeem(w, c, wash, k);
  assert.equal(b.replayed, true);
  assert.equal(b.voucher.id, a.voucher.id);
  assert.equal(b.voucher.code, a.voucher.code);
  assert.equal(pointsOf(w.ctx, c.id), 150);
  assert.equal(w.ctx.db.prepare('SELECT COUNT(*) AS n FROM vouchers').get().n, 1);
  assert.equal(auditCount(w.ctx, 'voucher_issued'), 1);
  throwsCode(() => redeem(w, c, coffee, k), 'key_reuse'); // même clé, autre récompense : refusé
  assert.equal(pointsOf(w.ctx, c.id), 150);
  const d = redeem(w, c, wash); // nouvelle clé : nouveau bon, nouveaux points retirés
  assert.notEqual(d.voucher.id, a.voucher.id);
  assert.notEqual(d.voucher.code, a.voucher.code);
  assert.equal(pointsOf(w.ctx, c.id), 100);
  assert.equal(checkIntegrity(w.ctx).ok, true);
});

test('échange : la même clé chez deux clients ne mélange jamais leurs bons', async () => {
  const { w, c, wash } = await setup();
  const d = await newCustomer(w);
  earn(w, c, 100);
  earn(w, d, 100);
  const k = key();
  const a = redeem(w, c, wash, k);
  const b = redeem(w, d, wash, k);
  assert.notEqual(a.voucher.id, b.voucher.id);
  assert.equal(b.replayed, false);
  assert.equal(pointsOf(w.ctx, c.id), 50);
  assert.equal(pointsOf(w.ctx, d.id), 50);
  assert.equal(customerRewards(w.ctx, c).vouchers.length, 1); // chacun ne voit que ses bons
  assert.equal(customerRewards(w.ctx, c).vouchers[0].id, a.voucher.id);
});

test('échange : portefeuille bloqué → pas d’échange ; débloqué → possible', async () => {
  const { w, c, wash } = await setup();
  earn(w, c, 100);
  setWalletStatus(w.ctx, w.manager, c.id, 'blocked', '10.0.0.5');
  throwsCode(() => redeem(w, c, wash), 'wallet_blocked');
  assert.equal(pointsOf(w.ctx, c.id), 100);
  assert.equal(customerRewards(w.ctx, c).status, 'blocked'); // il peut encore consulter
  setWalletStatus(w.ctx, w.manager, c.id, 'active', '10.0.0.5');
  assert.equal(redeem(w, c, wash).points, 50);
});

test('échange : au plus N bons non utilisés à la fois ; les bons expirés ne comptent plus', async () => {
  const { w, c, coffee } = await setup({ voucherMaxActive: 2 });
  earn(w, c, 200);
  const a = redeem(w, c, coffee);
  redeem(w, c, coffee);
  throwsCode(() => redeem(w, c, coffee), 'too_many_vouchers');
  assert.equal(pointsOf(w.ctx, c.id), 160);
  useVoucher(w.ctx, w.cashier, a.voucher.code, '10.0.0.2'); // un bon utilisé libère une place
  assert.equal(redeem(w, c, coffee).points, 140);
  throwsCode(() => redeem(w, c, coffee), 'too_many_vouchers');
  w.advance(31 * DAY_MS); // tous les bons restants ont expiré
  assert.equal(redeem(w, c, coffee).points, 120);
  assert.equal(checkIntegrity(w.ctx).ok, true);
});

test('échange : tout ou rien — si l’écriture du bon échoue, les points ne sont pas retirés', async () => {
  const { w, c, wash } = await setup();
  earn(w, c, 100);
  w.ctx.db.exec("CREATE TRIGGER panne BEFORE INSERT ON vouchers BEGIN SELECT RAISE(ABORT, 'panne simulée'); END;");
  assert.throws(() => redeem(w, c, wash), /panne simulée/);
  w.ctx.db.exec('DROP TRIGGER panne');
  assert.equal(pointsOf(w.ctx, c.id), 100);
  assert.equal(w.ctx.db.prepare('SELECT COUNT(*) AS n FROM vouchers').get().n, 0);
  assert.equal(auditCount(w.ctx, 'voucher_issued'), 0);
  assert.equal(checkIntegrity(w.ctx).ok, true);
  assert.equal(redeem(w, c, wash).points, 50); // et tout refonctionne ensuite
});

test('échange : une panne d’écriture du message n’annule pas l’échange', async () => {
  const { w, c, wash } = await setup();
  earn(w, c, 100);
  w.ctx.db.exec("CREATE TRIGGER panne BEFORE INSERT ON notifications BEGIN SELECT RAISE(ABORT, 'panne simulée'); END;");
  const realError = console.error;
  console.error = () => {}; // l'erreur est volontairement consignée : on la tait pendant ce test
  let out;
  try { out = redeem(w, c, wash); } finally { console.error = realError; }
  assert.match(out.voucher.code, CODE_FORMAT);
  assert.equal(pointsOf(w.ctx, c.id), 50);
  assert.equal(checkIntegrity(w.ctx).ok, true);
});

test('échange : modifier ou retirer la récompense du catalogue ne change pas un bon déjà émis', async () => {
  const { w, c, wash } = await setup();
  earn(w, c, 100);
  const a = redeem(w, c, wash);
  updateReward(w.ctx, w.admin, wash.id, { name: 'Autre nom', cost: 500, active: false });
  const v = customerRewards(w.ctx, c).vouchers[0];
  assert.equal(v.reward, 'Lavage auto');
  assert.equal(v.cost, 50);
  assert.equal(checkIntegrity(w.ctx).ok, true); // l'intégrité utilise le coût recopié dans le bon, pas le catalogue
  const info = lookupVoucher(w.ctx, a.voucher.code);
  assert.equal(info.usable, true); // un bon émis reste valable même si la récompense n'est plus proposée
  assert.equal(info.reward, 'Lavage auto');
  const back = cancelVoucher(w.ctx, w.manager, a.voucher.id, 'Geste commercial', '10.0.0.3');
  assert.equal(back.pointsReturned, 50); // on rend ce que le client a payé, pas le nouveau prix
  assert.equal(pointsOf(w.ctx, c.id), 100);
  assert.equal(checkIntegrity(w.ctx).ok, true);
});

// =================================================================== caisse : vérifier puis valider
test('caisse : vérifier un bon, le valider une seule fois, noter la station et le caissier', async () => {
  const { w, c, wash } = await setup();
  earn(w, c, 100);
  const { voucher } = redeem(w, c, wash);
  const info = lookupVoucher(w.ctx, voucher.code);
  assert.deepEqual(
    { code: info.code, reward: info.reward, customer: info.customer, status: info.status, usable: info.usable, reason: info.reason },
    { code: voucher.code, reward: 'Lavage auto', customer: 'Awa D.', status: 'active', usable: true, reason: null },
  );
  // la saisie est tolérante : minuscules, espaces, tiret ou souligné
  const raw = rawCode(w, voucher.id);
  for (const typed of [raw.toLowerCase(), `${raw.slice(0, 4)} ${raw.slice(4)}`, `${raw.slice(0, 4)}_${raw.slice(4)}`, `  ${voucher.code.toLowerCase()}  `]) {
    assert.equal(lookupVoucher(w.ctx, typed).reward, 'Lavage auto');
  }
  assert.equal(w.ctx.db.prepare("SELECT status FROM vouchers WHERE id = ?").get(voucher.id).status, 'active'); // vérifier ne consomme rien
  const used = useVoucher(w.ctx, w.cashier, voucher.code, '10.0.0.2');
  assert.deepEqual(used, { ok: true, reward: 'Lavage auto', customer: 'Awa D.' });
  const row = w.ctx.db.prepare('SELECT status, used_by, used_station_id, used_at FROM vouchers WHERE id = ?').get(voucher.id);
  assert.deepEqual({ ...row }, { status: 'used', used_by: w.cashier.id, used_station_id: w.station.id, used_at: w.ctx.now() });
  assert.equal(auditCount(w.ctx, 'voucher_used'), 1);
  throwsCode(() => useVoucher(w.ctx, w.cashier, voucher.code, '10.0.0.2'), 'voucher_used'); // une seule fois
  throwsCode(() => useVoucher(w.ctx, w.cashier2, voucher.code, '10.0.0.2'), 'voucher_used'); // même par un autre caissier
  const after = lookupVoucher(w.ctx, voucher.code);
  assert.deepEqual([after.status, after.usable], ['used', false]);
  assert.equal(customerRewards(w.ctx, c).vouchers[0].status, 'used');
  assert.equal(customerRewards(w.ctx, c).vouchers[0].code, null); // un bon utilisé n'affiche plus son code
  const m = messages(w, c).filter((x) => x.kind === 'reward').map((x) => x.title);
  assert.deepEqual(m, ['Bon de fidélité', 'Bon utilisé']);
  assert.equal(pointsOf(w.ctx, c.id), 50); // l'utilisation ne touche pas aux points (déjà retirés à l'échange)
  assert.equal(checkIntegrity(w.ctx).ok, true);
});

test('caisse : codes invalides ou inconnus → « Bon introuvable », sans rien révéler', async () => {
  const { w, c, wash } = await setup();
  earn(w, c, 100);
  const { voucher } = redeem(w, c, wash);
  const raw = rawCode(w, voucher.id);
  const unknown = raw[0] === 'A' ? `B${raw.slice(1)}` : `A${raw.slice(1)}`;
  for (const bad of [unknown, '', '12345678', 'ABCD', 'ABCD-EFGH-IJ', 'AAAAAAA0', 'IIIIIIII', null, undefined, 123, ['ABCDEFGH'], { code: raw }, `${raw}9`]) {
    throwsCode(() => lookupVoucher(w.ctx, bad), 'bad_voucher');
    throwsCode(() => useVoucher(w.ctx, w.cashier, bad, '10.0.0.2'), 'bad_voucher');
  }
  assert.equal(w.ctx.db.prepare("SELECT status FROM vouchers WHERE id = ?").get(voucher.id).status, 'active');
});

test('caisse : un bon expiré ne se remet plus ; le gérant peut quand même rendre les points', async () => {
  const { w, c, wash } = await setup();
  earn(w, c, 100);
  const { voucher } = redeem(w, c, wash);
  w.advance(30 * DAY_MS - 1000); // dernière seconde de validité
  assert.equal(lookupVoucher(w.ctx, voucher.code).usable, true);
  w.advance(1000); // heure limite atteinte
  const info = lookupVoucher(w.ctx, voucher.code);
  assert.deepEqual([info.status, info.usable, info.reason], ['expired', false, 'Ce bon a expiré.']);
  throwsCode(() => useVoucher(w.ctx, w.cashier, voucher.code, '10.0.0.2'), 'voucher_expired');
  const seen = customerRewards(w.ctx, c).vouchers[0];
  assert.deepEqual([seen.status, seen.code], ['expired', null]);
  assert.equal(pointsOf(w.ctx, c.id), 50); // les points ne reviennent pas tout seuls
  assert.equal(listVouchers(w.ctx, { status: 'expired' }).length, 1);
  assert.equal(listVouchers(w.ctx, { status: 'active' }).length, 0);
  const back = cancelVoucher(w.ctx, w.manager, voucher.id, 'Client absent, geste commercial', '10.0.0.3'); // décision du gérant
  assert.equal(back.pointsReturned, 50);
  assert.equal(pointsOf(w.ctx, c.id), 100);
  assert.equal(checkIntegrity(w.ctx).ok, true);
});

test('caisse : portefeuille bloqué → la récompense ne se remet pas ; débloqué → elle se remet', async () => {
  const { w, c, wash } = await setup();
  earn(w, c, 100);
  const { voucher } = redeem(w, c, wash);
  setWalletStatus(w.ctx, w.manager, c.id, 'blocked', '10.0.0.5');
  const info = lookupVoucher(w.ctx, voucher.code);
  assert.equal(info.usable, false);
  assert.match(info.reason, /bloqué/);
  throwsCode(() => useVoucher(w.ctx, w.cashier, voucher.code, '10.0.0.2'), 'wallet_blocked');
  setWalletStatus(w.ctx, w.manager, c.id, 'active', '10.0.0.5');
  assert.equal(useVoucher(w.ctx, w.cashier, voucher.code, '10.0.0.2').ok, true);
});

// =================================================================== annulation par le gérant
test('annulation : motif obligatoire, points rendus, bon inutilisable, une seule fois', async () => {
  const { w, c, wash } = await setup();
  earn(w, c, 100);
  const { voucher } = redeem(w, c, wash);
  for (const reason of [undefined, null, '', 'ab', '  x ', 'r'.repeat(201)]) {
    throwsCode(() => cancelVoucher(w.ctx, w.manager, voucher.id, reason, '10.0.0.3'), 'bad_reason');
  }
  assert.equal(pointsOf(w.ctx, c.id), 50); // rien n'a bougé
  throwsCode(() => cancelVoucher(w.ctx, w.manager, 9999, 'Erreur de saisie', '10.0.0.3'), 'no_voucher');
  const out = cancelVoucher(w.ctx, w.manager, voucher.id, 'Récompense indisponible', '10.0.0.3');
  assert.deepEqual(out, { id: voucher.id, status: 'cancelled', pointsReturned: 50 });
  assert.equal(pointsOf(w.ctx, c.id), 100);
  throwsCode(() => cancelVoucher(w.ctx, w.manager, voucher.id, 'Encore une fois', '10.0.0.3'), 'voucher_not_active'); // pas de double remboursement de points
  assert.equal(pointsOf(w.ctx, c.id), 100);
  throwsCode(() => useVoucher(w.ctx, w.cashier, voucher.code, '10.0.0.2'), 'voucher_cancelled');
  assert.equal(lookupVoucher(w.ctx, voucher.code).status, 'cancelled');
  const seen = customerRewards(w.ctx, c).vouchers[0];
  assert.deepEqual([seen.status, seen.code], ['cancelled', null]);
  const log = w.ctx.db.prepare("SELECT details FROM audit_log WHERE action = 'voucher_cancelled'").get();
  assert.match(log.details, /Récompense indisponible/);
  assert.equal(messages(w, c).at(-1).title, 'Bon annulé');
  assert.match(messages(w, c).at(-1).body, /50 points vous ont été rendus/);
  assert.equal(checkIntegrity(w.ctx).ok, true);
  // et le client peut de nouveau échanger ses points
  assert.equal(redeem(w, c, wash).points, 50);
});

test('annulation : un bon déjà utilisé ne s’annule plus', async () => {
  const { w, c, wash } = await setup();
  earn(w, c, 100);
  const { voucher } = redeem(w, c, wash);
  useVoucher(w.ctx, w.cashier, voucher.code, '10.0.0.2');
  throwsCode(() => cancelVoucher(w.ctx, w.manager, voucher.id, 'Trop tard', '10.0.0.3'), 'voucher_not_active');
  assert.equal(pointsOf(w.ctx, c.id), 50);
  assert.equal(checkIntegrity(w.ctx).ok, true);
});

// =================================================================== points, remboursements, contrôle d'intégrité
test('intégrité : points = gagnés − bons non annulés, du début à la fin', async () => {
  const { w, c, wash, coffee } = await setup();
  const d = await newCustomer(w);
  earn(w, c, 100);
  earn(w, d, 60);
  const a = redeem(w, c, wash);
  redeem(w, c, coffee);
  redeem(w, d, coffee);
  useVoucher(w.ctx, w.cashier, a.voucher.code, '10.0.0.2');
  assert.equal(checkIntegrity(w.ctx).ok, true);
  assert.equal(pointsOf(w.ctx, c.id), 30);
  assert.equal(pointsOf(w.ctx, d.id), 40);
  const dv = customerRewards(w.ctx, d).vouchers[0];
  cancelVoucher(w.ctx, w.manager, dv.id, 'Erreur de commande', '10.0.0.3');
  assert.equal(pointsOf(w.ctx, d.id), 60);
  assert.equal(checkIntegrity(w.ctx).ok, true);
});

test('intégrité : des points ajoutés « à la main », ou un bon sans retrait de points, sont détectés', async () => {
  const { w, c, wash } = await setup();
  earn(w, c, 100);
  redeem(w, c, wash);
  assert.equal(checkIntegrity(w.ctx).ok, true);
  w.ctx.db.prepare('UPDATE wallets SET points = points + 7 WHERE user_id = ?').run(c.id); // fraude : points gonflés
  let r = checkIntegrity(w.ctx);
  assert.equal(r.ok, false);
  assert.equal(r.problems.length, 1);
  assert.deepEqual(
    { type: r.problems[0].type, points: r.problems[0].points, ledgerSum: r.problems[0].ledgerSum, vouchers: r.problems[0].vouchers },
    { type: 'points_mismatch', points: 57, ledgerSum: 100, vouchers: 50 },
  );
  w.ctx.db.prepare('UPDATE wallets SET points = points - 7 WHERE user_id = ?').run(c.id);
  assert.equal(checkIntegrity(w.ctx).ok, true);
  w.ctx.db.prepare('UPDATE wallets SET points = points + 50 WHERE user_id = ?').run(c.id); // fraude : bon obtenu sans payer les points
  r = checkIntegrity(w.ctx);
  assert.equal(r.ok, false);
  assert.equal(r.problems[0].type, 'points_mismatch');
});

test('protection de la base : un bon ne se supprime pas, un bon utilisé ou annulé ne change plus', async () => {
  const { w, c, wash, coffee } = await setup();
  earn(w, c, 100);
  const used = redeem(w, c, wash).voucher;
  const open = redeem(w, c, coffee).voucher;
  const cancelled = redeem(w, c, coffee).voucher;
  useVoucher(w.ctx, w.cashier, used.code, '10.0.0.2');
  cancelVoucher(w.ctx, w.manager, cancelled.id, 'Erreur de commande', '10.0.0.3');
  const { db } = w.ctx;
  for (const id of [used.id, open.id, cancelled.id]) {
    assert.throws(() => db.prepare('DELETE FROM vouchers WHERE id = ?').run(id), /protégé/);
  }
  assert.throws(() => db.prepare("UPDATE vouchers SET status = 'active', used_at = NULL, used_by = NULL, used_station_id = NULL WHERE id = ?").run(used.id), /protégé/);
  assert.throws(() => db.prepare("UPDATE vouchers SET status = 'active', cancelled_at = NULL, cancelled_by = NULL WHERE id = ?").run(cancelled.id), /protégé/);
  assert.throws(() => db.prepare("UPDATE vouchers SET status = 'used', used_at = 1, used_by = 1 WHERE id = ?").run(cancelled.id), /protégé/);
  // même encore actif : nom, coût, code, échéance, propriétaire ne se changent pas
  for (const sql of [
    'UPDATE vouchers SET points_cost = 1 WHERE id = ?',
    "UPDATE vouchers SET reward_name = 'Gratuit' WHERE id = ?",
    "UPDATE vouchers SET code = 'AAAAAAAA' WHERE id = ?",
    'UPDATE vouchers SET expires_at = expires_at + 1000 WHERE id = ?',
    'UPDATE vouchers SET wallet_id = wallet_id + 1 WHERE id = ?',
  ]) {
    assert.throws(() => db.prepare(sql).run(open.id), /protégé/, sql);
  }
  // un état incohérent est refusé par la base elle-même
  assert.throws(() => db.prepare('UPDATE vouchers SET used_at = 5 WHERE id = ?').run(open.id), /CHECK/);
  assert.throws(() => db.prepare("UPDATE vouchers SET status = 'cancelled' WHERE id = ?").run(open.id), /CHECK/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM vouchers').get().n, 3);
  assert.equal(checkIntegrity(w.ctx).ok, true);
});

test('remboursement après échange : les points déjà dépensés ne sont pas repris, mais le gérant est alerté', async () => {
  const { w, c, wash } = await setup();
  const ledgerId = earn(w, c, 60); // 60 points gagnés par ce paiement
  redeem(w, c, wash); // 50 dépensés → 10 restent
  refundPayment(w.ctx, w.manager, { ledgerId, reason: 'Erreur de montant saisi' });
  assert.equal(pointsOf(w.ctx, c.id), 0); // le solde de points ne passe jamais sous zéro
  const alert = w.ctx.db.prepare("SELECT details FROM audit_log WHERE action = 'ALERTE_points_deja_utilises'").get();
  assert.match(alert.details, /"gagnes":60/);
  assert.match(alert.details, /"repris":10/);
  assert.equal(checkIntegrity(w.ctx).ok, true);
});

test('nettoyage : les bons ne sont jamais effacés par l’entretien automatique', async () => {
  const { w, c, wash } = await setup();
  earn(w, c, 100);
  const { voucher } = redeem(w, c, wash);
  w.advance(400 * DAY_MS);
  purgeOld(w.ctx);
  assert.equal(w.ctx.db.prepare('SELECT COUNT(*) AS n FROM vouchers').get().n, 1);
  assert.equal(listVouchers(w.ctx, { status: 'expired' })[0].id, voucher.id);
  assert.equal(checkIntegrity(w.ctx).ok, true);
});

test('liste du gérant : code masqué, filtres et limites contrôlés', async () => {
  const { w, c, wash, coffee } = await setup();
  earn(w, c, 200);
  const a = redeem(w, c, wash).voucher;
  const b = redeem(w, c, coffee).voucher;
  useVoucher(w.ctx, w.cashier, a.code, '10.0.0.2');
  const all = listVouchers(w.ctx, {});
  assert.deepEqual(all.map((v) => [v.reward, v.status]), [['Café offert', 'active'], ['Lavage auto', 'used']]); // du plus récent au plus ancien
  assert.equal(all[1].station, 'Station Dakar 1');
  assert.equal(all[0].station, null);
  assert.equal(all[0].customer, 'Awa Diop');
  const dump = JSON.stringify(all);
  for (const code of [a.code, b.code, rawCode(w, a.id), rawCode(w, b.id)]) assert.ok(!dump.includes(code), 'le code complet ne doit pas figurer dans la liste du gérant');
  assert.match(all[0].codeHint, /^••••-[A-Z2-9]{4}$/);
  assert.equal(listVouchers(w.ctx, { status: 'used' }).length, 1);
  assert.equal(listVouchers(w.ctx, { limit: 1 }).length, 1);
  assert.equal(listVouchers(w.ctx, { limit: -5 }).length, 1); // borné à 1 minimum
  throwsCode(() => listVouchers(w.ctx, { status: 'inconnu' }), 'bad_status');
});

// =================================================================== API : droits, clés, limites
test('API fidélité : chaque rôle ne fait que ce qui le concerne', async () => {
  const { call, w, loginAs } = await boot();
  const c = await newCustomer(w);
  const wash = createReward(w.ctx, w.admin, { name: 'Lavage auto', cost: 50 });
  earn(w, c, 100);
  const cust = await loginAs(c.phone, c.pin);
  const cashier = await loginAs(w.cashier.phone, w.passwords.cashier);
  const manager = await loginAs(w.manager.phone, w.passwords.manager);
  const admin = await loginAs(w.admin.phone, w.passwords.admin);
  const st = async (method, path, who, body, extra = {}) => (await call(method, path, { cookie: who, body, ...extra })).status;

  // client
  assert.equal(await st('GET', '/api/customer/rewards'), 401);
  for (const who of [cashier, manager, admin]) assert.equal(await st('GET', '/api/customer/rewards', who), 403);
  const view = await call('GET', '/api/customer/rewards', { cookie: cust });
  assert.equal(view.status, 200);
  assert.equal(view.json.points, 100);
  assert.deepEqual(view.json.rewards.map((r) => r.name), ['Lavage auto']);
  for (const who of [undefined, cashier, manager, admin]) assert.ok([401, 403].includes(await st('POST', `/api/customer/rewards/${wash.id}/redeem`, who, { key: key() })));
  assert.equal(await st('POST', `/api/customer/rewards/${wash.id}/redeem`, cust, { key: key() }, { csrf: false }), 403); // protection CSRF
  assert.equal((await call('POST', `/api/customer/rewards/${wash.id}/redeem`, { cookie: cust, body: {} })).json.error.code, 'key_required');
  assert.equal((await call('POST', '/api/customer/rewards/abc/redeem', { cookie: cust, body: { key: key() } })).json.error.code, 'bad_id');
  assert.equal((await call('POST', '/api/customer/rewards/99999/redeem', { cookie: cust, body: { key: key() } })).json.error.code, 'reward_unavailable');
  const k = key();
  const first = await call('POST', `/api/customer/rewards/${wash.id}/redeem`, { cookie: cust, body: { key: k } });
  assert.equal(first.status, 201);
  assert.match(first.json.voucher.code, CODE_FORMAT);
  const replay = await call('POST', `/api/customer/rewards/${wash.id}/redeem`, { cookie: cust, body: { key: k } });
  assert.equal(replay.status, 200);
  assert.equal(replay.json.replayed, true);
  assert.equal(replay.json.voucher.code, first.json.voucher.code);
  assert.equal(pointsOf(w.ctx, c.id), 50);
  const code = first.json.voucher.code;

  // caisse : caissier et gérant (affectés à une station) ; ni le client ni l'administrateur
  const q = `/api/cashier/vouchers/lookup?code=${encodeURIComponent(code)}`;
  assert.equal(await st('GET', q), 401);
  for (const who of [cust, admin]) assert.equal(await st('GET', q, who), 403);
  for (const who of [cashier, manager]) assert.equal(await st('GET', q, who), 200);
  for (const who of [undefined, cust, admin]) assert.ok([401, 403].includes(await st('POST', '/api/cashier/vouchers/use', who, { code })));
  // l'administrateur est refusé à cause de son RÔLE (pas seulement parce qu'aucune station ne lui est affectée)
  assert.equal((await call('GET', q, { cookie: admin })).json.error.code, 'forbidden');
  assert.equal((await call('POST', '/api/cashier/vouchers/use', { cookie: admin, body: { code } })).json.error.code, 'forbidden');
  assert.equal((await call('GET', q, { cookie: cust })).json.error.code, 'forbidden');
  assert.equal(await st('POST', '/api/cashier/vouchers/use', cashier, { code }, { csrf: false }), 403);
  assert.equal(await st('GET', '/api/customer/rewards', cust), 200);
  assert.equal((await call('GET', '/api/customer/rewards', { cookie: cust })).json.vouchers[0].status, 'active'); // vérifier ne consomme pas
  const use = await call('POST', '/api/cashier/vouchers/use', { cookie: cashier, body: { code } });
  assert.deepEqual([use.status, use.json.ok, use.json.reward, use.json.customer], [200, true, 'Lavage auto', 'Awa D.']);
  assert.equal((await call('POST', '/api/cashier/vouchers/use', { cookie: manager, body: { code } })).json.error.code, 'voucher_used');
  assert.equal((await call('GET', '/api/customer/rewards', { cookie: cust })).json.vouchers[0].code, null);

  // gestion : lecture pour gérant et administrateur ; catalogue = administrateur ; annulation = gérant
  for (const p of ['/api/manager/rewards', '/api/manager/vouchers']) {
    assert.equal(await st('GET', p), 401);
    for (const who of [cust, cashier]) assert.equal(await st('GET', p, who), 403);
    for (const who of [manager, admin]) assert.equal(await st('GET', p, who), 200);
  }
  const body = { name: 'Café offert', description: 'Un café', cost: 20 };
  for (const who of [undefined, cust, cashier, manager]) assert.ok([401, 403].includes(await st('POST', '/api/manager/rewards', who, body)));
  const created = await call('POST', '/api/manager/rewards', { cookie: admin, body });
  assert.equal(created.status, 201);
  assert.equal(created.json.name, 'Café offert');
  assert.equal((await call('POST', '/api/manager/rewards', { cookie: admin, body: { ...body, cost: 0 } })).json.error.code, 'bad_cost');
  assert.equal((await call('POST', '/api/manager/rewards', { cookie: admin, body: { ...body, cost: 'beaucoup' } })).json.error.code, 'bad_cost');
  assert.equal(await st('POST', '/api/manager/rewards', admin, body, { csrf: false }), 403);
  const upd = `/api/manager/rewards/${created.json.id}`;
  for (const who of [undefined, cust, cashier, manager]) assert.ok([401, 403].includes(await st('POST', upd, who, { ...body, active: false })));
  assert.equal(await st('POST', upd, admin, { ...body, cost: 25, active: false }), 200);
  assert.equal(await st('POST', '/api/manager/rewards/99999', admin, { ...body, active: true }), 404);
  assert.equal((await call('GET', '/api/customer/rewards', { cookie: cust })).json.rewards.some((r) => r.name === 'Café offert'), false); // retiré

  const again = (await call('POST', `/api/customer/rewards/${wash.id}/redeem`, { cookie: cust, body: { key: key() } })).json.voucher;
  const cancel = `/api/manager/vouchers/${again.id}/cancel`;
  for (const who of [undefined, cust, cashier, admin]) assert.ok([401, 403].includes(await st('POST', cancel, who, { reason: 'Erreur de commande' })));
  assert.equal((await call('POST', cancel, { cookie: manager, body: { reason: '' } })).json.error.code, 'bad_reason');
  assert.equal(await st('POST', cancel, manager, { reason: 'Erreur de commande' }, { csrf: false }), 403);
  const done = await call('POST', cancel, { cookie: manager, body: { reason: 'Erreur de commande' } });
  assert.deepEqual([done.status, done.json.status, done.json.pointsReturned], [200, 'cancelled', 50]);
  assert.equal((await call('POST', cancel, { cookie: manager, body: { reason: 'Erreur de commande' } })).json.error.code, 'voucher_not_active');
  assert.equal(await st('POST', '/api/manager/vouchers/99999/cancel', manager, { reason: 'Erreur de commande' }), 404);
  assert.equal(await st('GET', '/api/manager/vouchers?status=nimporte', manager), 400);
  assert.equal(checkIntegrity(w.ctx).ok, true);
});

test('API fidélité : le gérant voit les bons sans pouvoir s’en servir (code masqué)', async () => {
  const { call, w, loginAs } = await boot();
  const c = await newCustomer(w);
  const wash = createReward(w.ctx, w.admin, { name: 'Lavage auto', cost: 50 });
  earn(w, c, 100);
  const cust = await loginAs(c.phone, c.pin);
  const manager = await loginAs(w.manager.phone, w.passwords.manager);
  const v = (await call('POST', `/api/customer/rewards/${wash.id}/redeem`, { cookie: cust, body: { key: key() } })).json.voucher;
  const res = await call('GET', '/api/manager/vouchers', { cookie: manager });
  assert.equal(res.status, 200);
  assert.equal(res.json.items.length, 1);
  assert.ok(!res.text.includes(v.code));
  assert.ok(!res.text.includes(v.code.replace('-', '')));
  assert.match(res.json.items[0].codeHint, /^••••-/);
  assert.equal(res.json.items[0].customer, 'Awa Diop');
});

test('API fidélité : deux demandes en même temps — les points ne passent jamais sous zéro', async () => {
  const { call, w, loginAs } = await boot();
  const c = await newCustomer(w);
  const wash = createReward(w.ctx, w.admin, { name: 'Lavage auto', cost: 50 });
  earn(w, c, 120); // de quoi payer 2 bons (100), pas 3
  const cust = await loginAs(c.phone, c.pin);
  const rs = await Promise.all(Array.from({ length: 5 }, () => call('POST', `/api/customer/rewards/${wash.id}/redeem`, { cookie: cust, body: { key: key() } })));
  const codes = rs.map((r) => r.status).sort();
  assert.deepEqual(codes, [201, 201, 409, 409, 409]);
  assert.equal(pointsOf(w.ctx, c.id), 20);
  assert.equal(w.ctx.db.prepare('SELECT COUNT(*) AS n FROM vouchers').get().n, 2);
  // même clé envoyée deux fois en même temps (double clic) : un seul bon
  const d = await newCustomer(w);
  earn(w, d, 100);
  const dc = await loginAs(d.phone, d.pin);
  const k = key();
  const two = await Promise.all([1, 2].map(() => call('POST', `/api/customer/rewards/${wash.id}/redeem`, { cookie: dc, body: { key: k } })));
  assert.deepEqual(two.map((r) => r.status).sort(), [200, 201]);
  assert.equal(pointsOf(w.ctx, d.id), 50);
  assert.equal(two[0].json.voucher.code, two[1].json.voucher.code);
  assert.equal(checkIntegrity(w.ctx).ok, true);
});

test('API fidélité : deux caissiers valident le même bon en même temps — un seul réussit', async () => {
  const { call, w, loginAs } = await boot();
  const c = await newCustomer(w);
  const wash = createReward(w.ctx, w.admin, { name: 'Lavage auto', cost: 50 });
  earn(w, c, 100);
  const code = redeemReward(w.ctx, c, wash.id, { key: key() }).voucher.code;
  const c1 = await loginAs(w.cashier.phone, w.passwords.cashier);
  const c2 = await loginAs(w.manager.phone, w.passwords.manager);
  const rs = await Promise.all([c1, c2, c1, c2].map((cookie) => call('POST', '/api/cashier/vouchers/use', { cookie, body: { code } })));
  assert.deepEqual(rs.map((r) => r.status).sort(), [200, 409, 409, 409]);
  assert.equal(auditCount(w.ctx, 'voucher_used'), 1);
});

test('API fidélité : trop de mauvais codes de bon bloquent le caissier un moment ; trop d’échanges bloquent le client', async () => {
  const { call, w, loginAs } = await boot();
  const c = await newCustomer(w);
  const wash = createReward(w.ctx, w.admin, { name: 'Lavage auto', cost: 50 });
  earn(w, c, 100);
  const valid = redeemReward(w.ctx, c, wash.id, { key: key() }).voucher.code;
  const cashier = await loginAs(w.cashier.phone, w.passwords.cashier);
  const other = await loginAs(w.cashier2.phone, 'Cashier2-pass-2026!');
  const seen = [];
  for (let i = 0; i < 8; i++) seen.push((await call('GET', '/api/cashier/vouchers/lookup?code=ABCDEFGH', { cookie: cashier })).status);
  assert.deepEqual(seen, [404, 404, 404, 404, 404, 404, 429, 429]);
  // même le bon code est refusé pendant le blocage du compte qui a deviné
  assert.equal((await call('GET', `/api/cashier/vouchers/lookup?code=${valid}`, { cookie: cashier })).status, 429);
  assert.equal((await call('POST', '/api/cashier/vouchers/use', { cookie: cashier, body: { code: valid } })).status, 429);
  // un autre caissier n'est pas touché
  assert.equal((await call('GET', `/api/cashier/vouchers/lookup?code=${valid}`, { cookie: other })).status, 200);

  const d = await newCustomer(w);
  const dc = await loginAs(d.phone, d.pin);
  const tries = [];
  for (let i = 0; i < 12; i++) tries.push((await call('POST', `/api/customer/rewards/${wash.id}/redeem`, { cookie: dc, body: { key: key() } })).status);
  assert.deepEqual(tries, [...Array(10).fill(409), 429, 429]);
});
