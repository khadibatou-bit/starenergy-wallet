// Table des routes de l'API. Chaque route déclare qui a le droit de l'appeler (roles).
import { activateCustomer, activateStaff, changeSecret, confirmSecret, destroySession, login, publicUser } from './auth.js';
import { listNotifications, markNotificationsRead } from './notify.js';
import {
  cancelVoucher, createReward, customerRewards, listRewardsAdmin, listVouchers, lookupVoucher, redeemReward, updateReward, useVoucher,
} from './loyalty.js';
import {
  approvePaymentRequest, auditTail, cancelPaymentRequest, cashTopup, checkIntegrity, closeShift, createPayCode, createPaymentRequestByWallet,
  createPaymentRequest, customerHistory, daySummary, declinePaymentRequest, getPaymentRequestForCounter, ledgerCsv,
  listPayments, refundPayment, requestAmountFor, walletView,
} from './ledger.js';
import { answerReport, createReport, customerReports, listReports } from './reports.js';
import { issueCard, listCardsForUser, lookupByCard, markCardLost, parseQrPayload } from './cards.js';
import {
  confirmAssistedTopup, declareAssistedTopup, listCustomerTopups, listPendingAssisted, refreshWaveTopup,
  rejectAssistedTopup, startWaveTopup, topupOptions,
} from './topups.js';
import {
  blockOwnWallet, createCustomer, createStaff, createStation, getUser, listPublicStations, listStaff, listStations, registerCustomer,
  lookupCustomer, resetCustomerAccess, resetStaffAccess, searchCustomers, setStaffActive, setWalletStatus, updateStation,
} from './users.js';
import { DAY_MS, HttpError, parseDay } from './util.js';

const COUNTER = ['cashier', 'manager'];
const BACKOFFICE = ['manager', 'admin'];

function limit(state) {
  if (!state.allowed) {
    throw new HttpError(429, 'rate_limited', 'Trop de demandes. Patientez un instant puis réessayez.', { retryAfterSec: state.retryAfterSec });
  }
}

function intParam(v) {
  const n = Number(v);
  if (!Number.isSafeInteger(n) || n <= 0) throw new HttpError(400, 'bad_id', 'Identifiant invalide');
  return n;
}

export function buildRoutes() {
  const routes = [];
  const add = (method, path, opts, handler) => routes.push({ method, parts: path.split('/'), opts, handler });

  // ------------------------------------------------------------ public
  add('GET', '/api/health', { auth: false }, (c) => {
    c.ctx.db.prepare('SELECT 1').get();
    return { ok: true };
  });

  add('GET', '/api/config', { auth: false }, (c) => {
    const { cfg } = c.ctx;
    return {
      brand: cfg.brand,
      currency: 'FCFA',
      pinConfirmThreshold: cfg.pinConfirmThreshold,
      payCodeTtlSeconds: cfg.payCodeTtlSeconds,
      paymentRequestTtlSeconds: cfg.paymentRequestTtlSeconds,
      pointsPer1000: cfg.pointsPer1000,
      lowBalanceThreshold: cfg.lowBalanceThreshold,
    };
  });

  // Le compte des tentatives (par numéro et par adresse IP, numéros inconnus compris) est tenu dans auth.js.
  add('POST', '/api/login', { auth: false }, async (c) => {
    limit(c.limits.loginIp.hit(c.ip));
    const { user, session } = await login(c.ctx, { phone: c.body.phone, secret: c.body.secret, ip: c.ip, ua: c.ua });
    c.setSession(session);
    return { user };
  });

  add('POST', '/api/activate', { auth: false }, async (c) => {
    limit(c.limits.loginIp.hit(c.ip));
    const { user, session } = await activateCustomer(c.ctx, { phone: c.body.phone, code: c.body.code, pin: c.body.pin, ip: c.ip, ua: c.ua });
    c.setSession(session);
    return { user };
  });

  // Inscription libre d'un client : il crée lui-même son compte depuis l'écran de connexion. Freiné par IP pour empêcher
  // la création de comptes en série (bot). Après succès, la session est ouverte automatiquement.
  add('POST', '/api/register', { auth: false }, async (c) => {
    limit(c.limits.register.hit(c.ip));
    const { user, session } = await registerCustomer(c.ctx, { phone: c.body.phone, name: c.body.name, pin: c.body.pin, ip: c.ip, ua: c.ua });
    c.setSession(session);
    c.status = 201;
    return { user };
  });

  // Première connexion du personnel : le code d'activation remis par l'administrateur (ou le gérant) sert une seule fois,
  // et la personne choisit elle-même son mot de passe.
  add('POST', '/api/activate-staff', { auth: false }, async (c) => {
    limit(c.limits.loginIp.hit(c.ip));
    const { user, session } = await activateStaff(c.ctx, { phone: c.body.phone, code: c.body.code, password: c.body.password, ip: c.ip, ua: c.ua });
    c.setSession(session);
    return { user };
  });

  add('POST', '/api/logout', { auth: false }, (c) => {
    if (c.token) destroySession(c.ctx, c.token);
    c.clearSession();
    return { ok: true };
  });

  // ------------------------------------------------------------ tout compte connecté
  add('GET', '/api/me', {}, (c) => ({ user: publicUser(c.ctx, getUser(c.ctx, c.user.id)) }));

  add('POST', '/api/me/secret', {}, async (c) => {
    limit(c.limits.secretChange.hit(`u${c.user.id}`));
    const { session } = await changeSecret(c.ctx, c.user, { current: c.body.current, next: c.body.next, ip: c.ip, ua: c.ua });
    c.setSession(session);
    return { ok: true };
  });

  // ------------------------------------------------------------ client
  const cust = { roles: ['customer'] };

  add('GET', '/api/customer/wallet', cust, (c) => walletView(c.ctx, c.user.id));

  add('GET', '/api/customer/history', cust, (c) => ({
    items: customerHistory(c.ctx, c.user.id, { before: c.query.get('before'), limit: 30 }),
  }));

  add('POST', '/api/customer/paycode', cust, (c) => {
    limit(c.limits.paycode.hit(`u${c.user.id}`));
    return createPayCode(c.ctx, c.user);
  });

  add('POST', '/api/customer/payment-requests/:id/approve', cust, async (c) => {
    limit(c.limits.approve.hit(`u${c.user.id}`));
    const amount = requestAmountFor(c.ctx, c.user, c.params.id);
    if (amount >= c.ctx.cfg.pinConfirmThreshold) await confirmSecret(c.ctx, c.user.id, c.body.pin, c.ip);
    return approvePaymentRequest(c.ctx, c.user, c.params.id);
  });

  add('POST', '/api/customer/payment-requests/:id/decline', cust, (c) => declinePaymentRequest(c.ctx, c.user, c.params.id));

  add('GET', '/api/customer/topups/options', cust, (c) => topupOptions(c.ctx));

  add('GET', '/api/customer/topups', cust, (c) => ({ items: listCustomerTopups(c.ctx, c.user.id) }));

  add('POST', '/api/customer/topups/wave', cust, async (c) => {
    limit(c.limits.topupStart.hit(`u${c.user.id}`));
    c.status = 201;
    return { topup: await startWaveTopup(c.ctx, c.user, { amount: c.body.amount, key: c.body.key, ip: c.ip }) };
  });

  add('POST', '/api/customer/topups/assisted', cust, (c) => {
    limit(c.limits.topupStart.hit(`u${c.user.id}`));
    c.status = 201;
    return {
      topup: declareAssistedTopup(c.ctx, c.user, {
        provider: c.body.provider, amount: c.body.amount, reference: c.body.reference, key: c.body.key, ip: c.ip,
      }),
    };
  });

  add('POST', '/api/customer/topups/:id/refresh', cust, async (c) => {
    limit(c.limits.refresh.hit(`${c.user.id}:${c.params.id}`));
    return { topup: await refreshWaveTopup(c.ctx, c.user, c.params.id) };
  });

  // Messages dans l'application. « upTo » = le plus grand numéro de message réellement affiché à l'écran.
  add('GET', '/api/customer/notifications', cust, (c) =>
    listNotifications(c.ctx, c.user.id, { before: c.query.get('before'), limit: c.query.get('limit') ?? 30 }),
  );
  add('POST', '/api/customer/notifications/read', cust, (c) => markNotificationsRead(c.ctx, c.user.id, c.body.upTo));

  // Téléphone perdu : le client bloque lui-même son portefeuille (code secret demandé). Seul le gérant le débloque.
  add('POST', '/api/customer/block', cust, async (c) => {
    limit(c.limits.selfBlock.hit(`u${c.user.id}`));
    return blockOwnWallet(c.ctx, c.user, { pin: c.body.pin, ip: c.ip, keepToken: c.token });
  });

  add('GET', '/api/customer/stations', cust, (c) => ({ items: listPublicStations(c.ctx) }));

  // Cartes carburant — côté client : voir ses cartes, en déclarer une perdue.
  add('GET', '/api/customer/cards', cust, (c) => ({ items: listCardsForUser(c.ctx, c.user.id) }));
  add('POST', '/api/customer/cards/:id/lost', cust, (c) => markCardLost(c.ctx, c.user, { cardId: intParam(c.params.id), byCustomer: true, reason: c.body.reason }));

  // Fidélité : les points s'échangent contre un bon à présenter à la caisse (jamais contre de l'argent).
  add('GET', '/api/customer/rewards', cust, (c) => customerRewards(c.ctx, c.user));
  add('POST', '/api/customer/rewards/:id/redeem', cust, (c) => {
    limit(c.limits.redeem.hit(`u${c.user.id}`));
    const out = redeemReward(c.ctx, c.user, intParam(c.params.id), { key: c.body.key, ip: c.ip });
    c.status = out.replayed ? 200 : 201;
    return out;
  });

  // Signaler un problème (paiement contesté, recharge absente, points manquants…) : le gérant répond dans l'application.
  add('GET', '/api/customer/reports', cust, (c) => ({ items: customerReports(c.ctx, c.user) }));
  add('POST', '/api/customer/reports', cust, (c) => {
    limit(c.limits.reportCreate.hit(`u${c.user.id}`));
    const out = createReport(c.ctx, c.user, { category: c.body.category, message: c.body.message, ledgerId: c.body.ledgerId, ip: c.ip });
    c.status = out.replayed ? 200 : 201;
    return out;
  });

  // ------------------------------------------------------------ caisse (caissier ou gérant affecté à une station)
  const counter = { roles: COUNTER, counter: true };
  const staff = { roles: COUNTER };

  add('POST', '/api/cashier/customers', staff, async (c) => {
    c.status = 201;
    return { customer: await createCustomer(c.ctx, c.user, { phone: c.body.phone, name: c.body.name, ip: c.ip }) };
  });

  add('GET', '/api/cashier/customers/lookup', staff, (c) => {
    limit(c.limits.lookup.hit(`u${c.user.id}`));
    return lookupCustomer(c.ctx, c.query.get('phone'));
  });

  add('POST', '/api/cashier/topups/cash', counter, (c) =>
    cashTopup(c.ctx, c.user, { phone: c.body.phone, amount: c.body.amount, key: c.body.key, ip: c.ip }),
  );

  add('POST', '/api/cashier/payment-requests', counter, (c) => {
    limit(c.limits.codeAttempts.peek(`u${c.user.id}`));
    try {
      c.status = 201;
      return createPaymentRequest(c.ctx, c.user, { code: c.body.code, amount: c.body.amount, key: c.body.key });
    } catch (e) {
      if (e.code === 'bad_code') c.limits.codeAttempts.hit(`u${c.user.id}`);
      throw e;
    }
  });

  // Bon de fidélité présenté par le client : le caissier le vérifie, remet la récompense, puis le valide (usage unique).
  // Comme pour les codes de paiement, les mauvais codes sont comptés : on ne devine pas un code par essais successifs.
  const voucherCall = (c, fn) => {
    limit(c.limits.voucherAttempts.peek(`u${c.user.id}`));
    try {
      return fn();
    } catch (e) {
      if (e.code === 'bad_voucher') c.limits.voucherAttempts.hit(`u${c.user.id}`);
      throw e;
    }
  };
  add('GET', '/api/cashier/vouchers/lookup', counter, (c) => voucherCall(c, () => lookupVoucher(c.ctx, c.query.get('code'))));
  add('POST', '/api/cashier/vouchers/use', counter, (c) => voucherCall(c, () => useVoucher(c.ctx, c.user, c.body.code, c.ip)));

  // Cartes carburant — identification du client à la caisse. La caisse envoie le numéro imprimé OU le payload complet
  // scanné dans le QR (« <numéro>:<jeton> »). Le serveur retrouve le client, puis crée une demande de paiement direct.
  // Le client valide toujours avec son code secret sur son téléphone : la carte ne remplace jamais le code secret.
  add('POST', '/api/cashier/cards/pay', counter, (c) => {
    limit(c.limits.codeAttempts.peek(`u${c.user.id}`));
    let number = c.body.number;
    let token = c.body.token ?? null;
    if (c.body.qr && !number) {
      const p = parseQrPayload(c.body.qr);
      if (!p) throw new HttpError(400, 'bad_qr', 'Ce QR code n’est pas une carte Star Energy Wallet valide.');
      number = p.number; token = p.token;
    }
    try {
      const card = lookupByCard(c.ctx, { number, token });
      c.status = 201;
      const w = c.ctx.db.prepare('SELECT id FROM wallets WHERE user_id = ?').get(card.user.id);
      if (!w) throw new HttpError(404, 'no_wallet', 'Portefeuille introuvable');
      const req = createPaymentRequestByWallet(c.ctx, c.user, { walletId: w.id, amount: c.body.amount, key: c.body.key });
      return { request: req, card: { number: card.numberPretty, customer: card.user.name } };
    } catch (e) {
      if (e.code === 'no_card' || e.code === 'bad_number' || e.code === 'bad_token') c.limits.codeAttempts.hit(`u${c.user.id}`);
      throw e;
    }
  });

  add('GET', '/api/cashier/payment-requests/:id', staff, (c) => getPaymentRequestForCounter(c.ctx, c.user, c.params.id));
  add('POST', '/api/cashier/payment-requests/:id/cancel', staff, (c) => cancelPaymentRequest(c.ctx, c.user, c.params.id));

  add('GET', '/api/staff/payments', staff, (c) => ({
    items: listPayments(c.ctx, c.user, { dayMs: parseDay(c.query.get('day')) ?? undefined, stationId: c.query.get('stationId') }),
  }));

  add('POST', '/api/staff/refunds', staff, (c) =>
    refundPayment(c.ctx, c.user, { ledgerId: Number(c.body.ledgerId), reason: c.body.reason }),
  );

  add('POST', '/api/cashier/closing', counter, (c) => closeShift(c.ctx, c.user, { countedCash: c.body.countedCash }));

  add('GET', '/api/staff/topups/pending', staff, (c) => ({ items: listPendingAssisted(c.ctx, c.user) }));
  add('POST', '/api/staff/topups/:id/confirm', staff, (c) => confirmAssistedTopup(c.ctx, c.user, c.params.id, c.ip));
  add('POST', '/api/staff/topups/:id/reject', staff, (c) => rejectAssistedTopup(c.ctx, c.user, c.params.id, c.body.reason, c.ip));

  // ------------------------------------------------------------ gérant / administrateur
  const read = { roles: BACKOFFICE };

  add('GET', '/api/manager/summary', read, (c) => daySummary(c.ctx, c.user, { dayMs: parseDay(c.query.get('day')) ?? undefined, stationId: c.query.get('stationId') }));
  // Vue en lecture seule pour l'administrateur (« siège ») : la liste des paiements sans possibilité de rembourser.
  add('GET', '/api/manager/payments', read, (c) => ({
    items: listPayments(c.ctx, c.user, { dayMs: parseDay(c.query.get('day')) ?? undefined, stationId: c.query.get('stationId') }),
  }));
  add('GET', '/api/manager/integrity', read, (c) => checkIntegrity(c.ctx));
  add('GET', '/api/manager/audit', read, (c) => ({ items: auditTail(c.ctx, c.query.get('limit')) }));
  add('GET', '/api/manager/customers', read, (c) => ({ items: searchCustomers(c.ctx, c.query.get('q')) }));

  add('GET', '/api/manager/ledger.csv', read, (c) => {
    const from = parseDay(c.query.get('from'));
    const to = parseDay(c.query.get('to'));
    const csv = ledgerCsv(c.ctx, { fromMs: from ?? undefined, toMs: to !== null ? to + DAY_MS : undefined });
    return { raw: csv, contentType: 'text/csv; charset=utf-8', filename: `journal-${new Date(c.ctx.now()).toISOString().slice(0, 10)}.csv` };
  });

  add('POST', '/api/manager/customers/:id/reset-access', { roles: ['manager'] }, async (c) =>
    resetCustomerAccess(c.ctx, c.user, intParam(c.params.id), c.ip),
  );
  // Bloquer ou débloquer un portefeuille : le gérant seulement (l'administrateur consulte, il ne touche pas aux clients).
  add('POST', '/api/manager/customers/:id/status', { roles: ['manager'] }, (c) => setWalletStatus(c.ctx, c.user, intParam(c.params.id), c.body.status, c.ip));

  // Cartes carburant — côté gestion (émission et perte signalée par la station).
  add('GET', '/api/manager/customers/:id/cards', read, (c) => ({ items: listCardsForUser(c.ctx, intParam(c.params.id)) }));
  add('POST', '/api/manager/customers/:id/cards', { roles: ['manager'] }, (c) => {
    const r = issueCard(c.ctx, c.user, { userId: intParam(c.params.id) });
    c.status = 201;
    return r;
  });
  add('POST', '/api/manager/cards/:id/lost', { roles: ['manager'] }, (c) => markCardLost(c.ctx, c.user, { cardId: intParam(c.params.id), byCustomer: false, reason: c.body.reason }));

  add('GET', '/api/manager/stations', read, (c) => ({ items: listStations(c.ctx) }));
  add('POST', '/api/manager/stations', { roles: ['admin'] }, (c) => {
    c.status = 201;
    return createStation(c.ctx, c.user, {
      code: c.body.code, name: c.body.name, address: c.body.address, phone: c.body.phone, hours: c.body.hours, lat: c.body.lat, lng: c.body.lng,
    });
  });
  add('POST', '/api/manager/stations/:id', { roles: ['admin'] }, (c) =>
    updateStation(c.ctx, c.user, intParam(c.params.id), {
      name: c.body.name, address: c.body.address, phone: c.body.phone, hours: c.body.hours, lat: c.body.lat, lng: c.body.lng,
    }),
  );

  // Catalogue de fidélité : l'administrateur le tient ; le gérant le consulte et peut annuler un bon encore actif.
  add('GET', '/api/manager/rewards', read, (c) => ({ items: listRewardsAdmin(c.ctx) }));
  add('POST', '/api/manager/rewards', { roles: ['admin'] }, (c) => {
    c.status = 201;
    return createReward(c.ctx, c.user, { name: c.body.name, description: c.body.description, cost: c.body.cost });
  });
  add('POST', '/api/manager/rewards/:id', { roles: ['admin'] }, (c) =>
    updateReward(c.ctx, c.user, intParam(c.params.id), { name: c.body.name, description: c.body.description, cost: c.body.cost, active: c.body.active }),
  );
  add('GET', '/api/manager/vouchers', read, (c) => ({ items: listVouchers(c.ctx, { status: c.query.get('status') || undefined, limit: c.query.get('limit') ?? 100 }) }));
  add('POST', '/api/manager/vouchers/:id/cancel', { roles: ['manager'] }, (c) =>
    cancelVoucher(c.ctx, c.user, intParam(c.params.id), c.body.reason, c.ip),
  );

  // Signalements des clients : lecture pour le gérant et l'administrateur, réponse par le gérant seulement.
  add('GET', '/api/manager/reports', read, (c) => ({ items: listReports(c.ctx, { status: c.query.get('status') || undefined, limit: c.query.get('limit') ?? 100 }) }));
  add('POST', '/api/manager/reports/:id/answer', { roles: ['manager'] }, (c) => answerReport(c.ctx, c.user, intParam(c.params.id), c.body.response, c.ip));

  add('GET', '/api/manager/staff', read, (c) => ({ items: listStaff(c.ctx, c.user, { stationId: c.query.get('stationId') }) }));
  add('POST', '/api/manager/staff', read, async (c) => {
    c.status = 201;
    return createStaff(c.ctx, c.user, {
      role: c.body.role, phone: c.body.phone, name: c.body.name, password: c.body.password, // refusé : voir createStaff
      stationId: c.body.stationId === undefined || c.body.stationId === null ? null : Number(c.body.stationId), ip: c.ip,
    });
  });
  add('POST', '/api/manager/staff/:id/reset-access', read, async (c) => resetStaffAccess(c.ctx, c.user, intParam(c.params.id), c.ip));
  add('POST', '/api/manager/staff/:id/active', read, (c) => setStaffActive(c.ctx, c.user, intParam(c.params.id), c.body.active === true, c.ip));

  return routes;
}

export function matchRoute(routes, method, pathname) {
  const parts = pathname.split('/');
  for (const r of routes) {
    if (r.method !== method || r.parts.length !== parts.length) continue;
    const params = {};
    let ok = true;
    for (let i = 0; i < parts.length; i++) {
      const rp = r.parts[i];
      if (rp.startsWith(':')) {
        if (!parts[i]) { ok = false; break; }
        try { params[rp.slice(1)] = decodeURIComponent(parts[i]); } catch { ok = false; break; }
      } else if (rp !== parts[i]) { ok = false; break; }
    }
    if (ok) return { route: r, params };
  }
  return null;
}
