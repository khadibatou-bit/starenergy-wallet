// Configuration : tout vient des variables d'environnement (voir .env.example).
// Les clés secrètes (WAVE_API_KEY, WAVE_WEBHOOK_SECRET…) ne doivent JAMAIS être écrites
// dans le code, ni envoyées au navigateur, ni collées dans une discussion.

function int(env, name, def) {
  const v = env[name];
  if (v === undefined || v === '') return def;
  const n = Number(v);
  if (!Number.isSafeInteger(n) || n < 0) throw new Error(`Variable ${name} invalide : « ${v} »`);
  return n;
}

function bool(env, name, def) {
  const v = env[name];
  if (v === undefined || v === '') return def;
  return ['1', 'true', 'oui', 'yes'].includes(String(v).toLowerCase());
}

function merge(a, b) {
  for (const [k, v] of Object.entries(b)) {
    if (v && typeof v === 'object' && !Array.isArray(v)) a[k] = merge(a[k] ?? {}, v);
    else a[k] = v;
  }
  return a;
}

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);

export function loadConfig(env = process.env, overrides = {}) {
  const publicUrl = (env.PUBLIC_URL || 'http://localhost:3000').replace(/\/+$/, '');
  const cfg = {
    brand: env.BRAND_NAME || 'Star Energy Wallet',
    port: int(env, 'PORT', 3000),
    // Par défaut, le serveur n'écoute que sur la machine elle-même (le proxy HTTPS est devant).
    // Pour l'ouvrir au réseau local (essai depuis un téléphone), mettre HOST=0.0.0.0 — jamais avec de l'argent réel.
    host: env.HOST || '127.0.0.1',
    dbPath: env.DB_PATH || './data/wallet.db',
    publicUrl,
    secureCookies: bool(env, 'SECURE_COOKIES', publicUrl.startsWith('https://')),
    // À mettre à « oui » seulement derrière UN reverse proxy de confiance (Caddy, Nginx, Render…).
    trustProxy: bool(env, 'TRUST_PROXY', false),
    // Poivre des codes secrets : valeur secrète, propre au serveur, JAMAIS dans la base ni dans les sauvegardes.
    // Une base volée ne permet alors plus de retrouver les codes à 6 chiffres hors ligne.
    // Obligatoire dès que PUBLIC_URL est en https. À générer une fois (openssl rand -hex 32) puis à ne plus changer.
    pinPepper: env.PIN_PEPPER || '',

    // Plafonds du pilote (en FCFA). Ne les relever qu'après la relecture de sécurité.
    caps: {
      maxBalance: int(env, 'MAX_BALANCE', 100_000),
      maxTopupSingle: int(env, 'MAX_TOPUP_SINGLE', 50_000),
      maxTopupDaily: int(env, 'MAX_TOPUP_DAILY', 100_000),
      maxPaymentSingle: int(env, 'MAX_PAYMENT_SINGLE', 100_000),
    },

    // Recharges « assistées » (Wave/Orange Money payés au code marchand puis confirmés par le personnel) :
    // au-delà de ces seuils, seul le gérant confirme. Un caissier ne confirme jamais pour un compte qu'il a créé.
    assistedCashierMax: int(env, 'ASSISTED_CASHIER_MAX', 20_000),
    assistedCashierDaily: int(env, 'ASSISTED_CASHIER_DAILY', 60_000),
    // Nombre maximal de comptes clients créés par un même membre du personnel en une journée.
    customerCreateDaily: int(env, 'CUSTOMER_CREATE_DAILY', 40),

    pointsPer1000: int(env, 'POINTS_PER_1000', 1), // 1 point par tranche de 1 000 FCFA dépensés
    // Fidélité : durée de validité d'un bon de récompense, et nombre de bons non utilisés qu'un client peut détenir.
    voucherValidDays: int(env, 'VOUCHER_VALID_DAYS', 30),
    voucherMaxActive: int(env, 'VOUCHER_MAX_ACTIVE', 5),
    // Message « solde bas » quand un paiement fait passer le solde sous ce seuil (0 = désactivé).
    lowBalanceThreshold: int(env, 'LOW_BALANCE_THRESHOLD', 2_000),
    payCodeTtlSeconds: int(env, 'PAYCODE_TTL_SECONDS', 120),
    paymentRequestTtlSeconds: int(env, 'PAYMENT_REQUEST_TTL_SECONDS', 90),
    // Au-delà de ce montant, le client doit ressaisir son code secret pour approuver un paiement.
    pinConfirmThreshold: int(env, 'PIN_CONFIRM_THRESHOLD', 25_000),
    activationTtlHours: int(env, 'ACTIVATION_TTL_HOURS', 72),
    cashierRefundMinutes: int(env, 'CASHIER_REFUND_MINUTES', 10),
    session: {
      customerHours: int(env, 'SESSION_HOURS_CUSTOMER', 168),
      staffHours: int(env, 'SESSION_HOURS_STAFF', 12),
    },

    wave: {
      apiKey: env.WAVE_API_KEY || '',
      // Secret de signature des webhooks (recommandé) ou, à défaut, secret partagé (Bearer).
      webhookSecret: env.WAVE_WEBHOOK_SECRET || '',
      webhookBearer: env.WAVE_WEBHOOK_BEARER || '',
      baseUrl: (env.WAVE_BASE_URL || 'https://api.wave.com').replace(/\/+$/, ''),
      // Après chaque webhook, on relit la session chez Wave avant de créditer.
      verifyWithApi: bool(env, 'WAVE_VERIFY_WITH_API', true),
      // Si « oui », seul le numéro Wave du client peut payer sa recharge.
      restrictPayer: bool(env, 'WAVE_RESTRICT_PAYER', false),
      merchantCode: env.WAVE_MERCHANT_CODE || '', // affiché au client pour la recharge assistée
    },
    orange: {
      merchantCode: env.OM_MERCHANT_CODE || '', // affiché au client pour la recharge assistée
    },
  };
  merge(cfg, overrides);
  // « X-Forwarded-For » n'est fiable que s'il est ajouté par NOTRE proxy. Si le serveur est joignable directement,
  // n'importe qui peut écrire cet en-tête et contourner toutes les limites par adresse IP.
  if (cfg.trustProxy && !LOOPBACK.has(cfg.host)) {
    throw new Error('TRUST_PROXY=oui exige HOST=127.0.0.1 : le serveur ne doit être joignable que par le proxy (Caddy, Nginx…).');
  }
  return cfg;
}
