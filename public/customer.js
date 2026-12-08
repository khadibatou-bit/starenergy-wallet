// Espace client : solde, paiement à la caisse (code + validation), recharges, historique, compte.
import { api, clock, newKey } from './api.js';
import {
  appBar, balanceLcd, banner, button, chips, codeLcd, disposer, field, fill, fmt, fmtDateTime, h, highlightChips,
  icon, mmss, money, moneyInput, mountRouter, openSheet, pill, setBadge, showError, tabBar, textInput, toast,
} from './ui.js';
import { blockSection, messagesView, reportsView, rewardsView, stationsView } from './customer-more.js';

const TABS = [
  { id: 'home', label: 'Accueil', icon: 'home' },
  { id: 'recharge', label: 'Recharger', icon: 'plus' },
  { id: 'history', label: 'Historique', icon: 'list' },
  { id: 'messages', label: 'Messages', icon: 'bell', badge: true },
  { id: 'account', label: 'Compte', icon: 'user' },
];
// Pages qui ne sont pas dans la barre du bas : l'onglet « parent » reste surligné.
const PARENT_TAB = { rewards: 'home', stations: 'home', reports: 'account', cards: 'account' };

// Messages qui s'affichent en bandeau quand ils arrivent pendant que l'application est ouverte.
// (Le paiement est déjà confirmé à l'écran par la fenêtre de succès.)
const TOAST_KINDS = new Set(['topup', 'refund', 'low_balance', 'reward', 'report', 'security']);

const PROVIDER = { wave: 'Wave', orange: 'Orange Money', cash: 'Espèces' };

function describe(item) {
  switch (item.kind) {
    case 'payment': return { title: 'Paiement', where: item.station ?? 'Station' };
    case 'refund': return { title: 'Remboursement', where: item.station ?? 'Station' };
    case 'topup_cash': return { title: 'Recharge en espèces', where: item.station ?? 'Station' };
    case 'topup_wave': return { title: 'Recharge Wave', where: 'En ligne' };
    case 'topup_assisted': return { title: `Recharge ${PROVIDER[item.provider] ?? ''}`.trim(), where: 'Confirmée par la station' };
    default: return { title: item.kind, where: '' };
  }
}

function historyRow(item) {
  const { title, where } = describe(item);
  const sign = item.amount > 0 ? '+' : '−';
  const pts = Number(item.points_delta) || 0;
  // On montre les points gagnés (sur un paiement) ou rendus/repris (sur un remboursement),
  // juste sous la date, en vert pour un gain et en rouge pour une reprise.
  const ptsLine = pts !== 0
    ? h('div', { class: `row__sub points-line ${pts > 0 ? 'points-line--in' : 'points-line--out'}` },
        `${pts > 0 ? '+' : '−'}${Math.abs(pts)} point${Math.abs(pts) > 1 ? 's' : ''}`)
    : null;
  return h('li', { class: 'row' },
    h('div', { class: 'row__main' }, h('div', { class: 'row__title' }, title), h('div', { class: 'row__sub' }, where)),
    h('div', { class: 'row__side' },
      h('div', { class: `amount${item.amount > 0 ? ' amount--in' : ''}` }, `${sign}${fmt(Math.abs(item.amount))}`),
      h('div', { class: 'row__sub' }, fmtDateTime(item.created_at)),
      ptsLine));
}

const TOPUP_STATUS = {
  pending: ['En attente', 'wait'], completed: ['Crédité', 'ok'], rejected: ['Refusé', 'bad'], failed: ['Échec', 'bad'], expired: ['Expiré', 'muted'],
};

// ------------------------------------------------------------------ état du portefeuille (interrogé régulièrement)
function createStore() {
  const subs = new Set();
  let wallet = null;
  let ms = 4000;
  let timer = null;
  let stopped = false;
  let offline = false;
  const emit = (err) => { for (const f of subs) f(wallet, err); };
  async function refresh() {
    try {
      wallet = await api('GET', '/api/customer/wallet');
      offline = false;
      emit();
      return wallet;
    } catch (e) {
      offline = e.code === 'network';
      emit(e);
      throw e;
    }
  }
  function loop() {
    if (stopped) return;
    timer = setTimeout(async () => {
      if (!document.hidden) { try { await refresh(); } catch { /* on réessaie */ } }
      loop();
    }, ms);
  }
  const onVisible = () => { if (!document.hidden) refresh().catch(() => {}); };
  return {
    get wallet() { return wallet; },
    get offline() { return offline; },
    subscribe(f) { subs.add(f); return () => subs.delete(f); },
    refresh,
    setFast(on) { ms = on ? 1500 : 4000; },
    start() { document.addEventListener('visibilitychange', onVisible); refresh().catch(() => {}); loop(); },
    stop() { stopped = true; clearTimeout(timer); document.removeEventListener('visibilitychange', onVisible); },
  };
}

export function startCustomer(root, { config, user, onLogout }) {
  const store = createStore();
  const dismissed = new Set();
  let approval = null;
  let paySheet = null;

  const net = h('span', { class: 'small' });
  const view = h('div', { class: 'view view--tabs' });
  const tabsHolder = h('div');
  fill(root, h('div', { class: 'app' }, appBar({ title: config.brand, right: net }), view, tabsHolder));

  // Pastille « Messages » et bandeau à l'arrivée d'un nouveau message.
  let lastUnread = null;
  let quietUntil = 0; // juste après un retour de Wave, l'application affiche déjà son propre bandeau
  let currentRoute = 'home';
  const paintBadge = () => setBadge(tabsHolder, 'messages', store.wallet?.unread ?? 0, (n) => `${n} message${n > 1 ? 's' : ''} non lu${n > 1 ? 's' : ''}`);
  async function announceLatest() {
    try {
      const { items } = await api('GET', '/api/customer/notifications?limit=1');
      const m = items[0];
      if (m && !m.read && TOAST_KINDS.has(m.kind)) {
        if (m.kind === 'report' && currentRoute === 'reports') return; // la réponse s'affiche déjà sur la page ouverte
        const text = `${m.title} : ${m.body}`;
        toast(text.length > 150 ? `${text.slice(0, 147)}…` : text, m.kind === 'topup' || m.kind === 'reward' ? 'ok' : '');
      }
    } catch { /* le message reste dans l'onglet Messages */ }
  }

  store.subscribe((w, err) => {
    net.textContent = store.offline ? 'Hors connexion' : '';
    if (err || !w) return;
    if (w.pending) maybeOpenApproval(w.pending);
    if (lastUnread !== null && w.unread > lastUnread && currentRoute !== 'messages' && Date.now() > quietUntil) announceLatest();
    lastUnread = w.unread;
    paintBadge();
  });

  // ---------------------------------------------------------------- demande de paiement à valider
  function maybeOpenApproval(p) {
    if (approval || dismissed.has(p.id)) return;
    openApproval(p);
  }

  function openApproval(p) {
    const d = disposer();
    let settled = false;
    const before = store.wallet?.balance ?? 0;
    const bar = h('i');
    const timer = h('div', { class: 'timer' }, bar);
    const left = h('p', { class: 'center muted' });
    const error = h('p', { class: 'error', role: 'alert' });
    const pin = p.needsPin
      ? textInput({ type: 'password', inputmode: 'numeric', autocomplete: 'current-password', maxlength: 6, placeholder: 'Code secret (6 chiffres)' })
      : null;
    const amountLcd = balanceLcd(p.amount);
    const payBtn = button(`Payer ${money(p.amount)}`, {
      variant: 'primary', block: true,
      onClick: async () => {
        error.textContent = '';
        if (pin && pin.value.length !== 6) { error.textContent = 'Saisissez votre code secret à 6 chiffres.'; pin.focus(); return; }
        try {
          const r = await api('POST', `/api/customer/payment-requests/${encodeURIComponent(p.id)}/approve`, pin ? { pin: pin.value } : {});
          settled = true;
          d.run();
          showSuccess(r);
        } catch (e) {
          if (e.code === 'request_gone') { settled = true; toast('Cette demande a expiré ou a été annulée.', 'bad'); sheet.close(); return; }
          error.textContent = e.message;
          if (pin) { pin.value = ''; pin.focus(); }
        }
      },
    });
    const declineBtn = button('Refuser', {
      variant: 'ghost', block: true,
      onClick: async () => {
        try { await api('POST', `/api/customer/payment-requests/${encodeURIComponent(p.id)}/decline`, {}); } catch (e) { showError(e); return; }
        settled = true;
        dismissed.add(p.id);
        toast('Demande refusée.');
        sheet.close();
      },
    });
    const sheet = openSheet({
      title: 'Demande de paiement',
      content: h('div', { class: 'stack' },
        h('p', { class: 'lead' }, `${p.station} demande ce paiement :`),
        amountLcd.el,
        pin ? field('Code secret', pin, 'Pour un montant élevé, votre code secret est demandé.') : null,
        error, payBtn, declineBtn, timer, left),
      onClose: () => { d.run(); dismissed.add(p.id); approval = null; store.setFast(false); if (settled) paySheet?.close(); },
    });
    approval = { id: p.id, sheet };
    store.setFast(true);

    const tick = () => {
      const remaining = Math.max(0, (p.expiresAt - clock.now()) / 1000);
      bar.style.transform = `scaleX(${Math.min(1, remaining / config.paymentRequestTtlSeconds)})`;
      timer.classList.toggle('timer--low', remaining < 15);
      left.textContent = remaining > 0 ? `Cette demande expire dans ${mmss(remaining)}` : 'Cette demande a expiré.';
      if (remaining <= 0) payBtn.disabled = true;
    };
    d.every(tick, 250);
    tick();
    d.add(store.subscribe((w) => {
      if (settled || !w) return;
      if (!w.pending || w.pending.id !== p.id) {
        settled = true;
        d.run();
        payBtn.disabled = true;
        declineBtn.disabled = true;
        left.textContent = 'La caisse a annulé cette demande.';
      }
    }));

    function showSuccess(r) {
      const balance = balanceLcd(before);
      sheet.setTitle('Paiement accepté');
      sheet.setContent(h('div', { class: 'stack' },
        h('div', { class: 'result result--ok' }, icon('check'), h('h2', {}, `${money(r.amount)} payés`),
          r.pointsEarned
            ? h('p', { class: 'points-badge' }, `+${r.pointsEarned} point${r.pointsEarned > 1 ? 's' : ''} de fidélité`)
            : h('p', {}, 'Merci !'),
          r.pointsEarned
            ? h('p', { class: 'small muted' }, `Total : ${r.points} point${r.points > 1 ? 's' : ''} — à échanger dans « Mes récompenses »`)
            : null),
        h('p', { class: 'center muted' }, 'Nouveau solde'),
        balance.el,
        button('Terminé', { variant: 'primary', block: true, onClick: () => sheet.close() })));
      balance.tickTo(r.balance, 1000);
      store.refresh().catch(() => {});
    }
  }

  // ---------------------------------------------------------------- payer : afficher le code
  function openPaySheet() {
    const d = disposer();
    const content = h('div', { class: 'stack' });
    const bar = h('i');
    const timer = h('div', { class: 'timer' }, bar);
    const left = h('p', { class: 'center muted' });
    let expiresAt = 0;
    let live = false;
    const sheet = openSheet({
      title: 'Payer à la caisse',
      content,
      onClose: () => { d.run(); store.setFast(false); paySheet = null; },
    });
    paySheet = sheet;
    store.setFast(true);

    async function newCode() {
      fill(content, h('p', { class: 'center muted' }, 'Création du code…'));
      live = false;
      try {
        const r = await api('POST', '/api/customer/paycode', {});
        expiresAt = r.expiresAt;
        live = true;
        fill(content,
          h('p', { class: 'lead' }, 'Donnez ce code au caissier. Il saisira le montant, puis vous validerez ici.'),
          codeLcd(r.code), timer, left,
          button('Annuler', { variant: 'ghost', block: true, onClick: () => sheet.close() }));
        tick();
      } catch (e) {
        fill(content, banner('bad', e.message), button('Réessayer', { variant: 'primary', block: true, onClick: newCode }));
      }
    }
    function tick() {
      if (!live) return;
      const remaining = Math.max(0, (expiresAt - clock.now()) / 1000);
      bar.style.transform = `scaleX(${Math.min(1, remaining / config.payCodeTtlSeconds)})`;
      timer.classList.toggle('timer--low', remaining < 20);
      left.textContent = `Code valable encore ${mmss(remaining)}`;
      if (remaining <= 0 && !approval) {
        live = false;
        fill(content,
          banner('warn', 'Ce code a expiré.'),
          button('Afficher un nouveau code', { variant: 'primary', block: true, onClick: newCode }),
          button('Fermer', { variant: 'ghost', block: true, onClick: () => sheet.close() }));
      }
    }
    d.every(tick, 250);
    newCode();
  }

  // ---------------------------------------------------------------- vues
  function homeView() {
    const d = disposer();
    const lcd = balanceLcd(store.wallet?.balance ?? 0);
    const points = h('span', {}, '');
    const alerts = h('div', { class: 'stack' });
    const recent = h('ul', { class: 'list' });
    const recentBlock = h('section', { class: 'stack hide' }, h('div', { class: 'section-title' }, h('h3', {}, 'Dernières opérations'), h('a', { href: '#/history' }, 'Tout voir')), recent);
    let lastBalance = null;

    async function loadRecent() {
      try {
        const { items } = await api('GET', '/api/customer/history');
        fill(recent, ...items.slice(0, 5).map(historyRow));
        recentBlock.classList.toggle('hide', items.length === 0);
      } catch { /* silencieux : l'indicateur « hors connexion » suffit */ }
    }
    const payBtn = button('Payer à la caisse', { variant: 'primary', block: true, iconName: 'pump', onClick: () => openPaySheet() });
    const rewardsPoints = h('small', {}, '');
    function paint(w) {
      if (!w) return;
      if (lastBalance === null) lcd.set(w.balance); else lcd.tickTo(w.balance);
      points.textContent = `${fmt(w.points)} points`;
      rewardsPoints.textContent = `${fmt(w.points)} point${w.points > 1 ? 's' : ''}`;
      payBtn.disabled = w.status === 'blocked';
      const low = w.status === 'active' && config.lowBalanceThreshold > 0 && w.balance <= config.lowBalanceThreshold;
      fill(alerts,
        w.status === 'blocked'
          ? banner('bad',
            h('p', {}, w.blockedBy === 'customer' ? 'Vous avez bloqué votre portefeuille.' : 'Votre portefeuille est bloqué.'),
            h('p', {}, 'Présentez-vous à la station avec une pièce d’identité pour le débloquer.'))
          : null,
        low ? banner('warn', h('p', {}, `Solde bas : il vous reste ${money(w.balance)}.`), h('a', { href: '#/recharge' }, 'Recharger mon solde')) : null,
        w.pending && dismissed.has(w.pending.id) && !approval
          ? banner('warn', h('p', {}, `${w.pending.station} attend votre réponse pour ${money(w.pending.amount)}.`),
            button('Voir la demande', { variant: 'sea', small: true, onClick: () => { dismissed.delete(w.pending.id); maybeOpenApproval(w.pending); } }))
          : null);
      if (w.balance !== lastBalance) { lastBalance = w.balance; loadRecent(); }
    }
    d.add(store.subscribe(paint));
    paint(store.wallet);
    if (!store.wallet) store.refresh().catch(() => {});

    const el = h('div', { class: 'stack stack--lg' },
      h('section', { class: 'plate', 'aria-label': 'Votre solde' },
        h('div', { class: 'plate__row' }, h('span', {}, 'Solde disponible'), points), lcd.el),
      alerts,
      h('div', { class: 'stack' },
        payBtn,
        h('a', { class: 'btn btn--ghost btn--block', href: '#/recharge' }, icon('plus', 22), h('span', {}, 'Recharger mon solde'))),
      h('div', { class: 'minitiles' },
        h('a', { class: 'minitile', href: '#/rewards' }, icon('gift', 28), h('span', {}, 'Mes récompenses'), rewardsPoints),
        h('a', { class: 'minitile', href: '#/stations' }, icon('pin', 28), h('span', {}, 'Nos stations'), h('small', {}, 'Adresses et itinéraires'))),
      recentBlock);
    return { el, dispose: () => d.run() };
  }

  function rechargeView() {
    const d = disposer();
    const el = h('div', { class: 'stack stack--lg' });
    const listHolder = h('section', { class: 'stack' });
    let options = null;

    async function loadTopups() {
      try {
        const { items } = await api('GET', '/api/customer/topups');
        const mine = items.filter((t) => t.status === 'pending' || Date.now() - t.createdAt < 3 * 86_400_000);
        fill(listHolder,
          mine.length ? h('h3', {}, 'Mes recharges récentes') : null,
          mine.length ? h('ul', { class: 'list' }, mine.map(topupRow)) : null);
      } catch { /* silencieux */ }
    }
    function topupRow(t) {
      const [label, kind] = TOPUP_STATUS[t.status] ?? [t.status, 'muted'];
      const refresh = t.status === 'pending' && t.mode === 'api'
        ? button('Actualiser', {
          variant: 'ghost', small: true, iconName: 'refresh',
          onClick: async () => {
            try { await api('POST', `/api/customer/topups/${encodeURIComponent(t.id)}/refresh`, {}); } catch (e) { if (e.status !== 429) showError(e); }
            await loadTopups();
            store.refresh().catch(() => {});
          },
        })
        : null;
      return h('li', { class: 'row row--actions' },
        h('div', { class: 'row__main' },
          h('div', { class: 'row__title' }, `${PROVIDER[t.provider] ?? t.provider}, ${money(t.amount)}`),
          h('div', { class: 'row__sub' }, t.status === 'pending' && t.mode === 'assisted' ? 'En attente de confirmation par la station' : (t.note ?? fmtDateTime(t.createdAt)))),
        pill(label, kind), refresh);
    }

    function amountPicker(onChange) {
      const max = options.limits.maxTopupSingle;
      const m = moneyInput({ placeholder: 'Montant en FCFA', onChange: (v) => { onChange?.(v); highlightChips(picker, v); } });
      const picker = chips([5000, 10000, 20000, 50000].filter((v) => v <= max), (v) => m.set(v));
      return { m, picker, hint: `Maximum ${money(max)} par recharge, solde limité à ${money(options.limits.maxBalance)}.` };
    }

    function showMethods() {
      const methods = [];
      if (options.wave.api) methods.push({ id: 'wave', color: 'wave', title: 'Wave', sub: 'Payez dans l’application Wave. Votre solde est mis à jour automatiquement.', flow: waveFlow });
      else if (options.wave.assisted) methods.push({ id: 'wave', color: 'wave', title: 'Wave', sub: 'Payez au marchand puis indiquez la référence reçue par SMS.', flow: () => assistedFlow('wave', options.wave.merchantCode) });
      if (options.orange.assisted) methods.push({ id: 'orange', color: 'om', title: 'Orange Money', sub: 'Payez au marchand puis indiquez la référence reçue par SMS.', flow: () => assistedFlow('orange', options.orange.merchantCode) });
      methods.push({ id: 'cash', color: 'sea', title: 'Espèces à la station', sub: 'Donnez l’argent au caissier avec votre numéro de téléphone.', flow: cashInfo });
      fill(el,
        h('h2', {}, 'Recharger mon solde'),
        h('p', { class: 'muted' }, 'Choisissez comment ajouter de l’argent. Ce solde ne sert qu’à payer en station.'),
        h('div', { class: 'stack' }, methods.map((mt) => h('button', { type: 'button', class: `method method--${mt.color}`, onClick: mt.flow },
          h('strong', {}, mt.title), h('span', {}, mt.sub)))),
        listHolder);
      loadTopups();
    }

    function back() { return h('button', { type: 'button', class: 'linkbtn', onClick: showMethods }, 'Changer de moyen de paiement'); }

    function cashInfo() {
      fill(el, h('h2', {}, 'Recharge en espèces'),
        banner('info', h('p', {}, 'Rendez-vous à la caisse de la station avec votre téléphone.'), h('p', {}, 'Donnez l’argent au caissier et indiquez-lui votre numéro. Votre solde est mis à jour tout de suite.')),
        back());
    }

    function waveFlow() {
      let key = newKey();
      const { m, picker, hint } = amountPicker(() => { key = newKey(); });
      const error = h('p', { class: 'error', role: 'alert' });
      fill(el,
        h('h2', {}, 'Recharger avec Wave'),
        field('Montant à recharger (FCFA)', m.input, hint), picker, error,
        button('Payer avec Wave', {
          variant: 'primary', block: true,
          onClick: async () => {
            error.textContent = '';
            if (!m.value) { error.textContent = 'Indiquez le montant à recharger.'; return; }
            try {
              const r = await api('POST', '/api/customer/topups/wave', { amount: m.value, key });
              location.assign(r.topup.launchUrl);
            } catch (e) { error.textContent = e.message; }
          },
        }),
        h('p', { class: 'hint' }, 'Vous allez être redirigé vers Wave pour confirmer le paiement, puis revenir ici.'),
        back());
    }

    function assistedFlow(provider, merchantCode) {
      let key = newKey();
      const name = PROVIDER[provider];
      const { m, picker, hint } = amountPicker(() => { key = newKey(); });
      const ref = textInput({ placeholder: 'Ex. MP261208.1200.A12345', autocomplete: 'off' });
      ref.addEventListener('input', () => { key = newKey(); });
      const error = h('p', { class: 'error', role: 'alert' });
      fill(el,
        h('h2', {}, `Recharger avec ${name}`),
        banner('info',
          h('p', {}, `1. Depuis votre téléphone, payez le marchand ${name} n° ${merchantCode}.`),
          h('p', {}, '2. Gardez le SMS de confirmation : il contient la référence de la transaction.'),
          h('p', {}, '3. Indiquez le montant payé et cette référence ci-dessous.')),
        field('Montant payé (FCFA)', m.input, hint), picker,
        field('Référence de la transaction', ref, 'Elle figure dans le SMS reçu après le paiement.'),
        error,
        button('Envoyer pour confirmation', {
          variant: 'primary', block: true,
          onClick: async () => {
            error.textContent = '';
            if (!m.value) { error.textContent = 'Indiquez le montant payé.'; return; }
            try {
              await api('POST', '/api/customer/topups/assisted', { provider, amount: m.value, reference: ref.value, key });
              toast('Demande envoyée. La station vérifie votre paiement.', 'ok');
              showMethods();
            } catch (e) { error.textContent = e.message; }
          },
        }),
        h('p', { class: 'hint' }, 'Votre solde est mis à jour dès que la station a vérifié le paiement, en général en quelques minutes.'),
        back());
    }

    (async () => {
      try { options = await api('GET', '/api/customer/topups/options'); } catch (e) { fill(el, banner('bad', e.message)); return; }
      showMethods();
    })();
    d.every(() => { if (listHolder.isConnected && !document.hidden) loadTopups(); }, 8000);
    return { el, dispose: () => d.run() };
  }

  function historyView() {
    const list = h('ul', { class: 'list' });
    const more = button('Voir plus', { variant: 'ghost', block: true, onClick: () => load() });
    const empty = h('p', { class: 'muted hide' }, 'Aucune opération pour le moment.');
    more.classList.add('hide');
    let last = null;
    async function load() {
      try {
        const q = last ? `?before=${last}` : '';
        const { items } = await api('GET', `/api/customer/history${q}`);
        list.append(...items.map(historyRow));
        if (items.length) last = items[items.length - 1].id;
        more.classList.toggle('hide', items.length < 30);
        empty.classList.toggle('hide', list.children.length > 0);
      } catch (e) { showError(e); }
    }
    load();
    return { el: h('div', { class: 'stack stack--lg' }, h('h2', {}, 'Historique'), list, empty, more) };
  }

  function accountView() {
    const cur = textInput({ type: 'password', inputmode: 'numeric', autocomplete: 'current-password', maxlength: 6, placeholder: '6 chiffres' });
    const next = textInput({ type: 'password', inputmode: 'numeric', autocomplete: 'new-password', maxlength: 6, placeholder: '6 chiffres' });
    const next2 = textInput({ type: 'password', inputmode: 'numeric', autocomplete: 'new-password', maxlength: 6, placeholder: '6 chiffres' });
    const error = h('p', { class: 'error', role: 'alert' });
    const block = blockSection({ store, quiet: () => { quietUntil = Date.now() + 10_000; } });
    return {
      dispose: () => block.dispose(),
      el: h('div', { class: 'stack stack--lg' },
        h('h2', {}, user.name),
        h('p', { class: 'muted' }, user.phone),
        banner('info', h('p', {}, 'Ce portefeuille sert uniquement à payer dans les stations. Ce n’est pas un compte bancaire : l’argent ne peut pas être retiré ni envoyé à une autre personne.')),
        h('section', { class: 'stack' },
          h('h3', {}, 'Changer mon code secret'),
          field('Code secret actuel', cur), field('Nouveau code secret', next), field('Confirmer le nouveau code', next2), error,
          button('Changer mon code secret', {
            variant: 'sea', block: true,
            onClick: async () => {
              error.textContent = '';
              if (next.value !== next2.value) { error.textContent = 'Les deux nouveaux codes ne sont pas identiques.'; return; }
              try {
                await api('POST', '/api/me/secret', { current: cur.value, next: next.value });
                toast('Code secret modifié.', 'ok');
                cur.value = next.value = next2.value = '';
              } catch (e) { error.textContent = e.message; }
            },
          })),
        h('a', { class: 'btn btn--ghost btn--block', href: '#/reports' }, icon('flag', 22), h('span', {}, 'Signaler un problème')),
        h('a', { class: 'btn btn--ghost btn--block', href: '#/cards' }, icon('gift', 22), h('span', {}, 'Mes cartes carburant')),
        block.el,
        button('Me déconnecter', { variant: 'ghost', block: true, iconName: 'logout', onClick: () => onLogout() })),
    };
  }

  // Section « Mes cartes » : le client voit ses cartes physiques et peut déclarer une perte (la carte devient
  // inutilisable, même si quelqu’un la trouve). L’émission se fait côté station : pas d’auto-émission.
  function cardsView() {
    const d = disposer();
    const out = h('div', { class: 'stack' });
    async function load() {
      try {
        const { items } = await api('GET', '/api/customer/cards');
        fill(out, items.length === 0
          ? banner('info', h('p', {}, 'Vous n’avez pas encore de carte carburant. Rendez-vous à votre station pour en obtenir une — c’est facultatif et gratuit.'))
          : h('ul', { class: 'list' }, ...items.map((card) => h('li', { class: 'row' },
            h('div', { class: 'row__main' },
              h('div', { class: 'row__title' }, card.numberPretty),
              h('div', { class: 'row__sub' },
                card.status === 'active' ? pill('Active', 'ok')
                : card.status === 'lost' ? pill('Perdue', 'bad')
                : pill('Remplacée', 'muted'),
                ' · depuis ', fmtDateTime(card.issuedAt))),
            h('div', { class: 'row__side' },
              card.status === 'active'
                ? button('Signaler perdue', { variant: 'ghost', small: true, onClick: async () => {
                  try { await api('POST', `/api/customer/cards/${card.id}/lost`, {}); toast('Carte signalée perdue. Elle ne sert plus.', 'ok'); } catch (e) { showError(e); }
                  load();
                } }) : null)))));
      } catch (e) { fill(out, banner('bad', e.message)); }
    }
    load();
    return {
      el: h('div', { class: 'stack stack--lg' },
        h('h2', {}, 'Mes cartes carburant'),
        h('p', { class: 'muted' }, 'Une carte sert à payer plus vite : vous la présentez au caissier, et votre téléphone vous demande seulement votre code secret pour valider le paiement.'),
        out,
        h('p', { class: 'hint' }, 'Carte perdue ? Signalez-la ici tout de suite : elle ne servira plus, même retrouvée. Le gérant pourra vous en imprimer une neuve à votre prochain passage.')),
      dispose: () => d.run(),
    };
  }

  // ---------------------------------------------------------------- retour de Wave
  async function handleWaveReturn() {
    const id = new URLSearchParams(location.search).get('topup');
    if (!id) return;
    history.replaceState(null, '', location.pathname + location.hash);
    try {
      const { topup: t } = await api('POST', `/api/customer/topups/${encodeURIComponent(id)}/refresh`, {});
      quietUntil = Date.now() + 10_000; // l'application annonce déjà elle-même le résultat : pas de second bandeau
      if (t.status === 'completed') toast(`Recharge reçue : ${money(t.amount)}`, 'ok');
      else if (t.status === 'pending') toast('Paiement en cours de confirmation. Votre solde sera mis à jour dans un instant.');
      else toast('Le paiement n’a pas abouti. Si Wave vous a débité, présentez le SMS à la station.', 'bad');
    } catch (e) { if (e.status !== 429) showError(e); }
    store.refresh().catch(() => {});
  }

  const router = mountRouter({
    container: view,
    routes: {
      home: homeView, recharge: rechargeView, history: historyView, account: accountView,
      messages: () => messagesView({ store }), stations: stationsView, cards: cardsView,
      rewards: () => rewardsView({ store, config, quiet: () => { quietUntil = Date.now() + 10_000; } }),
      reports: () => reportsView({ store }),
    },
    fallback: 'home',
    onRoute: (key) => {
      currentRoute = key;
      fill(tabsHolder, tabBar(TABS, PARENT_TAB[key] ?? key));
      paintBadge();
    },
  });
  store.start();
  handleWaveReturn();

  return () => {
    router.stop();
    store.stop();
    approval?.sheet.close();
    paySheet?.close();
  };
}
