// Authentification : codes secrets hachés (scrypt + poivre du serveur), sessions, verrouillage après échecs.
import { createHmac, randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { HttpError, isPrivileged, normalizePhone, sha256 } from './util.js';
import { audit } from './audit.js';

const scrypt = promisify(scryptCb);
const KEYLEN = 32;
const MAXMEM = 64 * 1024 * 1024;
let COST = 16384; // N de scrypt ; ne le baisser QUE dans les tests (voir setScryptCostForTests)

// Verrouillage : voir reserveAttempt().
export const MAX_FAILED = 5; // échecs par (compte, adresse IP) avant verrouillage
export const LOCK_MS = 15 * 60_000;
const WINDOW_MS = 15 * 60_000;
export const GLOBAL_MAX_FAILED = 50; // échecs par compte, toutes adresses confondues, en une heure
const GLOBAL_WINDOW_MS = 60 * 60_000;
const MAX_SESSIONS_PER_USER = 10;

export function setScryptCostForTests(n) {
  COST = n;
  dummy = null;
}

// ---------------------------------------------------------------- poivre
// Le poivre est un secret du serveur (variable PIN_PEPPER). Le code secret est d'abord mélangé avec lui (HMAC),
// puis haché. Sans le poivre, une copie volée de la base ne permet pas de retrouver les codes à 6 chiffres.
let pepper = '';
export function setPepper(value) {
  pepper = typeof value === 'string' ? value : '';
  dummy = null;
}
const peppered = (secret) => createHmac('sha256', pepper).update(secret).digest('hex');

// Au démarrage : applique le poivre et vérifie qu'il n'a pas changé depuis l'installation
// (un poivre perdu ou modifié rendrait tous les codes secrets inutilisables).
export function initAuth(ctx) {
  const { db, cfg } = ctx;
  const p = cfg.pinPepper || '';
  if (cfg.publicUrl.startsWith('https://') && !p) {
    throw new Error('PIN_PEPPER est obligatoire quand PUBLIC_URL est en https. Générez-le avec : openssl rand -hex 32 (voir docs/DEPLOIEMENT.md).');
  }
  if (p && p.length < 32) throw new Error('PIN_PEPPER est trop court (32 caractères minimum). Générez-le avec : openssl rand -hex 32');
  const stamp = p ? createHmac('sha256', p).update('star-wallet-pepper-check').digest('hex') : 'none';
  const row = db.prepare("SELECT value FROM meta WHERE key = 'pepper_check'").get();
  if (!row) {
    db.prepare("INSERT INTO meta (key, value) VALUES ('pepper_check', ?)").run(stamp);
  } else if (row.value !== stamp) {
    if (row.value === 'none') {
      // Poivre ajouté après coup : les anciens codes restent valables et sont renforcés à leur prochaine connexion.
      db.prepare("UPDATE meta SET value = ? WHERE key = 'pepper_check'").run(stamp);
    } else {
      throw new Error('PIN_PEPPER n’est plus celui utilisé à l’installation. Ne le changez jamais : tous les codes secrets deviendraient inutilisables. Remettez l’ancienne valeur (elle doit être dans votre sauvegarde sécurisée du fichier .env). Si elle est définitivement perdue : npm run seed -- --new-pepper --confirm=REINITIALISER (efface TOUS les codes secrets, voir docs/DEPLOIEMENT.md).');
    }
  }
  setPepper(p);
}

// ---------------------------------------------------------------- hachage
// Au plus 4 hachages en même temps (comme les fils de calcul de Node) et une file d'attente bornée :
// une rafale de connexions ne peut pas bloquer tout le serveur.
const MAX_HASHING = 4;
const MAX_WAITING = 32;
let hashing = 0;
const waiting = [];
async function withHashSlot(fn) {
  if (hashing >= MAX_HASHING) {
    if (waiting.length >= MAX_WAITING) throw new HttpError(503, 'busy', 'Le serveur est très sollicité. Réessayez dans un instant.');
    await new Promise((resolve) => waiting.push(resolve)); // la place est transmise directement à ce demandeur
  } else {
    hashing += 1;
  }
  try {
    return await fn();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else hashing -= 1;
  }
}

export async function hashSecret(secret) {
  const salt = randomBytes(16);
  const material = pepper ? peppered(secret) : secret;
  const key = await withHashSlot(() => scrypt(material, salt, KEYLEN, { N: COST, r: 8, p: 1, maxmem: MAXMEM }));
  return [pepper ? 'scryptp' : 'scrypt', COST, 8, 1, salt.toString('hex'), key.toString('hex')].join('$');
}

export async function verifySecret(secret, stored) {
  if (typeof secret !== 'string' || typeof stored !== 'string') return false;
  const parts = stored.split('$');
  if (parts.length !== 6 || (parts[0] !== 'scrypt' && parts[0] !== 'scryptp')) return false;
  if (parts[0] === 'scryptp' && !pepper) return false; // haché avec un poivre que le serveur n'a pas : refus
  const [tag, n, r, p, saltHex, keyHex] = parts;
  const expected = Buffer.from(keyHex, 'hex');
  if (expected.length === 0) return false;
  const material = tag === 'scryptp' ? peppered(secret) : secret;
  const key = await withHashSlot(() => scrypt(material, Buffer.from(saltHex, 'hex'), expected.length, {
    N: Number(n), r: Number(r), p: Number(p), maxmem: MAXMEM,
  }));
  return key.length === expected.length && timingSafeEqual(key, expected);
}

// Faux hachage utilisé quand le compte n'existe pas : la réponse prend le même temps.
let dummy = null;
async function dummyHash() {
  if (!dummy) dummy = await hashSecret('x-not-a-real-secret');
  return dummy;
}

const WEAK_PINS = new Set([
  '123456', '654321', '012345', '543210', '112233', '123123', '121212', '010101', '101010',
  '696969', '159753', '102030', '246810', '135790', '123321', '000001', '123654', '147258',
]);

export function validatePin(pin) {
  if (typeof pin !== 'string' || !/^[0-9]{6}$/.test(pin)) {
    throw new HttpError(400, 'bad_pin', 'Le code secret doit contenir exactement 6 chiffres');
  }
  const digits = [...pin].map(Number);
  const asc = digits.every((d, i) => i === 0 || d === digits[i - 1] + 1);
  const desc = digits.every((d, i) => i === 0 || d === digits[i - 1] - 1);
  if (WEAK_PINS.has(pin) || new Set(digits).size <= 2 || asc || desc) {
    throw new HttpError(400, 'weak_pin', 'Code secret trop facile à deviner : choisissez-en un autre');
  }
  return pin;
}

const WEAK_PASSWORDS = ['password', 'motdepasse', '1234567890', 'azertyuiop', 'qwertyuiop', 'starenergy'];

export function validatePassword(pw, phone = '') {
  if (typeof pw !== 'string' || pw.length < 10 || pw.length > 128) {
    throw new HttpError(400, 'bad_password', 'Le mot de passe doit contenir au moins 10 caractères');
  }
  const low = pw.toLowerCase();
  const digitsOfPhone = String(phone).replace(/\D/g, '');
  if (
    new Set(pw).size < 5 ||
    WEAK_PASSWORDS.some((w) => low.includes(w)) ||
    (digitsOfPhone.length >= 8 && pw.replace(/\D/g, '').includes(digitsOfPhone.slice(-9)))
  ) {
    throw new HttpError(400, 'weak_password', 'Mot de passe trop facile à deviner : choisissez-en un autre');
  }
  return pw;
}

export function randomActivationCode() {
  // 8 chiffres, générés par le générateur cryptographique
  const n = randomBytes(4).readUInt32BE(0) % 100_000_000;
  return String(n).padStart(8, '0');
}

// ---------------------------------------------------------------- sessions
export function createSession(ctx, user, { ip, ua } = {}) {
  const hours = user.role === 'customer' ? ctx.cfg.session.customerHours : ctx.cfg.session.staffHours;
  const token = randomBytes(32).toString('base64url');
  const now = ctx.now();
  const { db } = ctx;
  db.prepare('INSERT INTO sessions (token_hash, user_id, created_at, expires_at, ip, ua) VALUES (?,?,?,?,?,?)')
    .run(sha256(token), user.id, now, now + hours * 3_600_000, ip || null, String(ua || '').slice(0, 200));
  // On ne garde que les sessions les plus récentes de chaque utilisateur.
  db.prepare(
    `DELETE FROM sessions WHERE user_id = ? AND token_hash NOT IN
       (SELECT token_hash FROM sessions WHERE user_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?)`,
  ).run(user.id, user.id, MAX_SESSIONS_PER_USER);
  return { token, maxAge: hours * 3600 };
}

export function userFromToken(ctx, token) {
  if (typeof token !== 'string' || token.length < 20 || token.length > 100) return null;
  const row = ctx.db
    .prepare(
      `SELECT u.id, u.role, u.phone, u.name, u.station_id, u.active, s.expires_at
         FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?`,
    )
    .get(sha256(token));
  if (!row || row.expires_at <= ctx.now() || !row.active) return null;
  return { id: row.id, role: row.role, phone: row.phone, name: row.name, station_id: row.station_id };
}

export function destroySession(ctx, token) {
  if (typeof token === 'string') ctx.db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256(token));
}

export function destroyUserSessions(ctx, userId) {
  ctx.db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
}

// Ferme toutes les connexions d'un utilisateur SAUF celle dont le jeton est donné (l'appareil qui vient de faire l'action).
export function destroyOtherSessions(ctx, userId, keepToken) {
  if (typeof keepToken !== 'string' || keepToken === '') { destroyUserSessions(ctx, userId); return; }
  ctx.db.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?').run(userId, sha256(keepToken));
}

export function purgeSessions(ctx) {
  ctx.db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(ctx.now());
}

// ---------------------------------------------------------------- limitation des tentatives
// Chaque tentative de connexion / d'activation / de ressaisie du code est comptée AVANT le calcul du hachage :
// des requêtes envoyées en parallèle ne peuvent donc pas dépasser la limite. Deux compteurs, qui existent aussi
// pour les numéros INCONNUS (les réponses sont donc identiques, que le compte existe ou non) :
//  - par (numéro, adresse IP) : 5 échecs → verrouillage de 15 minutes pour cette adresse seulement. Un inconnu qui
//    se trompe à répétition ne peut donc pas bloquer le vrai titulaire du compte, qui se connecte depuis chez lui ;
//  - par numéro, toutes adresses confondues : 50 échecs par heure → verrouillage de 15 minutes
//    (empêche de deviner un code à 6 chiffres en changeant d'adresse).
const badCredentials = () => new HttpError(401, 'bad_credentials', 'Numéro ou code secret incorrect');
const tooMany = (ms) =>
  new HttpError(429, 'too_many_attempts', `Trop de tentatives. Réessayez dans ${Math.max(1, Math.ceil(ms / 60_000))} minute(s).`, {
    retryAfterSec: Math.ceil(ms / 1000),
  });

function buckets(scope, phone, ip) {
  return [
    { key: `${scope}|p|${phone}|${ip || '-'}`, max: MAX_FAILED, windowMs: WINDOW_MS, global: false },
    { key: `${scope}|a|${phone}`, max: GLOBAL_MAX_FAILED, windowMs: GLOBAL_WINDOW_MS, global: true },
  ];
}

const UPSERT = `INSERT INTO auth_attempts (key, failures, window_start, locked_until) VALUES (?,?,?,?)
                ON CONFLICT(key) DO UPDATE SET failures = excluded.failures, window_start = excluded.window_start, locked_until = excluded.locked_until`;

export function reserveAttempt(ctx, scope, phone, ip) {
  const { db } = ctx;
  const now = ctx.now();
  const rows = buckets(scope, phone, ip).map((b) => ({ ...b, row: db.prepare('SELECT failures, window_start, locked_until FROM auth_attempts WHERE key = ?').get(b.key) }));
  for (const b of rows) {
    if (b.row && b.row.locked_until > now) throw tooMany(b.row.locked_until - now); // verrou en cours : rien n'est compté
  }
  let overflow = null;
  for (const b of rows) {
    const fresh = !b.row || b.row.window_start + b.windowMs <= now;
    const failures = (fresh ? 0 : b.row.failures) + 1;
    const start = fresh ? now : b.row.window_start;
    if (failures > b.max) {
      db.prepare(UPSERT).run(b.key, 0, start, now + LOCK_MS);
      overflow = overflow ?? (b.global ? 'toutes adresses' : 'cette adresse');
    } else {
      db.prepare(UPSERT).run(b.key, failures, start, 0);
    }
  }
  if (overflow) {
    // Dépassement atteint par des requêtes simultanées : on le consigne aussi (compte connu seulement).
    const u = db.prepare('SELECT id FROM users WHERE phone = ?').get(phone);
    if (u) audit(ctx, { actorId: u.id, action: 'account_locked', ip, details: { portee: overflow } });
    throw tooMany(LOCK_MS);
  }
}

// L'identité a été prouvée : on rend la tentative réservée et on remet le compteur de cette adresse à zéro.
export function clearAttempt(ctx, scope, phone, ip) {
  const [pair, all] = buckets(scope, phone, ip);
  ctx.db.prepare('DELETE FROM auth_attempts WHERE key = ?').run(pair.key);
  ctx.db.prepare('UPDATE auth_attempts SET failures = MAX(0, failures - 1) WHERE key = ? AND locked_until <= ?').run(all.key, ctx.now());
}

// Échec constaté : si le seuil est atteint, le verrou démarre tout de suite.
function failAttempt(ctx, scope, phone, ip, user, action = 'login_failed') {
  const now = ctx.now();
  let lockedBy = null;
  for (const b of buckets(scope, phone, ip)) {
    const r = ctx.db
      .prepare('UPDATE auth_attempts SET failures = 0, locked_until = ? WHERE key = ? AND failures >= ? AND locked_until <= ?')
      .run(now + LOCK_MS, b.key, b.max, now);
    if (r.changes) lockedBy = lockedBy ?? (b.global ? 'toutes adresses' : 'cette adresse');
  }
  if (user) {
    if (lockedBy) audit(ctx, { actorId: user.id, action: 'account_locked', ip, details: { portee: lockedBy } });
    else audit(ctx, { actorId: user.id, action, ip });
  }
}

// Le gérant (clients) ou l'administrateur (personnel) relance l'accès d'un compte : on efface aussi ses verrous.
export function clearAttemptsFor(ctx, phone) {
  ctx.db.prepare('DELETE FROM auth_attempts WHERE key LIKE ? OR key LIKE ?').run(`%|p|${phone}|%`, `%|a|${phone}`);
}

export function purgeAttempts(ctx) {
  const now = ctx.now();
  ctx.db.prepare('DELETE FROM auth_attempts WHERE locked_until <= ? AND window_start <= ?').run(now, now - GLOBAL_WINDOW_MS);
}

// ---------------------------------------------------------------- connexion
export function publicUser(ctx, u) {
  const station = u.station_id
    ? ctx.db.prepare('SELECT id, code, name FROM stations WHERE id = ?').get(u.station_id)
    : null;
  return {
    id: u.id,
    role: u.role,
    name: u.name,
    phone: u.phone,
    station: station ? { id: station.id, code: station.code, name: station.name } : null,
  };
}

export async function login(ctx, { phone, secret, ip, ua }) {
  let p;
  try {
    p = normalizePhone(phone);
  } catch {
    throw badCredentials();
  }
  if (typeof secret !== 'string' || secret.length < 1 || secret.length > 200) throw badCredentials();
  const { db } = ctx;
  reserveAttempt(ctx, 'login', p, ip);
  const user = db.prepare('SELECT * FROM users WHERE phone = ?').get(p);
  if (!user || !user.active || !user.secret_hash) {
    await verifySecret(secret, await dummyHash());
    failAttempt(ctx, 'login', p, ip, null);
    throw badCredentials();
  }
  const ok = await verifySecret(secret, user.secret_hash);
  if (!ok) {
    failAttempt(ctx, 'login', p, ip, user);
    throw badCredentials();
  }
  clearAttempt(ctx, 'login', p, ip);
  await upgradeHash(ctx, user, secret);
  const session = createSession(ctx, user, { ip, ua });
  audit(ctx, { actorId: user.id, action: 'login', ip });
  return { user: publicUser(ctx, user), session };
}

// Si un poivre a été ajouté après la création du compte, on renforce le hachage à la connexion suivante.
async function upgradeHash(ctx, user, secret) {
  if (!pepper || !user.secret_hash.startsWith('scrypt$')) return;
  const upgraded = await hashSecret(secret);
  ctx.db.prepare('UPDATE users SET secret_hash = ? WHERE id = ? AND secret_hash = ?').run(upgraded, user.id, user.secret_hash);
}

// Ressaisie du code secret pour une opération sensible (approuver un gros paiement, changer de code).
export async function confirmSecret(ctx, userId, secret, ip) {
  const { db } = ctx;
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
  if (!user || !user.active || !user.secret_hash) throw badCredentials();
  reserveAttempt(ctx, 'login', user.phone, ip);
  const ok = typeof secret === 'string' && secret.length > 0 && secret.length <= 200 && (await verifySecret(secret, user.secret_hash));
  if (!ok) {
    failAttempt(ctx, 'login', user.phone, ip, user, 'secret_confirm_failed');
    throw new HttpError(403, 'bad_pin', 'Code secret incorrect');
  }
  clearAttempt(ctx, 'login', user.phone, ip);
  return true;
}

// ---------------------------------------------------------------- activation (client ou personnel)
async function activate(ctx, { phone, code, secret, ip, ua, staff }) {
  const bad = () => new HttpError(400, 'bad_activation', "Numéro ou code d'activation incorrect, ou code expiré");
  let p;
  try {
    p = normalizePhone(phone);
  } catch {
    throw bad();
  }
  if (typeof code !== 'string') throw bad();
  const clean = code.replace(/[\s-]/g, '');
  if (!/^[0-9]{8}$/.test(clean)) throw bad();
  if (staff) validatePassword(secret, p);
  else validatePin(secret);
  const { db } = ctx;
  reserveAttempt(ctx, 'act', p, ip);
  const user = db.prepare(`SELECT * FROM users WHERE phone = ? AND role ${staff ? '<>' : '='} 'customer'`).get(p);
  const now = ctx.now();
  if (!user || !user.active || user.secret_hash || !user.activation_hash || user.activation_expires <= now) {
    await verifySecret(clean, await dummyHash());
    failAttempt(ctx, 'act', p, ip, null);
    throw bad();
  }
  if (!(await verifySecret(clean, user.activation_hash))) {
    failAttempt(ctx, 'act', p, ip, user, 'activation_failed');
    throw bad();
  }
  const newHash = await hashSecret(secret);
  const r = db
    .prepare(
      `UPDATE users SET secret_hash = ?, activation_hash = NULL, activation_expires = NULL
        WHERE id = ? AND secret_hash IS NULL AND activation_hash IS NOT NULL`,
    )
    .run(newHash, user.id);
  if (r.changes !== 1) throw bad();
  clearAttempt(ctx, 'act', p, ip);
  const fresh = db.prepare('SELECT * FROM users WHERE id = ?').get(user.id);
  const session = createSession(ctx, fresh, { ip, ua });
  // L'activation d'un compte gérant ou administrateur est toujours signalée en rouge dans le journal.
  audit(ctx, {
    actorId: user.id, ip, details: { role: user.role },
    action: isPrivileged(user.role) ? 'ALERTE_compte_privilegie_active' : 'account_activated',
  });
  return { user: publicUser(ctx, fresh), session };
}

export const activateCustomer = (ctx, { pin, ...rest }) => activate(ctx, { ...rest, secret: pin, staff: false });
export const activateStaff = (ctx, { password, ...rest }) => activate(ctx, { ...rest, secret: password, staff: true });

export async function changeSecret(ctx, user, { current, next, ip, ua }) {
  await confirmSecret(ctx, user.id, current, ip);
  if (user.role === 'customer') validatePin(next);
  else validatePassword(next, user.phone);
  const hash = await hashSecret(next);
  ctx.db.prepare('UPDATE users SET secret_hash = ? WHERE id = ?').run(hash, user.id);
  destroyUserSessions(ctx, user.id);
  const fresh = ctx.db.prepare('SELECT * FROM users WHERE id = ?').get(user.id);
  const session = createSession(ctx, fresh, { ip, ua });
  audit(ctx, { actorId: user.id, action: 'secret_changed', ip });
  return { session };
}
