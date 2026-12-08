// Comptes : clients (créés au comptoir), personnel, stations, état des portefeuilles.
import { tx } from './db.js';
import { audit } from './audit.js';
import { notify } from './notify.js';
import { HttpError, cleanName, cleanText, dayStart, isPrivileged, maskPhone, normalizePhone } from './util.js';
import {
  clearAttemptsFor, confirmSecret, createSession, destroyOtherSessions, destroyUserSessions, hashSecret, randomActivationCode, validatePassword, validatePin,
} from './auth.js';

function isUniqueError(e) {
  return /UNIQUE/i.test(String(e?.message));
}

export function getUser(ctx, id) {
  return ctx.db.prepare('SELECT * FROM users WHERE id = ?').get(id);
}

// ---------------------------------------------------------------- stations
export function listStations(ctx) {
  return ctx.db.prepare('SELECT id, code, name, active, address, phone, hours, lat, lng FROM stations ORDER BY id').all();
}

// Liste montrée aux clients (« Nos stations ») : uniquement ce qui sert à s'y rendre.
export function listPublicStations(ctx) {
  return ctx.db.prepare('SELECT id, name, address, phone, hours, lat, lng FROM stations WHERE active = 1 ORDER BY name').all();
}

function coordinate(value, { min, max, label }) {
  if (value === undefined || value === null || value === '') return null;
  const n = typeof value === 'string' && /^-?[0-9]{1,3}([.,][0-9]{1,8})?$/.test(value.trim()) ? Number(value.trim().replace(',', '.')) : value;
  if (typeof n !== 'number' || !Number.isFinite(n) || n < min || n > max) throw new HttpError(400, 'bad_coordinates', `${label} invalide (entre ${min} et ${max})`);
  return Math.round(n * 1e6) / 1e6;
}

// Fiche d'une station : tout est facultatif. Les coordonnées vont par paire (les deux ou aucune).
function parseStationProfile(p = {}) {
  const lat = coordinate(p.lat, { min: -90, max: 90, label: 'Latitude' });
  const lng = coordinate(p.lng, { min: -180, max: 180, label: 'Longitude' });
  if ((lat === null) !== (lng === null)) throw new HttpError(400, 'bad_coordinates', 'Indiquez la latitude et la longitude, ou aucune des deux');
  let phone = null;
  if (p.phone !== undefined && p.phone !== null && String(p.phone).trim() !== '') {
    phone = cleanText(p.phone, { max: 20, label: 'Téléphone' });
    if (!/^[0-9 .()+-]{6,20}$/.test(phone) || phone.replace(/\D/g, '').length < 6) {
      throw new HttpError(400, 'bad_phone', 'Téléphone de la station invalide');
    }
  }
  return {
    address: cleanText(p.address, { max: 120, label: 'Adresse' }) || null,
    hours: cleanText(p.hours, { max: 80, label: 'Horaires' }) || null,
    phone, lat, lng,
  };
}

export function createStation(ctx, actor, { code, name, ...profile }) {
  const c = String(code ?? '').trim().toUpperCase();
  if (!/^[A-Z0-9_-]{2,20}$/.test(c)) throw new HttpError(400, 'bad_code', 'Code station invalide (2 à 20 lettres/chiffres)');
  const n = cleanName(name);
  const p = parseStationProfile(profile);
  try {
    const r = ctx.db
      .prepare('INSERT INTO stations (code, name, address, phone, hours, lat, lng) VALUES (?,?,?,?,?,?,?)')
      .run(c, n, p.address, p.phone, p.hours, p.lat, p.lng);
    audit(ctx, { actorId: actor?.id ?? null, action: 'station_created', target: c });
    return { id: Number(r.lastInsertRowid), code: c, name: n, ...p };
  } catch (e) {
    if (isUniqueError(e)) throw new HttpError(409, 'station_exists', 'Ce code de station existe déjà');
    throw e;
  }
}

// Mise à jour de la fiche (nom, adresse, téléphone, horaires, position). Le code d'une station ne change jamais.
export function updateStation(ctx, actor, id, { name, ...profile }) {
  const n = cleanName(name);
  const p = parseStationProfile(profile);
  const r = ctx.db
    .prepare('UPDATE stations SET name = ?, address = ?, phone = ?, hours = ?, lat = ?, lng = ? WHERE id = ?')
    .run(n, p.address, p.phone, p.hours, p.lat, p.lng, id);
  if (r.changes !== 1) throw new HttpError(404, 'no_station', 'Station introuvable');
  audit(ctx, { actorId: actor.id, action: 'station_updated', target: String(id) });
  return { id, name: n, ...p };
}

// Inscription libre : le client crée lui-même son compte depuis l'écran de connexion. Il saisit son numéro, son nom et
// un code secret à 6 chiffres. Aucun caissier n'est impliqué. À la différence d'un compte créé au comptoir, il n'y a pas
// de vérification d'identité : l'adoption est libre, la confiance s'acquiert à l'usage (le solde ne sert que dans les
// stations de l'entreprise, aucun transfert à un tiers n'est possible).
export async function registerCustomer(ctx, { phone, name, pin, ip, ua }) {
  const p = normalizePhone(phone);
  const n = cleanName(name);
  validatePin(pin); // mêmes règles que pour l'activation : 6 chiffres, pas de suite simple
  const hash = await hashSecret(pin);
  const now = ctx.now();
  return tx(ctx.db, () => {
    if (ctx.db.prepare('SELECT 1 FROM users WHERE phone = ?').get(p)) {
      throw new HttpError(409, 'phone_exists', 'Ce numéro a déjà un compte. Connectez-vous. Si vous avez oublié votre code secret, présentez-vous à la station avec une pièce d’identité.');
    }
    const u = ctx.db
      .prepare(
        `INSERT INTO users (role, phone, name, secret_hash, created_at, created_by)
         VALUES ('customer', ?, ?, ?, ?, NULL)`,
      )
      .run(p, n, hash, now);
    const userId = Number(u.lastInsertRowid);
    ctx.db.prepare('INSERT INTO wallets (user_id, created_at) VALUES (?, ?)').run(userId, now);
    audit(ctx, { actorId: userId, action: 'customer_self_registered', target: String(userId), ip });
    const fresh = ctx.db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
    const session = createSession(ctx, fresh, { ip, ua });
    return { user: { id: userId, role: 'customer', phone: p, name: n, station_id: null }, session };
  });
}

// Le caissier crée le compte du client au comptoir et lui remet un code d'activation (8 chiffres, 72 h).
export async function createCustomer(ctx, actor, { phone, name, ip }) {
  const p = normalizePhone(phone);
  const n = cleanName(name);
  const code = randomActivationCode();
  const hash = await hashSecret(code);
  const now = ctx.now();
  const expires = now + ctx.cfg.activationTtlHours * 3_600_000;
  return tx(ctx.db, () => {
    if (ctx.db.prepare('SELECT 1 FROM users WHERE phone = ?').get(p)) {
      throw new HttpError(409, 'phone_exists', "Ce numéro a déjà un compte. En cas de code oublié, demandez au gérant.");
    }
    // Limite quotidienne par membre du personnel : on ne peut pas fabriquer des comptes en série.
    const today = ctx.db
      .prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'customer' AND created_by = ? AND created_at >= ?")
      .get(actor.id, dayStart(now)).n;
    if (today >= ctx.cfg.customerCreateDaily) {
      throw new HttpError(409, 'daily_limit', `Limite de ${ctx.cfg.customerCreateDaily} créations de comptes par jour atteinte. Demandez au gérant.`);
    }
    const u = ctx.db
      .prepare(
        `INSERT INTO users (role, phone, name, activation_hash, activation_expires, created_at, created_by)
         VALUES ('customer', ?, ?, ?, ?, ?, ?)`,
      )
      .run(p, n, hash, expires, now, actor.id);
    const userId = Number(u.lastInsertRowid);
    ctx.db.prepare('INSERT INTO wallets (user_id, created_at) VALUES (?, ?)').run(userId, now);
    audit(ctx, { actorId: actor.id, action: 'customer_created', target: String(userId), ip });
    return { id: userId, name: n, phone: p, activationCode: code, activationExpires: expires };
  });
}

// Nouveau code d'activation (code secret oublié) : réservé au gérant, après vérification d'identité au comptoir.
// Secours : le poivre des codes secrets est perdu (ou a fuité). Plus aucun code ne peut être vérifié : on les efface TOUS.
//  - le personnel actif reçoit un nouveau code d'activation (à remettre en main propre, affiché une seule fois) ;
//  - les clients n'ont plus de code secret : le gérant leur donne un code d'activation depuis l'écran « Clients » (« Code oublié »).
// À lancer seulement après avoir mis le NOUVEAU poivre dans .env, via « npm run seed -- --new-pepper --confirm=REINITIALISER ».
export async function resetAllSecrets(ctx) {
  const staff = ctx.db.prepare("SELECT id, name, phone, role FROM users WHERE role <> 'customer' AND active = 1").all();
  const expires = ctx.now() + ctx.cfg.activationTtlHours * 3_600_000;
  const issued = [];
  for (const s of staff) {
    const code = randomActivationCode();
    issued.push({ ...s, code, hash: await hashSecret(code) });
  }
  tx(ctx.db, () => {
    ctx.db.prepare("UPDATE users SET secret_hash = NULL, activation_hash = NULL, activation_expires = NULL WHERE role = 'customer'").run();
    for (const s of issued) {
      ctx.db.prepare('UPDATE users SET secret_hash = NULL, activation_hash = ?, activation_expires = ? WHERE id = ?').run(s.hash, expires, s.id);
    }
    ctx.db.prepare('DELETE FROM sessions').run();
    ctx.db.prepare('DELETE FROM auth_attempts').run();
    audit(ctx, { action: 'ALERTE_tous_les_acces_reinitialises', details: { personnel: issued.length } });
  });
  return issued.map(({ hash, ...s }) => ({ ...s, activationCode: s.code, activationExpires: expires }));
}

export async function resetCustomerAccess(ctx, actor, userId, ip) {
  const code = randomActivationCode();
  const hash = await hashSecret(code);
  const expires = ctx.now() + ctx.cfg.activationTtlHours * 3_600_000;
  return tx(ctx.db, () => {
    const u = ctx.db.prepare("SELECT id, name, phone FROM users WHERE id = ? AND role = 'customer'").get(userId);
    if (!u) throw new HttpError(404, 'no_customer', 'Client introuvable');
    ctx.db
      .prepare('UPDATE users SET secret_hash = NULL, activation_hash = ?, activation_expires = ? WHERE id = ?')
      .run(hash, expires, u.id);
    destroyUserSessions(ctx, u.id);
    clearAttemptsFor(ctx, u.phone);
    audit(ctx, { actorId: actor.id, action: 'customer_access_reset', target: String(u.id), ip });
    return { id: u.id, name: u.name, phone: u.phone, activationCode: code, activationExpires: expires };
  });
}

// Portefeuille bloqué : plus de code de paiement, plus de demande à approuver. On annule donc ce qui était en cours.
function cancelWalletPending(ctx, walletId) {
  ctx.db.prepare("UPDATE pay_codes SET status = 'cancelled' WHERE wallet_id = ? AND status = 'active'").run(walletId);
  ctx.db.prepare("UPDATE payment_requests SET status = 'cancelled', decided_at = ? WHERE wallet_id = ? AND status = 'awaiting'").run(ctx.now(), walletId);
}

export function setWalletStatus(ctx, actor, userId, status, ip) {
  if (!['active', 'blocked'].includes(status)) throw new HttpError(400, 'bad_status', 'Statut invalide');
  return tx(ctx.db, () => {
    const w = ctx.db
      .prepare("SELECT w.id, w.status FROM wallets w JOIN users u ON u.id = w.user_id WHERE w.user_id = ? AND u.role = 'customer'")
      .get(userId);
    if (!w) throw new HttpError(404, 'no_customer', 'Client introuvable');
    if (w.status !== status) {
      ctx.db
        .prepare('UPDATE wallets SET status = ?, blocked_by = ?, blocked_at = ? WHERE id = ?')
        .run(status, status === 'blocked' ? 'staff' : null, status === 'blocked' ? ctx.now() : null, w.id);
      if (status === 'blocked') {
        cancelWalletPending(ctx, w.id);
        destroyUserSessions(ctx, userId);
        notify(ctx, userId, { kind: 'security', title: 'Portefeuille bloqué', body: 'Votre portefeuille a été bloqué par la station. Présentez-vous au gérant avec une pièce d’identité.' });
      } else {
        notify(ctx, userId, { kind: 'security', title: 'Portefeuille débloqué', body: 'Votre portefeuille est de nouveau actif : vous pouvez payer et recharger.' });
      }
    }
    audit(ctx, { actorId: actor.id, action: status === 'blocked' ? 'wallet_blocked' : 'wallet_unblocked', target: String(userId), ip });
    return { userId, status };
  });
}

// Téléphone perdu ou volé : le client bloque lui-même son portefeuille, depuis un autre téléphone. Il doit saisir son code
// secret (une personne qui tient un téléphone resté connecté ne peut donc pas jouer avec ce bouton à l'insu du titulaire),
// et seul le gérant peut débloquer, après vérification d'identité au comptoir. Les autres connexions sont fermées.
export async function blockOwnWallet(ctx, user, { pin, ip, keepToken }) {
  await confirmSecret(ctx, user.id, pin, ip);
  return tx(ctx.db, () => {
    const w = ctx.db.prepare('SELECT id, status FROM wallets WHERE user_id = ?').get(user.id);
    if (!w) throw new HttpError(404, 'no_wallet', 'Portefeuille introuvable');
    if (w.status === 'blocked') return { status: 'blocked', already: true };
    ctx.db.prepare("UPDATE wallets SET status = 'blocked', blocked_by = 'customer', blocked_at = ? WHERE id = ?").run(ctx.now(), w.id);
    cancelWalletPending(ctx, w.id);
    destroyOtherSessions(ctx, user.id, keepToken);
    audit(ctx, { actorId: user.id, action: 'wallet_self_blocked', target: String(user.id), ip });
    notify(ctx, user.id, { kind: 'security', title: 'Portefeuille bloqué', body: 'Vous avez bloqué votre portefeuille. Pour le débloquer, présentez-vous à la station avec une pièce d’identité.' });
    return { status: 'blocked', already: false };
  });
}

// Recherche d'un client au comptoir : on ne montre que le strict nécessaire.
export function lookupCustomer(ctx, phone) {
  const p = normalizePhone(phone);
  const row = ctx.db
    .prepare(
      `SELECT u.id, u.name, u.phone, u.secret_hash, u.activation_hash, u.activation_expires, w.status
         FROM users u JOIN wallets w ON w.user_id = u.id WHERE u.phone = ? AND u.role = 'customer'`,
    )
    .get(p);
  if (!row) return { found: false };
  return {
    found: true,
    name: row.name,
    phone: maskPhone(row.phone),
    status: row.status,
    activated: !!row.secret_hash,
  };
}

// Recherche côté gérant (peut voir les soldes).
export function searchCustomers(ctx, q) {
  const term = String(q ?? '').trim();
  if (term.length < 2) return [];
  const like = `%${term.replace(/[%_\\]/g, (m) => `\\${m}`)}%`;
  return ctx.db
    .prepare(
      `SELECT u.id, u.name, u.phone, u.active, (u.secret_hash IS NOT NULL) AS activated, w.balance, w.points, w.status, w.blocked_by
         FROM users u JOIN wallets w ON w.user_id = u.id
        WHERE u.role = 'customer' AND (u.name LIKE ? ESCAPE '\\' OR u.phone LIKE ? ESCAPE '\\')
        ORDER BY u.name LIMIT 30`,
    )
    .all(like, like)
    .map((r) => ({ ...r, activated: !!r.activated, active: !!r.active }));
}

// ---------------------------------------------------------------- personnel
// Le mot de passe d'un compte du personnel n'est jamais choisi par celui qui le crée : on remet à la personne un code
// d'activation à usage unique (72 h), et c'est elle qui choisit son mot de passe en activant son compte.
// Seule exception : la ligne de commande sur le serveur (actor === null), pour les comptes de démonstration et les tests.
export async function createStaff(ctx, actor, { role, phone, name, password, stationId, ip }) {
  // actor === null : ligne de commande (script seed) ; sinon seul l'admin crée tous les rôles.
  const allowed = !actor || actor.role === 'admin' ? ['admin', 'manager', 'cashier'] : actor.role === 'manager' ? ['cashier'] : [];
  if (!allowed.includes(role)) throw new HttpError(403, 'forbidden', 'Vous ne pouvez pas créer ce type de compte');
  if (actor && password !== undefined && password !== null) {
    throw new HttpError(400, 'password_not_allowed', 'Le mot de passe est choisi par la personne elle-même, avec le code d’activation que vous lui remettez');
  }
  const p = normalizePhone(phone);
  const n = cleanName(name);
  let sid = stationId ?? null;
  if (sid !== null) {
    if (!Number.isInteger(sid) || !ctx.db.prepare('SELECT 1 FROM stations WHERE id = ? AND active = 1').get(sid)) {
      throw new HttpError(400, 'bad_station', 'Station inconnue');
    }
  }
  if (role === 'cashier' && sid === null) throw new HttpError(400, 'station_required', 'Une station est obligatoire pour un caissier');
  // Cloisonnement : un gérant est responsable d'UNE station et ne voit qu'elle. L'administrateur (rôle « siège »)
  // n'est rattaché à aucune station : il voit toutes les stations en lecture seule.
  if (role === 'manager' && sid === null) throw new HttpError(400, 'station_required', 'Une station est obligatoire pour un gérant');
  if (role === 'admin') sid = null;
  const now = ctx.now();
  let secretHash = null;
  let activationHash = null;
  let activationExpires = null;
  let code = null;
  if (!actor && typeof password === 'string') {
    validatePassword(password, p);
    secretHash = await hashSecret(password);
  } else {
    code = randomActivationCode();
    activationHash = await hashSecret(code);
    activationExpires = now + ctx.cfg.activationTtlHours * 3_600_000;
  }
  try {
    const r = ctx.db
      .prepare(
        `INSERT INTO users (role, phone, name, secret_hash, activation_hash, activation_expires, station_id, created_at, created_by)
         VALUES (?,?,?,?,?,?,?,?,?)`,
      )
      .run(role, p, n, secretHash, activationHash, activationExpires, sid, now, actor?.id ?? null);
    const id = Number(r.lastInsertRowid);
    audit(ctx, {
      actorId: actor?.id ?? null, target: String(id), ip, details: { role },
      action: isPrivileged(role) ? 'ALERTE_compte_privilegie_cree' : 'staff_created',
    });
    return { id, role, phone: p, name: n, stationId: sid, ...(code ? { activationCode: code, activationExpires } : {}) };
  } catch (e) {
    if (isUniqueError(e)) throw new HttpError(409, 'phone_exists', 'Ce numéro est déjà utilisé');
    throw e;
  }
}

// Code secret ou mot de passe oublié, ou code d'activation expiré : nouveau code d'activation, l'ancien accès est coupé.
// L'administrateur relance n'importe quel compte du personnel, le gérant seulement les caissiers.
// actor === null : ligne de commande sur le serveur (secours quand l'administrateur lui-même a perdu son accès).
export async function resetStaffAccess(ctx, actor, id, ip) {
  const code = randomActivationCode();
  const hash = await hashSecret(code);
  const expires = ctx.now() + ctx.cfg.activationTtlHours * 3_600_000;
  return tx(ctx.db, () => {
    const u = ctx.db.prepare("SELECT id, role, name, phone FROM users WHERE id = ? AND role <> 'customer'").get(id);
    if (!u) throw new HttpError(404, 'no_user', 'Compte introuvable');
    if (actor) {
      if (u.id === actor.id) throw new HttpError(409, 'self', 'Vous ne pouvez pas relancer votre propre accès : demandez à l’administrateur.');
      if (actor.role === 'manager' && u.role !== 'cashier') throw new HttpError(403, 'forbidden', 'Action réservée à l’administrateur');
      if (actor.role !== 'manager' && actor.role !== 'admin') throw new HttpError(403, 'forbidden', 'Action non autorisée');
    }
    ctx.db.prepare('UPDATE users SET secret_hash = NULL, activation_hash = ?, activation_expires = ? WHERE id = ?').run(hash, expires, u.id);
    destroyUserSessions(ctx, u.id);
    clearAttemptsFor(ctx, u.phone);
    audit(ctx, {
      actorId: actor?.id ?? null, target: String(u.id), ip, details: { role: u.role },
      action: isPrivileged(u.role) ? 'ALERTE_acces_privilegie_relance' : 'staff_access_reset',
    });
    return { id: u.id, role: u.role, name: u.name, phone: u.phone, activationCode: code, activationExpires: expires };
  });
}

// Liste de l'équipe. Le gérant ne voit que les comptes de SA station (lui-même compris) et aucun administrateur ;
// l'administrateur voit tout, et peut filtrer sur une station précise avec stationId.
export function listStaff(ctx, actor = null, { stationId } = {}) {
  const now = ctx.now();
  const askedStation = stationId !== undefined && stationId !== null && stationId !== '' ? Number(stationId) : null;
  // Gérant : forcé à sa station ; administrateur : station au choix ou toutes ; sinon (appel interne, tests) : tout.
  const stationFilter = actor?.role === 'manager' ? actor.station_id
    : actor?.role === 'admin' ? askedStation
    : null;
  // Le gérant ne doit jamais voir les administrateurs du siège.
  const hideAdmins = actor?.role === 'manager';
  return ctx.db
    .prepare(
      `SELECT u.id, u.role, u.name, u.phone, u.active, u.secret_hash IS NOT NULL AS activated, u.activation_expires,
              u.station_id, s.name AS station, c.name AS created_by
         FROM users u LEFT JOIN stations s ON s.id = u.station_id LEFT JOIN users c ON c.id = u.created_by
        WHERE u.role <> 'customer'
          AND (? = 0 OR u.role <> 'admin')
          AND (? IS NULL OR u.station_id = ? OR u.role = 'admin')
        ORDER BY u.role, u.name`,
    )
    .all(hideAdmins ? 1 : 0, stationFilter, stationFilter)
    .map(({ activation_expires: exp, station_id: sid, ...r }) => ({
      ...r,
      stationId: sid,
      active: !!r.active,
      activated: !!r.activated,
      // « attente » : le code d'activation a été remis et n'a pas encore servi ; « expire » : il faut en générer un autre
      activation: r.activated ? 'ok' : exp && exp > now ? 'attente' : 'expire',
    }));
}

export function setStaffActive(ctx, actor, id, active, ip) {
  const u = ctx.db.prepare("SELECT id, role FROM users WHERE id = ? AND role <> 'customer'").get(id);
  if (!u) throw new HttpError(404, 'no_user', 'Compte introuvable');
  if (u.id === actor.id) throw new HttpError(409, 'self', 'Vous ne pouvez pas désactiver votre propre compte');
  if (actor.role === 'manager' && u.role !== 'cashier') throw new HttpError(403, 'forbidden', 'Action réservée à l’administrateur');
  ctx.db.prepare('UPDATE users SET active = ? WHERE id = ?').run(active ? 1 : 0, id);
  if (!active) destroyUserSessions(ctx, id);
  audit(ctx, { actorId: actor.id, action: active ? 'staff_enabled' : 'staff_disabled', target: String(id), ip });
  return { id, active: !!active };
}
