// Sauvegarde de la base : copie cohérente (même pendant que le serveur tourne), vérifiée, avec rotation.
//
//   npm run backup                       -> data/backups/wallet-AAAAMMJJTHHMMSSZ.db
//   npm run backup -- --dir=/chemin --keep=60
//
// IMPORTANT : une sauvegarde qui reste sur le même disque que la base ne protège pas d'une panne du serveur.
// Copiez le dossier des sauvegardes vers un autre endroit (voir docs/DEPLOIEMENT.md).
import { DatabaseSync } from 'node:sqlite';
import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { loadConfig } from '../src/config.js';

try {
  process.loadEnvFile();
} catch {
  /* pas de fichier .env */
}

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const m = /^--([a-z-]+)(?:=(.*))?$/.exec(a);
    return m ? [m[1], m[2] ?? true] : [a, true];
  }),
);

const cfg = loadConfig();
const dbPath = resolve(cfg.dbPath);
if (!existsSync(dbPath)) {
  console.error(`✖ Base introuvable : ${dbPath}`);
  process.exit(1);
}
const dir = resolve(typeof args.dir === 'string' ? args.dir : join(dirname(dbPath), 'backups'));
const keep = Math.max(1, Number(args.keep) || 30);
mkdirSync(dir, { recursive: true, mode: 0o700 });

const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
const file = join(dir, `wallet-${stamp}.db`);
const counts = (d) => ({
  wallets: d.prepare('SELECT COUNT(*) AS n FROM wallets').get().n,
  ledger: d.prepare('SELECT COUNT(*) AS n FROM ledger').get().n,
  audit: d.prepare('SELECT COUNT(*) AS n FROM audit_log').get().n,
});

const src = new DatabaseSync(dbPath);
let before;
try {
  src.exec('PRAGMA busy_timeout = 10000');
  src.prepare('VACUUM INTO ?').run(file); // instantané cohérent, sans arrêter le serveur
  before = counts(src);
} finally {
  src.close();
}
chmodSync(file, 0o600);

// Vérification : la copie doit être lisible, saine, et contenir au moins ce que la base contenait au début de la copie.
const copy = new DatabaseSync(file, { readOnly: true });
let ok = false;
let after;
try {
  ok = copy.prepare('PRAGMA integrity_check').get().integrity_check === 'ok';
  after = counts(copy);
} finally {
  copy.close();
}
if (!ok || after.ledger < before.ledger - 50) {
  rmSync(file, { force: true });
  console.error('✖ La sauvegarde est invalide et a été supprimée. Ne comptez pas dessus : contactez le développeur.');
  process.exit(1);
}

// Rotation : on garde les « keep » plus récentes.
const old = readdirSync(dir)
  .filter((f) => /^wallet-\d{8}T\d{6}Z\.db$/.test(f))
  .sort()
  .reverse()
  .slice(keep);
for (const f of old) rmSync(join(dir, f), { force: true });

const kb = Math.round(statSync(file).size / 1024);
console.log(`✔ Sauvegarde créée : ${file} (${kb} Ko) — ${after.wallets} portefeuilles, ${after.ledger} écritures, ${after.audit} lignes de journal.`);
if (old.length) console.log(`  ${old.length} ancienne(s) sauvegarde(s) supprimée(s) (on garde les ${keep} dernières).`);
