// Point d'entrée : lit la configuration (variables d'environnement), ouvre la base, démarre le serveur.
import { loadConfig } from './src/config.js';
import { openDb } from './src/db.js';
import { initAuth } from './src/auth.js';
import { createApp, runMaintenance } from './src/app.js';

try {
  process.loadEnvFile(); // lit le fichier .env s'il existe (les variables déjà définies ont priorité)
} catch {
  /* pas de fichier .env : on utilise l'environnement du serveur */
}

const cfg = loadConfig();
const db = openDb(cfg.dbPath);
const ctx = { db, cfg, now: () => Date.now(), fetch: globalThis.fetch };
initAuth(ctx); // poivre des codes secrets : refuse de démarrer s'il manque (https) ou s'il a changé
const { server } = createApp(ctx);

if (!cfg.publicUrl.startsWith('https://')) {
  console.warn('⚠ PUBLIC_URL n’est pas en https : acceptable pour un essai local, INTERDIT avec de l’argent réel.');
}
if (cfg.wave.apiKey && !cfg.wave.webhookSecret && !cfg.wave.webhookBearer) {
  console.warn('⚠ Wave : WAVE_WEBHOOK_SECRET absent — les webhooks seront refusés (le rattrapage automatique reste actif).');
}
if (!cfg.trustProxy) {
  console.warn('ℹ TRUST_PROXY=non : si le serveur est derrière un proxy (Caddy, Nginx, Render…), mettez TRUST_PROXY=oui (avec HOST=127.0.0.1).');
}
if (!cfg.pinPepper) {
  console.warn('⚠ PIN_PEPPER absent : acceptable pour un essai local, INTERDIT avec de l’argent réel (une base volée révélerait les codes secrets).');
}

server.listen(cfg.port, cfg.host, () => {
  console.log(`${cfg.brand} — écoute sur http://${cfg.host}:${cfg.port} (base : ${cfg.dbPath})`);
});

const timer = setInterval(() => runMaintenance(ctx), 30_000);
timer.unref();
runMaintenance(ctx);

function shutdown(signal) {
  console.log(`${signal} reçu : arrêt propre…`);
  clearInterval(timer);
  server.close(() => {
    try {
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      db.close();
    } catch { /* déjà fermée */ }
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
