// Messages dans l'application (onglet « Messages » du client). Un message n'est JAMAIS une preuve : le journal des
// opérations fait foi. Écrire un message ne doit donc jamais pouvoir annuler ou bloquer une opération d'argent :
// notify() attrape toute erreur (elle est consignée sur la sortie d'erreur du serveur) et l'opération continue.
import { fcfa } from './util.js';

const KINDS = new Set(['topup', 'payment', 'refund', 'low_balance', 'security', 'reward', 'report', 'info']);
export const NOTIFICATION_RETENTION_DAYS = 90;

export function notify(ctx, userId, { kind, title, body, ref = null }) {
  try {
    if (!KINDS.has(kind)) throw new Error(`type de message inconnu : ${kind}`);
    ctx.db
      .prepare('INSERT INTO notifications (user_id, kind, title, body, ref, created_at) VALUES (?,?,?,?,?,?)')
      .run(userId, kind, String(title).slice(0, 80), String(body).slice(0, 300), ref === null || ref === undefined ? null : String(ref).slice(0, 60), ctx.now());
    return true;
  } catch (e) {
    console.error(JSON.stringify({ t: new Date().toISOString(), level: 'error', msg: `message non écrit : ${e?.message}` }));
    return false;
  }
}

// Appelée par postEntry() pour chaque écriture au journal : tous les chemins d'argent (espèces, Wave, recharge confirmée,
// paiement, remboursement) produisent donc leur message, sans qu'aucun d'eux puisse l'oublier.
export function notifyLedger(ctx, userId, { kind, amount, balanceBefore, balance, pointsDelta, stationId, ledgerId }) {
  let where = '';
  if (stationId) {
    try {
      const s = ctx.db.prepare('SELECT name FROM stations WHERE id = ?').get(stationId);
      if (s) where = s.name;
    } catch { /* le nom de la station n'est qu'un détail du message */ }
  }
  const ref = `ledger:${ledgerId}`;
  const bal = `Nouveau solde : ${fcfa(balance)} FCFA.`;
  if (kind === 'topup_cash' || kind === 'topup_wave' || kind === 'topup_assisted') {
    notify(ctx, userId, { kind: 'topup', title: 'Recharge reçue', body: `+${fcfa(amount)} FCFA ajoutés à votre solde. ${bal}`, ref });
  } else if (kind === 'payment') {
    const pts = pointsDelta > 0 ? ` +${pointsDelta} point${pointsDelta > 1 ? 's' : ''} fidélité.` : '';
    notify(ctx, userId, { kind: 'payment', title: 'Paiement accepté', body: `${fcfa(-amount)} FCFA payés${where ? ` à ${where}` : ''}.${pts} ${bal}`, ref });
    const threshold = ctx.cfg.lowBalanceThreshold;
    if (threshold > 0 && balanceBefore > threshold && balance <= threshold) {
      notify(ctx, userId, {
        kind: 'low_balance', title: 'Solde bas',
        body: `Il vous reste ${fcfa(balance)} FCFA. Rechargez pour continuer à payer en station.`, ref,
      });
    }
  } else if (kind === 'refund') {
    notify(ctx, userId, { kind: 'refund', title: 'Remboursement', body: `${fcfa(amount)} FCFA vous ont été remboursés${where ? ` (${where})` : ''}. ${bal}`, ref });
  }
}

export function unreadCount(ctx, userId) {
  return ctx.db.prepare('SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND read_at IS NULL').get(userId).n;
}

export function listNotifications(ctx, userId, { before, limit = 30 } = {}) {
  const lim = Math.min(Math.max(Number(limit) || 30, 1), 100);
  const b = Number.isSafeInteger(Number(before)) && Number(before) > 0 ? Number(before) : null;
  const items = ctx.db
    .prepare(
      `SELECT id, kind, title, body, created_at, read_at FROM notifications
        WHERE user_id = ? AND (? IS NULL OR id < ?) ORDER BY id DESC LIMIT ?`,
    )
    .all(userId, b, b, lim)
    .map((r) => ({ id: r.id, kind: r.kind, title: r.title, body: r.body, createdAt: r.created_at, read: r.read_at !== null }));
  return { items, unread: unreadCount(ctx, userId) };
}

// « upTo » : le plus grand numéro de message que l'écran a réellement affiché. Un message arrivé entre-temps
// reste donc « non lu » (le client ne l'a pas encore vu).
export function markNotificationsRead(ctx, userId, upTo) {
  const n = Number(upTo);
  const limit = Number.isSafeInteger(n) && n > 0 ? n : Number.MAX_SAFE_INTEGER;
  ctx.db.prepare('UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL AND id <= ?').run(ctx.now(), userId, limit);
  return { ok: true, unread: unreadCount(ctx, userId) };
}

export function purgeNotifications(ctx) {
  ctx.db.prepare('DELETE FROM notifications WHERE created_at < ?').run(ctx.now() - NOTIFICATION_RETENTION_DAYS * 86_400_000);
}
