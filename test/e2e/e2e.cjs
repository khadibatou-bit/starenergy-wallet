// Test de bout en bout de l'application dans un vrai navigateur (Chromium), avec un faux serveur Wave local.
//
// Ce test n'est PAS lancé par « npm test » : il a besoin de Playwright, que le projet n'installe pas (zéro dépendance).
// Sur un poste de développement :
//     npm install --no-save playwright && npx playwright install chromium
//     node test/e2e/e2e.cjs
// Il crée une base de démonstration temporaire, lance le serveur sur le port 3100 et un faux Wave sur le port 3199, joue les
// scénarios (client, caisse, gérant, administrateur) et enregistre des captures d'écran. Tout est écrit dans un dossier
// temporaire (affiché à la fin). Il ne touche jamais à votre vraie base ni aux vrais serveurs Wave.
const { chromium } = require('playwright');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');

const ROOT = path.resolve(__dirname, '..', '..');
const SCR = fs.mkdtempSync(path.join(os.tmpdir(), 'star-wallet-e2e-'));
const SHOTS = `${SCR}/shots`;
fs.rmSync(SHOTS, { recursive: true, force: true });
fs.mkdirSync(SHOTS, { recursive: true });
fs.rmSync(`${SCR}/ui`, { recursive: true, force: true });
fs.mkdirSync(`${SCR}/ui`, { recursive: true });
const DB = `${SCR}/ui/wallet.db`;
const PORT = 3100;
const WPORT = 3199;
const BASE = `http://127.0.0.1:${PORT}`;
const NODE = ['--disable-warning=ExperimentalWarning'];

const results = [];
const registry = {};
const problems = [];
const check = (name, ok, extra = '') => {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? 'OK    ' : 'ÉCHEC '} ${name}${extra ? `  (${extra})` : ''}`);
};

// ---------------------------------------------------------------- base de démonstration + faux Wave + serveur
const seedOut = execFileSync('node', [...NODE, 'scripts/seed.js', '--demo'], { cwd: ROOT, env: { ...process.env, DB_PATH: DB, PUBLIC_URL: BASE }, encoding: 'utf8' });
const pw = {
  admin: /Administrateur\s+\S+\s+mot de passe : (\S+)/.exec(seedOut)[1],
  manager: /Gérant\s+\S+\s+mot de passe : (\S+)/.exec(seedOut)[1],
  cashier: /Caissier\s+\S+\s+mot de passe : (\S+)/.exec(seedOut)[1],
};

const sessions = new Map();
const wave = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
    const u = new URL(req.url, 'http://x');
    if (req.method === 'POST' && u.pathname === '/v1/checkout/sessions') {
      if (req.headers.authorization !== 'Bearer ui-test-key') return send(401, { code: 'unauthorized' });
      const b = JSON.parse(body);
      const id = `cos-ui${String(sessions.size + 1).padStart(4, '0')}`;
      const s = { id, amount: b.amount, currency: b.currency, client_reference: b.client_reference, checkout_status: 'open', payment_status: 'processing', wave_launch_url: `https://pay.wave.com/c/${id}` };
      sessions.set(id, s);
      return send(200, s);
    }
    const m = u.pathname.match(/^\/v1\/checkout\/sessions\/(.+)$/);
    if (req.method === 'GET' && m) { const s = sessions.get(m[1]); return s ? send(200, s) : send(404, { code: 'not-found' }); }
    send(404, {});
  });
});

async function sendWebhook(session, eventId) {
  const raw = JSON.stringify({ id: eventId, type: 'checkout.session.completed', data: { id: session.id, amount: session.amount, currency: session.currency, client_reference: session.client_reference, checkout_status: 'complete', payment_status: 'succeeded' } });
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = crypto.createHmac('sha256', 'ui-test-secret').update(ts).update(raw).digest('hex');
  const r = await fetch(`${BASE}/webhooks/wave`, { method: 'POST', headers: { 'content-type': 'application/json', 'wave-signature': `t=${ts},v1=${sig}` }, body: raw });
  return r.status;
}

const T = (str) => new RegExp(str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '\\s'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  await new Promise((r) => wave.listen(WPORT, '127.0.0.1', r));
  const srv = spawn('node', [...NODE, 'server.js'], {
    cwd: ROOT,
    env: { ...process.env, DB_PATH: DB, PORT: String(PORT), HOST: '127.0.0.1', PUBLIC_URL: BASE, WAVE_API_KEY: 'ui-test-key', WAVE_WEBHOOK_SECRET: 'ui-test-secret', WAVE_BASE_URL: `http://127.0.0.1:${WPORT}`, WAVE_MERCHANT_CODE: '123456', OM_MERCHANT_CODE: '654321' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverLog = '';
  srv.stdout.on('data', (d) => (serverLog += d));
  srv.stderr.on('data', (d) => (serverLog += d));
  for (let i = 0; i < 50; i++) { try { if ((await fetch(`${BASE}/api/health`)).ok) break; } catch { /* pas encore prêt */ } await sleep(200); }

  const browser = await chromium.launch();
  const SCALE = Number(process.env.E2E_SCALE) || 1; // E2E_SCALE=2 : captures d'écran en haute définition
  const mobile = { viewport: { width: 390, height: 844 }, deviceScaleFactor: SCALE, isMobile: true, hasTouch: true, locale: 'fr-FR', timezoneId: 'Africa/Dakar' };
  const desktop = { viewport: { width: 1280, height: 800 }, deviceScaleFactor: SCALE, locale: 'fr-FR', timezoneId: 'Africa/Dakar' };
  const watch = (page, name) => {
    registry[name] = page;
    // Les réponses 400, 401, 403 et 409 sont des refus voulus (connexion, code secret trop simple ou faux, portefeuille bloqué) : ce ne sont pas des erreurs.
    page.on('console', (m) => { if (m.type() === 'error' && !/status of (400|401|403|409)/.test(m.text())) problems.push(`[${name}] console : ${m.text()}`); });
    page.on('pageerror', (e) => problems.push(`[${name}] erreur JS : ${e.message}`));
  };
  // Les bandeaux (« Demande refusée. », etc.) disparaissent d'eux-mêmes ; on attend leur départ pour que les captures soient nettes.
  const shot = async (page, name) => {
    await page.locator('.toast').first().waitFor({ state: 'detached', timeout: 6000 }).catch(() => {});
    return page.screenshot({ path: `${SHOTS}/${name}.png` });
  };
  const step = async (name, page, fn) => {
    try { await fn(); } catch (e) {
      check(name, false, String(e.message).split('\n').slice(0, 3).join(' ⏎ ').slice(0, 330));
      for (const [who, pg] of Object.entries(registry)) { try { await shot(pg, `echec-${name.replace(/\W+/g, '-').slice(0, 30)}-${who}`); } catch { /* ignoré */ } }
    }
  };
  const lcdLabel = async (page) => ((await page.locator('.lcd svg.seg').first().getAttribute('aria-label')) ?? '').replace(/\s/g, ' ');
  const balanceIs = async (page, label, ms = 12000) => {
    try { await page.waitForFunction((l) => (document.querySelector('.lcd svg.seg')?.getAttribute('aria-label') ?? '').replace(/\s/g, ' ') === l, label, { timeout: ms }); return true; } catch { return false; }
  };
  const apiGet = (page, path) => page.evaluate(async (p) => (await fetch(p, { credentials: 'same-origin' })).json(), path);
  const apiPost = (page, path, body) => page.evaluate(async ([p, b]) => {
    const r = await fetch(p, { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json', 'X-Requested-With': 'star-wallet' }, body: JSON.stringify(b) });
    return { status: r.status, body: await r.json().catch(() => null) };
  }, [path, body]);

  // ---------------------------------------------------------------- client : connexion, solde, code de paiement
  const custCtx = await browser.newContext(mobile);
  await custCtx.route('https://pay.wave.com/**', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title>Wave</title><h1>Page Wave simulée</h1>' }));
  const cp = await custCtx.newPage();
  watch(cp, 'client');
  let code = '';
  await step('client : connexion', cp, async () => {
    await cp.goto(`${BASE}/`);
    await cp.getByRole('heading', { name: 'Connexion' }).waitFor();
    await shot(cp, '01-connexion');
    await cp.getByPlaceholder('77 123 45 67').fill('771000001');
    await cp.getByPlaceholder('••••••').fill('482915');
    await cp.getByRole('button', { name: 'Se connecter' }).click();
    await cp.getByRole('button', { name: 'Payer à la caisse' }).waitFor();
    check('client : connexion et affichage du solde', await balanceIs(cp, '20 000 francs CFA', 5000), await lcdLabel(cp));
    await shot(cp, '02-client-accueil');
  });
  await step('client : code de paiement', cp, async () => {
    await cp.getByRole('button', { name: 'Payer à la caisse' }).click();
    await cp.locator('.lcd--code svg').waitFor();
    code = (await cp.locator('.lcd--code svg').getAttribute('aria-label')).replace(/\D/g, '');
    check('client : code de paiement à 8 chiffres', /^\d{8}$/.test(code), code);
    await shot(cp, '03-client-code');
  });

  // ---------------------------------------------------------------- caissier : encaisse 5 000 FCFA
  const cashCtx = await browser.newContext(mobile);
  const sp = await cashCtx.newPage();
  watch(sp, 'caisse');
  await step('caisse : connexion', sp, async () => {
    await sp.goto(`${BASE}/`);
    await sp.getByRole('button', { name: 'Personnel' }).click();
    await sp.getByPlaceholder('77 123 45 67').fill('770000902');
    await sp.getByPlaceholder('Votre mot de passe').fill(pw.cashier);
    await sp.getByRole('button', { name: 'Se connecter' }).click();
    await sp.getByRole('link', { name: /Encaisser un client/ }).waitFor();
    check('caisse : connexion et menu', true);
    await shot(sp, '04-caisse-accueil');
  });
  await step('caisse : encaissement', sp, async () => {
    await sp.getByRole('link', { name: /Encaisser un client/ }).click();
    await sp.getByPlaceholder('0000 0000').fill(code);
    await sp.getByPlaceholder('Montant en FCFA').fill('5000');
    await shot(sp, '05-caisse-encaisser');
    await sp.getByRole('button', { name: 'Envoyer au client' }).click();
    await sp.getByText(/En attente de/).waitFor({ timeout: 8000 });
    await shot(sp, '06-caisse-attente');
    const dlg = cp.getByRole('dialog', { name: 'Demande de paiement' });
    await dlg.waitFor({ timeout: 10000 });
    check('client : la demande de paiement apparaît toute seule', true);
    await shot(cp, '07-client-demande');
    await dlg.getByRole('button', { name: /Payer 5 000 FCFA/ }).click();
    await cp.getByText(T('5 000 FCFA payés')).waitFor({ timeout: 8000 });
    check('client : paiement accepté, points fidélité', await cp.getByText(T('+5 points')).count() === 1);
    await shot(cp, '08-client-paye');
    await sp.getByRole('heading', { name: 'Paiement reçu' }).waitFor({ timeout: 8000 });
    check('caisse : « Paiement reçu » affiché', true);
    await shot(sp, '09-caisse-recu');
    await cp.getByRole('button', { name: 'Terminé' }).click();
    check('client : solde 15 000 après paiement', await balanceIs(cp, '15 000 francs CFA', 6000), await lcdLabel(cp));
  });

  // ---------------------------------------------------------------- caissier : recharge en espèces
  await step('caisse : recharge en espèces', sp, async () => {
    await sp.goto(`${BASE}/#/c/cash`);
    await sp.getByPlaceholder('77 123 45 67').fill('771000001');
    await sp.getByText(/Awa Diop/).waitFor({ timeout: 6000 });
    await sp.getByPlaceholder('Montant reçu en FCFA').fill('10000');
    await shot(sp, '10-caisse-recharge');
    await sp.getByRole('button', { name: 'Créditer le solde' }).click();
    await sp.getByRole('dialog').getByRole('button', { name: /Oui, créditer/ }).click();
    await sp.getByText(T('10 000 FCFA crédités')).waitFor({ timeout: 8000 });
    check('caisse : 10 000 FCFA crédités', true);
    await shot(sp, '11-caisse-recharge-ok');
    check('client : solde 25 000 après recharge espèces (mise à jour automatique)', await balanceIs(cp, '25 000 francs CFA', 12000), await lcdLabel(cp));
  });

  // ---------------------------------------------------------------- client : recharge Wave (faux Wave local)
  await step('client : recharge Wave', cp, async () => {
    await cp.goto(`${BASE}/#/recharge`);
    await shot(cp, '12-client-recharger');
    await cp.locator('.method--wave').click();
    await cp.getByPlaceholder('Montant en FCFA').fill('10000');
    await shot(cp, '13-client-wave');
    await Promise.all([cp.waitForURL(/pay\.wave\.com/, { timeout: 8000 }), cp.getByRole('button', { name: 'Payer avec Wave' }).click()]);
    check('client : redirigé vers la page de paiement Wave', /pay\.wave\.com\/c\/cos-ui0001/.test(cp.url()), cp.url());
    const s = [...sessions.values()][0];
    check('Wave : montant et référence envoyés correctement', s && s.amount === '10000' && s.currency === 'XOF' && /^tp_[0-9a-f]{24}$/.test(s.client_reference), JSON.stringify(s && { a: s.amount, c: s.currency, r: s.client_reference }));
    // paiement fait côté Wave → Wave appelle notre webhook
    s.checkout_status = 'complete';
    s.payment_status = 'succeeded';
    check('webhook Wave signé accepté', (await sendWebhook(s, 'AE_ui_0001')) === 200);
    check('webhook rejoué : accepté sans double crédit', (await sendWebhook(s, 'AE_ui_0001')) === 200);
    await cp.goto(`${BASE}/?topup=${s.client_reference}&r=ok`);
    await cp.getByRole('button', { name: 'Payer à la caisse' }).waitFor({ timeout: 8000 });
    await shot(cp, '14-client-retour-wave');
    check('client : solde 35 000 après Wave (crédité une seule fois)', await balanceIs(cp, '35 000 francs CFA', 8000), await lcdLabel(cp));
  });

  // ---------------------------------------------------------------- client : Orange Money assisté, confirmé par la caisse
  await step('client : recharge Orange Money assistée', cp, async () => {
    await cp.goto(`${BASE}/#/recharge`);
    await cp.locator('.method--om').click();
    await cp.getByPlaceholder('Montant en FCFA').fill('5000');
    await cp.getByPlaceholder(/MP261208/).fill('OM261208.1200.A12345');
    await shot(cp, '15-client-orange');
    await cp.getByRole('button', { name: 'Envoyer pour confirmation' }).click();
    await cp.getByText(/en attente|À confirmer|attente de confirmation/i).first().waitFor({ timeout: 6000 });
    await shot(cp, '16-client-orange-envoye');
    check('client : demande de recharge Orange envoyée', true);
  });
  // Règle de séparation : la caissière qui a créé le compte du client ne confirme pas sa recharge ; le gérant, lui, le peut.
  await step('caisse : confirmation refusée pour son propre client, avec la raison', sp, async () => {
    await sp.goto(`${BASE}/#/c/pending`);
    await sp.getByText(/OM261208\.1200\.A12345/).waitFor({ timeout: 8000 });
    const why = (await sp.locator('.row__why').first().innerText()).replace(/\s+/g, ' ');
    const disabled = await sp.getByRole('button', { name: 'Confirmer', exact: true }).first().isDisabled();
    check('caisse : « Confirmer » désactivé pour un client dont elle a créé le compte, la raison est affichée', disabled && /créé le compte/.test(why), why);
    await shot(sp, '17-caisse-a-confirmer');
  });

  // ---------------------------------------------------------------- gérant (ordinateur) : tableau de bord, remboursement, clients, journal
  const mgrCtx = await browser.newContext(desktop);
  const mp = await mgrCtx.newPage();
  watch(mp, 'gérant');
  await step('gérant : connexion', mp, async () => {
    await mp.goto(`${BASE}/`);
    await mp.getByRole('button', { name: 'Personnel' }).click();
    await mp.getByPlaceholder('77 123 45 67').fill('770000901');
    await mp.getByPlaceholder('Votre mot de passe').fill(pw.manager);
    await mp.getByRole('button', { name: 'Se connecter' }).click();
    await mp.getByRole('link', { name: /Encaisser un client/ }).waitFor();
  });
  await step('gérant : confirmer la recharge Orange', mp, async () => {
    await mp.goto(`${BASE}/#/g/dashboard`);
    await mp.getByText(/recharge.* Wave ou Orange Money à confirmer/).waitFor({ timeout: 8000 });
    await mp.goto(`${BASE}/#/g/pending`);
    await mp.getByText(/OM261208\.1200\.A12345/).waitFor({ timeout: 8000 });
    check('gérant : le bouton « Confirmer » est actif', await mp.getByRole('button', { name: 'Confirmer', exact: true }).first().isEnabled());
    await mp.getByRole('button', { name: 'Confirmer', exact: true }).first().click();
    await mp.getByRole('dialog').getByRole('button', { name: /^Créditer/ }).click();
    await mp.getByText(/Aucune recharge à confirmer/).waitFor({ timeout: 8000 });
    check('gérant : recharge Orange confirmée', true);
    await cp.goto(`${BASE}/#/home`);
    check('client : solde 40 000 après Orange Money', await balanceIs(cp, '40 000 francs CFA', 8000), await lcdLabel(cp));
  });
  await step('gérant : tableau de bord', mp, async () => {
    await mp.goto(`${BASE}/#/g/dashboard`);
    await mp.getByRole('heading', { name: 'Tableau de bord' }).waitFor({ timeout: 8000 });
    await mp.getByText(/Contrôle des comptes : tout est cohérent/).waitFor({ timeout: 8000 });
    check('gérant : tableau de bord, comptes cohérents', true);
    await mp.getByRole('heading', { name: 'Espèces encaissées, pas encore clôturées' }).waitFor({ timeout: 6000 });
    check('gérant : les espèces non clôturées sont listées par caissier', /Caissier Démo/.test(await mp.locator('section', { has: mp.getByRole('heading', { name: 'Espèces encaissées, pas encore clôturées' }) }).innerText()));
    await shot(mp, '18-gerant-tableau');
    const tape = await mp.locator('.tape').innerText();
    const flat = tape.replace(/\s+/g, ' ');
    check('gérant : bande de caisse correcte (paiement 5 000, recharges 50 000, dû aux clients 45 000)', /Paiements reçus \(1\) 5 000/.test(flat) && /Total des recharges 50 000/.test(flat) && /Solde total des clients \(3 comptes\) 45 000/.test(flat), tape.replace(/\s+/g, ' ').slice(0, 260));
  });
  await step('gérant : remboursement', mp, async () => {
    await mp.goto(`${BASE}/#/g/payments`);
    await mp.getByText(T('5 000 FCFA, Awa D.')).waitFor({ timeout: 8000 });
    await shot(mp, '19-gerant-paiements');
    await mp.getByRole('button', { name: 'Rembourser', exact: true }).first().click();
    await mp.getByRole('dialog').locator('select').selectOption({ label: 'Erreur de saisie du montant' });
    await shot(mp, '20-gerant-remboursement');
    await mp.getByRole('dialog').getByRole('button', { name: 'Rembourser le client' }).click();
    await mp.getByText('Remboursé', { exact: true }).waitFor({ timeout: 8000 });
    check('gérant : paiement remboursé', true);
    check('client : solde 45 000 après remboursement', await balanceIs(cp, '45 000 francs CFA', 12000), await lcdLabel(cp));
  });
  await step('gérant : clients (bloquer / débloquer)', mp, async () => {
    await mp.goto(`${BASE}/#/g/customers`);
    await mp.getByPlaceholder(/Nom ou numéro/).fill('Awa');
    await mp.getByRole('cell', { name: 'Awa Diop' }).waitFor({ timeout: 8000 });
    await shot(mp, '21-gerant-clients');
    await mp.getByRole('button', { name: 'Bloquer' }).click();
    await mp.getByRole('dialog').getByRole('button', { name: 'Bloquer' }).click();
    await mp.getByText('Bloqué', { exact: true }).waitFor({ timeout: 6000 });
    check('gérant : portefeuille bloqué', true);
    await mp.getByRole('button', { name: 'Débloquer' }).click();
    await mp.getByRole('dialog').getByRole('button', { name: 'Débloquer' }).click();
    await mp.getByText('Actif', { exact: true }).waitFor({ timeout: 6000 });
    check('gérant : portefeuille débloqué', true);
  });
  await step('gérant : équipe et journal', mp, async () => {
    await mp.goto(`${BASE}/#/g/team`);
    await mp.getByRole('heading', { name: 'Équipe et stations' }).waitFor();
    await mp.getByText('Caissier Démo').first().waitFor({ timeout: 6000 });
    await shot(mp, '22-gerant-equipe');
    await mp.goto(`${BASE}/#/g/audit`);
    await mp.getByRole('heading', { name: 'Journal et export' }).waitFor();
    await mp.getByText('Paiement remboursé').first().waitFor({ timeout: 8000 });
    await shot(mp, '23-gerant-journal');
    const href = await mp.getByRole('link', { name: /Télécharger le journal/ }).getAttribute('href');
    const csv = await mp.evaluate(async (u) => { const r = await fetch(u, { credentials: 'same-origin' }); return { status: r.status, type: r.headers.get('content-type'), disp: r.headers.get('content-disposition'), text: await r.text() }; }, href);
    check('export CSV du journal', csv.status === 200 && /csv/.test(csv.type) && /attachment/.test(csv.disp ?? '') && /montant_fcfa/.test(csv.text) && /Recharge Wave|topup_wave|Wave/i.test(csv.text), `${csv.status} ${csv.type} ${csv.text.split('\n').length} lignes`);
  });

  // ---------------------------------------------------------------- administrateur : stations
  const admCtx = await browser.newContext(desktop);
  const ap = await admCtx.newPage();
  watch(ap, 'admin');
  await step('admin : connexion et création de station', ap, async () => {
    await ap.goto(`${BASE}/`);
    await ap.getByRole('button', { name: 'Personnel' }).click();
    await ap.getByPlaceholder('77 123 45 67').fill('770000900');
    await ap.getByPlaceholder('Votre mot de passe').fill(pw.admin);
    await ap.getByRole('button', { name: 'Se connecter' }).click();
    await ap.getByRole('heading', { name: 'Tableau de bord' }).waitFor({ timeout: 8000 });
    await ap.goto(`${BASE}/#/g/team`);
    await ap.getByRole('heading', { name: 'Ajouter une station' }).waitFor({ timeout: 6000 });
    await ap.getByPlaceholder('Ex. DK2').fill('DK2');
    await ap.getByPlaceholder('Nom de la station').fill('Station Dakar 2');
    await ap.getByRole('button', { name: 'Créer la station' }).click();
    await ap.getByRole('cell', { name: 'DK2', exact: true }).waitFor({ timeout: 6000 });
    check('admin : station créée', true);
    await shot(ap, '24-admin-equipe');
  });
  await step('admin : consulte sans toucher à l’argent ni aux portefeuilles', ap, async () => {
    await ap.goto(`${BASE}/#/g/dashboard`);
    await ap.getByRole('heading', { name: 'Tableau de bord' }).waitFor({ timeout: 6000 });
    const links = await ap.locator('nav.sidenav a').allInnerTexts();
    check('admin : pas de pages « À confirmer » ni « Paiements » dans son menu', links.length >= 4 && !links.some((t) => /À confirmer|Paiements/.test(t)), links.join(' | '));
    await ap.goto(`${BASE}/#/g/customers`);
    await ap.getByPlaceholder(/Nom ou numéro/).fill('Awa');
    await ap.getByRole('cell', { name: 'Awa Diop' }).waitFor({ timeout: 8000 });
    check('admin : aucun bouton Bloquer, Débloquer ni Code oublié sur un client', (await ap.getByRole('button', { name: /Bloquer|Débloquer|Code oublié/ }).count()) === 0);
    await shot(ap, '34-admin-clients');
    await ap.goto(`${BASE}/#/g/pending`);
    await ap.getByRole('heading', { name: 'Tableau de bord' }).waitFor({ timeout: 6000 });
    check('admin : l’adresse de la page « À confirmer » ramène au tableau de bord', true);
  });
  let staffCode = '';
  await step('admin : crée un caissier, le code d’activation s’affiche une seule fois', ap, async () => {
    await ap.goto(`${BASE}/#/g/team`);
    await ap.getByRole('heading', { name: 'Ajouter un membre du personnel' }).waitFor({ timeout: 6000 });
    check('admin : le formulaire ne demande aucun mot de passe', (await ap.getByPlaceholder('10 caractères minimum').count()) === 0);
    await ap.getByPlaceholder('Prénom et nom').fill('Moussa Ndiaye');
    await ap.getByPlaceholder('77 123 45 67').fill('773334455');
    await ap.getByRole('button', { name: 'Créer le compte' }).click();
    const dlg = ap.getByRole('dialog');
    await dlg.locator('.lcd--code svg').waitFor({ timeout: 6000 });
    staffCode = (await dlg.locator('.lcd--code svg').getAttribute('aria-label')).replace(/\D/g, '');
    check('admin : code d’activation à 8 chiffres pour le nouveau caissier', /^\d{8}$/.test(staffCode), staffCode);
    await shot(ap, '35-admin-code-activation');
    await dlg.getByRole('button', { name: 'Fermer' }).click();
    await ap.getByRole('row', { name: /Moussa Ndiaye/ }).getByText('En attente d’activation').waitFor({ timeout: 6000 });
    check('admin : le compte est « en attente d’activation » tant que la personne n’a pas choisi son mot de passe', true);
  });
  const c5 = await browser.newContext(mobile);
  const p5 = await c5.newPage();
  watch(p5, 'nouveau-caissier');
  await step('personnel : le nouveau caissier choisit lui-même son mot de passe', p5, async () => {
    await p5.goto(`${BASE}/`);
    await p5.getByRole('button', { name: 'Personnel' }).click();
    await p5.getByPlaceholder('77 123 45 67').fill('773334455');
    await p5.getByPlaceholder('Votre mot de passe').fill('Un-Mot-De-Passe-Quelconque-26');
    await p5.getByRole('button', { name: 'Se connecter' }).click();
    await p5.locator('p.error').filter({ hasText: /incorrect/ }).waitFor({ timeout: 6000 });
    check('personnel : aucune connexion possible avant l’activation', true);
    await p5.getByRole('button', { name: 'Activer mon compte' }).click();
    await p5.getByRole('heading', { name: 'Activer mon compte' }).waitFor();
    await p5.getByPlaceholder('77 123 45 67').fill('773334455');
    await p5.getByPlaceholder('0000 0000').fill(staffCode);
    const pws = p5.getByPlaceholder('10 caractères minimum');
    await pws.nth(0).fill('password1234');
    await pws.nth(1).fill('password1234');
    await p5.getByRole('button', { name: 'Activer mon compte' }).click();
    await p5.locator('p.error').filter({ hasText: /trop facile/ }).waitFor({ timeout: 6000 });
    check('activation du personnel : un mot de passe trop faible est refusé', true);
    await pws.nth(0).fill('Soleil-Rouge-Dakar-26');
    await pws.nth(1).fill('Soleil-Rouge-Dakar-27');
    await p5.getByRole('button', { name: 'Activer mon compte' }).click();
    await p5.locator('p.error').filter({ hasText: /pas identiques/ }).waitFor({ timeout: 6000 });
    await pws.nth(1).fill('Soleil-Rouge-Dakar-26');
    await shot(p5, '36-personnel-activation');
    await p5.getByRole('button', { name: 'Activer mon compte' }).click();
    await p5.getByRole('link', { name: /Encaisser un client/ }).waitFor({ timeout: 8000 });
    check('personnel : compte activé, le caissier arrive à la caisse', true);
    await shot(p5, '37-personnel-caisse');
  });
  await step('admin : le compte devient actif, « Nouveau code » relance l’accès', ap, async () => {
    await ap.reload();
    await ap.getByRole('row', { name: /Moussa Ndiaye/ }).getByText('Actif', { exact: true }).waitFor({ timeout: 8000 });
    check('admin : le caissier apparaît « Actif » après son activation', true);
    await ap.getByRole('row', { name: /Moussa Ndiaye/ }).getByRole('button', { name: 'Nouveau code' }).click();
    await ap.getByRole('dialog').getByRole('button', { name: 'Générer un code' }).click();
    await ap.getByRole('dialog').locator('.lcd--code svg').waitFor({ timeout: 6000 });
    const again = (await ap.getByRole('dialog').locator('.lcd--code svg').getAttribute('aria-label')).replace(/\D/g, '');
    check('admin : un nouveau code d’activation est généré, différent du premier', /^\d{8}$/.test(again) && again !== staffCode, again);
    await ap.getByRole('dialog').getByRole('button', { name: 'Fermer' }).click();
    await ap.getByRole('row', { name: /Moussa Ndiaye/ }).getByText('En attente d’activation').waitFor({ timeout: 6000 });
    await p5.reload();
    await p5.getByRole('heading', { name: 'Connexion' }).waitFor({ timeout: 8000 });
    check('personnel : après la relance, l’ancienne session du caissier est fermée', true);
    await c5.close();
  });

  // ---------------------------------------------------------------- scénarios complémentaires
  const c3 = await browser.newContext(mobile);
  const p3 = await c3.newPage();
  watch(p3, 'client2');
  await step('client : connexion refusée sans rien révéler', p3, async () => {
    await p3.goto(`${BASE}/`);
    const attempt = async (phone, pin) => {
      await p3.getByPlaceholder('77 123 45 67').fill(phone);
      await p3.getByPlaceholder('••••••').fill(pin);
      await Promise.all([p3.waitForResponse((r) => r.url().endsWith('/api/login')), p3.getByRole('button', { name: 'Se connecter' }).click()]);
      await p3.waitForTimeout(250);
      return (await p3.locator('p.error').innerText()).trim();
    };
    const m1 = await attempt('771000001', '111222');
    const m2 = await attempt('779999999', '111222');
    check('connexion refusée : même message pour un numéro connu ou inconnu', m1 === m2 && m1.length > 5, m1);
    await shot(p3, '25-connexion-refusee');
  });
  await step('client : refuse une demande de paiement', p3, async () => {
    await p3.getByPlaceholder('77 123 45 67').fill('771000001');
    await p3.getByPlaceholder('••••••').fill('482915');
    await p3.getByRole('button', { name: 'Se connecter' }).click();
    await p3.getByRole('button', { name: 'Payer à la caisse' }).click();
    await p3.locator('.lcd--code svg').waitFor();
    const code2 = (await p3.locator('.lcd--code svg').getAttribute('aria-label')).replace(/\D/g, '');
    await sp.goto(`${BASE}/#/c/charge`);
    await sp.getByPlaceholder('0000 0000').fill(code2);
    await sp.getByPlaceholder('Montant en FCFA').fill('1000');
    await sp.getByRole('button', { name: 'Envoyer au client' }).click();
    const dlg = p3.getByRole('dialog', { name: 'Demande de paiement' });
    await dlg.waitFor({ timeout: 10000 });
    await dlg.getByRole('button', { name: 'Refuser' }).click();
    await sp.getByRole('heading', { name: 'Pas de paiement' }).waitFor({ timeout: 8000 });
    await shot(sp, '26-caisse-refuse');
    const w = await apiGet(p3, '/api/customer/wallet');
    check('client refuse : la caisse voit « Pas de paiement » et le solde reste 45 000', w.balance === 45000, JSON.stringify(w).slice(0, 90));
  });
  await step('caisse : nouveau client puis activation par le client', sp, async () => {
    await sp.goto(`${BASE}/#/c/new`);
    await sp.getByPlaceholder('Prénom et nom').fill('Cheikh Fall');
    await sp.getByPlaceholder('77 123 45 67').fill('772223344');
    await sp.getByRole('button', { name: 'Créer le compte' }).click();
    await sp.getByText(/Compte créé pour Cheikh Fall/).waitFor({ timeout: 8000 });
    const act = (await sp.locator('.lcd--code svg').getAttribute('aria-label')).replace(/\D/g, '');
    check('caisse : code d’activation à 8 chiffres affiché', /^\d{8}$/.test(act), act);
    await shot(sp, '27-caisse-client-cree');
    const c4 = await browser.newContext(mobile);
    const p4 = await c4.newPage();
    watch(p4, 'client3');
    await p4.goto(`${BASE}/`);
    await p4.getByRole('button', { name: 'Activer mon compte' }).click();
    await p4.getByPlaceholder('77 123 45 67').fill('772223344');
    await p4.getByPlaceholder('0000 0000').fill(act);
    await p4.getByPlaceholder('6 chiffres').nth(0).fill('123456');
    await p4.getByPlaceholder('6 chiffres').nth(1).fill('123456');
    await p4.getByRole('button', { name: 'Activer mon compte' }).click();
    await p4.locator('p.error').filter({ hasText: /facile/ }).waitFor({ timeout: 6000 });
    check('activation : un code secret trop simple (123456) est refusé', true);
    await p4.getByPlaceholder('6 chiffres').nth(0).fill('739152');
    await p4.getByPlaceholder('6 chiffres').nth(1).fill('739152');
    await shot(p4, '28-client-activation');
    await p4.getByRole('button', { name: 'Activer mon compte' }).click();
    await p4.getByRole('button', { name: 'Payer à la caisse' }).waitFor({ timeout: 8000 });
    check('client : compte activé, connecté, solde 0', await balanceIs(p4, '0 francs CFA', 4000), await lcdLabel(p4));
    await c4.close();
  });
  await step('caisse : clôture de caisse à l’aveugle', sp, async () => {
    await sp.goto(`${BASE}/#/c/closing`);
    await sp.getByPlaceholder('Total compté en FCFA').fill('35000');
    await sp.getByRole('button', { name: 'Clôturer ma caisse' }).click();
    await sp.getByRole('dialog').getByRole('button', { name: 'Clôturer', exact: true }).click();
    await sp.getByRole('heading', { name: 'Caisse juste' }).waitFor({ timeout: 8000 });
    check('caisse : clôture, caisse juste (35 000 attendus)', true);
    await shot(sp, '29-caisse-cloture');
  });
  await step('client : historique et compte', p3, async () => {
    await p3.goto(`${BASE}/#/history`);
    await p3.getByText('Remboursement').first().waitFor({ timeout: 6000 });
    await shot(p3, '30-client-historique');
    await p3.goto(`${BASE}/#/account`);
    await p3.getByRole('heading', { name: 'Changer mon code secret' }).waitFor({ timeout: 6000 });
    await shot(p3, '31-client-compte');
    check('client : historique et compte s’affichent', true);
  });
  const mmCtx = await browser.newContext(mobile);
  const mm = await mmCtx.newPage();
  watch(mm, 'gérant-mobile');
  await step('gérant : écran de gestion sur téléphone', mm, async () => {
    await mm.goto(`${BASE}/`);
    await mm.getByRole('button', { name: 'Personnel' }).click();
    await mm.getByPlaceholder('77 123 45 67').fill('770000901');
    await mm.getByPlaceholder('Votre mot de passe').fill(pw.manager);
    await mm.getByRole('button', { name: 'Se connecter' }).click();
    await mm.getByRole('link', { name: /Encaisser un client/ }).waitFor();
    await mm.goto(`${BASE}/#/g/dashboard`);
    await mm.getByText(/Contrôle des comptes/).waitFor({ timeout: 8000 });
    check('gérant : après la clôture, plus d’espèces en attente de comptage', (await mm.getByRole('heading', { name: 'Espèces encaissées, pas encore clôturées' }).count()) === 0);
    await shot(mm, '32-gerant-mobile-tableau');
    await mm.goto(`${BASE}/#/g/audit`);
    await mm.getByRole('heading', { name: 'Journal et export' }).waitFor();
    await mm.getByText('Caisse clôturée').first().waitFor({ timeout: 6000 });
    await shot(mm, '33-gerant-mobile-journal');
    const overflow = await mm.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    check('gérant sur téléphone : pas de défilement horizontal de la page', overflow <= 1, `débordement ${overflow}px`);
  });

  // ---------------------------------------------------------------- version 3 : messages, stations, récompenses, blocage, signalements
  await step('client : messages dans l’application (pastille, puis lus)', p3, async () => {
    await p3.goto(`${BASE}/#/home`);
    const badge = p3.locator('[data-badge="messages"]');
    await badge.waitFor({ state: 'visible', timeout: 8000 });
    const unread = Number((await badge.innerText()).trim());
    check('client : la pastille « Messages » compte les messages non lus', unread >= 5, `${unread} non lus`);
    await p3.goto(`${BASE}/#/messages`);
    await p3.getByText('Recharge reçue').first().waitFor({ timeout: 6000 });
    await p3.getByText('Paiement accepté').first().waitFor({ timeout: 6000 });
    await p3.getByText('Remboursement', { exact: true }).first().waitFor({ timeout: 6000 });
    check('client : recharge, paiement et remboursement ont chacun leur message', true);
    await shot(p3, '38-client-messages');
    await badge.waitFor({ state: 'hidden', timeout: 8000 });
    check('client : en ouvrant « Messages », tout est marqué lu et la pastille disparaît', true);
  });
  await step('client : liste des stations avec itinéraire', p3, async () => {
    await p3.goto(`${BASE}/#/stations`);
    const card = p3.getByRole('region', { name: 'Station Démo' });
    await card.waitFor({ timeout: 6000 });
    const href = await card.getByRole('link', { name: /Itinéraire/ }).getAttribute('href');
    check('client : « Itinéraire » ouvre l’application de cartes sur les coordonnées de la station', href === 'https://www.google.com/maps/dir/?api=1&destination=14.6928,-17.4467', href);
    const text = await card.innerText();
    check('client : l’adresse et les horaires de la station sont affichés', /Adresse de démonstration/.test(text) && /24h\/24/.test(text));
    await shot(p3, '39-client-stations');
  });

  let voucherCode = '';
  await step('client : gagne des points en payant, puis les échange contre un bon', p3, async () => {
    await p3.goto(`${BASE}/#/home`);
    await p3.getByRole('button', { name: 'Payer à la caisse' }).click();
    await p3.locator('.lcd--code svg').waitFor();
    const payCode = (await p3.locator('.lcd--code svg').getAttribute('aria-label')).replace(/\D/g, '');
    await sp.goto(`${BASE}/#/c/charge`);
    await sp.getByPlaceholder('0000 0000').fill(payCode);
    await sp.getByPlaceholder('Montant en FCFA').fill('7000');
    await sp.getByRole('button', { name: 'Envoyer au client' }).click();
    const ask = p3.getByRole('dialog', { name: 'Demande de paiement' });
    await ask.waitFor({ timeout: 10000 });
    await ask.getByRole('button', { name: /Payer 7 000 FCFA/ }).click();
    await p3.getByText(T('7 000 FCFA payés')).waitFor({ timeout: 8000 });
    await sp.getByRole('heading', { name: 'Paiement reçu' }).waitFor({ timeout: 8000 });
    await p3.getByRole('button', { name: 'Terminé' }).click();
    await p3.goto(`${BASE}/#/rewards`);
    await p3.getByRole('heading', { name: 'Mes récompenses' }).waitFor({ timeout: 6000 });
    check('client : 7 points de fidélité après un paiement de 7 000 FCFA', await balanceIs(p3, '7 points', 8000), await lcdLabel(p3));
    await shot(p3, '40-client-recompenses');
    await p3.getByRole('listitem').filter({ hasText: 'Café offert' }).getByRole('button', { name: 'Échanger' }).click();
    await p3.getByRole('dialog', { name: 'Échanger mes points' }).getByRole('button', { name: 'Échanger', exact: true }).click();
    await p3.getByRole('dialog', { name: 'Votre bon est prêt' }).waitFor({ timeout: 6000 });
    voucherCode = (await p3.locator('.voucher__code--big').innerText()).trim();
    check('client : un bon au format XXXX-XXXX est remis', /^[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}$/.test(voucherCode), voucherCode);
    await shot(p3, '41-client-bon');
    await p3.getByRole('dialog').getByRole('button', { name: 'Terminé' }).click();
    check('client : 2 points restants après l’échange de « Café offert » (5 points)', await balanceIs(p3, '2 points', 8000), await lcdLabel(p3));
    check('client : le bon apparaît sous « Mes bons à utiliser »', (await p3.locator('.voucher__code').filter({ hasText: voucherCode }).count()) === 1);
  });
  await step('caisse : vérifie puis valide le bon, qui ne sert qu’une fois', sp, async () => {
    await sp.goto(`${BASE}/#/c/voucher`);
    await sp.getByPlaceholder('ABCD-EFGH').fill(voucherCode);
    await sp.getByRole('button', { name: 'Vérifier le bon' }).click();
    await sp.getByRole('heading', { name: 'Café offert' }).waitFor({ timeout: 6000 });
    check('caisse : le bon est reconnu, avec le nom du client', /Client : Awa D\./.test(await sp.locator('.result').innerText()));
    await shot(sp, '42-caisse-bon');
    await sp.getByRole('button', { name: 'Valider le bon' }).click();
    await sp.getByRole('heading', { name: 'Bon validé' }).waitFor({ timeout: 6000 });
    check('caisse : bon validé, la récompense peut être remise', true);
    await sp.getByRole('button', { name: 'Valider un autre bon' }).click();
    await sp.getByPlaceholder('ABCD-EFGH').fill(voucherCode);
    await sp.getByRole('button', { name: 'Vérifier le bon' }).click();
    await sp.getByRole('heading', { name: 'Ne remettez rien' }).waitFor({ timeout: 6000 });
    check('caisse : le même bon, présenté une seconde fois, est refusé', true);
  });
  await step('gérant : suit les bons, sans modifier le catalogue', mp, async () => {
    await mp.goto(`${BASE}/#/g/rewards`);
    await mp.getByRole('heading', { name: 'Récompenses de fidélité' }).waitFor({ timeout: 6000 });
    const row = mp.getByRole('row', { name: /Awa Diop.*Café offert/ });
    await row.waitFor({ timeout: 8000 });
    const text = (await row.innerText()).replace(/\s+/g, ' ');
    check('gérant : le bon apparaît « Utilisé », avec la station', /Utilisé/.test(text) && /Station Démo/.test(text), text);
    check('gérant : le code du bon est masqué (seuls les 4 derniers caractères se voient)', !text.includes(voucherCode) && text.includes(voucherCode.slice(-4)), text);
    check('gérant : pas de formulaire d’ajout de récompense (réservé à l’administrateur)', (await mp.getByRole('heading', { name: 'Ajouter une récompense' }).count()) === 0);
    await shot(mp, '43-gerant-recompenses');
  });
  await step('admin : ajoute une récompense au catalogue', ap, async () => {
    await ap.goto(`${BASE}/#/g/rewards`);
    await ap.getByRole('heading', { name: 'Ajouter une récompense' }).waitFor({ timeout: 6000 });
    await ap.getByPlaceholder('Ex. Lavage auto').fill('Lavage moto');
    await ap.getByPlaceholder('Ex. 50').fill('8');
    await ap.getByRole('button', { name: 'Ajouter la récompense' }).click();
    await ap.getByRole('row', { name: /Lavage moto/ }).waitFor({ timeout: 6000 });
    check('admin : « Lavage moto » (8 points) est ajouté au catalogue', true);
  });

  await step('client : bloque lui-même son portefeuille, le code secret est demandé', p3, async () => {
    await p3.goto(`${BASE}/#/account`);
    await p3.getByRole('heading', { name: 'Téléphone perdu ou volé ?' }).waitFor({ timeout: 6000 });
    await p3.locator('.danger-zone').getByRole('button', { name: 'Bloquer mon portefeuille' }).click();
    const dlg = p3.getByRole('dialog', { name: 'Bloquer mon portefeuille' });
    await dlg.getByPlaceholder('Code secret (6 chiffres)').fill('000000');
    await dlg.getByRole('button', { name: 'Bloquer mon portefeuille' }).click();
    await dlg.locator('p.error').filter({ hasText: /./ }).waitFor({ timeout: 6000 });
    check('client : avec un mauvais code secret, le portefeuille reste actif', (await apiGet(p3, '/api/customer/wallet')).status === 'active');
    await dlg.getByPlaceholder('Code secret (6 chiffres)').fill('482915');
    await dlg.getByRole('button', { name: 'Bloquer mon portefeuille' }).click();
    await p3.getByRole('heading', { name: 'Portefeuille bloqué' }).waitFor({ timeout: 8000 });
    await shot(p3, '44-client-bloque');
    const w = await apiGet(p3, '/api/customer/wallet');
    check('client : portefeuille bloqué par le client lui-même', w.status === 'blocked' && w.blockedBy === 'customer', `${w.status}/${w.blockedBy}`);
    const pc = await apiPost(p3, '/api/customer/paycode', {});
    check('client : bloqué, plus aucun code de paiement n’est délivré', pc.status === 409 && pc.body?.error?.code === 'wallet_blocked', `${pc.status} ${pc.body?.error?.code}`);
  });
  await step('gérant : débloque le portefeuille à la station', mp, async () => {
    await mp.goto(`${BASE}/#/g/customers`);
    await mp.getByPlaceholder(/Nom ou numéro/).fill('Awa');
    await mp.getByRole('cell', { name: 'Awa Diop' }).waitFor({ timeout: 8000 });
    await mp.getByText('Bloqué', { exact: true }).waitFor({ timeout: 6000 });
    await mp.getByRole('button', { name: 'Débloquer' }).click();
    await mp.getByRole('dialog').getByRole('button', { name: 'Débloquer' }).click();
    await mp.getByText('Actif', { exact: true }).waitFor({ timeout: 6000 });
    check('gérant : portefeuille débloqué, le client peut de nouveau payer', (await apiGet(p3, '/api/customer/wallet')).status === 'active');
  });

  await step('client : signale un problème, le gérant répond, la réponse s’affiche sans quitter la page', p3, async () => {
    const before = (await apiGet(p3, '/api/customer/wallet')).balance;
    await p3.goto(`${BASE}/#/reports`);
    await p3.getByRole('heading', { name: 'Signaler un problème' }).waitFor({ timeout: 6000 });
    await p3.locator('select').nth(0).selectOption('payment');
    await p3.locator('select').nth(1).selectOption({ index: 1 });
    await p3.locator('textarea').fill('Mon paiement de 7 000 FCFA est affiché deux fois dans mon historique.');
    await shot(p3, '45-client-signalement');
    await p3.getByRole('button', { name: 'Envoyer au gérant' }).click();
    await p3.getByText('En attente', { exact: true }).waitFor({ timeout: 6000 });
    check('client : signalement envoyé, il apparaît « En attente »', true);
    await mp.goto(`${BASE}/#/g/dashboard`);
    await mp.getByText(/signalement.* de clients à traiter/).waitFor({ timeout: 8000 });
    check('gérant : le tableau de bord annonce le signalement', true);
    await mp.getByRole('link', { name: 'Voir les signalements' }).click();
    await mp.getByText(/affiché deux fois/).waitFor({ timeout: 6000 });
    await shot(mp, '46-gerant-signalements');
    await mp.getByRole('button', { name: 'Répondre' }).click();
    const dlg = mp.getByRole('dialog');
    await dlg.locator('textarea').fill('Nous avons vérifié : le paiement n’apparaît qu’une seule fois dans le journal.');
    await dlg.getByRole('button', { name: 'Envoyer la réponse' }).click();
    await mp.getByText(/Aucun signalement à traiter/).waitFor({ timeout: 6000 });
    // La réponse arrive sur la page que le client n'a pas quittée (rafraîchissement automatique).
    await p3.locator('.report__answer').waitFor({ timeout: 15000 });
    check('client : la réponse du gérant s’affiche sur la page ouverte', /qu’une seule fois/.test(await p3.locator('.report__answer').innerText()));
    await shot(p3, '47-client-reponse');
    check('un signalement ne modifie jamais le solde', (await apiGet(p3, '/api/customer/wallet')).balance === before, `${before}`);
  });
  await step('admin : lit les signalements sans pouvoir y répondre', ap, async () => {
    await ap.goto(`${BASE}/#/g/reports`);
    await ap.locator('select').selectOption('');
    await ap.getByText(/affiché deux fois/).waitFor({ timeout: 8000 });
    check('admin : aucun bouton « Répondre » (réservé au gérant)', (await ap.getByRole('button', { name: 'Répondre' }).count()) === 0);
  });

  // ---------------------------------------------------------------- contrôle final de la base
  const integ =(() => { try { return { code: 0, out: execFileSync('node', [...NODE, 'scripts/integrity.js'], { cwd: ROOT, env: { ...process.env, DB_PATH: DB }, encoding: 'utf8' }) }; } catch (e) { return { code: e.status, out: String(e.stdout) + String(e.stderr) }; } })();
  check('contrôle des comptes après tous les scénarios', integ.code === 0, integ.out.split('\n').slice(0, 3).join(' | '));

  await browser.close();
  srv.kill('SIGTERM');
  wave.close();
  await sleep(500);

  console.log('\n--- erreurs console / JS pendant les scénarios :', problems.length ? '' : 'aucune');
  for (const p of [...new Set(problems)]) console.log('  ', p);
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} vérifications réussies — captures d'écran dans ${SHOTS}`);
  if (failed.length) console.log('Échecs :', failed.map((f) => f.name).join(' ; '));
  if (/Error|ERR_|SQLITE/i.test(serverLog)) console.log('\nJournal serveur (extrait) :\n', serverLog.split('\n').filter((l) => /Error|ERR_|SQLITE|"status":5/i.test(l)).slice(0, 10).join('\n'));
  process.exit(failed.length || problems.length ? 1 : 0);
})().catch((e) => { console.error('Erreur du script de test :', e); process.exit(2); });
