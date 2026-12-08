// Base de données SQLite (module intégré à Node 22, aucune dépendance à installer).
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const MIGRATIONS = [
  // ---------------------------------------------------------------- version 1
  `
CREATE TABLE stations (
  id INTEGER PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1))
);

CREATE TABLE users (
  id INTEGER PRIMARY KEY,
  role TEXT NOT NULL CHECK (role IN ('customer','cashier','manager','admin')),
  phone TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  secret_hash TEXT,
  activation_hash TEXT,
  activation_expires INTEGER,
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  locked_until INTEGER NOT NULL DEFAULT 0,
  station_id INTEGER REFERENCES stations(id),
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
  created_at INTEGER NOT NULL,
  created_by INTEGER REFERENCES users(id),
  CHECK (role <> 'cashier' OR station_id IS NOT NULL)
);

CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  ip TEXT,
  ua TEXT
);
CREATE INDEX idx_sessions_user ON sessions(user_id);

CREATE TABLE wallets (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL UNIQUE REFERENCES users(id),
  balance INTEGER NOT NULL DEFAULT 0 CHECK (balance >= 0),
  points INTEGER NOT NULL DEFAULT 0 CHECK (points >= 0),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','blocked')),
  created_at INTEGER NOT NULL
);

-- Journal des opérations : SEULE source de vérité. On n'y fait que des ajouts.
CREATE TABLE ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  wallet_id INTEGER NOT NULL REFERENCES wallets(id),
  kind TEXT NOT NULL CHECK (kind IN ('topup_cash','topup_wave','topup_assisted','payment','refund')),
  amount INTEGER NOT NULL,
  balance_after INTEGER NOT NULL CHECK (balance_after >= 0),
  points_delta INTEGER NOT NULL DEFAULT 0,
  provider TEXT,
  ref TEXT,
  refund_of INTEGER REFERENCES ledger(id),
  idempotency_key TEXT UNIQUE,
  station_id INTEGER REFERENCES stations(id),
  actor_id INTEGER REFERENCES users(id),
  meta TEXT,
  created_at INTEGER NOT NULL,
  CHECK (
    (kind = 'payment' AND amount < 0) OR
    (kind = 'refund' AND amount > 0) OR
    (kind IN ('topup_cash','topup_wave','topup_assisted') AND amount > 0)
  )
);
CREATE UNIQUE INDEX idx_ledger_refund_once ON ledger(refund_of) WHERE refund_of IS NOT NULL;
CREATE INDEX idx_ledger_wallet ON ledger(wallet_id, id);
CREATE INDEX idx_ledger_time ON ledger(created_at);
CREATE TRIGGER ledger_no_update BEFORE UPDATE ON ledger
BEGIN SELECT RAISE(ABORT, 'journal protégé : modification interdite'); END;
CREATE TRIGGER ledger_no_delete BEFORE DELETE ON ledger
BEGIN SELECT RAISE(ABORT, 'journal protégé : suppression interdite'); END;

-- Codes de paiement à usage unique affichés par l'application du client.
CREATE TABLE pay_codes (
  id INTEGER PRIMARY KEY,
  wallet_id INTEGER NOT NULL REFERENCES wallets(id),
  code TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','used','cancelled')),
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX idx_paycode_active ON pay_codes(code) WHERE status = 'active';

-- Demande de paiement saisie par le caissier ; le client doit l'approuver.
CREATE TABLE payment_requests (
  id TEXT PRIMARY KEY,
  wallet_id INTEGER NOT NULL REFERENCES wallets(id),
  pay_code_id INTEGER NOT NULL REFERENCES pay_codes(id),
  amount INTEGER NOT NULL CHECK (amount > 0),
  station_id INTEGER NOT NULL REFERENCES stations(id),
  cashier_id INTEGER NOT NULL REFERENCES users(id),
  status TEXT NOT NULL CHECK (status IN ('awaiting','approved','declined','expired','cancelled')),
  ledger_id INTEGER REFERENCES ledger(id),
  idempotency_key TEXT UNIQUE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  decided_at INTEGER
);
CREATE INDEX idx_payreq_wallet ON payment_requests(wallet_id, status);

-- Recharges en attente (Wave automatique, ou « assistée » : le caissier confirme).
CREATE TABLE topups (
  id TEXT PRIMARY KEY,
  wallet_id INTEGER NOT NULL REFERENCES wallets(id),
  provider TEXT NOT NULL CHECK (provider IN ('wave','orange')),
  mode TEXT NOT NULL CHECK (mode IN ('api','assisted')),
  amount INTEGER NOT NULL CHECK (amount > 0),
  status TEXT NOT NULL CHECK (status IN ('pending','completed','rejected','failed','expired')),
  provider_ref TEXT,
  launch_url TEXT,
  note TEXT,
  created_at INTEGER NOT NULL,
  decided_at INTEGER,
  decided_by INTEGER REFERENCES users(id)
);
CREATE UNIQUE INDEX idx_topups_assisted_ref ON topups(provider, provider_ref)
  WHERE mode = 'assisted' AND status IN ('pending','completed');
CREATE INDEX idx_topups_wallet ON topups(wallet_id, created_at);

CREATE TABLE webhook_events (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  received_at INTEGER NOT NULL
);

-- Clôture de caisse : espèces attendues (recharges en espèces) contre espèces comptées.
CREATE TABLE shift_closings (
  id INTEGER PRIMARY KEY,
  cashier_id INTEGER NOT NULL REFERENCES users(id),
  station_id INTEGER NOT NULL REFERENCES stations(id),
  up_to_ledger_id INTEGER NOT NULL,
  expected_cash INTEGER NOT NULL,
  counted_cash INTEGER NOT NULL,
  difference INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  actor_id INTEGER,
  action TEXT NOT NULL,
  target TEXT,
  ip TEXT,
  details TEXT
);
CREATE INDEX idx_audit_time ON audit_log(at);
CREATE TRIGGER audit_no_update BEFORE UPDATE ON audit_log
BEGIN SELECT RAISE(ABORT, 'journal d''audit : modification interdite'); END;
CREATE TRIGGER audit_no_delete BEFORE DELETE ON audit_log
BEGIN SELECT RAISE(ABORT, 'journal d''audit : suppression interdite'); END;
`,
  // ---------------------------------------------------------------- version 2
  // - auth_attempts : compteurs d'échecs de connexion par (compte, adresse IP) et par compte, y compris
  //   pour les numéros inconnus (les réponses ne révèlent donc pas quels comptes existent) ;
  // - meta : petites valeurs techniques (empreinte de contrôle du poivre des codes secrets) ;
  // - topups.txn_ref : identifiant de transaction Wave relevé à la confirmation, pour refuser qu'un même
  //   paiement soit crédité deux fois (automatiquement, puis « à la main ») ;
  // - les anciens compteurs de la table users ne servent plus.
  `
CREATE TABLE auth_attempts (
  key TEXT PRIMARY KEY,
  failures INTEGER NOT NULL DEFAULT 0,
  window_start INTEGER NOT NULL,
  locked_until INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

ALTER TABLE users DROP COLUMN failed_attempts;
ALTER TABLE users DROP COLUMN locked_until;

ALTER TABLE topups ADD COLUMN txn_ref TEXT;
CREATE UNIQUE INDEX idx_topups_txn_ref ON topups(txn_ref) WHERE txn_ref IS NOT NULL;
`,
  // ---------------------------------------------------------------- version 3
  // - messages dans l'application (notifications) : jamais une preuve, le journal des opérations fait foi ;
  // - blocage du portefeuille par le client lui-même (wallets.blocked_by / blocked_at) ;
  // - fiche des stations (adresse, téléphone, horaires, coordonnées) pour la liste et l'itinéraire ;
  // - récompenses de fidélité : catalogue (rewards) et bons à présenter en station (vouchers). Un bon n'est JAMAIS
  //   de l'argent : il se retire du solde de points, et le contrôle d'intégrité vérifie
  //   points = somme des points du journal − coût des bons non annulés ;
  // - signalements des clients (reports), avec réponse du gérant.
  `
ALTER TABLE stations ADD COLUMN address TEXT;
ALTER TABLE stations ADD COLUMN phone TEXT;
ALTER TABLE stations ADD COLUMN hours TEXT;
ALTER TABLE stations ADD COLUMN lat REAL CHECK (lat IS NULL OR (lat BETWEEN -90 AND 90));
ALTER TABLE stations ADD COLUMN lng REAL CHECK (lng IS NULL OR (lng BETWEEN -180 AND 180));

ALTER TABLE wallets ADD COLUMN blocked_by TEXT CHECK (blocked_by IS NULL OR blocked_by IN ('customer','staff'));
ALTER TABLE wallets ADD COLUMN blocked_at INTEGER;

CREATE TABLE notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  kind TEXT NOT NULL CHECK (kind IN ('topup','payment','refund','low_balance','security','reward','report','info')),
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  ref TEXT,
  created_at INTEGER NOT NULL,
  read_at INTEGER
);
CREATE INDEX idx_notifications_user ON notifications(user_id, id);

CREATE TABLE rewards (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT,
  cost_points INTEGER NOT NULL CHECK (cost_points > 0),
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
  created_at INTEGER NOT NULL,
  created_by INTEGER REFERENCES users(id)
);

-- Bon de fidélité : le nom et le coût sont recopiés à l'échange (modifier le catalogue ne change pas un bon déjà émis).
CREATE TABLE vouchers (
  id INTEGER PRIMARY KEY,
  wallet_id INTEGER NOT NULL REFERENCES wallets(id),
  reward_id INTEGER NOT NULL REFERENCES rewards(id),
  reward_name TEXT NOT NULL,
  points_cost INTEGER NOT NULL CHECK (points_cost > 0),
  code TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','used','cancelled')),
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  idempotency_key TEXT UNIQUE,
  used_at INTEGER,
  used_station_id INTEGER REFERENCES stations(id),
  used_by INTEGER REFERENCES users(id),
  cancelled_at INTEGER,
  cancelled_by INTEGER REFERENCES users(id),
  CHECK (
    (status = 'active' AND used_at IS NULL AND cancelled_at IS NULL) OR
    (status = 'used' AND used_at IS NOT NULL AND used_by IS NOT NULL AND cancelled_at IS NULL) OR
    (status = 'cancelled' AND cancelled_at IS NOT NULL AND used_at IS NULL)
  )
);
CREATE INDEX idx_vouchers_wallet ON vouchers(wallet_id, id);
CREATE TRIGGER vouchers_no_delete BEFORE DELETE ON vouchers
BEGIN SELECT RAISE(ABORT, 'bon de fidélité protégé : suppression interdite'); END;
-- Seuls l'état (actif → utilisé ou annulé) et ses dates peuvent changer ; un bon utilisé ou annulé ne change plus jamais.
CREATE TRIGGER vouchers_frozen BEFORE UPDATE ON vouchers
WHEN OLD.status <> 'active' OR NEW.id <> OLD.id OR NEW.wallet_id <> OLD.wallet_id OR NEW.reward_id <> OLD.reward_id
  OR NEW.reward_name <> OLD.reward_name OR NEW.points_cost <> OLD.points_cost OR NEW.code <> OLD.code
  OR NEW.expires_at <> OLD.expires_at OR NEW.created_at <> OLD.created_at
  OR COALESCE(NEW.idempotency_key, '') <> COALESCE(OLD.idempotency_key, '')
BEGIN SELECT RAISE(ABORT, 'bon de fidélité protégé : modification interdite'); END;

CREATE TABLE reports (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  category TEXT NOT NULL CHECK (category IN ('payment','topup','points','app','other')),
  ledger_id INTEGER REFERENCES ledger(id),
  message TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
  response TEXT,
  created_at INTEGER NOT NULL,
  closed_at INTEGER,
  closed_by INTEGER REFERENCES users(id),
  CHECK (
    (status = 'open' AND response IS NULL AND closed_at IS NULL AND closed_by IS NULL) OR
    (status = 'closed' AND response IS NOT NULL AND closed_at IS NOT NULL AND closed_by IS NOT NULL)
  )
);
CREATE INDEX idx_reports_user ON reports(user_id, id);
CREATE INDEX idx_reports_status ON reports(status, id);
CREATE TRIGGER reports_no_delete BEFORE DELETE ON reports
BEGIN SELECT RAISE(ABORT, 'signalement protégé : suppression interdite'); END;
CREATE TRIGGER reports_frozen BEFORE UPDATE ON reports
WHEN OLD.status <> 'open' OR NEW.id <> OLD.id OR NEW.user_id <> OLD.user_id OR NEW.category <> OLD.category
  OR COALESCE(NEW.ledger_id, 0) <> COALESCE(OLD.ledger_id, 0) OR NEW.message <> OLD.message OR NEW.created_at <> OLD.created_at
BEGIN SELECT RAISE(ABORT, 'signalement protégé : modification interdite'); END;
`,

// --------------------------------------------------------------------------------- migration 4 (version 3.5)
// Cartes carburant : un client peut recevoir une (ou plusieurs) carte(s) physique(s). La carte sert à identifier le
// client au comptoir (plus rapide que de taper le code à 8 chiffres) ; elle ne remplace pas le code secret, qui reste
// toujours demandé pour valider le paiement sur le téléphone du client.
//
// La carte stocke un numéro imprimé (12 chiffres, visible pour la ou le titulaire et le caissier) et le HACHAGE d'un
// jeton aléatoire caché (encodé dans le QR code à l'impression) : même si quelqu'un s'empare du fichier de la base, il
// ne peut pas fabriquer une carte valide à partir de ses lignes. Le QR encode « <numéro>:<jeton clair> ».
//
// États : active (utilisable), lost (perdue, signalée), replaced (remplacée par une carte neuve). Une carte perdue ou
// remplacée ne sert plus jamais (déclencheur : état figé). Jamais supprimée (déclencheur : suppression interdite).
`
CREATE TABLE cards (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  number TEXT NOT NULL UNIQUE,         -- 12 chiffres imprimés sur la carte (le client le lit pour vous)
  token_hash TEXT NOT NULL UNIQUE,     -- hachage SHA-256 du jeton caché dans le QR (jamais stocké en clair)
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','lost','replaced')),
  issued_at INTEGER NOT NULL,
  issued_by INTEGER REFERENCES users(id),
  retired_at INTEGER,
  retired_by INTEGER REFERENCES users(id),
  retired_reason TEXT,
  replaced_by INTEGER REFERENCES cards(id)
);
CREATE INDEX idx_cards_user ON cards(user_id, status);

-- Une carte ne se supprime jamais (trace commerciale et sécurité).
CREATE TRIGGER cards_no_delete BEFORE DELETE ON cards
BEGIN SELECT RAISE(ABORT, 'carte protégée : suppression interdite'); END;

-- Seul l'état (active → lost ou replaced) et ses champs de retrait peuvent évoluer, une seule fois.
CREATE TRIGGER cards_frozen BEFORE UPDATE ON cards
WHEN OLD.status <> 'active'
  OR NEW.id <> OLD.id OR NEW.user_id <> OLD.user_id OR NEW.number <> OLD.number OR NEW.token_hash <> OLD.token_hash
  OR NEW.issued_at <> OLD.issued_at OR COALESCE(NEW.issued_by, 0) <> COALESCE(OLD.issued_by, 0)
BEGIN SELECT RAISE(ABORT, 'carte protégée : modification interdite'); END;
`,
];

// Version du schéma que ce programme sait lire (= nombre de migrations).
export const SCHEMA_VERSION = MIGRATIONS.length;

export function openDb(path) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = FULL');
  db.exec('PRAGMA foreign_keys = ON');
  // Sans cette option, « INSERT OR REPLACE » efface une ligne SANS déclencher les gardes anti-suppression du journal.
  db.exec('PRAGMA recursive_triggers = ON');
  db.exec('PRAGMA busy_timeout = 5000');
  const current = db.prepare('PRAGMA user_version').get().user_version;
  if (current > SCHEMA_VERSION) {
    // Une ancienne version du programme sur une base plus récente fausserait les contrôles (ex. points et bons) : on refuse.
    db.close();
    throw new Error(`La base de données est au schéma ${current}, plus récent que ce programme (schéma ${SCHEMA_VERSION}). N’utilisez pas une ancienne version du code sur cette base : installez la dernière version.`);
  }
  for (let v = current; v < MIGRATIONS.length; v++) {
    db.exec('BEGIN');
    try {
      db.exec(MIGRATIONS[v]);
      db.exec(`PRAGMA user_version = ${v + 1}`);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }
  return db;
}

// Transaction « immédiate » : verrouille l'écriture dès le début. La fonction doit être synchrone.
export function tx(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    if (result && typeof result.then === 'function') {
      throw new Error('tx() : la fonction ne doit pas être asynchrone');
    }
    db.exec('COMMIT');
    return result;
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* déjà annulée */ }
    throw e;
  }
}
