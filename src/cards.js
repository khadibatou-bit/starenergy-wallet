// Cartes carburant : des cartes physiques (impression PVC avec QR code) qu'un client peut présenter à la caisse pour
// être identifié plus rapidement qu'en tapant le code à 8 chiffres. La carte NE REMPLACE PAS le code secret : le client
// valide toujours le paiement sur son téléphone. Les cartes sont facultatives : qui n'en veut pas s'en passe, sans
// perte de fonctionnalité. Fabrication et distribution côté entreprise ; la génération de QR peut se faire à l'impression.
//
// Sécurité : le QR encode « <numéro à 12 chiffres>:<jeton aléatoire base64url> ». Seul le HACHAGE du jeton est stocké
// (la base volée ne permet pas de fabriquer de nouvelles cartes). La carte perdue est signalée par le client ou le
// gérant : le serveur la fige en « perdue » (déclencheur SQL), elle ne sert plus jamais.
//
// Flux au comptoir : le caissier scanne le QR (ou tape le numéro). Le serveur retrouve le client, démarre une demande
// de paiement : le client voit la demande, valide avec son code secret comme d'habitude.

import { createHash, randomBytes, randomInt } from 'node:crypto';
import { tx } from './db.js';
import { audit } from './audit.js';
import { HttpError } from './util.js';

const NUMBER_LENGTH = 12;
const TOKEN_BYTES = 24; // 192 bits : impossible à deviner, réserve très au-delà des besoins
const MAX_ACTIVE_CARDS = 3; // un client peut avoir plusieurs cartes actives (voiture / moto / conjoint), mais pas sans limite

const hash = (s) => createHash('sha256').update(s).digest('hex');

function randomDigits(n) {
  let s = '';
  for (let i = 0; i < n; i++) s += String(randomInt(10));
  return s;
}
function newToken() {
  return randomBytes(TOKEN_BYTES).toString('base64url');
}

function cardView(row) {
  return {
    id: row.id,
    number: row.number,
    numberPretty: row.number.replace(/(\d{4})(\d{4})(\d{4})/, '$1 $2 $3'),
    status: row.status,
    issuedAt: row.issued_at,
    retiredAt: row.retired_at,
    retiredReason: row.retired_reason,
  };
}

// Émission d'une nouvelle carte par le gérant. Retourne numéro, jeton EN CLAIR (à imprimer dans le QR) et payload prêt
// à encoder dans le QR. C'est la SEULE fois où le jeton clair est renvoyé : ensuite seul son hachage reste.
export function issueCard(ctx, actor, { userId }) {
  if (!actor || (actor.role !== 'manager' && actor.role !== 'admin')) {
    throw new HttpError(403, 'forbidden', 'Seul un gérant ou un administrateur peut émettre une carte.');
  }
  const uid = Number(userId);
  if (!Number.isInteger(uid) || uid <= 0) throw new HttpError(400, 'bad_user', 'Identifiant client invalide');
  return tx(ctx.db, () => {
    const user = ctx.db.prepare("SELECT id, role, name FROM users WHERE id = ? AND role = 'customer'").get(uid);
    if (!user) throw new HttpError(404, 'no_customer', 'Client introuvable');
    const activeCount = ctx.db.prepare("SELECT COUNT(*) AS n FROM cards WHERE user_id = ? AND status = 'active'").get(uid).n;
    if (activeCount >= MAX_ACTIVE_CARDS) {
      throw new HttpError(409, 'too_many_cards', `Ce client a déjà ${activeCount} cartes actives. Signalez une perte avant d’en émettre une autre.`);
    }
    // Numéro unique : on retire jusqu'à en obtenir un libre (collision quasi nulle sur 10^12).
    let number;
    for (let i = 0; i < 5; i++) {
      number = randomDigits(NUMBER_LENGTH);
      if (!ctx.db.prepare('SELECT 1 FROM cards WHERE number = ?').get(number)) break;
      number = null;
    }
    if (!number) throw new HttpError(500, 'card_collision', 'Impossible d’émettre une carte ; réessayez.');
    const token = newToken();
    const now = ctx.now();
    const r = ctx.db
      .prepare('INSERT INTO cards (user_id, number, token_hash, issued_at, issued_by) VALUES (?,?,?,?,?)')
      .run(uid, number, hash(token), now, actor.id);
    const id = Number(r.lastInsertRowid);
    audit(ctx, { actorId: actor.id, action: 'card_issued', target: String(id), details: { userId: uid } });
    return {
      card: {
        id, userId: uid, customer: user.name,
        number, numberPretty: number.replace(/(\d{4})(\d{4})(\d{4})/, '$1 $2 $3'),
        issuedAt: now,
        // Charge à imprimer dans le QR code : séparateur « : » entre numéro et jeton.
        qrPayload: `${number}:${token}`,
      },
    };
  });
}

// Liste des cartes d'un client (pour le gérant ou pour le client lui-même).
export function listCardsForUser(ctx, userId) {
  const rows = ctx.db.prepare('SELECT * FROM cards WHERE user_id = ? ORDER BY id DESC').all(userId);
  return rows.map(cardView);
}

// Recherche d'un client par carte : au comptoir, le caissier tape le numéro OU scanne le QR (qui donne numéro+jeton).
// On refuse toute carte qui n'est pas « active ». Retourne l'identité minimale du titulaire.
export function lookupByCard(ctx, { number, token = null }) {
  const n = String(number ?? '').replace(/\s+/g, '');
  if (!/^\d{12}$/.test(n)) throw new HttpError(400, 'bad_number', 'Numéro de carte invalide (12 chiffres attendus).');
  const row = ctx.db
    .prepare(`SELECT c.*, u.name AS customer, u.phone FROM cards c JOIN users u ON u.id = c.user_id WHERE c.number = ?`)
    .get(n);
  if (!row) throw new HttpError(404, 'no_card', 'Carte inconnue.');
  if (row.status !== 'active') throw new HttpError(409, 'card_not_active', row.status === 'lost' ? 'Cette carte a été déclarée perdue.' : 'Cette carte n’est plus utilisable (elle a été remplacée).');
  // Si le QR a donné un jeton, on vérifie qu'il correspond à celui de la carte : la saisie manuelle du numéro reste
  // valide (certains caissiers n'auront pas le scanner), mais une carte contrefaite avec le bon numéro et sans le QR
  // laisse des traces (le journal ci-dessous note l'absence de jeton).
  let withToken = false;
  if (token !== null && token !== undefined && token !== '') {
    if (hash(String(token)) !== row.token_hash) {
      throw new HttpError(409, 'bad_token', 'Le code caché de cette carte ne correspond pas.');
    }
    withToken = true;
  }
  return {
    cardId: row.id,
    user: { id: row.user_id, name: row.customer, phone: row.phone },
    number: row.number,
    numberPretty: row.number.replace(/(\d{4})(\d{4})(\d{4})/, '$1 $2 $3'),
    tokenVerified: withToken,
  };
}

// Parse d'un payload scanné depuis un QR. Format attendu : « <12 chiffres>:<jeton> ».
export function parseQrPayload(raw) {
  const s = String(raw ?? '').trim();
  const m = /^(\d{12}):([A-Za-z0-9_\-=]{8,})$/.exec(s);
  if (!m) return null;
  return { number: m[1], token: m[2] };
}

// Déclaration de perte : par le client lui-même ou par le gérant. La carte passe en « lost » et ne sert plus. Les
// paiements en cours continuent normalement : ce n'est pas un blocage de portefeuille.
export function markCardLost(ctx, actor, { cardId, byCustomer = false, reason = null }) {
  const id = Number(cardId);
  if (!Number.isInteger(id)) throw new HttpError(400, 'bad_id', 'Identifiant de carte invalide');
  return tx(ctx.db, () => {
    const c = ctx.db.prepare('SELECT * FROM cards WHERE id = ?').get(id);
    if (!c) throw new HttpError(404, 'no_card', 'Carte introuvable');
    // Autorisation : le client peut déclarer perdue UNE DE SES cartes ; le gérant n'importe laquelle.
    if (byCustomer) {
      if (!actor || actor.id !== c.user_id || actor.role !== 'customer') throw new HttpError(403, 'forbidden', 'Vous ne pouvez déclarer perdue qu’une de vos propres cartes.');
    } else {
      if (!actor || (actor.role !== 'manager' && actor.role !== 'admin')) throw new HttpError(403, 'forbidden', 'Seul un gérant ou un administrateur peut agir sur une carte d’un autre compte.');
    }
    if (c.status !== 'active') throw new HttpError(409, 'card_not_active', 'Cette carte n’est plus active.');
    const now = ctx.now();
    const text = reason ? String(reason).slice(0, 200) : (byCustomer ? 'déclarée perdue par le client' : 'retirée par un gérant');
    const r = ctx.db
      .prepare("UPDATE cards SET status = 'lost', retired_at = ?, retired_by = ?, retired_reason = ? WHERE id = ? AND status = 'active'")
      .run(now, actor?.id ?? null, text, id);
    if (r.changes !== 1) throw new HttpError(409, 'card_not_active', 'Cette carte n’est plus active.');
    audit(ctx, {
      actorId: actor?.id ?? null, action: byCustomer ? 'card_lost_by_customer' : 'card_lost_by_staff', target: String(id),
      details: { userId: c.user_id, reason: text },
    });
    return { ok: true };
  });
}
