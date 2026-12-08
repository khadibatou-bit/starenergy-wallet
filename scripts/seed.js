// Création des comptes de départ. À lancer une seule fois, sur le serveur.
//
//   npm run seed -- --admin-phone=77XXXXXXX --admin-name="Prénom Nom" [--station-code=DK1 --station-name="Station Dakar 1"]
//   npm run seed -- --reset-access=77XXXXXXX   (secours : l'administrateur a perdu son accès → nouveau code d'activation)
//   npm run seed -- --new-pepper --confirm=REINITIALISER   (secours : PIN_PEPPER perdu ou exposé → TOUS les accès sont remis à zéro)
//   npm run seed -- --demo        (données FICTIVES pour essayer l'application, jamais en production)
//   npm run seed -- --bootstrap   (démarrage de production : lit MY_ADMIN_PHONE / MY_ADMIN_NAME / MY_ADMIN_PASSWORD
//                                  et STATION_NAME / STATION_CODE pour créer l'administrateur et la première station,
//                                  idempotent : ne fait rien si un administrateur existe déjà)
//
// Pour un vrai compte, personne ne choisit le mot de passe d'un autre : le script affiche UN code d'activation (8 chiffres,
// valable 72 h) et la personne choisit elle-même son mot de passe dans l'application. Même vous, qui lancez ce script,
// ne le connaîtrez pas. En mode --demo (données fictives), des mots de passe aléatoires sont affichés pour l'essai.
import { randomInt } from 'node:crypto';
import { loadConfig } from '../src/config.js';
import { openDb } from '../src/db.js';
import { activateCustomer, initAuth } from '../src/auth.js';
import { cashTopup } from '../src/ledger.js';
import { createReward } from '../src/loyalty.js';
import { createCustomer, createStaff, createStation, listStations, resetAllSecrets, resetStaffAccess } from '../src/users.js';
import { normalizePhone } from '../src/util.js';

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

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789'; // sans 0/O, 1/l/I (lecture à l'écran)
function newPassword() {
  const group = () => Array.from({ length: 4 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');
  return [group(), group(), group(), group()].join('-');
}

const fail = (msg) => {
  console.error(`\n✖ ${msg}\n`);
  process.exit(1);
};

const cfg = loadConfig();
const db = openDb(cfg.dbPath);
const ctx = { db, cfg, now: () => Date.now(), fetch: globalThis.fetch };
const rotatePepper = Boolean(args['new-pepper']);
if (rotatePepper) {
  // Seul cas où l'on accepte un poivre différent de celui de l'installation : on oublie l'ancien contrôle, puis on remet tout à zéro.
  if (args.confirm !== 'REINITIALISER') {
    fail('Cette commande efface TOUS les codes secrets (clients et personnel) pour repartir avec le poivre actuel de .env.\nRelancez avec : npm run seed -- --new-pepper --confirm=REINITIALISER');
  }
  db.prepare("DELETE FROM meta WHERE key = 'pepper_check'").run();
}
try {
  initAuth(ctx); // applique le poivre des codes secrets (PIN_PEPPER)
} catch (e) {
  fail(e.message);
}
const asSession = (s) => ({ id: s.id, role: s.role, phone: s.phone, name: s.name, station_id: s.stationId ?? null });

const staffCount = db.prepare("SELECT COUNT(*) AS n FROM users WHERE role <> 'customer'").get().n;
const ledgerCount = db.prepare('SELECT COUNT(*) AS n FROM ledger').get().n;

const line = '─'.repeat(64);

try {
  if (rotatePepper) {
    const issued = await resetAllSecrets(ctx);
    console.log(`\n${line}\n  Tous les accès ont été remis à zéro (poivre actuel de .env)\n${line}`);
    for (const s of issued) {
      console.log(`  ${s.name.padEnd(24)} ${s.phone}   code : ${s.activationCode.replace(/(\d{4})(\d{4})/, '$1 $2')}`);
    }
    console.log(`${line}\n  Personnel : remettez à chacun son code en main propre (valable 72 heures, un seul usage) ;\n  onglet « Personnel » > « Activer mon compte », chacun choisit un nouveau mot de passe.\n  Clients : le gérant génère un code pour chacun depuis « Clients » > « Code oublié ».\n  Le service doit être redémarré. Conservez le NOUVEAU poivre à part des sauvegardes de la base.\n${line}\n`);
  } else if (args['reset-access']) {
    const phone = normalizePhone(String(args['reset-access']));
    const u = db.prepare("SELECT id, role, name, phone FROM users WHERE phone = ? AND role <> 'customer'").get(phone);
    if (!u) fail('Aucun compte du personnel avec ce numéro. (Un client oublie son code : le gérant lui en donne un nouveau dans l’application.)');
    const r = await resetStaffAccess(ctx, null, u.id);
    console.log(`\n${line}\n  Nouvel accès pour ${r.name} (${r.phone})\n${line}`);
    console.log(`  Code d'activation : ${r.activationCode.replace(/(\d{4})(\d{4})/, '$1 $2')}   (valable 72 heures, un seul usage)`);
    console.log(`${line}\n  Son ancien mot de passe ne fonctionne plus. Dans l'application : onglet « Personnel »,\n  « Activer mon compte », puis choisir un nouveau mot de passe.\n${line}\n`);
  } else if (args.demo) {
    if (cfg.publicUrl.startsWith('https://')) fail('Mode démo refusé : PUBLIC_URL est en https (serveur réel). Le mode démo crée des comptes avec des codes connus.');
    if (staffCount > 0 || ledgerCount > 0) fail('Mode démo refusé : la base contient déjà des comptes ou des opérations. Utilisez une base vide (DB_PATH différent).');
    const station = createStation(ctx, null, {
      code: 'DK1', name: 'Station Démo', address: 'Adresse de démonstration, Dakar', phone: '33 000 00 00', hours: 'Ouvert 24h/24', lat: 14.6928, lng: -17.4467,
    });
    const pw = { admin: newPassword(), manager: newPassword(), cashier: newPassword() };
    const admin = await createStaff(ctx, null, { role: 'admin', phone: '+221770000900', name: 'Admin Démo', password: pw.admin });
    const manager = await createStaff(ctx, null, { role: 'manager', phone: '+221770000901', name: 'Gérant Démo', password: pw.manager, stationId: station.id });
    const cashier = await createStaff(ctx, null, { role: 'cashier', phone: '+221770000902', name: 'Caissier Démo', password: pw.cashier, stationId: station.id });
    const cashierSession = asSession(cashier);
    // Récompenses de démonstration (prix bas pour que l'essai se fasse après un seul paiement) : le vrai catalogue est
    // décidé par l'entreprise et saisi par l'administrateur, page « Récompenses ».
    for (const r of [
      { name: 'Café offert', description: 'Un café à la boutique de la station', cost: 5 },
      { name: 'Lavage auto', description: 'Lavage extérieur complet', cost: 10 },
      { name: 'Bidon d’huile moteur', description: 'Un litre d’huile moteur', cost: 30 },
    ]) createReward(ctx, asSession(admin), r);
    const demoPin = '482915';
    const customers = [
      ['+221771000001', 'Awa Diop', 20000],
      ['+221771000002', 'Moussa Ndiaye', 5000],
      ['+221771000003', 'Fatou Sow', 0],
    ];
    for (const [phone, name, amount] of customers) {
      const c = await createCustomer(ctx, cashierSession, { phone, name });
      await activateCustomer(ctx, { phone, code: c.activationCode, pin: demoPin });
      if (amount > 0) cashTopup(ctx, cashierSession, { phone, amount, key: `seed-demo-${phone.slice(-9)}` });
    }
    console.log(`\n${line}\n  MODE DÉMO — données fictives. NE JAMAIS utiliser en production.\n${line}`);
    console.log(`  Administrateur  ${admin.phone}   mot de passe : ${pw.admin}`);
    console.log(`  Gérant          ${manager.phone}   mot de passe : ${pw.manager}`);
    console.log(`  Caissier        ${cashier.phone}   mot de passe : ${pw.cashier}`);
    console.log(`  Clients         ${customers.map(([p, n]) => `${n} (${p.slice(4)})`).join(', ')}`);
    console.log(`                  code secret des clients de démo : ${demoPin}`);
    console.log(`${line}\n  Notez ces mots de passe maintenant : ils ne seront plus affichés.\n${line}\n`);
  } else if (args.bootstrap) {
    // Mode « démarrage de production » : lit les paramètres dans les variables d'environnement (utile pour un hébergeur
    // comme Render où la commande de construction tourne à chaque déploiement). Crée l'administrateur avec un mot de
    // passe choisi (connexion directe, pas d'activation) et une première station. Idempotent : ne refait rien si un
    // administrateur existe déjà dans la base.
    const phone = process.env.MY_ADMIN_PHONE;
    const name = process.env.MY_ADMIN_NAME;
    const password = process.env.MY_ADMIN_PASSWORD;
    const stationName = process.env.STATION_NAME || 'Station principale';
    const stationCode = (process.env.STATION_CODE || 'ST1').toUpperCase();
    if (!phone || !name || !password) {
      fail('Il manque MY_ADMIN_PHONE, MY_ADMIN_NAME ou MY_ADMIN_PASSWORD dans les variables d’environnement.');
    }
    if (staffCount > 0) {
      console.log('Administrateur déjà présent — rien à faire.');
    } else {
      let station = listStations(ctx).find((s) => s.code === stationCode);
      if (!station) {
        station = createStation(ctx, null, { code: stationCode, name: stationName });
      }
      const admin = await createStaff(ctx, null, { role: 'admin', phone, name, password });
      console.log(`\n${line}\n  Base amorcée pour la production\n${line}`);
      console.log(`  Administrateur  ${admin.phone}   (${admin.name})`);
      console.log(`  Mot de passe    : celui défini dans la variable MY_ADMIN_PASSWORD`);
      console.log(`  Première station : ${station.name} (${station.code})`);
      console.log(`${line}\n  Connectez-vous dans l'application en mode « Personnel » avec votre numéro\n  et le mot de passe ci-dessus. Créez ensuite le gérant et les caissiers depuis\n  Gestion > Équipe : chacun recevra son propre code d'activation.\n${line}\n`);
    }
  } else {
    if (!args['admin-phone'] || !args['admin-name']) {
      fail('Il manque --admin-phone et/ou --admin-name.\nExemple : npm run seed -- --admin-phone=77XXXXXXX --admin-name="Prénom Nom" --station-code=DK1 --station-name="Station Dakar 1"');
    }
    const existingAdmin = db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin'").get().n;
    if (existingAdmin > 0) fail('Un administrateur existe déjà. Les autres comptes se créent depuis l’application (menu Gestion > Équipe).');
    let stationInfo = null;
    if (args['station-code']) {
      if (!args['station-name']) fail('Il manque --station-name.');
      const code = String(args['station-code']).trim().toUpperCase();
      stationInfo = listStations(ctx).find((s) => s.code === code) ?? createStation(ctx, null, { code, name: String(args['station-name']) });
    }
    const admin = await createStaff(ctx, null, { role: 'admin', phone: String(args['admin-phone']), name: String(args['admin-name']) });
    console.log(`\n${line}\n  Compte administrateur créé\n${line}`);
    console.log(`  Téléphone         : ${admin.phone}`);
    console.log(`  Code d'activation : ${admin.activationCode.replace(/(\d{4})(\d{4})/, '$1 $2')}   (valable 72 heures, un seul usage)`);
    if (stationInfo) console.log(`  Station           : ${stationInfo.name} (${stationInfo.code})`);
    console.log(`${line}\n  Remettez ce code à l'administrateur. Il ouvre l'application, onglet « Personnel »,\n  « Activer mon compte », saisit son numéro et ce code, puis CHOISIT son mot de passe :\n  personne d'autre (pas même vous) ne le connaîtra. Il crée ensuite le gérant et les\n  caissiers depuis Gestion > Équipe : chacun reçoit son propre code d'activation.\n${line}\n`);
  }
} catch (e) {
  fail(e?.message ?? String(e));
} finally {
  db.close();
}
