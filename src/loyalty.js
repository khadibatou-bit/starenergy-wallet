// Fidélité : les points gagnés à chaque paiement s'échangent contre un BON à présenter à la caisse (un lavage, une
// boisson…). Un bon n'est jamais de l'argent : il ne crédite aucun solde, et la récompense est remise en nature par le
// caissier. L'échange retire les points ; le contrôle d'intégrité vérifie
//     points du portefeuille = points gagnés (journal) − coût des bons non annulés.
// Qui fait quoi : l'administrateur tient le catalogue, le client échange, le caissier valide le bon, le gérant peut
// annuler un bon encore actif (les points sont alors rendus).
import { randomInt } from 'node:crypto';
import { tx } from './db.js';
import { audit } from './audit.js';
import { notify } from './notify.js';
import { HttpError, cleanKey, cleanName, cleanText, shortName } from './util.js';

const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // sans I, L, O, 0, 1 : aucune confusion à la lecture ni à la saisie
const CODE_LEN = 8;
const CODE_RE = new RegExp(`^[${ALPHABET}]{${CODE_LEN}}$`);

export const formatVoucherCode = (c) => `${c.slice(0, 4)}-${c.slice(4)}`;

export function normalizeVoucherCode(input) {
  if (typeof input !== 'string') return null;
  const s = input.toUpperCase().replace(/[\s_-]/g, '');
  return CODE_RE.test(s) ? s : null;
}

function newVoucherCode() {
  let s = '';
  for (let i = 0; i < CODE_LEN; i++) s += ALPHABET[randomInt(ALPHABET.length)];
  return s;
}

const badVoucher = (message = 'Bon introuvable') => new HttpError(404, 'bad_voucher', message);

function effectiveStatus(ctx, v) {
  return v.status === 'active' && v.expires_at <= ctx.now() ? 'expired' : v.status;
}

function voucherView(ctx, v) {
  const status = effectiveStatus(ctx, v);
  return {
    id: v.id, reward: v.reward_name, cost: v.points_cost, status,
    code: status === 'active' ? formatVoucherCode(v.code) : null, // le code n'a plus d'intérêt une fois le bon utilisé, annulé ou expiré
    createdAt: v.created_at, expiresAt: v.expires_at, usedAt: v.used_at ?? null,
  };
}

const fmtDate = (ms) => new Date(ms).toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', timeZone: 'Africa/Dakar' });

// ------------------------------------------------------------------ catalogue (administrateur)
function parseCost(value) {
  const n = typeof value === 'string' && /^[0-9]{1,6}$/.test(value.trim()) ? Number(value.trim()) : value;
  if (!Number.isSafeInteger(n) || n < 1 || n > 100_000) throw new HttpError(400, 'bad_cost', 'Coût en points invalide (nombre entier de 1 à 100 000)');
  return n;
}

function parseReward(body) {
  return {
    name: cleanName(body.name),
    description: cleanText(body.description, { max: 120, label: 'Description' }) || null,
    cost: parseCost(body.cost),
  };
}

export function createReward(ctx, actor, body) {
  const r = parseReward(body);
  const row = ctx.db
    .prepare('INSERT INTO rewards (name, description, cost_points, created_at, created_by) VALUES (?,?,?,?,?)')
    .run(r.name, r.description, r.cost, ctx.now(), actor.id);
  const id = Number(row.lastInsertRowid);
  audit(ctx, { actorId: actor.id, action: 'reward_created', target: String(id), details: { reward: r.name, points: r.cost } });
  return { id, name: r.name, description: r.description, cost: r.cost, active: true };
}

// Modifier le catalogue ne change jamais un bon déjà émis (nom et coût sont recopiés dans le bon).
export function updateReward(ctx, actor, id, body) {
  const r = parseReward(body);
  if (typeof body.active !== 'boolean') throw new HttpError(400, 'bad_status', 'Indiquez si la récompense est proposée ou non');
  const res = ctx.db
    .prepare('UPDATE rewards SET name = ?, description = ?, cost_points = ?, active = ? WHERE id = ?')
    .run(r.name, r.description, r.cost, body.active ? 1 : 0, id);
  if (res.changes !== 1) throw new HttpError(404, 'no_reward', 'Récompense introuvable');
  audit(ctx, { actorId: actor.id, action: 'reward_updated', target: String(id), details: { reward: r.name, points: r.cost, status: body.active ? 'proposée' : 'retirée' } });
  return { id, name: r.name, description: r.description, cost: r.cost, active: body.active };
}

export function listRewardsAdmin(ctx) {
  return ctx.db
    .prepare(
      `SELECT r.id, r.name, r.description, r.cost_points AS cost, r.active,
              (SELECT COUNT(*) FROM vouchers v WHERE v.reward_id = r.id) AS issued
         FROM rewards r ORDER BY r.active DESC, r.cost_points, r.name`,
    )
    .all()
    .map((r) => ({ ...r, active: !!r.active }));
}

// ------------------------------------------------------------------ côté client
export function customerRewards(ctx, user) {
  const { db } = ctx;
  const w = db.prepare('SELECT id, points, status FROM wallets WHERE user_id = ?').get(user.id);
  if (!w) throw new HttpError(404, 'no_wallet', 'Portefeuille introuvable');
  const rewards = db
    .prepare('SELECT id, name, description, cost_points FROM rewards WHERE active = 1 ORDER BY cost_points, name')
    .all()
    .map((r) => ({ id: r.id, name: r.name, description: r.description, cost: r.cost_points, affordable: w.points >= r.cost_points }));
  const vouchers = db
    .prepare('SELECT * FROM vouchers WHERE wallet_id = ? ORDER BY id DESC LIMIT 20')
    .all(w.id)
    .map((v) => voucherView(ctx, v));
  return { points: w.points, status: w.status, validDays: ctx.cfg.voucherValidDays, rewards, vouchers };
}

export function redeemReward(ctx, user, rewardId, { key, ip }) {
  const { db, cfg } = ctx;
  const idem = cleanKey(key, user.id);
  return tx(db, () => {
    const now = ctx.now();
    const w = db.prepare('SELECT id, points, status FROM wallets WHERE user_id = ?').get(user.id);
    if (!w) throw new HttpError(404, 'no_wallet', 'Portefeuille introuvable');
    // Même clé = même opération (double clic, réseau lent) : on renvoie le bon déjà émis, sans retirer de points une 2e fois.
    const prev = db.prepare('SELECT * FROM vouchers WHERE idempotency_key = ?').get(idem);
    if (prev) {
      if (prev.wallet_id !== w.id || prev.reward_id !== rewardId) throw new HttpError(409, 'key_reuse', 'Clé déjà utilisée pour une autre opération');
      return { replayed: true, voucher: voucherView(ctx, prev), points: w.points };
    }
    if (w.status !== 'active') throw new HttpError(409, 'wallet_blocked', 'Portefeuille bloqué : adressez-vous à la station');
    const reward = db.prepare('SELECT * FROM rewards WHERE id = ? AND active = 1').get(rewardId);
    if (!reward) throw new HttpError(404, 'reward_unavailable', 'Cette récompense n’est plus proposée');
    const open = db.prepare("SELECT COUNT(*) AS n FROM vouchers WHERE wallet_id = ? AND status = 'active' AND expires_at > ?").get(w.id, now).n;
    if (open >= cfg.voucherMaxActive) {
      throw new HttpError(409, 'too_many_vouchers', `Vous avez déjà ${open} bons à utiliser. Utilisez-en un avant d’en demander un autre.`);
    }
    if (w.points < reward.cost_points) {
      throw new HttpError(409, 'not_enough_points', `Il vous manque ${reward.cost_points - w.points} point${reward.cost_points - w.points > 1 ? 's' : ''} pour cette récompense.`);
    }
    const spent = db.prepare('UPDATE wallets SET points = points - ? WHERE id = ? AND points >= ?').run(reward.cost_points, w.id, reward.cost_points);
    if (spent.changes !== 1) throw new HttpError(409, 'not_enough_points', 'Points insuffisants');
    const expiresAt = now + cfg.voucherValidDays * 86_400_000;
    let id = null;
    let code = '';
    for (let i = 0; i < 10 && id === null; i++) {
      code = newVoucherCode();
      try {
        const r = db
          .prepare(
            `INSERT INTO vouchers (wallet_id, reward_id, reward_name, points_cost, code, status, expires_at, created_at, idempotency_key)
             VALUES (?,?,?,?,?,'active',?,?,?)`,
          )
          .run(w.id, reward.id, reward.name, reward.cost_points, code, expiresAt, now, idem);
        id = Number(r.lastInsertRowid);
      } catch (e) {
        if (!/UNIQUE/i.test(String(e.message)) || /idempotency_key/.test(String(e.message))) throw e; // seul un code déjà pris justifie un nouvel essai
      }
    }
    if (id === null) throw new HttpError(503, 'busy', 'Réessayez dans un instant');
    audit(ctx, { actorId: user.id, action: 'voucher_issued', target: String(id), ip, details: { reward: reward.name, points: reward.cost_points } });
    notify(ctx, user.id, {
      kind: 'reward', title: 'Bon de fidélité',
      body: `${reward.name} : présentez le code ${formatVoucherCode(code)} à la caisse avant le ${fmtDate(expiresAt)}.`, ref: `voucher:${id}`,
    });
    return { replayed: false, voucher: voucherView(ctx, db.prepare('SELECT * FROM vouchers WHERE id = ?').get(id)), points: w.points - reward.cost_points };
  });
}

// ------------------------------------------------------------------ côté caisse
function loadByCode(ctx, code) {
  const c = normalizeVoucherCode(code);
  if (!c) throw badVoucher('Code de bon invalide : 8 lettres et chiffres');
  const v = ctx.db
    .prepare(
      `SELECT v.*, w.status AS wallet_status, w.user_id AS customer_id, u.name AS customer
         FROM vouchers v JOIN wallets w ON w.id = v.wallet_id JOIN users u ON u.id = w.user_id WHERE v.code = ?`,
    )
    .get(c);
  if (!v) throw badVoucher();
  return v;
}

function whyUnusable(ctx, v) {
  const s = effectiveStatus(ctx, v);
  if (s === 'used') return { code: 'voucher_used', message: 'Ce bon a déjà été utilisé.' };
  if (s === 'cancelled') return { code: 'voucher_cancelled', message: 'Ce bon a été annulé.' };
  if (s === 'expired') return { code: 'voucher_expired', message: 'Ce bon a expiré.' };
  if (v.wallet_status !== 'active') return { code: 'wallet_blocked', message: 'Portefeuille bloqué : ne remettez pas la récompense.' };
  return null;
}

// Vérification avant de remettre la récompense : montre ce qu'il faut remettre et à qui, sans rien modifier.
export function lookupVoucher(ctx, code) {
  const v = loadByCode(ctx, code);
  const why = whyUnusable(ctx, v);
  return {
    code: formatVoucherCode(v.code), reward: v.reward_name, customer: shortName(v.customer), status: effectiveStatus(ctx, v),
    expiresAt: v.expires_at, usable: !why, reason: why ? why.message : null,
  };
}

export function useVoucher(ctx, actor, code, ip) {
  return tx(ctx.db, () => {
    const v = loadByCode(ctx, code);
    const why = whyUnusable(ctx, v);
    if (why) throw new HttpError(409, why.code, why.message);
    const r = ctx.db
      .prepare("UPDATE vouchers SET status = 'used', used_at = ?, used_station_id = ?, used_by = ? WHERE id = ? AND status = 'active'")
      .run(ctx.now(), actor.station_id ?? null, actor.id, v.id);
    if (r.changes !== 1) throw new HttpError(409, 'voucher_used', 'Ce bon a déjà été utilisé.');
    audit(ctx, { actorId: actor.id, action: 'voucher_used', target: String(v.id), ip, details: { reward: v.reward_name } });
    notify(ctx, v.customer_id, { kind: 'reward', title: 'Bon utilisé', body: `Votre bon « ${v.reward_name} » a été utilisé en station. Merci de votre fidélité !`, ref: `voucher:${v.id}` });
    return { ok: true, reward: v.reward_name, customer: shortName(v.customer) };
  });
}

// ------------------------------------------------------------------ côté gestion
const VOUCHER_STATUSES = ['active', 'used', 'cancelled', 'expired'];

export function listVouchers(ctx, { status, limit = 100 } = {}) {
  const lim = Math.min(Math.max(Number(limit) || 100, 1), 200);
  if (status !== undefined && !VOUCHER_STATUSES.includes(status)) throw new HttpError(400, 'bad_status', 'Statut inconnu');
  // « expiré » se calcule à partir de la date : on lit plus large quand un filtre est demandé, puis on coupe.
  const rows = ctx.db
    .prepare(
      `SELECT v.id, v.reward_name, v.points_cost, v.status, v.code, v.created_at, v.expires_at, v.used_at, u.name AS customer,
              u.phone, s.name AS station
         FROM vouchers v JOIN wallets w ON w.id = v.wallet_id JOIN users u ON u.id = w.user_id
         LEFT JOIN stations s ON s.id = v.used_station_id
        ORDER BY v.id DESC LIMIT ?`,
    )
    .all(status ? 1000 : lim);
  return rows
    .map((v) => ({
      id: v.id, reward: v.reward_name, cost: v.points_cost, status: effectiveStatus(ctx, v), customer: v.customer, phone: v.phone,
      codeHint: `••••-${v.code.slice(4)}`, // le gérant reconnaît le bon sans pouvoir s'en servir
      createdAt: v.created_at, expiresAt: v.expires_at, usedAt: v.used_at ?? null, station: v.station ?? null,
    }))
    .filter((v) => !status || v.status === status)
    .slice(0, lim);
}

export function cancelVoucher(ctx, actor, id, reason, ip) {
  const why = String(reason ?? '').replace(/[\u0000-\u001f]/g, ' ').trim();
  if (why.length < 3 || why.length > 200) throw new HttpError(400, 'bad_reason', 'Indiquez un motif (3 à 200 caractères)');
  return tx(ctx.db, () => {
    const v = ctx.db.prepare('SELECT v.*, w.user_id AS customer_id FROM vouchers v JOIN wallets w ON w.id = v.wallet_id WHERE v.id = ?').get(id);
    if (!v) throw new HttpError(404, 'no_voucher', 'Bon introuvable');
    if (v.status !== 'active') throw new HttpError(409, 'voucher_not_active', 'Ce bon a déjà été utilisé ou annulé : on ne peut plus l’annuler.');
    const r = ctx.db.prepare("UPDATE vouchers SET status = 'cancelled', cancelled_at = ?, cancelled_by = ? WHERE id = ? AND status = 'active'").run(ctx.now(), actor.id, v.id);
    if (r.changes !== 1) throw new HttpError(409, 'voucher_not_active', 'Ce bon a déjà été utilisé ou annulé.');
    ctx.db.prepare('UPDATE wallets SET points = points + ? WHERE id = ?').run(v.points_cost, v.wallet_id);
    audit(ctx, { actorId: actor.id, action: 'voucher_cancelled', target: String(v.id), ip, details: { reward: v.reward_name, points: v.points_cost, reason: why } });
    notify(ctx, v.customer_id, { kind: 'reward', title: 'Bon annulé', body: `Votre bon « ${v.reward_name} » a été annulé : ${v.points_cost} points vous ont été rendus.`, ref: `voucher:${v.id}` });
    return { id: v.id, status: 'cancelled', pointsReturned: v.points_cost };
  });
}
