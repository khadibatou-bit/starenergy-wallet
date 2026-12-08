// Recharges en ligne : Wave (automatique, par webhook + vérification + rattrapage) et recharges « assistées »
// (Wave ou Orange Money payés au code marchand, confirmés par le personnel).
import { tx } from './db.js';
import { audit } from './audit.js';
import { checkTopupLimits, findByKey, postEntry } from './ledger.js';
import { createCheckoutSession, getCheckoutSession, verifyWaveSignature } from './providers/wave.js';
import { assistedInfo } from './providers/orange.js';
import { HttpError, cleanKey, dayStart, fcfa, maskPhone, parseAmount, parseJson, safeEqual, sha256, shortName } from './util.js';

// Référence de transaction : majuscules, sans espaces ; null si elle n'a pas la forme d'un identifiant.
export function normRef(v) {
  const r = String(v ?? '').trim().toUpperCase().replace(/\s+/g, '');
  return /^[A-Z0-9._-]{4,60}$/.test(r) ? r : null;
}

const PENDING_API_MAX = 3;
const PENDING_ASSISTED_MAX = 3;
const ASSISTED_EXPIRY_MS = 7 * 86_400_000;

export function topupView(t) {
  return {
    id: t.id,
    provider: t.provider,
    mode: t.mode,
    amount: t.amount,
    status: t.status,
    reference: t.mode === 'assisted' ? t.provider_ref : null,
    launchUrl: t.status === 'pending' && t.mode === 'api' ? t.launch_url : null,
    note: t.note ?? null,
    createdAt: t.created_at,
  };
}

export function topupOptions(ctx) {
  const { wave } = ctx.cfg;
  return {
    wave: { api: !!wave.apiKey, assisted: !!wave.merchantCode, merchantCode: wave.merchantCode || null },
    orange: { api: false, ...assistedInfo(ctx.cfg), assisted: assistedInfo(ctx.cfg).enabled },
    limits: ctx.cfg.caps,
  };
}

export function listCustomerTopups(ctx, userId) {
  return ctx.db
    .prepare(
      `SELECT t.* FROM topups t JOIN wallets w ON w.id = t.wallet_id WHERE w.user_id = ?
        ORDER BY t.created_at DESC LIMIT 15`,
    )
    .all(userId)
    .map(topupView);
}

// ------------------------------------------------------------------ Wave : démarrer une recharge
export async function startWaveTopup(ctx, user, { amount, key, ip }) {
  const { db, cfg } = ctx;
  if (!cfg.wave.apiKey) throw new HttpError(503, 'wave_unavailable', 'La recharge Wave automatique n’est pas disponible');
  const amt = parseAmount(amount, { max: cfg.caps.maxTopupSingle });
  const idem = cleanKey(key, user.id);
  const id = `tp_${sha256(idem).slice(0, 24)}`; // même clé → même recharge (pas de doublon si on renvoie la requête)

  const first = tx(db, () => {
    const existing = db.prepare('SELECT * FROM topups WHERE id = ?').get(id);
    if (existing) return { existing };
    const w = db.prepare('SELECT id, status FROM wallets WHERE user_id = ?').get(user.id);
    if (!w) throw new HttpError(404, 'no_wallet', 'Portefeuille introuvable');
    if (w.status !== 'active') throw new HttpError(409, 'wallet_blocked', 'Portefeuille bloqué : adressez-vous à la station');
    checkTopupLimits(ctx, w.id, amt);
    const pending = db.prepare("SELECT COUNT(*) AS n FROM topups WHERE wallet_id = ? AND mode = 'api' AND status = 'pending'").get(w.id).n;
    if (pending >= PENDING_API_MAX) throw new HttpError(409, 'too_many_pending', 'Vous avez déjà plusieurs recharges en attente. Terminez-les ou patientez.');
    db.prepare(
      `INSERT INTO topups (id, wallet_id, provider, mode, amount, status, created_at) VALUES (?,?,'wave','api',?,'pending',?)`,
    ).run(id, w.id, amt, ctx.now());
    return { walletId: w.id };
  });

  if (first.existing) {
    const e = first.existing;
    const mine = db.prepare('SELECT 1 FROM wallets WHERE id = ? AND user_id = ?').get(e.wallet_id, user.id);
    if (!mine || e.amount !== amt || e.mode !== 'api' || e.provider !== 'wave') {
      throw new HttpError(409, 'key_reuse', 'Clé déjà utilisée pour une autre opération');
    }
    return topupView(e);
  }

  let session;
  try {
    session = await createCheckoutSession(ctx, {
      amount: amt,
      clientReference: id,
      successUrl: `${cfg.publicUrl}/?topup=${id}&r=ok`,
      errorUrl: `${cfg.publicUrl}/?topup=${id}&r=err`,
      payerMobile: cfg.wave.restrictPayer ? user.phone : undefined,
    });
  } catch (e) {
    db.prepare("UPDATE topups SET status = 'failed', note = ?, decided_at = ? WHERE id = ? AND status = 'pending'")
      .run('Session Wave non créée', ctx.now(), id);
    audit(ctx, { actorId: user.id, action: 'wave_session_failed', target: id, ip, details: { code: e.code, status: e.extra?.status, wave: e.extra?.waveCode } });
    throw e;
  }
  db.prepare('UPDATE topups SET provider_ref = ?, launch_url = ? WHERE id = ?').run(session.id, session.launchUrl, id);
  audit(ctx, { actorId: user.id, action: 'wave_session_created', target: id, ip, details: { amount: amt } });
  return topupView(db.prepare('SELECT * FROM topups WHERE id = ?').get(id));
}

// ------------------------------------------------------------------ Wave : créditer (idempotent)
// À appeler DANS une transaction. `session` = objet « checkout session » renvoyé par Wave (API ou webhook).
// Un paiement Wave crédité automatiquement ne doit pas pouvoir être crédité une 2e fois « à la main » :
// on retient son identifiant de transaction et on refuse/écarte toute déclaration portant la même référence.
function rememberTransaction(ctx, topupId, transactionId) {
  const txn = normRef(transactionId);
  if (!txn) return;
  const { db } = ctx;
  try {
    db.prepare('UPDATE topups SET txn_ref = ? WHERE id = ? AND txn_ref IS NULL').run(txn, topupId);
  } catch (e) {
    if (!/UNIQUE/i.test(String(e.message))) throw e;
    audit(ctx, { action: 'ALERTE_wave_transaction_en_double', target: topupId, details: { ref: txn } });
    return;
  }
  db.prepare("UPDATE topups SET status = 'rejected', note = 'Déjà créditée automatiquement par Wave', decided_at = ? WHERE mode = 'assisted' AND status = 'pending' AND provider_ref = ?")
    .run(ctx.now(), txn);
}

function settleInTx(ctx, session) {
  const { db } = ctx;
  const t = db.prepare("SELECT * FROM topups WHERE id = ? AND provider = 'wave' AND mode = 'api'").get(String(session.client_reference ?? ''));
  if (!t) {
    audit(ctx, { action: 'wave_unknown_reference', target: String(session.id ?? '').slice(0, 100) });
    return { outcome: 'unknown' };
  }
  if (t.provider_ref && t.provider_ref !== session.id) {
    audit(ctx, { action: 'wave_session_mismatch', target: t.id, details: { expected: t.provider_ref, got: String(session.id).slice(0, 100) } });
    return { outcome: 'session_mismatch' };
  }
  const paid = session.payment_status === 'succeeded';
  if (paid) {
    const key = `wave:${session.id}`;
    if (findByKey(db, key) || t.status === 'completed') {
      if (t.status !== 'completed') db.prepare("UPDATE topups SET status = 'completed', decided_at = ? WHERE id = ?").run(ctx.now(), t.id);
      return { outcome: 'already', topup: t };
    }
    const amountOk = String(session.currency) === 'XOF' && Number(session.amount) === t.amount;
    if (!amountOk) {
      db.prepare("UPDATE topups SET status = 'failed', note = ?, provider_ref = COALESCE(provider_ref, ?), decided_at = ? WHERE id = ?")
        .run('Montant ou devise différent : traitement manuel', session.id, ctx.now(), t.id);
      audit(ctx, { action: 'ALERTE_wave_montant_different', target: t.id, details: { attendu: t.amount, recu: String(session.amount), devise: String(session.currency) } });
      return { outcome: 'amount_mismatch' };
    }
    const before = db.prepare('SELECT balance FROM wallets WHERE id = ?').get(t.wallet_id).balance;
    const e = postEntry(ctx, {
      walletId: t.wallet_id, kind: 'topup_wave', amount: t.amount, provider: 'wave', ref: session.id,
      idempotencyKey: key, actorId: null, meta: { topupId: t.id },
    });
    db.prepare("UPDATE topups SET status = 'completed', provider_ref = ?, decided_at = ? WHERE id = ?").run(session.id, ctx.now(), t.id);
    audit(ctx, { action: 'topup_wave_credited', target: t.id, details: { amount: t.amount, ledgerId: e.ledgerId } });
    rememberTransaction(ctx, t.id, session.transaction_id);
    if (before + t.amount > ctx.cfg.caps.maxBalance) {
      audit(ctx, { action: 'ALERTE_solde_au_dessus_du_plafond', target: t.id, details: { balance: e.balance } });
    }
    return { outcome: 'credited', balance: e.balance };
  }
  if (t.status === 'pending') {
    if (session.checkout_status === 'expired') {
      db.prepare("UPDATE topups SET status = 'expired', decided_at = ? WHERE id = ?").run(ctx.now(), t.id);
      return { outcome: 'expired' };
    }
    if (session.payment_status === 'cancelled') {
      db.prepare("UPDATE topups SET status = 'failed', note = 'Paiement annulé', decided_at = ? WHERE id = ?").run(ctx.now(), t.id);
      return { outcome: 'cancelled' };
    }
  }
  return { outcome: 'pending' };
}

export function settleWaveSession(ctx, session) {
  return tx(ctx.db, () => settleInTx(ctx, session));
}

// Le client revient de Wave (ou appuie sur « Actualiser ») : on relit la session chez Wave.
export async function refreshWaveTopup(ctx, user, topupId) {
  const { db } = ctx;
  const t = db
    .prepare('SELECT t.* FROM topups t JOIN wallets w ON w.id = t.wallet_id WHERE t.id = ? AND w.user_id = ?')
    .get(String(topupId), user.id);
  if (!t) throw new HttpError(404, 'not_found', 'Recharge introuvable');
  if (t.mode === 'api' && t.status === 'pending' && t.provider_ref) {
    const session = await getCheckoutSession(ctx, t.provider_ref);
    settleWaveSession(ctx, session);
  }
  return topupView(db.prepare('SELECT * FROM topups WHERE id = ?').get(t.id));
}

// ------------------------------------------------------------------ Wave : webhook
export async function handleWaveWebhook(ctx, { rawBody, headers }) {
  const { wave } = ctx.cfg;
  // 1) Authentification : signature (recommandé) ou secret partagé ; sans configuration, on refuse tout.
  if (wave.webhookSecret) {
    const ok = verifyWaveSignature({ header: headers['wave-signature'], rawBody, secret: wave.webhookSecret, now: ctx.now() });
    if (!ok) throw new HttpError(401, 'bad_signature', 'Signature invalide');
  } else if (wave.webhookBearer) {
    if (!safeEqual(String(headers.authorization ?? ''), `Bearer ${wave.webhookBearer}`)) {
      throw new HttpError(401, 'bad_signature', 'Authentification invalide');
    }
  } else {
    throw new HttpError(503, 'webhook_not_configured', 'Webhook non configuré');
  }
  // 2) Lecture
  const evt = parseJson(rawBody);
  const type = String(evt.type ?? '');
  if (type !== 'checkout.session.completed' && type !== 'checkout.session.payment_failed') return { ok: true, ignored: true };
  const eventId = String(evt.id ?? '');
  if (!/^[A-Za-z0-9_.:-]{1,100}$/.test(eventId)) throw new HttpError(400, 'bad_event', 'Événement invalide');
  const data = evt.data && typeof evt.data === 'object' ? evt.data : null;
  if (!data || typeof data.id !== 'string') throw new HttpError(400, 'bad_event', 'Événement invalide');
  if (ctx.db.prepare('SELECT 1 FROM webhook_events WHERE id = ?').get(eventId)) return { ok: true, duplicate: true };
  // 3) Vérité : on relit la session chez Wave (si une erreur survient, Wave réessaiera plus tard).
  let session = data;
  if (wave.verifyWithApi && wave.apiKey) session = await getCheckoutSession(ctx, data.id);
  // 4) Enregistrement de l'événement + crédit, dans la même transaction.
  return tx(ctx.db, () => {
    const r = ctx.db.prepare('INSERT OR IGNORE INTO webhook_events (id, provider, received_at) VALUES (?, ?, ?)').run(eventId, 'wave', ctx.now());
    if (r.changes === 0) return { ok: true, duplicate: true };
    return { ok: true, ...settleInTx(ctx, session) };
  });
}

// ------------------------------------------------------------------ Wave : rattrapage périodique
export async function reconcileWave(ctx, { limit = 20 } = {}) {
  const { db, cfg } = ctx;
  const now = ctx.now();
  db.prepare("UPDATE topups SET status = 'failed', note = 'Session Wave non créée', decided_at = ? WHERE mode = 'api' AND status = 'pending' AND provider_ref IS NULL AND created_at < ?")
    .run(now, now - 10 * 60_000);
  if (!cfg.wave.apiKey) return { checked: 0 };
  // Curseur tournant : si certaines recharges échouent en permanence, les suivantes sont quand même examinées
  // aux passages suivants (sinon les 20 premières lignes en échec monopoliseraient le rattrapage).
  const rows = db
    .prepare(
      `SELECT id, provider_ref FROM topups
        WHERE provider = 'wave' AND mode = 'api' AND status = 'pending' AND provider_ref IS NOT NULL
          AND created_at < ? AND created_at > ? AND id > ? ORDER BY id LIMIT ?`,
    )
    .all(now - 60_000, now - 3 * 86_400_000, ctx.reconcileCursor ?? '', limit);
  ctx.reconcileCursor = rows.length < limit ? '' : rows[rows.length - 1].id;
  let checked = 0;
  for (const r of rows) {
    try {
      const session = await getCheckoutSession(ctx, r.provider_ref);
      settleWaveSession(ctx, session);
      checked += 1;
    } catch {
      /* on réessaiera au prochain passage */
    }
  }
  db.prepare("UPDATE topups SET status = 'expired', decided_at = ? WHERE mode = 'api' AND status = 'pending' AND created_at <= ?")
    .run(now, now - 3 * 86_400_000);
  return { checked };
}

// ------------------------------------------------------------------ Recharge assistée
export function declareAssistedTopup(ctx, user, { provider, amount, reference, key, ip }) {
  const { db, cfg } = ctx;
  if (provider !== 'wave' && provider !== 'orange') throw new HttpError(400, 'bad_provider', 'Moyen de paiement inconnu');
  const merchant = provider === 'wave' ? cfg.wave.merchantCode : cfg.orange.merchantCode;
  if (!merchant) throw new HttpError(503, 'provider_unavailable', 'Ce moyen de recharge n’est pas encore disponible');
  const amt = parseAmount(amount, { max: cfg.caps.maxTopupSingle });
  const ref = String(reference ?? '').trim().toUpperCase().replace(/\s+/g, '');
  if (!/^[A-Z0-9._-]{6,40}$/.test(ref)) {
    throw new HttpError(400, 'bad_reference', 'Référence de transaction invalide (6 à 40 lettres/chiffres, telle que dans le SMS)');
  }
  const idem = cleanKey(key, user.id);
  const id = `tp_${sha256(idem).slice(0, 24)}`;
  return tx(db, () => {
    const existing = db.prepare('SELECT * FROM topups WHERE id = ?').get(id);
    if (existing) {
      const mine = db.prepare('SELECT 1 FROM wallets WHERE id = ? AND user_id = ?').get(existing.wallet_id, user.id);
      if (!mine || existing.amount !== amt || existing.mode !== 'assisted' || existing.provider !== provider || existing.provider_ref !== ref) {
        throw new HttpError(409, 'key_reuse', 'Clé déjà utilisée pour une autre opération');
      }
      return topupView(existing);
    }
    const w = db.prepare('SELECT id, status FROM wallets WHERE user_id = ?').get(user.id);
    if (!w) throw new HttpError(404, 'no_wallet', 'Portefeuille introuvable');
    if (w.status !== 'active') throw new HttpError(409, 'wallet_blocked', 'Portefeuille bloqué : adressez-vous à la station');
    checkTopupLimits(ctx, w.id, amt);
    const pending = db.prepare("SELECT COUNT(*) AS n FROM topups WHERE wallet_id = ? AND mode = 'assisted' AND status = 'pending'").get(w.id).n;
    if (pending >= PENDING_ASSISTED_MAX) throw new HttpError(409, 'too_many_pending', 'Vous avez déjà plusieurs recharges en attente de confirmation.');
    // Une référence = un seul paiement, quel que soit l'opérateur indiqué, et jamais un paiement déjà crédité par Wave.
    const used = db
      .prepare("SELECT 1 FROM topups WHERE (mode = 'assisted' AND provider_ref = ? AND status IN ('pending','completed')) OR txn_ref = ?")
      .get(ref, ref);
    if (used) throw new HttpError(409, 'reference_used', 'Cette référence de transaction a déjà été déclarée');
    try {
      db.prepare(
        `INSERT INTO topups (id, wallet_id, provider, mode, amount, status, provider_ref, created_at)
         VALUES (?,?,?,'assisted',?,'pending',?,?)`,
      ).run(id, w.id, provider, amt, ref, ctx.now());
    } catch (e) {
      if (/UNIQUE/i.test(String(e.message))) throw new HttpError(409, 'reference_used', 'Cette référence de transaction a déjà été déclarée');
      throw e;
    }
    audit(ctx, { actorId: user.id, action: 'assisted_topup_declared', target: id, ip, details: { provider, amount: amt } });
    return topupView(db.prepare('SELECT * FROM topups WHERE id = ?').get(id));
  });
}

// Qui peut confirmer quoi ? Le gérant confirme tout. Un caissier ne confirme pas :
//  - le compte d'un client qu'il a lui-même créé (sinon un seul caissier peut inventer un client, une référence et la valider) ;
//  - un montant supérieur à ASSISTED_CASHIER_MAX ;
//  - au-delà de ASSISTED_CASHIER_DAILY de recharges confirmées par lui dans la journée.
function confirmedTodayBy(ctx, actor) {
  return ctx.db
    .prepare("SELECT COALESCE(SUM(amount),0) AS s FROM ledger WHERE kind = 'topup_assisted' AND actor_id = ? AND created_at >= ?")
    .get(actor.id, dayStart(ctx.now())).s;
}

function confirmationRule(ctx, actor, { amount, createdBy }, doneToday) {
  if (actor.role === 'manager') return null;
  const { cfg } = ctx;
  if (createdBy === actor.id) {
    return { code: 'own_customer', message: 'Vous avez créé le compte de ce client : une collègue, un collègue ou le gérant doit confirmer sa recharge.' };
  }
  if (amount > cfg.assistedCashierMax) {
    return { code: 'needs_manager', message: `Au-delà de ${fcfa(cfg.assistedCashierMax)} FCFA, seul le gérant confirme une recharge.` };
  }
  if (doneToday + amount > cfg.assistedCashierDaily) {
    return { code: 'needs_manager', message: `Vous avez déjà confirmé ${fcfa(doneToday)} FCFA aujourd’hui (limite : ${fcfa(cfg.assistedCashierDaily)} FCFA) : le gérant doit confirmer.` };
  }
  return null;
}

export function listPendingAssisted(ctx, actor = null) {
  const done = actor ? confirmedTodayBy(ctx, actor) : 0;
  return ctx.db
    .prepare(
      `SELECT t.id, t.provider, t.amount, t.provider_ref, t.created_at, u.name, u.phone, u.created_by
         FROM topups t JOIN wallets w ON w.id = t.wallet_id JOIN users u ON u.id = w.user_id
        WHERE t.mode = 'assisted' AND t.status = 'pending' ORDER BY t.created_at`,
    )
    .all()
    .map((r) => {
      const rule = actor ? confirmationRule(ctx, actor, { amount: r.amount, createdBy: r.created_by }, done) : null;
      return {
        id: r.id, provider: r.provider, amount: r.amount, reference: r.provider_ref, createdAt: r.created_at,
        customer: shortName(r.name), phone: maskPhone(r.phone),
        canConfirm: !rule, whyNot: rule ? rule.message : null,
      };
    });
}

export function confirmAssistedTopup(ctx, actor, id, ip) {
  const { db } = ctx;
  return tx(db, () => {
    const t = db
      .prepare(
        `SELECT t.*, w.status AS wallet_status, u.active AS user_active, u.created_by AS created_by
           FROM topups t JOIN wallets w ON w.id = t.wallet_id JOIN users u ON u.id = w.user_id
          WHERE t.id = ? AND t.mode = 'assisted'`,
      )
      .get(String(id));
    if (!t) throw new HttpError(404, 'not_found', 'Recharge introuvable');
    if (t.status === 'completed') return { ok: true, replayed: true };
    if (t.status !== 'pending') throw new HttpError(409, 'not_pending', `Cette recharge est déjà ${t.status === 'rejected' ? 'refusée' : 'clôturée'}`);
    if (!t.user_active || t.wallet_status !== 'active') throw new HttpError(409, 'wallet_blocked', 'Portefeuille bloqué : la recharge ne peut pas être confirmée');
    const rule = confirmationRule(ctx, actor, { amount: t.amount, createdBy: t.created_by }, confirmedTodayBy(ctx, actor));
    if (rule) throw new HttpError(403, rule.code, rule.message);
    if (db.prepare("SELECT 1 FROM topups WHERE txn_ref = ? AND status = 'completed'").get(t.provider_ref)) {
      throw new HttpError(409, 'already_credited', 'Ce paiement a déjà été crédité automatiquement par Wave');
    }
    const before = db.prepare('SELECT balance FROM wallets WHERE id = ?').get(t.wallet_id).balance;
    const e = postEntry(ctx, {
      walletId: t.wallet_id, kind: 'topup_assisted', amount: t.amount, provider: t.provider, ref: t.provider_ref,
      idempotencyKey: `topup:${t.id}`, stationId: actor.station_id ?? null, actorId: actor.id, meta: { topupId: t.id },
    });
    db.prepare("UPDATE topups SET status = 'completed', decided_at = ?, decided_by = ? WHERE id = ?").run(ctx.now(), actor.id, t.id);
    audit(ctx, { actorId: actor.id, action: 'assisted_topup_confirmed', target: t.id, ip, details: { provider: t.provider, amount: t.amount, ref: t.provider_ref } });
    if (before + t.amount > ctx.cfg.caps.maxBalance) {
      audit(ctx, { actorId: actor.id, action: 'ALERTE_solde_au_dessus_du_plafond', target: t.id, details: { balance: e.balance, amount: fcfa(t.amount) } });
    }
    return { ok: true, balance: e.balance };
  });
}

export function rejectAssistedTopup(ctx, actor, id, reason, ip) {
  const why = String(reason ?? '').replace(/[\u0000-\u001f]/g, ' ').trim();
  if (why.length < 3 || why.length > 200) throw new HttpError(400, 'bad_reason', 'Indiquez un motif (3 à 200 caractères)');
  return tx(ctx.db, () => {
    const t = ctx.db.prepare("SELECT * FROM topups WHERE id = ? AND mode = 'assisted'").get(String(id));
    if (!t) throw new HttpError(404, 'not_found', 'Recharge introuvable');
    if (t.status !== 'pending') throw new HttpError(409, 'not_pending', 'Cette recharge est déjà traitée');
    ctx.db.prepare("UPDATE topups SET status = 'rejected', note = ?, decided_at = ?, decided_by = ? WHERE id = ?").run(why, ctx.now(), actor.id, t.id);
    audit(ctx, { actorId: actor.id, action: 'assisted_topup_rejected', target: t.id, ip, details: { reason: why } });
    return { ok: true };
  });
}

export function expireAssisted(ctx) {
  const now = ctx.now();
  ctx.db
    .prepare("UPDATE topups SET status = 'expired', note = 'Non confirmée à temps', decided_at = ? WHERE mode = 'assisted' AND status = 'pending' AND created_at <= ?")
    .run(now, now - ASSISTED_EXPIRY_MS);
}
