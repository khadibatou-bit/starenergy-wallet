// Cœur financier : journal des opérations, plafonds, codes de paiement, paiements, remboursements, clôture.
// Règle d'or : TOUTE écriture d'argent passe par postEntry(), à l'intérieur d'une transaction (tx).
import { randomBytes, randomInt } from 'node:crypto';
import { tx } from './db.js';
import { audit } from './audit.js';
import { notifyLedger, purgeNotifications, unreadCount } from './notify.js';
import { openReportsCount } from './reports.js';
import {
  DAY_MS, HttpError, cleanKey, csvCell, dayStart, fcfa, maskPhone, normalizePhone, parseAmount, parseCount, shortName,
} from './util.js';

export const TOPUP_KINDS = ['topup_cash', 'topup_wave', 'topup_assisted'];
const KIND_LABEL = {
  topup_cash: 'recharge_especes',
  topup_wave: 'recharge_wave',
  topup_assisted: 'recharge_confirmee',
  payment: 'paiement',
  refund: 'remboursement',
};

export const newId = (prefix) => `${prefix}_${randomBytes(12).toString('base64url')}`;

export function findByKey(db, key) {
  return key ? db.prepare('SELECT * FROM ledger WHERE idempotency_key = ?').get(key) : undefined;
}

// ------------------------------------------------------------------ écriture au journal
// À appeler UNIQUEMENT dans une transaction. Met à jour le solde en même temps que le journal.
export function postEntry(ctx, e) {
  const { db } = ctx;
  const w = db.prepare('SELECT id, user_id, balance, points FROM wallets WHERE id = ?').get(e.walletId);
  if (!w) throw new HttpError(404, 'no_wallet', 'Portefeuille introuvable');
  const balance = w.balance + e.amount;
  if (balance < 0) throw new HttpError(409, 'insufficient_funds', 'Solde insuffisant', { balance: w.balance });
  const pointsDelta = e.pointsDelta ?? 0;
  const points = w.points + pointsDelta;
  if (points < 0) throw new Error('points négatifs : erreur de programmation');
  const r = db
    .prepare(
      `INSERT INTO ledger (wallet_id, kind, amount, balance_after, points_delta, provider, ref, refund_of,
                           idempotency_key, station_id, actor_id, meta, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      e.walletId, e.kind, e.amount, balance, pointsDelta, e.provider ?? null, e.ref ?? null, e.refundOf ?? null,
      e.idempotencyKey ?? null, e.stationId ?? null, e.actorId ?? null, e.meta ? JSON.stringify(e.meta) : null, ctx.now(),
    );
  db.prepare('UPDATE wallets SET balance = ?, points = ? WHERE id = ?').run(balance, points, e.walletId);
  const ledgerId = Number(r.lastInsertRowid);
  // Message pour le client (dans la même transaction que l'opération ; une erreur d'écriture du message ne l'annule jamais).
  notifyLedger(ctx, w.user_id, {
    kind: e.kind, amount: e.amount, balanceBefore: w.balance, balance, pointsDelta, stationId: e.stationId ?? null, ledgerId,
  });
  return { ledgerId, balance, points };
}

// ------------------------------------------------------------------ plafonds de recharge
export function checkTopupLimits(ctx, walletId, amount) {
  const { db, cfg } = ctx;
  const { caps } = cfg;
  if (amount > caps.maxTopupSingle) {
    throw new HttpError(409, 'amount_cap', `Recharge limitée à ${fcfa(caps.maxTopupSingle)} FCFA par opération`);
  }
  const w = db.prepare('SELECT balance FROM wallets WHERE id = ?').get(walletId);
  if (w.balance + amount > caps.maxBalance) {
    throw new HttpError(409, 'balance_cap', `Le solde ne peut pas dépasser ${fcfa(caps.maxBalance)} FCFA`);
  }
  const since = dayStart(ctx.now());
  const done = db
    .prepare(`SELECT COALESCE(SUM(amount),0) AS s FROM ledger WHERE wallet_id = ? AND kind IN ('topup_cash','topup_wave','topup_assisted') AND created_at >= ?`)
    .get(walletId, since).s;
  const pending = db
    .prepare(`SELECT COALESCE(SUM(amount),0) AS s FROM topups WHERE wallet_id = ? AND status = 'pending' AND created_at >= ?`)
    .get(walletId, since).s;
  if (done + pending + amount > caps.maxTopupDaily) {
    throw new HttpError(409, 'daily_cap', `Limite de recharge par jour : ${fcfa(caps.maxTopupDaily)} FCFA`);
  }
}

// ------------------------------------------------------------------ portefeuille (vue client)
export function walletView(ctx, userId) {
  const { db, cfg } = ctx;
  const w = db.prepare('SELECT id, balance, points, status, blocked_by FROM wallets WHERE user_id = ?').get(userId);
  if (!w) throw new HttpError(404, 'no_wallet', 'Portefeuille introuvable');
  const now = ctx.now();
  const pr = db
    .prepare(
      `SELECT pr.id, pr.amount, pr.expires_at, s.name AS station
         FROM payment_requests pr JOIN stations s ON s.id = pr.station_id
        WHERE pr.wallet_id = ? AND pr.status = 'awaiting' AND pr.expires_at > ?
        ORDER BY pr.created_at DESC LIMIT 1`,
    )
    .get(w.id, now);
  const pc = db
    .prepare("SELECT code, expires_at FROM pay_codes WHERE wallet_id = ? AND status = 'active' AND expires_at > ?")
    .get(w.id, now);
  return {
    balance: w.balance,
    points: w.points,
    status: w.status,
    blockedBy: w.status === 'blocked' ? w.blocked_by ?? 'staff' : null,
    unread: unreadCount(ctx, userId),
    pending: pr
      ? { id: pr.id, amount: pr.amount, station: pr.station, expiresAt: pr.expires_at, needsPin: pr.amount >= cfg.pinConfirmThreshold }
      : null,
    activeCode: pc ? { code: pc.code, expiresAt: pc.expires_at } : null,
  };
}

export function customerHistory(ctx, userId, { before, limit = 30 } = {}) {
  const lim = Math.min(Math.max(Number(limit) || 30, 1), 100);
  const b = Number.isSafeInteger(Number(before)) && Number(before) > 0 ? Number(before) : null;
  return ctx.db
    .prepare(
      `SELECT l.id, l.kind, l.amount, l.balance_after, l.points_delta, l.provider, l.created_at, s.name AS station
         FROM ledger l JOIN wallets w ON w.id = l.wallet_id LEFT JOIN stations s ON s.id = l.station_id
        WHERE w.user_id = ? AND (? IS NULL OR l.id < ?)
        ORDER BY l.id DESC LIMIT ?`,
    )
    .all(userId, b, b, lim);
}

// ------------------------------------------------------------------ recharge en espèces (caisse)
export function cashTopup(ctx, actor, { phone, amount, key, ip }) {
  const { db, cfg } = ctx;
  const amt = parseAmount(amount, { max: cfg.caps.maxTopupSingle });
  const idem = cleanKey(key, actor.id);
  const p = normalizePhone(phone);
  return tx(db, () => {
    const c = db
      .prepare(
        `SELECT u.id, u.name, u.phone, u.active, w.id AS wallet_id, w.status
           FROM users u JOIN wallets w ON w.user_id = u.id WHERE u.phone = ? AND u.role = 'customer'`,
      )
      .get(p);
    const prev = findByKey(db, idem);
    if (prev) {
      // Même clé = même opération (rejeu après une coupure réseau). Autre client ou autre montant : on refuse
      // au lieu de répondre « déjà fait » à tort.
      if (!c || prev.kind !== 'topup_cash' || prev.wallet_id !== c.wallet_id || prev.amount !== amt) {
        throw new HttpError(409, 'key_reuse', 'Clé déjà utilisée pour une autre opération');
      }
      return { ledgerId: prev.id, balance: prev.balance_after, amount: amt, customer: shortName(c.name), phone: maskPhone(c.phone), replayed: true };
    }
    if (!c || !c.active) throw new HttpError(404, 'no_customer', 'Client introuvable');
    if (c.status !== 'active') throw new HttpError(409, 'wallet_blocked', 'Portefeuille bloqué');
    checkTopupLimits(ctx, c.wallet_id, amt);
    const r = postEntry(ctx, {
      walletId: c.wallet_id, kind: 'topup_cash', amount: amt, provider: 'cash', idempotencyKey: idem,
      stationId: actor.station_id, actorId: actor.id,
    });
    audit(ctx, { actorId: actor.id, action: 'topup_cash', target: String(r.ledgerId), ip, details: { amount: amt } });
    return { ledgerId: r.ledgerId, balance: r.balance, amount: amt, customer: shortName(c.name), phone: maskPhone(c.phone), replayed: false };
  });
}

// ------------------------------------------------------------------ code de paiement (côté client)
export function createPayCode(ctx, user) {
  const { db, cfg } = ctx;
  return tx(db, () => {
    const w = db.prepare('SELECT id, status FROM wallets WHERE user_id = ?').get(user.id);
    if (!w) throw new HttpError(404, 'no_wallet', 'Portefeuille introuvable');
    if (w.status !== 'active') throw new HttpError(409, 'wallet_blocked', 'Portefeuille bloqué : adressez-vous à la station');
    const now = ctx.now();
    db.prepare("UPDATE pay_codes SET status = 'cancelled' WHERE status = 'active' AND (wallet_id = ? OR expires_at <= ?)").run(w.id, now);
    const expiresAt = now + cfg.payCodeTtlSeconds * 1000;
    for (let i = 0; i < 20; i++) {
      const code = String(randomInt(0, 100_000_000)).padStart(8, '0');
      try {
        db.prepare('INSERT INTO pay_codes (wallet_id, code, status, expires_at, created_at) VALUES (?,?,?,?,?)').run(w.id, code, 'active', expiresAt, now);
        return { code, expiresAt };
      } catch (e) {
        if (!/UNIQUE/i.test(String(e.message))) throw e;
      }
    }
    throw new HttpError(503, 'busy', 'Réessayez dans un instant');
  });
}

// ------------------------------------------------------------------ demande de paiement (caisse → client)
function loadRequest(db, id) {
  return db
    .prepare(
      `SELECT pr.*, u.name AS customer_name, u.id AS customer_user_id, w.status AS wallet_status
         FROM payment_requests pr JOIN wallets w ON w.id = pr.wallet_id JOIN users u ON u.id = w.user_id
        WHERE pr.id = ?`,
    )
    .get(id);
}

function effectiveStatus(ctx, r) {
  return r.status === 'awaiting' && r.expires_at <= ctx.now() ? 'expired' : r.status;
}

function counterView(ctx, r) {
  return {
    id: r.id,
    status: effectiveStatus(ctx, r),
    amount: r.amount,
    customer: shortName(r.customer_name),
    expiresAt: r.expires_at,
    ledgerId: r.ledger_id ?? null,
  };
}

export function createPaymentRequest(ctx, actor, { code, amount, key }) {
  const { db, cfg } = ctx;
  const clean = String(code ?? '').replace(/[\s-]/g, '');
  if (!/^[0-9]{8}$/.test(clean)) throw new HttpError(400, 'bad_code', 'Le code client doit contenir 8 chiffres');
  const amt = parseAmount(amount, { max: cfg.caps.maxPaymentSingle });
  const idem = cleanKey(key, actor.id);
  return tx(db, () => {
    const prev = db.prepare('SELECT id, amount, pay_code_id FROM payment_requests WHERE idempotency_key = ?').get(idem);
    if (prev) {
      const was = db.prepare('SELECT code FROM pay_codes WHERE id = ?').get(prev.pay_code_id);
      if (prev.amount !== amt || !was || was.code !== clean) throw new HttpError(409, 'key_reuse', 'Clé déjà utilisée pour une autre opération');
      return counterView(ctx, loadRequest(db, prev.id));
    }
    const now = ctx.now();
    const pc = db
      .prepare(
        `SELECT pc.id, pc.wallet_id, w.balance, w.status AS wstatus
           FROM pay_codes pc JOIN wallets w ON w.id = pc.wallet_id
          WHERE pc.code = ? AND pc.status = 'active' AND pc.expires_at > ?`,
      )
      .get(clean, now);
    if (!pc) throw new HttpError(404, 'bad_code', 'Code invalide ou expiré');
    if (pc.wstatus !== 'active') throw new HttpError(409, 'wallet_blocked', 'Portefeuille bloqué');
    if (amt > pc.balance) throw new HttpError(409, 'insufficient_funds', 'Solde insuffisant', { balance: pc.balance });
    db.prepare("UPDATE pay_codes SET status = 'used' WHERE id = ?").run(pc.id);
    const id = newId('pr');
    db.prepare(
      `INSERT INTO payment_requests (id, wallet_id, pay_code_id, amount, station_id, cashier_id, status, idempotency_key, created_at, expires_at)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
    ).run(id, pc.wallet_id, pc.id, amt, actor.station_id, actor.id, 'awaiting', idem, now, now + cfg.paymentRequestTtlSeconds * 1000);
    audit(ctx, { actorId: actor.id, action: 'payment_requested', target: id, details: { amount: amt } });
    return counterView(ctx, loadRequest(db, id));
  });
}

// Variante : la caisse ne tape pas un code à 8 chiffres mais utilise une CARTE physique (scan QR ou saisie du numéro
// imprimé). On retrouve d'abord le portefeuille via lookupByCard (dans cards.js, appelé par la route), puis on crée
// ici une demande de paiement direct — sans paycode préalable. Le client reçoit la demande sur son téléphone et valide
// avec son code secret, exactement comme pour un paiement avec code : la carte ne remplace jamais le code secret.
export function createPaymentRequestByWallet(ctx, actor, { walletId, amount, key }) {
  const { db, cfg } = ctx;
  const amt = parseAmount(amount, { max: cfg.caps.maxPaymentSingle });
  const idem = cleanKey(key, actor.id);
  return tx(db, () => {
    const prev = db.prepare('SELECT id, amount, wallet_id FROM payment_requests WHERE idempotency_key = ?').get(idem);
    if (prev) {
      if (prev.amount !== amt || prev.wallet_id !== walletId) throw new HttpError(409, 'key_reuse', 'Clé déjà utilisée pour une autre opération');
      return counterView(ctx, loadRequest(db, prev.id));
    }
    const w = db.prepare('SELECT id, balance, status FROM wallets WHERE id = ?').get(walletId);
    if (!w) throw new HttpError(404, 'no_wallet', 'Portefeuille introuvable');
    if (w.status !== 'active') throw new HttpError(409, 'wallet_blocked', 'Portefeuille bloqué');
    if (amt > w.balance) throw new HttpError(409, 'insufficient_funds', 'Solde insuffisant', { balance: w.balance });
    const now = ctx.now();
    // On fabrique un paycode interne, immédiatement marqué utilisé : la table payment_requests exige un pay_code_id.
    // Ce paycode n'est jamais affiché au client (sert uniquement de lien vers la demande, pour la traçabilité).
    let pcId;
    for (let i = 0; i < 20; i++) {
      const code = `CARD-${randomBytes(6).toString('base64url')}`.slice(0, 16);
      try {
        const r = db.prepare("INSERT INTO pay_codes (wallet_id, code, status, expires_at, created_at) VALUES (?,?,'used',?,?)").run(w.id, code, now + 300_000, now);
        pcId = Number(r.lastInsertRowid);
        break;
      } catch (e) { if (!/UNIQUE/i.test(String(e.message))) throw e; }
    }
    if (!pcId) throw new HttpError(503, 'busy', 'Réessayez dans un instant');
    const id = newId('pr');
    db.prepare(
      `INSERT INTO payment_requests (id, wallet_id, pay_code_id, amount, station_id, cashier_id, status, idempotency_key, created_at, expires_at)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
    ).run(id, w.id, pcId, amt, actor.station_id, actor.id, 'awaiting', idem, now, now + cfg.paymentRequestTtlSeconds * 1000);
    audit(ctx, { actorId: actor.id, action: 'payment_requested_by_card', target: id, details: { amount: amt, walletId: w.id } });
    return counterView(ctx, loadRequest(db, id));
  });
}

export function getPaymentRequestForCounter(ctx, actor, id) {
  const r = loadRequest(ctx.db, id);
  if (!r || (actor.role !== 'manager' && r.cashier_id !== actor.id)) {
    throw new HttpError(404, 'not_found', 'Demande introuvable');
  }
  return counterView(ctx, r);
}

export function cancelPaymentRequest(ctx, actor, id) {
  return tx(ctx.db, () => {
    const r = loadRequest(ctx.db, id);
    if (!r || (actor.role !== 'manager' && r.cashier_id !== actor.id)) throw new HttpError(404, 'not_found', 'Demande introuvable');
    if (r.status === 'awaiting') {
      ctx.db.prepare("UPDATE payment_requests SET status = 'cancelled', decided_at = ? WHERE id = ?").run(ctx.now(), id);
      audit(ctx, { actorId: actor.id, action: 'payment_cancelled', target: id });
    }
    return counterView(ctx, loadRequest(ctx.db, id));
  });
}

// ------------------------------------------------------------------ décision du client
export function approvePaymentRequest(ctx, customer, id) {
  const { db, cfg } = ctx;
  const out = tx(db, () => {
    const r = loadRequest(db, id);
    if (!r || r.customer_user_id !== customer.id) throw new HttpError(404, 'not_found', 'Demande introuvable');
    if (r.status === 'approved') return { ok: true, replayed: true, amount: r.amount, balance: db.prepare('SELECT balance FROM wallets WHERE id = ?').get(r.wallet_id).balance };
    if (r.status !== 'awaiting') return { gone: true };
    const now = ctx.now();
    if (r.expires_at <= now) {
      db.prepare("UPDATE payment_requests SET status = 'expired', decided_at = ? WHERE id = ?").run(now, id);
      return { gone: true };
    }
    if (r.wallet_status !== 'active') throw new HttpError(409, 'wallet_blocked', 'Portefeuille bloqué');
    const pts = Math.floor(r.amount / 1000) * cfg.pointsPer1000;
    const e = postEntry(ctx, {
      walletId: r.wallet_id, kind: 'payment', amount: -r.amount, pointsDelta: pts, idempotencyKey: `pay:${r.id}`,
      stationId: r.station_id, actorId: customer.id, meta: { requestId: r.id, cashierId: r.cashier_id },
    });
    db.prepare("UPDATE payment_requests SET status = 'approved', ledger_id = ?, decided_at = ? WHERE id = ?").run(e.ledgerId, now, id);
    audit(ctx, { actorId: customer.id, action: 'payment_approved', target: id, details: { amount: r.amount } });
    return { ok: true, replayed: false, amount: r.amount, balance: e.balance, points: e.points, pointsEarned: pts };
  });
  if (out.gone) throw new HttpError(409, 'request_gone', "Cette demande n'est plus valide");
  return out;
}

export function declinePaymentRequest(ctx, customer, id) {
  return tx(ctx.db, () => {
    const r = loadRequest(ctx.db, id);
    if (!r || r.customer_user_id !== customer.id) throw new HttpError(404, 'not_found', 'Demande introuvable');
    if (r.status === 'awaiting') {
      ctx.db.prepare("UPDATE payment_requests SET status = 'declined', decided_at = ? WHERE id = ?").run(ctx.now(), id);
      audit(ctx, { actorId: customer.id, action: 'payment_declined', target: id });
    }
    return { ok: true };
  });
}

// Montant d'une demande, utile pour savoir s'il faut redemander le code secret.
export function requestAmountFor(ctx, customer, id) {
  const r = loadRequest(ctx.db, id);
  if (!r || r.customer_user_id !== customer.id) throw new HttpError(404, 'not_found', 'Demande introuvable');
  return r.amount;
}

// ------------------------------------------------------------------ remboursement
export function refundPayment(ctx, actor, { ledgerId, reason }) {
  const { db, cfg } = ctx;
  const why = String(reason ?? '').replace(/[\u0000-\u001f]/g, ' ').trim();
  if (why.length < 3 || why.length > 200) throw new HttpError(400, 'bad_reason', 'Indiquez un motif (3 à 200 caractères)');
  if (!Number.isSafeInteger(ledgerId)) throw new HttpError(400, 'bad_id', 'Opération invalide');
  return tx(db, () => {
    const orig = db
      .prepare(
        `SELECT l.*, pr.cashier_id FROM ledger l LEFT JOIN payment_requests pr ON pr.ledger_id = l.id
          WHERE l.id = ? AND l.kind = 'payment'`,
      )
      .get(ledgerId);
    if (!orig) throw new HttpError(404, 'not_found', 'Paiement introuvable');
    const now = ctx.now();
    if (actor.role !== 'manager') {
      const own = orig.cashier_id === actor.id && orig.station_id === actor.station_id;
      if (!own || now - orig.created_at > cfg.cashierRefundMinutes * 60_000) {
        throw new HttpError(403, 'forbidden', `Un caissier ne peut annuler que ses propres paiements, dans les ${cfg.cashierRefundMinutes} minutes. Demandez au gérant.`);
      }
    }
    if (db.prepare('SELECT 1 FROM ledger WHERE refund_of = ?').get(orig.id)) {
      throw new HttpError(409, 'already_refunded', 'Ce paiement a déjà été remboursé');
    }
    const w = db.prepare('SELECT points FROM wallets WHERE id = ?').get(orig.wallet_id);
    const pointsBack = Math.min(orig.points_delta, w.points);
    const e = postEntry(ctx, {
      walletId: orig.wallet_id, kind: 'refund', amount: -orig.amount, pointsDelta: -pointsBack, refundOf: orig.id,
      idempotencyKey: `refund:${orig.id}`, stationId: orig.station_id, actorId: actor.id, meta: { reason: why },
    });
    audit(ctx, { actorId: actor.id, action: 'payment_refunded', target: String(orig.id), details: { amount: -orig.amount, reason: why } });
    // Les points gagnés avec ce paiement ont déjà été dépensés en bons de fidélité : on ne peut pas les reprendre
    // (le solde de points ne descend jamais sous zéro). Le gérant en est averti dans le journal.
    if (pointsBack < orig.points_delta) {
      audit(ctx, { actorId: actor.id, action: 'ALERTE_points_deja_utilises', target: String(orig.id), details: { gagnes: orig.points_delta, repris: pointsBack } });
    }
    // Rendre l'argent d'un paiement annulé n'est pas bloqué par le plafond de solde (l'argent appartient au client) ; on le signale.
    if (e.balance > cfg.caps.maxBalance) {
      audit(ctx, { actorId: actor.id, action: 'ALERTE_solde_au_dessus_du_plafond', target: String(orig.id), details: { balance: e.balance } });
    }
    return { ledgerId: e.ledgerId, amount: -orig.amount, balance: e.balance };
  });
}

// Paiements d'un jour (pour la liste « annuler / rembourser »).
// Cloisonnement par station : un caissier ou un gérant ne voit que les paiements de SA station.
// L'administrateur (rôle « siège ») voit toutes les stations, ou peut filtrer sur une station précise.
export function listPayments(ctx, actor, { dayMs, stationId }) {
  const from = dayMs ?? dayStart(ctx.now());
  const askedStation = stationId !== undefined && stationId !== null && stationId !== '' ? Number(stationId) : null;
  // caissier et gérant : forcés sur leur propre station ; administrateur : station au choix, ou toutes.
  const stationFilter = actor.role === 'admin' ? askedStation : actor.station_id;
  const rows = ctx.db
    .prepare(
      `SELECT l.id, l.created_at, -l.amount AS amount, pr.cashier_id, cu.name AS cashier_name, u.name AS customer_name, s.name AS station, r.id AS refund_id
         FROM ledger l
         JOIN wallets w ON w.id = l.wallet_id JOIN users u ON u.id = w.user_id
         LEFT JOIN payment_requests pr ON pr.ledger_id = l.id
         LEFT JOIN users cu ON cu.id = pr.cashier_id
         LEFT JOIN stations s ON s.id = l.station_id
         LEFT JOIN ledger r ON r.refund_of = l.id
        WHERE l.kind = 'payment' AND l.created_at >= ? AND l.created_at < ? AND (? IS NULL OR l.station_id = ?)
        ORDER BY l.id DESC LIMIT 200`,
    )
    .all(from, from + DAY_MS, stationFilter, stationFilter);
  const now = ctx.now();
  return rows.map((r) => ({
    id: r.id,
    at: r.created_at,
    amount: r.amount,
    customer: shortName(r.customer_name),
    cashier: r.cashier_name,
    station: r.station,
    refunded: !!r.refund_id,
    canRefund:
      !r.refund_id &&
      (actor.role === 'manager' || (r.cashier_id === actor.id && now - r.created_at <= ctx.cfg.cashierRefundMinutes * 60_000)),
  }));
}

// ------------------------------------------------------------------ clôture de caisse (à l'aveugle)
export function closeShift(ctx, cashier, { countedCash }) {
  const counted = parseCount(countedCash, { label: 'Montant compté' });
  const { db } = ctx;
  return tx(db, () => {
    const last = db.prepare('SELECT up_to_ledger_id AS id FROM shift_closings WHERE cashier_id = ? ORDER BY id DESC LIMIT 1').get(cashier.id);
    const from = last ? last.id : 0;
    const to = db.prepare('SELECT COALESCE(MAX(id),0) AS m FROM ledger').get().m;
    const agg = db
      .prepare(`SELECT COALESCE(SUM(amount),0) AS s, COUNT(*) AS n FROM ledger WHERE kind = 'topup_cash' AND actor_id = ? AND id > ? AND id <= ?`)
      .get(cashier.id, from, to);
    const diff = counted - agg.s;
    db.prepare(
      `INSERT INTO shift_closings (cashier_id, station_id, up_to_ledger_id, expected_cash, counted_cash, difference, created_at)
       VALUES (?,?,?,?,?,?,?)`,
    ).run(cashier.id, cashier.station_id, to, agg.s, counted, diff, ctx.now());
    audit(ctx, { actorId: cashier.id, action: diff === 0 ? 'shift_closed' : 'shift_closed_difference', details: { expected: agg.s, counted, difference: diff } });
    return { expected: agg.s, counted, difference: diff, operations: agg.n };
  });
}

// ------------------------------------------------------------------ contrôles et rapports
export function checkIntegrity(ctx) {
  const { db } = ctx;
  const problems = [];
  const balances = db
    .prepare(
      `SELECT w.id, w.balance, COALESCE(SUM(l.amount),0) AS ledger_sum
         FROM wallets w LEFT JOIN ledger l ON l.wallet_id = w.id GROUP BY w.id
       HAVING w.balance <> COALESCE(SUM(l.amount),0)`,
    )
    .all();
  for (const b of balances) problems.push({ type: 'balance_mismatch', walletId: b.id, balance: b.balance, ledgerSum: b.ledger_sum });
  // Points : solde = points gagnés (journal) − points dépensés en bons de fidélité non annulés.
  const points = db
    .prepare(
      `SELECT id, points, earned, spent FROM (
         SELECT w.id, w.points,
                COALESCE((SELECT SUM(l.points_delta) FROM ledger l WHERE l.wallet_id = w.id), 0) AS earned,
                COALESCE((SELECT SUM(v.points_cost) FROM vouchers v WHERE v.wallet_id = w.id AND v.status <> 'cancelled'), 0) AS spent
           FROM wallets w)
        WHERE points <> earned - spent`,
    )
    .all();
  for (const b of points) problems.push({ type: 'points_mismatch', walletId: b.id, points: b.points, ledgerSum: b.earned, vouchers: b.spent });
  const chain = db
    .prepare(
      `SELECT id, wallet_id FROM (
         SELECT id, wallet_id, amount, balance_after,
                LAG(balance_after, 1, 0) OVER (PARTITION BY wallet_id ORDER BY id) AS prev FROM ledger)
        WHERE balance_after <> prev + amount`,
    )
    .all();
  for (const c of chain) problems.push({ type: 'chain_break', ledgerId: c.id, walletId: c.wallet_id });
  const fk = db.prepare('PRAGMA foreign_key_check').all();
  if (fk.length) problems.push({ type: 'foreign_key', count: fk.length });
  const wallets = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(balance),0) AS total FROM wallets').get();
  return { ok: problems.length === 0, problems, wallets: wallets.n, outstanding: wallets.total };
}

export function daySummary(ctx, actor, { dayMs, stationId } = {}) {
  const { db } = ctx;
  const from = dayMs ?? dayStart(ctx.now());
  const to = from + DAY_MS;
  // Cloisonnement : un gérant ne voit que sa station ; un administrateur voit tout, ou une station au choix.
  // Appel sans actor (tests, scripts) : aucun filtre, vue globale.
  const askedStation = stationId !== undefined && stationId !== null && stationId !== '' ? Number(stationId) : null;
  const stationFilter = !actor ? null : actor.role === 'admin' ? askedStation : actor.station_id ?? null;
  const rows = db
    .prepare('SELECT kind, COUNT(*) AS n, COALESCE(SUM(amount),0) AS total FROM ledger WHERE created_at >= ? AND created_at < ? AND (? IS NULL OR station_id = ?) GROUP BY kind')
    .all(from, to, stationFilter, stationFilter);
  const by = Object.fromEntries(rows.map((r) => [r.kind, { count: r.n, total: r.total }]));
  const get = (k) => by[k] ?? { count: 0, total: 0 };
  const integrity = checkIntegrity(ctx);
  const closings = db
    .prepare(
      `SELECT sc.id, u.name AS cashier, s.name AS station, sc.expected_cash, sc.counted_cash, sc.difference, sc.created_at
         FROM shift_closings sc JOIN users u ON u.id = sc.cashier_id LEFT JOIN stations s ON s.id = sc.station_id
        WHERE sc.created_at >= ? AND sc.created_at < ? AND (? IS NULL OR sc.station_id = ?) ORDER BY sc.id DESC`,
    )
    .all(from, to, stationFilter, stationFilter);
  const pendingAssisted = db.prepare("SELECT COUNT(*) AS n FROM topups WHERE mode = 'assisted' AND status = 'pending'").get().n;
  // Espèces encaissées en recharge depuis la dernière clôture de chaque caissier (état actuel, quel que soit le jour affiché).
  const openCash = db
    .prepare(
      `SELECT u.name AS cashier, s.name AS station, u.station_id AS station_id, SUM(l.amount) AS amount, COUNT(*) AS n, MIN(l.created_at) AS since
         FROM ledger l JOIN users u ON u.id = l.actor_id LEFT JOIN stations s ON s.id = u.station_id
        WHERE l.kind = 'topup_cash'
          AND l.id > COALESCE((SELECT MAX(sc.up_to_ledger_id) FROM shift_closings sc WHERE sc.cashier_id = l.actor_id), 0)
          AND (? IS NULL OR u.station_id = ?)
        GROUP BY l.actor_id ORDER BY since`,
    )
    .all(stationFilter, stationFilter);
  return {
    day: new Date(from).toISOString().slice(0, 10),
    payments: { count: get('payment').count, total: -get('payment').total },
    refunds: { count: get('refund').count, total: get('refund').total },
    topups: {
      cash: get('topup_cash'),
      wave: get('topup_wave'),
      assisted: get('topup_assisted'),
      total: get('topup_cash').total + get('topup_wave').total + get('topup_assisted').total,
    },
    outstanding: integrity.outstanding,
    wallets: integrity.wallets,
    pendingAssisted,
    openReports: openReportsCount(ctx),
    closings,
    openCash,
    integrity: { ok: integrity.ok, problems: integrity.problems.length },
  };
}

export function ledgerCsv(ctx, { fromMs, toMs }) {
  const to = toMs ?? dayStart(ctx.now()) + DAY_MS;
  const from = fromMs ?? to - 31 * DAY_MS;
  if (to <= from || to - from > 92 * DAY_MS) throw new HttpError(400, 'bad_range', 'Période invalide (92 jours maximum)');
  const rows = ctx.db
    .prepare(
      `SELECT l.id, l.created_at, l.kind, l.amount, l.balance_after, l.points_delta, l.provider, l.ref,
              s.name AS station, a.name AS actor, w.user_id AS client_id
         FROM ledger l JOIN wallets w ON w.id = l.wallet_id
         LEFT JOIN stations s ON s.id = l.station_id LEFT JOIN users a ON a.id = l.actor_id
        WHERE l.created_at >= ? AND l.created_at < ? ORDER BY l.id`,
    )
    .all(from, to);
  const head = ['id', 'date_utc', 'type', 'montant_fcfa', 'solde_apres', 'points', 'fournisseur', 'reference', 'station', 'acteur', 'client_id'];
  const lines = [head.join(';')];
  for (const r of rows) {
    lines.push(
      [r.id, new Date(r.created_at).toISOString(), KIND_LABEL[r.kind] ?? r.kind, r.amount, r.balance_after, r.points_delta, r.provider, r.ref, r.station, r.actor, r.client_id]
        .map(csvCell)
        .join(';'),
    );
  }
  return `﻿${lines.join('\r\n')}\r\n`;
}

export function auditTail(ctx, limit = 100) {
  const lim = Math.min(Math.max(Number(limit) || 100, 1), 500);
  return ctx.db
    .prepare(
      `SELECT a.id, a.at, a.action, a.target, a.ip, a.details, u.name AS actor
         FROM audit_log a LEFT JOIN users u ON u.id = a.actor_id ORDER BY a.id DESC LIMIT ?`,
    )
    .all(lim);
}

// ------------------------------------------------------------------ entretien périodique
export function expireStale(ctx) {
  const now = ctx.now();
  const { db } = ctx;
  db.prepare("UPDATE payment_requests SET status = 'expired', decided_at = ? WHERE status = 'awaiting' AND expires_at <= ?").run(now, now);
  db.prepare("UPDATE pay_codes SET status = 'cancelled' WHERE status = 'active' AND expires_at <= ?").run(now);
}

// Supprime ce qui ne sert plus à rien et qui grossirait sans fin. Le journal des opérations, le journal d'audit,
// les paiements acceptés et les recharges ne sont JAMAIS supprimés.
export function purgeOld(ctx) {
  const { db } = ctx;
  const week = ctx.now() - 7 * DAY_MS;
  const quarter = ctx.now() - 90 * DAY_MS;
  db.prepare("DELETE FROM payment_requests WHERE status IN ('declined','expired','cancelled') AND created_at < ?").run(quarter);
  db.prepare("DELETE FROM pay_codes WHERE status <> 'active' AND created_at < ? AND id NOT IN (SELECT pay_code_id FROM payment_requests)").run(week);
  db.prepare('DELETE FROM webhook_events WHERE received_at < ?').run(quarter);
  purgeNotifications(ctx);
}
