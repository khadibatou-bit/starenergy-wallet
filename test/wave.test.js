import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { verifyWaveSignature } from '../src/providers/wave.js';
import { cashTopup, checkIntegrity } from '../src/ledger.js';
import { handleWaveWebhook, reconcileWave, refreshWaveTopup, startWaveTopup } from '../src/topups.js';
import { ALL_CFG, balanceOf, completedEvent, deepMerge, fakeWave, fund, key, ledgerCount, newCustomer, signWebhook, world } from './helpers.js';

const SECRET = ALL_CFG.wave.webhookSecret;
const throwsCode = async (p, code) =>
  assert.rejects(p, (e) => {
    assert.equal(e.code, code, `code attendu ${code}, reçu ${e.code} (${e.message})`);
    return true;
  });

async function setup(overrides = {}) {
  const w = await world(deepMerge(ALL_CFG, overrides));
  const wave = fakeWave();
  w.ctx.fetch = wave.fetch;
  const c = await newCustomer(w);
  return { w, wave, c };
}

async function startTopup(w, c, amount = 5000) {
  const t = await startWaveTopup(w.ctx, c, { amount, key: key() });
  const sessionId = w.ctx.db.prepare('SELECT provider_ref FROM topups WHERE id = ?').get(t.id).provider_ref;
  return { t, sessionId };
}

const deliver = (w, event, opts = {}) => {
  const signed = signWebhook(event, SECRET, w.clock.t, opts);
  return handleWaveWebhook(w.ctx, signed);
};

// ------------------------------------------------------------------ signature
test('signature Wave : valide, falsifiée, ancienne, plusieurs v1, horodatage en ms', () => {
  const now = Date.UTC(2026, 11, 8, 12, 0, 0);
  const body = Buffer.from('{"a":1}');
  const t = String(Math.floor(now / 1000));
  const good = createHmac('sha256', 'sec').update(t).update(body).digest('hex');
  const v = (header, rawBody = body, secret = 'sec', at = now) => verifyWaveSignature({ header, rawBody, secret, now: at });
  assert.equal(v(`t=${t},v1=${good}`), true);
  assert.equal(v(`t=${t},v1=${'0'.repeat(64)},v1=${good}`), true); // plusieurs signatures
  assert.equal(v(`t=${t},v1=${good}`, Buffer.from('{"a":2}')), false); // corps modifié
  assert.equal(v(`t=${t},v1=${good}`, body, 'autre'), false);
  assert.equal(v(`t=${t},v1=${good}`, body, 'sec', now + 6 * 60 * 1000), false); // trop ancien
  assert.equal(v(`t=${t},v1=${good}`, body, 'sec', now - 6 * 60 * 1000), false); // dans le futur
  assert.equal(v(`t=${t}`), false);
  assert.equal(v(`v1=${good}`), false);
  assert.equal(v(undefined), false);
  assert.equal(v(''), false);
  assert.equal(v(`t=${t},v1=${good}`, body, ''), false);
  const tms = String(now);
  const goodMs = createHmac('sha256', 'sec').update(tms).update(body).digest('hex');
  assert.equal(v(`t=${tms},v1=${goodMs}`), true);
});

// ------------------------------------------------------------------ démarrer une recharge
test('Wave : la session est créée avec les bons paramètres et la clé reste côté serveur', async () => {
  const { w, wave, c } = await setup();
  const { t, sessionId } = await startTopup(w, c, 5000);
  assert.equal(t.status, 'pending');
  assert.match(t.launchUrl, /^https:\/\/pay\.wave\.com\/c\/cos-/);
  const call = wave.calls[0];
  assert.equal(call.url, 'https://api.wave.com/v1/checkout/sessions');
  assert.equal(call.method, 'POST');
  assert.equal(call.headers.Authorization, 'Bearer wave_sn_prod_TESTKEY');
  assert.deepEqual(
    { amount: call.body.amount, currency: call.body.currency, ref: call.body.client_reference },
    { amount: '5000', currency: 'XOF', ref: t.id },
  );
  assert.match(call.body.success_url, /^https:\/\/wallet\.example\.sn\//);
  assert.match(call.body.error_url, /^https:\/\/wallet\.example\.sn\//);
  assert.equal('restrict_payer_mobile' in call.body, false);
  assert.ok(sessionId.startsWith('cos-'));
  assert.equal(balanceOf(w.ctx, c.id), 0); // rien n'est crédité avant le paiement
  assert.ok(!JSON.stringify(t).includes('TESTKEY'));
});

test('Wave : restriction au numéro du client si activée', async () => {
  const { w, wave, c } = await setup({ wave: { restrictPayer: true } });
  await startTopup(w, c);
  assert.equal(wave.calls[0].body.restrict_payer_mobile, c.phone);
});

test('Wave : même clé = même recharge (un seul appel à Wave)', async () => {
  const { w, wave, c } = await setup();
  const k = key();
  const a = await startWaveTopup(w.ctx, c, { amount: 5000, key: k });
  const b = await startWaveTopup(w.ctx, c, { amount: 5000, key: k });
  assert.equal(a.id, b.id);
  assert.equal(wave.calls.filter((x) => x.method === 'POST').length, 1);
  await throwsCode(startWaveTopup(w.ctx, c, { amount: 6000, key: k }), 'key_reuse');
});

test('Wave : plafonds respectés dès la création, et pas plus de 3 recharges en attente', async () => {
  const { w, c } = await setup();
  await throwsCode(startWaveTopup(w.ctx, c, { amount: 50001, key: key() }), 'amount_cap');
  await throwsCode(startWaveTopup(w.ctx, c, { amount: 'abc', key: key() }), 'bad_amount');
  await throwsCode(startWaveTopup(w.ctx, c, { amount: 5000, key: 'court' }), 'key_required');
  await startTopup(w, c, 30000);
  await startTopup(w, c, 30000);
  await startTopup(w, c, 30000);
  await throwsCode(startWaveTopup(w.ctx, c, { amount: 5000, key: key() }), 'too_many_pending');
});

test('Wave : refus ou panne de Wave → recharge marquée en échec, rien de crédité', async () => {
  const { w, wave, c } = await setup();
  wave.state.failCreate = true;
  await throwsCode(startWaveTopup(w.ctx, c, { amount: 5000, key: key() }), 'wave_error');
  assert.equal(w.ctx.db.prepare("SELECT status FROM topups").get().status, 'failed');
  assert.equal(ledgerCount(w.ctx), 0);
  assert.ok(w.ctx.db.prepare("SELECT 1 FROM audit_log WHERE action = 'wave_session_failed'").get());
});

test('Wave : une URL de paiement hors wave.com est refusée', async () => {
  const { w, wave, c } = await setup();
  wave.state.badLaunchUrl = true;
  await throwsCode(startWaveTopup(w.ctx, c, { amount: 5000, key: key() }), 'wave_error');
});

test('Wave : sans clé d’API, la recharge automatique est indisponible', async () => {
  const { w, c } = await setup({ wave: { apiKey: '' } });
  await throwsCode(startWaveTopup(w.ctx, c, { amount: 5000, key: key() }), 'wave_unavailable');
});

// ------------------------------------------------------------------ webhook
test('webhook : crédit unique, doublons et rejeux ignorés', async () => {
  const { w, wave, c } = await setup();
  const { t, sessionId } = await startTopup(w, c, 5000);
  wave.pay(sessionId);
  const ev = completedEvent('AE_001', wave.sessions.get(sessionId));
  const r1 = await deliver(w, ev);
  assert.equal(r1.outcome, 'credited');
  assert.equal(balanceOf(w.ctx, c.id), 5000);
  const r2 = await deliver(w, ev); // même événement renvoyé par Wave
  assert.equal(r2.duplicate, true);
  const r3 = await deliver(w, completedEvent('AE_002', wave.sessions.get(sessionId))); // autre événement, même session
  assert.equal(r3.outcome, 'already');
  assert.equal(balanceOf(w.ctx, c.id), 5000);
  assert.equal(ledgerCount(w.ctx, 'topup_wave'), 1);
  const row = w.ctx.db.prepare('SELECT kind, provider, ref FROM ledger WHERE kind = ?').get('topup_wave');
  assert.deepEqual({ ...row }, { kind: 'topup_wave', provider: 'wave', ref: sessionId });
  assert.equal(w.ctx.db.prepare('SELECT status FROM topups WHERE id = ?').get(t.id).status, 'completed');
  assert.equal(checkIntegrity(w.ctx).ok, true);
});

test('webhook : le même événement reçu deux fois en même temps → un seul crédit', async () => {
  const { w, wave, c } = await setup();
  const { sessionId } = await startTopup(w, c, 5000);
  wave.pay(sessionId);
  const ev = completedEvent('AE_PAR', wave.sessions.get(sessionId));
  const [a, b] = await Promise.all([deliver(w, ev), deliver(w, ev)]);
  const outcomes = [a, b].map((r) => r.outcome ?? (r.duplicate ? 'duplicate' : '?')).sort();
  assert.deepEqual(outcomes, ['credited', 'duplicate']);
  assert.equal(balanceOf(w.ctx, c.id), 5000);
  assert.equal(ledgerCount(w.ctx, 'topup_wave'), 1);
});

test('webhook : on relit la session chez Wave (un faux « succès » ne crédite rien)', async () => {
  const { w, wave, c } = await setup();
  const { sessionId } = await startTopup(w, c, 5000);
  // le webhook (signé) prétend « payé », mais Wave dit « en cours »
  const forged = completedEvent('AE_X', { ...wave.sessions.get(sessionId) });
  const r = await deliver(w, forged);
  assert.equal(r.outcome, 'pending');
  assert.equal(balanceOf(w.ctx, c.id), 0);
});

test('webhook : montant différent → rien de crédité, alerte', async () => {
  const { w, wave, c } = await setup();
  const { t, sessionId } = await startTopup(w, c, 5000);
  wave.pay(sessionId, { amount: '4999' });
  const r = await deliver(w, completedEvent('AE_M', wave.sessions.get(sessionId)));
  assert.equal(r.outcome, 'amount_mismatch');
  assert.equal(balanceOf(w.ctx, c.id), 0);
  assert.equal(w.ctx.db.prepare('SELECT status FROM topups WHERE id = ?').get(t.id).status, 'failed');
  assert.ok(w.ctx.db.prepare("SELECT 1 FROM audit_log WHERE action LIKE 'ALERTE_wave_montant%'").get());
});

test('webhook : devise différente → rien de crédité', async () => {
  const { w, wave, c } = await setup();
  const { sessionId } = await startTopup(w, c, 5000);
  wave.pay(sessionId, { currency: 'USD' });
  const r = await deliver(w, completedEvent('AE_C', wave.sessions.get(sessionId)));
  assert.equal(r.outcome, 'amount_mismatch');
  assert.equal(balanceOf(w.ctx, c.id), 0);
});

test('webhook : référence inconnue (autre système sur le même compte Wave) → ignorée', async () => {
  const { w, wave, c } = await setup();
  await startTopup(w, c, 5000);
  wave.sessions.set('cos-etranger', { id: 'cos-etranger', amount: '5000', currency: 'XOF', client_reference: 'cynod-12345', checkout_status: 'complete', payment_status: 'succeeded' });
  const r = await deliver(w, completedEvent('AE_U', wave.sessions.get('cos-etranger')));
  assert.equal(r.outcome, 'unknown');
  assert.equal(ledgerCount(w.ctx), 0);
});

test('webhook : une session qui n’est pas celle de la recharge est refusée', async () => {
  const { w, wave, c } = await setup();
  const { t } = await startTopup(w, c, 5000);
  wave.sessions.set('cos-autre', { id: 'cos-autre', amount: '5000', currency: 'XOF', client_reference: t.id, checkout_status: 'complete', payment_status: 'succeeded' });
  const r = await deliver(w, completedEvent('AE_S', wave.sessions.get('cos-autre')));
  assert.equal(r.outcome, 'session_mismatch');
  assert.equal(balanceOf(w.ctx, c.id), 0);
});

test('webhook : signature absente, fausse ou périmée → refusé, rien de crédité', async () => {
  const { w, wave, c } = await setup();
  const { sessionId } = await startTopup(w, c, 5000);
  wave.pay(sessionId);
  const ev = completedEvent('AE_B', wave.sessions.get(sessionId));
  const raw = Buffer.from(JSON.stringify(ev));
  await throwsCode(handleWaveWebhook(w.ctx, { rawBody: raw, headers: {} }), 'bad_signature');
  await throwsCode(handleWaveWebhook(w.ctx, { rawBody: raw, headers: { 'wave-signature': 't=1,v1=abc' } }), 'bad_signature');
  const wrong = signWebhook(ev, 'mauvais-secret', w.clock.t);
  await throwsCode(handleWaveWebhook(w.ctx, wrong), 'bad_signature');
  const stale = signWebhook(ev, SECRET, w.clock.t, { t: Math.floor(w.clock.t / 1000) - 3600 });
  await throwsCode(handleWaveWebhook(w.ctx, stale), 'bad_signature');
  const tampered = signWebhook(ev, SECRET, w.clock.t);
  tampered.rawBody = Buffer.from(JSON.stringify({ ...ev, id: 'AE_B2' }));
  await throwsCode(handleWaveWebhook(w.ctx, tampered), 'bad_signature');
  assert.equal(balanceOf(w.ctx, c.id), 0);
});

test('webhook : sans secret configuré, tout est refusé (échec fermé)', async () => {
  const { w, wave, c } = await setup({ wave: { webhookSecret: '', webhookBearer: '' } });
  const { sessionId } = await startTopup(w, c, 5000);
  wave.pay(sessionId);
  const raw = Buffer.from(JSON.stringify(completedEvent('AE_N', wave.sessions.get(sessionId))));
  await throwsCode(handleWaveWebhook(w.ctx, { rawBody: raw, headers: {} }), 'webhook_not_configured');
});

test('webhook : mode « secret partagé » (Bearer) si pas de secret de signature', async () => {
  const { w, wave, c } = await setup({ wave: { webhookSecret: '', webhookBearer: 'partage-123' } });
  const { sessionId } = await startTopup(w, c, 5000);
  wave.pay(sessionId);
  const raw = Buffer.from(JSON.stringify(completedEvent('AE_P', wave.sessions.get(sessionId))));
  await throwsCode(handleWaveWebhook(w.ctx, { rawBody: raw, headers: { authorization: 'Bearer faux' } }), 'bad_signature');
  const r = await handleWaveWebhook(w.ctx, { rawBody: raw, headers: { authorization: 'Bearer partage-123' } });
  assert.equal(r.outcome, 'credited');
});

test('webhook : événements non gérés et corps invalides', async () => {
  const { w } = await setup();
  const other = await deliver(w, { id: 'AE_O', type: 'merchant.payment_received', data: {} });
  assert.equal(other.ignored, true);
  await throwsCode(deliver(w, { id: 'bad id!', type: 'checkout.session.completed', data: { id: 'x' } }), 'bad_event');
  await throwsCode(deliver(w, { id: 'AE_Q', type: 'checkout.session.completed', data: null }), 'bad_event');
  await throwsCode(handleWaveWebhook(w.ctx, signWebhook('[1,2]', SECRET, w.clock.t)), 'bad_json');
  await throwsCode(handleWaveWebhook(w.ctx, signWebhook('pas du json', SECRET, w.clock.t)), 'bad_json');
});

test('webhook : si Wave est injoignable on répond en erreur (Wave réessaiera) et rien n’est enregistré', async () => {
  const { w, wave, c } = await setup();
  const { sessionId } = await startTopup(w, c, 5000);
  wave.pay(sessionId);
  wave.state.failGet = true;
  const ev = completedEvent('AE_R', wave.sessions.get(sessionId));
  await throwsCode(deliver(w, ev), 'wave_unreachable');
  assert.equal(balanceOf(w.ctx, c.id), 0);
  wave.state.failGet = false;
  const r = await deliver(w, ev); // la 2e tentative de Wave aboutit
  assert.equal(r.outcome, 'credited');
});

test('webhook sans vérification par l’API : on se fie à la signature (option désactivable)', async () => {
  const { w, wave, c } = await setup({ wave: { verifyWithApi: false } });
  const { sessionId } = await startTopup(w, c, 5000);
  wave.pay(sessionId);
  const r = await deliver(w, completedEvent('AE_V', wave.sessions.get(sessionId)));
  assert.equal(r.outcome, 'credited');
  assert.equal(wave.calls.filter((x) => x.method === 'GET').length, 0);
});

test('paiement Wave confirmé au-dessus du plafond : crédité (argent déjà encaissé) + alerte', async () => {
  const { w, wave, c } = await setup({ caps: { maxBalance: 60000, maxTopupDaily: 200000 } });
  const { sessionId } = await startTopup(w, c, 50000); // le solde est à 0 : autorisé
  fund(w, c, 50000); // entre-temps, le client recharge aussi au comptoir (solde 50 000)
  wave.pay(sessionId);
  const r = await deliver(w, completedEvent('AE_T', wave.sessions.get(sessionId)));
  assert.equal(r.outcome, 'credited'); // l'argent est déjà chez nous : on crédite, même au-dessus du plafond de 60 000
  assert.equal(balanceOf(w.ctx, c.id), 100000);
  assert.ok(w.ctx.db.prepare("SELECT 1 FROM audit_log WHERE action LIKE 'ALERTE_solde%'").get());
  assert.equal(checkIntegrity(w.ctx).ok, true);
});

// ------------------------------------------------------------------ rattrapage et actualisation
test('rattrapage : un paiement dont le webhook n’est jamais arrivé est crédité', async () => {
  const { w, wave, c } = await setup();
  const { sessionId } = await startTopup(w, c, 5000);
  wave.pay(sessionId);
  await reconcileWave(w.ctx);
  assert.equal(balanceOf(w.ctx, c.id), 0); // trop tôt (moins d'une minute)
  w.advance(2 * 60 * 1000);
  const r = await reconcileWave(w.ctx);
  assert.equal(r.checked, 1);
  assert.equal(balanceOf(w.ctx, c.id), 5000);
  await reconcileWave(w.ctx);
  assert.equal(balanceOf(w.ctx, c.id), 5000);
});

test('rattrapage : session expirée → recharge expirée, rien de crédité', async () => {
  const { w, wave, c } = await setup();
  const { t, sessionId } = await startTopup(w, c, 5000);
  wave.expire(sessionId);
  w.advance(2 * 60 * 1000);
  await reconcileWave(w.ctx);
  assert.equal(w.ctx.db.prepare('SELECT status FROM topups WHERE id = ?').get(t.id).status, 'expired');
  assert.equal(balanceOf(w.ctx, c.id), 0);
});

test('rattrapage : Wave injoignable → on réessaiera, aucune erreur', async () => {
  const { w, wave, c } = await setup();
  await startTopup(w, c, 5000);
  wave.state.failGet = true;
  w.advance(2 * 60 * 1000);
  const r = await reconcileWave(w.ctx);
  assert.equal(r.checked, 0);
});

test('actualisation par le client : retour de Wave', async () => {
  const { w, wave, c } = await setup();
  const { t, sessionId } = await startTopup(w, c, 5000);
  let v = await refreshWaveTopup(w.ctx, c, t.id);
  assert.equal(v.status, 'pending');
  wave.pay(sessionId);
  v = await refreshWaveTopup(w.ctx, c, t.id);
  assert.equal(v.status, 'completed');
  assert.equal(balanceOf(w.ctx, c.id), 5000);
  const other = await newCustomer(w);
  await throwsCode(refreshWaveTopup(w.ctx, other, t.id), 'not_found'); // pas la recharge d'un autre
});

test('une recharge « en attente » sans session créée est abandonnée après 10 minutes', async () => {
  const { w, c } = await setup();
  const walletId = w.ctx.db.prepare('SELECT id FROM wallets WHERE user_id = ?').get(c.id).id;
  w.ctx.db.prepare("INSERT INTO topups (id, wallet_id, provider, mode, amount, status, created_at) VALUES ('tp_x', ?, 'wave', 'api', 1000, 'pending', ?)").run(walletId, w.clock.t);
  w.advance(11 * 60 * 1000);
  await reconcileWave(w.ctx);
  assert.equal(w.ctx.db.prepare("SELECT status FROM topups WHERE id = 'tp_x'").get().status, 'failed');
});
