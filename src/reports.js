// Signalements : le client décrit un problème (paiement contesté, recharge qui n'apparaît pas, points manquants…),
// le gérant répond dans l'application. Un signalement ne touche JAMAIS un solde : si de l'argent doit être rendu, le gérant
// utilise le remboursement (qui laisse sa trace au journal des opérations) ; la réponse ne fait que clore le dossier.
// Un signalement n'est jamais supprimé ni modifié : seule sa réponse s'ajoute, une fois.
import { tx } from './db.js';
import { audit } from './audit.js';
import { notify } from './notify.js';
import { HttpError, cleanText } from './util.js';

export const MAX_OPEN_REPORTS = 3;
export const REPORT_CATEGORIES = {
  payment: { label: 'Un paiement', noun: 'paiement' },
  topup: { label: 'Une recharge', noun: 'recharge' },
  points: { label: 'Mes points ou mes récompenses', noun: 'points' },
  app: { label: 'L’application', noun: 'application' },
  other: { label: 'Autre chose', noun: 'autre sujet' },
};

const categoryOf = (value) => {
  if (typeof value !== 'string' || !Object.hasOwn(REPORT_CATEGORIES, value)) {
    throw new HttpError(400, 'bad_category', 'Choisissez le sujet du signalement');
  }
  return value;
};

function parseLedgerId(value) {
  if (value === undefined || value === null || value === '') return null;
  const n = typeof value === 'string' && /^[0-9]{1,12}$/.test(value) ? Number(value) : value;
  if (!Number.isSafeInteger(n) || n <= 0) throw new HttpError(400, 'bad_id', 'Opération invalide');
  return n;
}

const operationOf = (r) => (r.ledger_id
  ? { id: r.ledger_id, kind: r.op_kind, amount: r.op_amount, createdAt: r.op_at, station: r.op_station ?? null }
  : null);

const view = (r) => ({
  id: r.id, category: r.category, categoryLabel: REPORT_CATEGORIES[r.category]?.label ?? r.category, message: r.message,
  status: r.status, response: r.response ?? null, createdAt: r.created_at, closedAt: r.closed_at ?? null, operation: operationOf(r),
});

const SELECT = `SELECT r.*, l.kind AS op_kind, l.amount AS op_amount, l.created_at AS op_at, s.name AS op_station
                  FROM reports r LEFT JOIN ledger l ON l.id = r.ledger_id LEFT JOIN stations s ON s.id = l.station_id`;

// ------------------------------------------------------------------ côté client
export function createReport(ctx, user, { category, message, ledgerId, ip }) {
  const cat = categoryOf(category);
  const text = cleanText(message, { min: 10, max: 500, multiline: true, label: 'Message' });
  const opId = parseLedgerId(ledgerId);
  return tx(ctx.db, () => {
    const { db } = ctx;
    const w = db.prepare('SELECT id FROM wallets WHERE user_id = ?').get(user.id);
    if (!w) throw new HttpError(404, 'no_wallet', 'Portefeuille introuvable');
    // L'opération doit appartenir au portefeuille du client : même réponse qu'elle n'existe pas ou qu'elle soit à quelqu'un d'autre.
    if (opId !== null && !db.prepare('SELECT 1 FROM ledger WHERE id = ? AND wallet_id = ?').get(opId, w.id)) {
      throw new HttpError(404, 'no_operation', 'Opération introuvable');
    }
    // Double envoi (double clic, réseau lent) : le même texte en attente n'est pas enregistré deux fois.
    const same = db
      .prepare("SELECT id FROM reports WHERE user_id = ? AND status = 'open' AND category = ? AND message = ? AND COALESCE(ledger_id, 0) = ?")
      .get(user.id, cat, text, opId ?? 0);
    if (same) return { replayed: true, report: view(db.prepare(`${SELECT} WHERE r.id = ?`).get(same.id)) };
    const open = db.prepare("SELECT COUNT(*) AS n FROM reports WHERE user_id = ? AND status = 'open'").get(user.id).n;
    if (open >= MAX_OPEN_REPORTS) {
      throw new HttpError(409, 'too_many_reports', `Vous avez déjà ${open} signalements en attente de réponse. Attendez la réponse du gérant avant d’en envoyer un autre.`);
    }
    const r = db
      .prepare('INSERT INTO reports (user_id, category, ledger_id, message, created_at) VALUES (?,?,?,?,?)')
      .run(user.id, cat, opId, text, ctx.now());
    const id = Number(r.lastInsertRowid);
    audit(ctx, { actorId: user.id, action: 'report_created', target: String(id), ip, details: { category: cat } });
    return { replayed: false, report: view(db.prepare(`${SELECT} WHERE r.id = ?`).get(id)) };
  });
}

export function customerReports(ctx, user) {
  return ctx.db.prepare(`${SELECT} WHERE r.user_id = ? ORDER BY r.id DESC LIMIT 30`).all(user.id).map(view);
}

// ------------------------------------------------------------------ côté gestion
export function openReportsCount(ctx) {
  return ctx.db.prepare("SELECT COUNT(*) AS n FROM reports WHERE status = 'open'").get().n;
}

export function listReports(ctx, { status, limit = 100 } = {}) {
  if (status !== undefined && status !== 'open' && status !== 'closed') throw new HttpError(400, 'bad_status', 'Statut inconnu');
  const lim = Math.min(Math.max(Number(limit) || 100, 1), 200);
  const rows = ctx.db
    .prepare(
      `SELECT r.*, u.name AS customer, u.phone, cb.name AS closed_by_name,
              l.kind AS op_kind, l.amount AS op_amount, l.created_at AS op_at, s.name AS op_station
         FROM reports r JOIN users u ON u.id = r.user_id LEFT JOIN users cb ON cb.id = r.closed_by
         LEFT JOIN ledger l ON l.id = r.ledger_id LEFT JOIN stations s ON s.id = l.station_id
        WHERE (? IS NULL OR r.status = ?)
        ORDER BY (r.status = 'open') DESC, CASE WHEN r.status = 'open' THEN r.id END ASC, r.id DESC LIMIT ?`,
    )
    .all(status ?? null, status ?? null, lim); // à traiter : les plus anciens d'abord ; traités : les plus récents d'abord
  return rows.map((r) => ({ ...view(r), customer: r.customer, phone: r.phone, answeredBy: r.closed_by_name ?? null }));
}

export function answerReport(ctx, actor, id, response, ip) {
  const text = cleanText(response, { min: 3, max: 500, multiline: true, label: 'Réponse' });
  return tx(ctx.db, () => {
    const { db } = ctx;
    const r = db.prepare('SELECT id, user_id, category, status FROM reports WHERE id = ?').get(id);
    if (!r) throw new HttpError(404, 'no_report', 'Signalement introuvable');
    if (r.status !== 'open') throw new HttpError(409, 'report_closed', 'Ce signalement a déjà reçu une réponse.');
    const u = db
      .prepare("UPDATE reports SET status = 'closed', response = ?, closed_at = ?, closed_by = ? WHERE id = ? AND status = 'open'")
      .run(text, ctx.now(), actor.id, r.id);
    if (u.changes !== 1) throw new HttpError(409, 'report_closed', 'Ce signalement a déjà reçu une réponse.');
    audit(ctx, { actorId: actor.id, action: 'report_answered', target: String(r.id), ip, details: { category: r.category } });
    notify(ctx, r.user_id, {
      kind: 'report', title: 'Réponse à votre signalement',
      body: `Votre signalement (${REPORT_CATEGORIES[r.category].noun}) a reçu une réponse. Ouvrez « Signaler un problème » pour la lire.`, ref: `report:${r.id}`,
    });
    return { id: r.id, status: 'closed' };
  });
}
