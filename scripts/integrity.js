// Contrôle des comptes : la somme du journal doit être égale au solde de chaque client.
//
//   npm run check
//
// Code de sortie 0 = tout est cohérent ; 1 = anomalie (à brancher sur une alerte, voir docs/DEPLOIEMENT.md) ;
// 2 = contrôle impossible (base introuvable, ou pas encore mise à jour par le serveur après une nouvelle version).
// Lecture seule : ce script ne modifie jamais la base.
import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadConfig } from '../src/config.js';
import { SCHEMA_VERSION } from '../src/db.js';
import { checkIntegrity } from '../src/ledger.js';
import { fcfa } from '../src/util.js';

try {
  process.loadEnvFile();
} catch {
  /* pas de fichier .env */
}

const cfg = loadConfig();
const dbPath = resolve(cfg.dbPath);
if (!existsSync(dbPath)) {
  console.error(`✖ Base introuvable : ${dbPath}`);
  process.exit(2);
}

const db = new DatabaseSync(dbPath, { readOnly: true });
let result;
let fileOk;
let version;
try {
  db.exec('PRAGMA busy_timeout = 10000');
  version = db.prepare('PRAGMA user_version').get().user_version;
  fileOk = db.prepare('PRAGMA integrity_check').get().integrity_check === 'ok';
  // Ce script ne modifie jamais la base : il ne la met pas à jour. Sur une base d'une autre version, le contrôle n'aurait pas de sens.
  if (version === SCHEMA_VERSION) result = checkIntegrity({ db });
} finally {
  db.close();
}
if (version !== SCHEMA_VERSION) {
  // Code de sortie 2 (et non 1) : ce n'est pas une anomalie des comptes, la base n'est simplement pas encore à jour.
  console.error(version < SCHEMA_VERSION
    ? `✖ La base est au schéma ${version} et ce programme attend le schéma ${SCHEMA_VERSION}. Faites une sauvegarde (npm run backup), démarrez le serveur une fois (npm start) : il met la base à jour tout seul. Relancez ensuite ce contrôle.`
    : `✖ La base est au schéma ${version}, plus récent que ce programme (schéma ${SCHEMA_VERSION}). Vous utilisez une ancienne version du code : installez la dernière version.`);
  process.exit(2);
}

const when = new Date().toISOString().replace('T', ' ').slice(0, 16);
console.log(`Contrôle des comptes du ${when} (UTC)`);
console.log(`  Portefeuilles : ${result.wallets} — solde total dû aux clients : ${fcfa(result.outstanding)} FCFA`);
console.log(`  Fichier de base de données : ${fileOk ? 'sain' : 'ENDOMMAGÉ'}`);
if (result.ok && fileOk) {
  console.log('✔ Tout est cohérent : la somme du journal égale les soldes, la chaîne des soldes est continue.');
  process.exit(0);
}
console.error(`✖ ${result.problems.length} anomalie(s) :`);
for (const p of result.problems.slice(0, 50)) console.error(`  - ${JSON.stringify(p)}`);
console.error('N’exploitez plus l’application avant vérification par le développeur : restaurez la dernière sauvegarde saine si nécessaire.');
process.exit(1);
