// Espace gestion (gérant et administrateur) : tableau de bord, confirmations, paiements, clients, équipe, journal.
import { api } from './api.js';
import {
  appBar, banner, button, codeLcd, confirmSheet, disposer, field, fill, fmt, fmtDateTime, fmtDay, fmtTime, h, icon,
  money, mountRouter, openSheet, pill, showError, textInput, toast, todayIso,
} from './ui.js';
import { paymentsView, pendingView, reasonSheet } from './staff.js';

const ACTIONS = {
  login: 'Connexion', login_failed: 'Échec de connexion', account_locked: 'Compte verrouillé', account_activated: 'Compte activé',
  activation_failed: 'Échec d’activation', secret_changed: 'Code secret modifié', secret_confirm_failed: 'Code secret erroné',
  customer_created: 'Client créé', customer_access_reset: 'Accès client réinitialisé', wallet_blocked: 'Portefeuille bloqué',
  wallet_unblocked: 'Portefeuille débloqué', staff_created: 'Compte du personnel créé', staff_enabled: 'Compte du personnel réactivé',
  staff_disabled: 'Compte du personnel désactivé', station_created: 'Station créée', topup_cash: 'Recharge en espèces',
  topup_wave_credited: 'Recharge Wave créditée', assisted_topup_declared: 'Recharge déclarée', assisted_topup_confirmed: 'Recharge confirmée',
  assisted_topup_rejected: 'Recharge refusée', payment_requested: 'Paiement demandé', payment_approved: 'Paiement accepté',
  payment_declined: 'Paiement refusé', payment_cancelled: 'Paiement annulé', payment_refunded: 'Paiement remboursé',
  shift_closed: 'Caisse clôturée', shift_closed_difference: 'Caisse clôturée avec écart', wave_session_created: 'Session Wave créée',
  wave_session_failed: 'Session Wave en échec', wave_webhook_rejected: 'Webhook Wave rejeté', wave_unknown_reference: 'Référence Wave inconnue',
  wave_session_mismatch: 'Session Wave incohérente', ALERTE_wave_montant_different: 'ALERTE : montant Wave différent',
  ALERTE_solde_au_dessus_du_plafond: 'ALERTE : solde au-dessus du plafond',
  ALERTE_compte_privilegie_cree: 'ALERTE : compte gérant ou administrateur créé',
  ALERTE_compte_privilegie_active: 'ALERTE : compte gérant ou administrateur activé',
  ALERTE_acces_privilegie_relance: 'ALERTE : accès gérant ou administrateur relancé',
  ALERTE_wave_transaction_en_double: 'ALERTE : transaction Wave en double',
  staff_access_reset: 'Accès du personnel relancé',
  wallet_self_blocked: 'Portefeuille bloqué par le client',
  station_updated: 'Fiche de station modifiée',
  ALERTE_points_deja_utilises: 'ALERTE : points déjà dépensés lors d’un remboursement',
  reward_created: 'Récompense créée', reward_updated: 'Récompense modifiée',
  voucher_issued: 'Bon de fidélité obtenu', voucher_used: 'Bon de fidélité utilisé', voucher_cancelled: 'Bon de fidélité annulé',
  report_created: 'Signalement envoyé', report_answered: 'Signalement traité',
};

const NAV = [
  { id: 'g/dashboard', label: 'Tableau de bord', icon: 'chart' },
  { id: 'g/pending', label: 'À confirmer', icon: 'check' },
  { id: 'g/payments', label: 'Paiements', icon: 'list' },
  { id: 'g/customers', label: 'Clients', icon: 'users' },
  { id: 'g/reports', label: 'Signalements', icon: 'flag' },
  { id: 'g/rewards', label: 'Récompenses', icon: 'gift' },
  { id: 'g/team', label: 'Équipe', icon: 'user' },
  { id: 'g/audit', label: 'Journal et export', icon: 'shield' },
];

const ROLE = { admin: 'Administrateur', manager: 'Gérant', cashier: 'Caissier' };
// L'administrateur (« siège ») consulte tout en lecture seule sur l'argent : il voit les paiements de toutes les stations
// (pas de bouton « Rembourser »), mais ne confirme pas les recharges — cela reste la décision du gérant de la station.
const MONEY_PAGES = new Set(['g/pending']);

function table(headers, rows, { numeric = [] } = {}) {
  return h('div', { class: 'scroll' }, h('table', { class: 'table' },
    h('thead', {}, h('tr', {}, headers.map((t, i) => h('th', { class: numeric.includes(i) ? 'num' : '' }, t)))),
    h('tbody', {}, rows)));
}

const DETAIL_KEYS = {
  amount: 'montant', reason: 'motif', expected: 'attendu', counted: 'compté', difference: 'écart', balance: 'solde',
  provider: 'moyen', ref: 'référence', role: 'rôle', code: 'code', status: 'statut', wave: 'code Wave', got: 'reçu',
  ledgerId: 'opération', attendu: 'attendu', recu: 'reçu', devise: 'devise',
  gagnes: 'points gagnés', repris: 'points repris', points: 'points', reward: 'récompense', category: 'catégorie',
};
const MONEY_KEYS = new Set(['amount', 'expected', 'counted', 'difference', 'balance', 'attendu', 'recu']);

function detailText(json) {
  if (!json) return '';
  try {
    const o = JSON.parse(json);
    return Object.entries(o)
      .map(([k, v]) => `${DETAIL_KEYS[k] ?? k} : ${MONEY_KEYS.has(k) && Number.isFinite(Number(v)) ? fmt(Number(v)) : typeof v === 'object' ? JSON.stringify(v) : v}`)
      .join(', ').slice(0, 200);
  } catch { return ''; }
}

export function startDesk(root, { config, user, onLogout }) {
  const isManager = user.role === 'manager';
  const nav = NAV.filter((n) => isManager || !MONEY_PAGES.has(n.id));
  const barHolder = h('div');
  const navHolder = h('nav', { class: 'sidenav', 'aria-label': 'Gestion' });
  const view = h('div', { class: 'view' });
  fill(root, h('div', { class: 'app app--desk' }, barHolder, h('div', { class: 'desk' }, navHolder, view)));

  fill(barHolder, appBar({
    title: 'Gestion',
    subtitle: `${user.name}, ${ROLE[user.role]}`,
    right: h('div', { class: 'bar__right' },
      isManager && user.station ? h('a', { class: 'barlink', href: '#/c' }, 'Caisse') : null,
      h('button', { class: 'iconbtn', type: 'button', 'aria-label': 'Me déconnecter', onClick: () => onLogout() }, icon('logout'))),
  }));

  // ---------------------------------------------------------------- tableau de bord
  function dashboardView() {
    const d = disposer();
    const day = h('input', { class: 'input', type: 'date', value: todayIso(), max: todayIso() });
    // Pour l'administrateur (« siège »), une liste déroulante pour choisir une station ou « Toutes les stations ».
    const stationSelect = h('select', { class: 'input' }, h('option', { value: '' }, 'Toutes les stations'));
    if (!isManager) {
      (async () => {
        try {
          const { items } = await api('GET', '/api/manager/stations');
          for (const st of items.filter((s) => s.active)) {
            stationSelect.appendChild(h('option', { value: String(st.id) }, `${st.name} (${st.code})`));
          }
        } catch { /* le champ reste avec « Toutes les stations » */ }
      })();
    }
    const out = h('div', { class: 'stack stack--lg' });

    const line = (label, value, cls = '') => h('div', { class: `tape__line ${cls}`.trim() }, h('span', {}, label), h('i', { class: 'tape__dots' }), h('b', {}, value));

    async function load() {
      let s;
      const stationId = !isManager && stationSelect.value ? `&stationId=${encodeURIComponent(stationSelect.value)}` : '';
      try { s = await api('GET', `/api/manager/summary?day=${encodeURIComponent(day.value || todayIso())}${stationId}`); } catch (e) { fill(out, banner('bad', e.message)); return; }
      const t = s.topups;
      fill(out,
        s.integrity.ok
          ? banner('ok', h('p', {}, 'Contrôle des comptes : tout est cohérent.'), h('p', { class: 'small' }, 'La somme du journal est égale aux soldes de tous les clients.'))
          : banner('bad', h('p', {}, `Anomalie détectée (${s.integrity.problems} point${s.integrity.problems > 1 ? 's' : ''}).`), h('p', {}, 'Ne continuez pas à exploiter l’application avant vérification par le développeur.'),
            button('Voir le détail', { variant: 'sea', small: true, onClick: async () => { try { const r = await api('GET', '/api/manager/integrity'); openSheet({ title: 'Détail de l’anomalie', content: h('pre', { class: 'small scroll' }, JSON.stringify(r.problems, null, 2)) }); } catch (e) { showError(e); } } })),
        isManager && s.openReports > 0
          ? banner('warn', h('p', {}, `${s.openReports} signalement${s.openReports > 1 ? 's' : ''} de clients à traiter.`), h('a', { href: '#/g/reports' }, 'Voir les signalements'))
          : null,
        isManager && s.pendingAssisted > 0
          ? banner('warn', h('p', {}, `${s.pendingAssisted} recharge${s.pendingAssisted > 1 ? 's' : ''} Wave ou Orange Money à confirmer.`), h('a', { href: '#/g/pending' }, 'Voir les recharges à confirmer'))
          : null,
        h('section', { class: 'tape', 'aria-label': 'Bande de caisse du jour' },
          h('h3', {}, `Bande de caisse du ${fmtDay(Date.parse(`${s.day}T12:00:00Z`))}`),
          line(`Paiements reçus (${s.payments.count})`, fmt(s.payments.total)),
          line(`Remboursements (${s.refunds.count})`, s.refunds.total ? `−${fmt(s.refunds.total)}` : '0'),
          h('hr', { class: 'tape__rule' }),
          line(`Recharges en espèces (${t.cash.count})`, fmt(t.cash.total)),
          line(`Recharges Wave (${t.wave.count})`, fmt(t.wave.total)),
          line(`Recharges confirmées (${t.assisted.count})`, fmt(t.assisted.total)),
          line('Total des recharges', fmt(t.total), 'tape__line--total'),
          h('hr', { class: 'tape__rule' }),
          line(`Solde total des clients (${s.wallets} comptes)`, fmt(s.outstanding), 'tape__line--total'),
          h('p', { class: 'tape__note' }, 'Montants en FCFA. Le solde total des clients est ce que l’entreprise doit encore en carburant : il doit correspondre à l’argent encaissé non utilisé.')),
        s.openCash?.length
          ? h('section', { class: 'stack' },
            h('h3', {}, 'Espèces encaissées, pas encore clôturées'),
            banner('warn', 'Espèces encaissées en recharge depuis la dernière clôture de chaque caissier, quel que soit le jour affiché. Une ligne qui reste d’un jour à l’autre signale une caisse jamais clôturée.'),
            table(
              isManager ? ['Caissier', 'Espèces à compter', 'Recharges', 'Depuis'] : ['Station', 'Caissier', 'Espèces à compter', 'Recharges', 'Depuis'],
              s.openCash.map((o) => h('tr', {},
                isManager ? null : h('td', {}, o.station ?? '—'),
                h('td', {}, o.cashier),
                h('td', { class: 'num' }, fmt(o.amount)),
                h('td', { class: 'num' }, fmt(o.n)),
                h('td', { class: 'nowrap' }, fmtDateTime(o.since)))),
              { numeric: isManager ? [1, 2] : [2, 3] }))
          : null,
        h('section', { class: 'stack' },
          h('h3', {}, 'Clôtures de caisse'),
          s.closings.length
            ? table(
              isManager ? ['Caissier', 'Attendu', 'Compté', 'Écart', 'Heure'] : ['Station', 'Caissier', 'Attendu', 'Compté', 'Écart', 'Heure'],
              s.closings.map((c) => h('tr', { class: c.difference !== 0 ? 'alert' : '' },
                isManager ? null : h('td', {}, c.station ?? '—'),
                h('td', {}, c.cashier),
                h('td', { class: 'num' }, fmt(c.expected_cash)),
                h('td', { class: 'num' }, fmt(c.counted_cash)),
                h('td', { class: 'num' }, c.difference === 0 ? '0' : `${c.difference > 0 ? '+' : '−'}${fmt(Math.abs(c.difference))}`),
                h('td', {}, fmtTime(c.created_at)))),
              { numeric: isManager ? [1, 2, 3] : [2, 3, 4] })
            : h('p', { class: 'muted' }, 'Aucune clôture ce jour-là.')));
    }
    day.addEventListener('change', load);
    stationSelect.addEventListener('change', load);
    load();
    d.every(() => { if (!document.hidden && day.value === todayIso()) load(); }, 30000);
    return {
      el: h('div', { class: 'stack stack--lg' },
        h('h2', {}, isManager ? 'Tableau de bord' : 'Tableau de bord — siège'),
        h('div', { class: 'stack', style: { gridTemplateColumns: isManager ? '1fr' : '1fr 1fr', display: 'grid' } },
          field('Jour', day),
          isManager ? null : field('Station', stationSelect)),
        out),
      dispose: () => d.run(),
    };
  }

  // ---------------------------------------------------------------- clients
  function customersView() {
    const q = textInput({ placeholder: 'Nom ou numéro (2 caractères au moins)', type: 'search' });
    const out = h('div', { class: 'stack' });
    let timer = null;
    async function search() {
      if (q.value.trim().length < 2) { fill(out); return; }
      try {
        const { items } = await api('GET', `/api/manager/customers?q=${encodeURIComponent(q.value.trim())}`);
        fill(out, items.length
          ? table(['Client', 'Téléphone', 'Solde', 'Points', 'Statut', ''], items.map(row), { numeric: [2, 3] })
          : h('p', { class: 'muted' }, 'Aucun client trouvé.'));
      } catch (e) { showError(e); }
    }
    function row(c) {
      const blocked = c.status === 'blocked';
      return h('tr', {},
        h('td', {}, c.name), h('td', {}, c.phone), h('td', { class: 'num' }, fmt(c.balance)), h('td', { class: 'num' }, fmt(c.points)),
        h('td', {}, blocked
          ? [pill('Bloqué', 'bad'), c.blocked_by === 'customer' ? h('div', { class: 'small muted' }, 'par le client') : null]
          : c.activated ? pill('Actif', 'ok') : pill('Non activé', 'wait')),
        h('td', {}, h('div', { class: 'actions' },
          isManager ? button(blocked ? 'Débloquer' : 'Bloquer', {
            variant: 'ghost', small: true,
            onClick: async () => {
              const selfBlocked = blocked && c.blocked_by === 'customer';
              const ok = await confirmSheet({
                title: blocked ? 'Débloquer le portefeuille' : 'Bloquer le portefeuille',
                message: blocked
                  ? `${c.name} pourra de nouveau payer et recharger.${selfBlocked ? ' Ce portefeuille a été bloqué par le client lui-même (téléphone perdu ou volé ?) : vérifiez son identité avant de le débloquer. Si son code secret a pu être vu par quelqu’un, générez-lui aussi un nouveau code avec « Code oublié ».' : ''}`
                  : `${c.name} ne pourra plus payer ni recharger.`,
                confirmLabel: blocked ? 'Débloquer' : 'Bloquer', danger: !blocked,
              });
              if (!ok) return;
              try { await api('POST', `/api/manager/customers/${c.id}/status`, { status: blocked ? 'active' : 'blocked' }); toast('Statut modifié.', 'ok'); } catch (e) { showError(e); }
              search();
            },
          }) : null,
          isManager ? button('Code oublié', {
            variant: 'ghost', small: true,
            onClick: async () => {
              const ok = await confirmSheet({ title: 'Nouveau code d’activation', message: `Vérifiez l’identité de ${c.name} au comptoir. Son ancien code secret ne fonctionnera plus et le client devra réactiver son compte.`, confirmLabel: 'Générer un code', danger: true });
              if (!ok) return;
              try {
                const r = await api('POST', `/api/manager/customers/${c.id}/reset-access`, {});
                openSheet({ title: `Code pour ${r.name}`, content: h('div', { class: 'stack' }, codeLcd(r.activationCode), banner('warn', 'Ce code ne sera plus affiché. Il est valable 72 heures.')) });
              } catch (e) { showError(e); }
            },
          }) : null,
          button('Cartes', { variant: 'ghost', small: true, onClick: () => openCardsSheet(c) }))));
    }
    q.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(search, 350); });
    return { el: h('div', { class: 'stack stack--lg' }, h('h2', {}, 'Clients'), field('Rechercher un client', q), out), dispose: () => clearTimeout(timer) };
  }

  // ---------------------------------------------------------------- cartes carburant (émission et gestion de perte)
  // Le gérant émet une carte à un client qui en veut une ; il peut aussi la déclarer perdue. L'administrateur consulte
  // la liste. La carte physique est imprimée côté entreprise à partir du numéro et du payload QR affichés ici.
  async function openCardsSheet(c) {
    const body = h('div', { class: 'stack' }, h('p', { class: 'muted small' }, 'Chargement…'));
    const sheet = openSheet({ title: `Cartes de ${c.name}`, content: body });
    async function refresh() {
      try {
        const { items } = await api('GET', `/api/manager/customers/${c.id}/cards`);
        fill(body,
          h('p', { class: 'lead' }, `Cartes carburant physiques de ${c.name}.`),
          items.length === 0 ? h('p', { class: 'muted' }, 'Aucune carte émise.')
            : h('ul', { class: 'list' }, ...items.map((card) => h('li', { class: 'row' },
              h('div', { class: 'row__main' },
                h('div', { class: 'row__title' }, card.numberPretty),
                h('div', { class: 'row__sub' },
                  card.status === 'active' ? pill('Active', 'ok')
                  : card.status === 'lost' ? pill('Perdue', 'bad')
                  : pill('Remplacée', 'muted'),
                  ' · émise le ', fmtDateTime(card.issuedAt))),
              h('div', { class: 'row__side' },
                card.status === 'active' && isManager
                  ? button('Déclarer perdue', { variant: 'ghost', small: true, onClick: async () => {
                    const ok = await confirmSheet({ title: 'Déclarer la carte perdue', message: `La carte n° ${card.numberPretty} ne pourra plus servir, même si quelqu’un la trouve. ${c.name} pourra en recevoir une neuve.`, confirmLabel: 'Déclarer perdue', danger: true });
                    if (!ok) return;
                    try { await api('POST', `/api/manager/cards/${card.id}/lost`, {}); toast('Carte signalée perdue.', 'ok'); refresh(); } catch (e) { showError(e); }
                  } }) : null)))),
          isManager ? button('Émettre une carte neuve', {
            variant: 'primary', block: true, iconName: 'gift',
            onClick: async () => {
              try {
                const r = await api('POST', `/api/manager/customers/${c.id}/cards`, {});
                showCardIssued(r.card);
              } catch (e) { showError(e); }
              refresh();
            },
          }) : null,
          h('p', { class: 'hint' }, 'Un client peut avoir jusqu’à 3 cartes actives (voiture, moto, conjoint...). La carte sert à payer plus vite à la caisse ; le code secret du client reste demandé à chaque paiement.'));
      } catch (e) { fill(body, banner('bad', e.message)); }
    }
    refresh();
    return sheet;
  }

  // Après émission : affiche le numéro imprimable et la charge utile du QR, à transmettre à l'imprimeur de cartes.
  // Le payload n'est MONTRÉ QU'UNE FOIS : impossible à récupérer plus tard (le serveur n'en garde que le hachage).
  function showCardIssued(card) {
    openSheet({
      title: 'Carte émise',
      content: h('div', { class: 'stack' },
        h('p', { class: 'lead' }, `Carte pour ${card.customer}.`),
        h('p', {}, 'Numéro à imprimer sur la carte :'),
        codeLcd(card.number),
        h('p', {}, 'Charge à encoder dans le QR code (à donner à l’imprimeur) :'),
        h('pre', { class: 'tape', style: { fontSize: '14px', wordBreak: 'break-all', whiteSpace: 'pre-wrap' } }, card.qrPayload),
        banner('warn',
          h('p', {}, 'Cette charge ne sera plus jamais affichée. Copiez-la maintenant.'),
          h('p', {}, 'Elle doit rester confidentielle entre vous, l’imprimeur et le client.')),
        button('Copier la charge', {
          variant: 'ghost', block: true,
          onClick: async () => {
            try { await navigator.clipboard.writeText(card.qrPayload); toast('Copié.', 'ok'); }
            catch { toast('Copie impossible, notez-la à la main.', 'bad'); }
          },
        })),
    });
  }

  // ---------------------------------------------------------------- signalements des clients
  // Le gérant répond ; l'administrateur lit. Une réponse clôt le dossier et prévient le client par un message.
  const OPERATION = { payment: 'Paiement', refund: 'Remboursement', topup_cash: 'Recharge en espèces', topup_wave: 'Recharge Wave', topup_assisted: 'Recharge confirmée' };
  const QUICK_ANSWERS = [
    'Nous avons vérifié : l’opération est correcte.',
    'Nous avons corrigé l’erreur et vous avons remboursé sur votre solde.',
    'Merci pour votre message : passez à la station avec votre téléphone, nous le réglons ensemble.',
  ];

  function reportsView() {
    const d = disposer();
    const out = h('div', { class: 'stack' });
    const filter = h('select', { class: 'input' }, [['open', 'À traiter'], ['closed', 'Traités'], ['', 'Tous']].map(([v, t]) => h('option', { value: v }, t)));

    async function load() {
      try {
        const { items } = await api('GET', `/api/manager/reports${filter.value ? `?status=${encodeURIComponent(filter.value)}` : ''}`);
        fill(out, items.length ? items.map(card) : h('p', { class: 'muted' }, filter.value === 'open' ? 'Aucun signalement à traiter.' : 'Aucun signalement.'));
      } catch (e) { fill(out, banner('bad', e.message)); }
    }

    function card(r) {
      const done = r.status === 'closed';
      return h('section', { class: 'card' },
        h('div', { class: 'report__head' },
          h('h3', {}, `${r.customer} `, h('span', { class: 'small muted' }, r.phone)),
          done ? pill('Traité', 'ok') : pill('À traiter', 'wait')),
        h('p', { class: 'small muted' }, `${r.categoryLabel}, envoyé le ${fmtDateTime(r.createdAt)}`),
        r.operation
          ? h('p', { class: 'small' }, `Opération n° ${r.operation.id} : ${OPERATION[r.operation.kind] ?? r.operation.kind} de ${fmt(Math.abs(r.operation.amount))} FCFA${r.operation.station ? `, ${r.operation.station}` : ''}, ${fmtDateTime(r.operation.createdAt)}`)
          : null,
        h('p', { class: 'report__text' }, r.message),
        done
          ? h('div', { class: 'report__answer' },
            h('strong', {}, `Réponse de ${r.answeredBy ?? 'la gestion'}, ${fmtDateTime(r.closedAt)}`),
            h('p', { class: 'report__text' }, r.response))
          : isManager ? h('div', { class: 'actions' }, button('Répondre', { variant: 'primary', small: true, onClick: () => answer(r) })) : null);
    }

    function answer(r) {
      const text = h('textarea', { class: 'input', rows: 4, maxlength: 500, placeholder: 'Votre réponse au client' });
      const error = h('p', { class: 'error', role: 'alert' });
      const quick = h('div', { class: 'stack' }, QUICK_ANSWERS.map((t) =>
        h('button', { type: 'button', class: 'linkbtn', onClick: () => { text.value = t; text.focus(); } }, t)));
      const sheet = openSheet({
        title: `Répondre à ${r.customer}`,
        content: h('div', { class: 'stack' },
          h('p', { class: 'report__text' }, r.message),
          r.operation ? h('p', { class: 'hint' }, 'Si de l’argent doit être rendu, utilisez « Paiements » > « Rembourser » : une réponse seule ne modifie aucun solde.') : null,
          field('Votre réponse', text, 'Le client la lit dans l’application et reçoit un message. Elle ne pourra plus être modifiée.'),
          h('p', { class: 'hint' }, 'Réponses types (à adapter) :'), quick, error,
          button('Envoyer la réponse', {
            variant: 'primary', block: true,
            onClick: async () => {
              error.textContent = '';
              try {
                await api('POST', `/api/manager/reports/${r.id}/answer`, { response: text.value });
                toast('Réponse envoyée.', 'ok');
                sheet.close();
                load();
              } catch (e) { error.textContent = e.message; }
            },
          })),
      });
    }

    filter.addEventListener('change', load);
    load();
    d.every(() => { if (!document.hidden && !document.querySelector('.scrim')) load(); }, 30000);
    return {
      el: h('div', { class: 'stack stack--lg' },
        h('h2', {}, 'Signalements des clients'),
        banner('info', isManager
          ? 'Les clients décrivent ici un problème (paiement, recharge, points…). Répondez-leur : ils lisent votre réponse dans l’application.'
          : 'Vous consultez les signalements des clients. Seul le gérant peut y répondre.'),
        field('Afficher', filter), out),
      dispose: () => d.run(),
    };
  }

  // ---------------------------------------------------------------- récompenses de fidélité
  // L'administrateur tient le catalogue ; le gérant suit les bons et peut annuler un bon (les points sont rendus au client).
  function rewardsView() {
    const admin = user.role === 'admin';
    const per = config.pointsPer1000;
    const catalogOut = h('div', { class: 'stack' });
    const vouchersOut = h('div', { class: 'stack' });
    const VSTATUS = { active: ['À utiliser', 'ok'], used: ['Utilisé', 'muted'], expired: ['Expiré', 'wait'], cancelled: ['Annulé', 'muted'] };
    const filter = h('select', { class: 'input' },
      [['', 'Tous les bons'], ['active', 'À utiliser'], ['used', 'Utilisés'], ['expired', 'Expirés'], ['cancelled', 'Annulés']]
        .map(([v, t]) => h('option', { value: v }, t)));

    // Aide au choix du prix : combien un client doit payer en station pour gagner ce nombre de points.
    function rewardFields(init = {}) {
      const name = textInput({ placeholder: 'Ex. Lavage auto', maxlength: 60, value: init.name });
      const description = textInput({ placeholder: 'Ex. Lavage extérieur complet', maxlength: 120, value: init.description ?? '' });
      const cost = textInput({ inputmode: 'numeric', placeholder: 'Ex. 50', maxlength: 6, value: init.cost === undefined ? '' : String(init.cost) });
      const hint = h('p', { class: 'hint' });
      const paintHint = () => {
        const n = Number(cost.value.replace(/\D/g, ''));
        hint.textContent = per > 0 && n > 0
          ? `Pour gagner ${fmt(n)} points, un client doit payer environ ${fmt(Math.ceil(n / per) * 1000)} FCFA en station (${per} point${per > 1 ? 's' : ''} par 1 000 FCFA).`
          : `Les clients gagnent ${per} point${per > 1 ? 's' : ''} par tranche de 1 000 FCFA payés en station.`;
      };
      cost.addEventListener('input', paintHint);
      paintHint();
      return {
        nodes: [field('Nom', name), field('Description', description, 'Facultatif.'), field('Coût en points', cost), hint],
        body: () => ({ name: name.value, description: description.value, cost: cost.value.replace(/\D/g, '') }),
        clear: () => { name.value = ''; description.value = ''; cost.value = ''; paintHint(); },
      };
    }

    async function loadCatalog() {
      try {
        const { items } = await api('GET', '/api/manager/rewards');
        fill(catalogOut, items.length
          ? table(['Récompense', 'Coût (points)', 'Bons émis', 'Statut', ...(admin ? [''] : [])], items.map((r) => h('tr', {},
            h('td', {}, h('strong', {}, r.name), r.description ? h('div', { class: 'small muted' }, r.description) : null),
            h('td', { class: 'num' }, fmt(r.cost)), h('td', { class: 'num' }, fmt(r.issued)),
            h('td', {}, r.active ? pill('Proposée', 'ok') : pill('Retirée', 'muted')),
            admin ? h('td', {}, button('Modifier', { variant: 'ghost', small: true, onClick: () => editReward(r) })) : null)), { numeric: [1, 2] })
          : h('p', { class: 'muted' }, 'Aucune récompense pour le moment.'));
      } catch (e) { fill(catalogOut, banner('bad', e.message)); }
    }

    async function loadVouchers() {
      try {
        const { items } = await api('GET', `/api/manager/vouchers${filter.value ? `?status=${encodeURIComponent(filter.value)}` : ''}`);
        fill(vouchersOut, items.length
          ? table(['Client', 'Récompense', 'Points', 'Code', 'État', 'Échéance', ...(isManager ? [''] : [])], items.map((v) => h('tr', {},
            h('td', {}, v.customer, h('div', { class: 'small muted' }, v.phone)),
            h('td', {}, v.reward), h('td', { class: 'num' }, fmt(v.cost)), h('td', { class: 'small nowrap' }, v.codeHint),
            h('td', {}, pill(...VSTATUS[v.status]), v.status === 'used' && v.station ? h('div', { class: 'small muted' }, `${v.station}, ${fmtDateTime(v.usedAt)}`) : null),
            h('td', { class: 'small nowrap' }, fmtDateTime(v.expiresAt)),
            isManager ? h('td', {}, v.status === 'active' || v.status === 'expired' ? button('Annuler le bon', { variant: 'ghost', small: true, onClick: () => cancelVoucher(v) }) : null) : null)), { numeric: [2] })
          : h('p', { class: 'muted' }, 'Aucun bon.'));
      } catch (e) { fill(vouchersOut, banner('bad', e.message)); }
    }

    async function cancelVoucher(v) {
      const reason = await reasonSheet({
        title: 'Annuler ce bon',
        message: v.status === 'expired'
          ? `Le bon « ${v.reward} » de ${v.customer} a expiré. L’annuler rend ${fmt(v.cost)} points au client (geste commercial).`
          : `${fmt(v.cost)} points seront rendus à ${v.customer} et son bon ne pourra plus servir.`,
        choices: ['Erreur de commande', 'Récompense indisponible', 'Geste commercial', 'Autre'],
        confirmLabel: 'Annuler le bon', cancelLabel: 'Retour', // deux boutons « Annuler » prêteraient à confusion
      });
      if (!reason) return;
      try {
        const r = await api('POST', `/api/manager/vouchers/${v.id}/cancel`, { reason });
        toast(`Bon annulé. ${fmt(r.pointsReturned)} points rendus au client.`, 'ok');
      } catch (e) { showError(e); }
      loadVouchers();
    }

    function editReward(r) {
      const f = rewardFields(r);
      const active = h('select', { class: 'input' }, h('option', { value: 'oui' }, 'Proposée aux clients'), h('option', { value: 'non' }, 'Retirée (les bons déjà obtenus restent valables)'));
      active.value = r.active ? 'oui' : 'non';
      const error = h('p', { class: 'error', role: 'alert' });
      const sheet = openSheet({
        title: `Modifier ${r.name}`,
        content: h('div', { class: 'stack' }, ...f.nodes, field('Statut', active), error,
          button('Enregistrer', {
            variant: 'primary', block: true,
            onClick: async () => {
              error.textContent = '';
              try {
                await api('POST', `/api/manager/rewards/${r.id}`, { ...f.body(), active: active.value === 'oui' });
                toast('Récompense mise à jour.', 'ok');
                sheet.close();
                loadCatalog();
              } catch (e) { error.textContent = e.message; }
            },
          })),
      });
    }

    function createForm() {
      if (!admin) return null;
      const f = rewardFields();
      const error = h('p', { class: 'error', role: 'alert' });
      return h('section', { class: 'stack' }, h('h3', {}, 'Ajouter une récompense'), ...f.nodes, error,
        button('Ajouter la récompense', {
          variant: 'sea', block: true, iconName: 'gift',
          onClick: async () => {
            error.textContent = '';
            try { await api('POST', '/api/manager/rewards', f.body()); toast('Récompense ajoutée.', 'ok'); f.clear(); loadCatalog(); } catch (e) { error.textContent = e.message; }
          },
        }));
    }

    filter.addEventListener('change', loadVouchers);
    loadCatalog();
    loadVouchers();
    return {
      el: h('div', { class: 'stack stack--lg' },
        h('h2', {}, 'Récompenses de fidélité'),
        banner('info', h('p', {}, 'Les clients échangent leurs points contre un bon à présenter à la caisse. Un bon n’est jamais de l’argent : il ne crédite aucun solde.'),
          h('p', {}, admin ? 'Vous tenez le catalogue. Le gérant suit les bons et peut en annuler un (les points sont rendus).' : 'L’administrateur tient le catalogue. Vous pouvez annuler un bon : les points sont alors rendus au client.')),
        h('section', { class: 'stack' }, h('h3', {}, 'Catalogue'), catalogOut), createForm(),
        h('section', { class: 'stack' }, h('h3', {}, 'Bons des clients'), field('Afficher', filter), vouchersOut)),
    };
  }

  // ---------------------------------------------------------------- équipe et stations
  function teamView() {
    const staffOut = h('div', { class: 'stack' });
    const stationsOut = h('div', { class: 'stack' });
    const formOut = h('div', { class: 'stack' });
    let stations = [];

    async function load() {
      try {
        const [s, st] = await Promise.all([api('GET', '/api/manager/staff'), api('GET', '/api/manager/stations')]);
        stations = st.items;
        fill(staffOut, table(['Nom', 'Rôle', 'Téléphone', 'Station', 'Statut', ''], s.items.map((m) => {
          // Le gérant gère les caissiers ; l'administrateur gère tout le personnel sauf son propre compte.
          const manageable = m.id !== user.id && (user.role === 'admin' || m.role === 'cashier');
          return h('tr', {},
            h('td', {}, m.name), h('td', {}, ROLE[m.role] ?? m.role), h('td', {}, m.phone), h('td', {}, m.station ?? ''),
            h('td', {}, staffStatus(m)),
            h('td', {}, manageable ? h('div', { class: 'actions' },
              button('Nouveau code', { variant: 'ghost', small: true, onClick: () => newCode(m) }),
              button(m.active ? 'Désactiver' : 'Réactiver', {
                variant: 'ghost', small: true,
                onClick: async () => {
                  try { await api('POST', `/api/manager/staff/${m.id}/active`, { active: !m.active }); toast('Compte mis à jour.', 'ok'); } catch (e) { showError(e); }
                  load();
                },
              })) : null));
        })));
        const admin = user.role === 'admin';
        fill(stationsOut, table(['Code', 'Station', 'Adresse', 'Téléphone', 'Horaires', 'Position', ...(admin ? [''] : [])], st.items.map((x) => h('tr', {},
          h('td', {}, x.code), h('td', {}, x.name), h('td', { class: 'small' }, x.address ?? '—'), h('td', { class: 'small nowrap' }, x.phone ?? '—'),
          h('td', { class: 'small' }, x.hours ?? '—'), h('td', { class: 'small nowrap' }, x.lat !== null && x.lng !== null ? `${x.lat}, ${x.lng}` : '—'),
          admin ? h('td', {}, button('Modifier', { variant: 'ghost', small: true, onClick: () => editStation(x) })) : null))));
        staffForm();
      } catch (e) { fill(staffOut, banner('bad', e.message)); }
    }

    function staffStatus(m) {
      if (!m.active) return pill('Désactivé', 'muted');
      if (m.activation === 'attente') return pill('En attente d’activation', 'wait');
      if (m.activation === 'expire') return pill('Code expiré', 'bad');
      return pill('Actif', 'ok');
    }

    // Le code est montré une seule fois, à la personne qui le remet en main propre. Le mot de passe, lui, n'est jamais connu de personne d'autre.
    // Deux raccourcis sont proposés : un lien à partager par WhatsApp (ou autre), et une copie dans le presse-papiers.
    // Le lien embarque le numéro et le code : la personne tombe directement sur l'écran « Choisir mon mot de passe ».
    function activationSheet(r, title) {
      const base = location.origin + location.pathname;
      // Même format que celui que l'écran de connexion reconnaît automatiquement (readActivationFromHash).
      const link = `${base}#/activate-staff?phone=${encodeURIComponent(r.phone)}&code=${r.activationCode}`;
      const wa = `https://wa.me/?text=${encodeURIComponent(
        `Votre compte Star Energy Wallet est prêt.\n`
        + `Ouvrez ce lien puis choisissez votre mot de passe : ${link}\n\n`
        + `(Valable 72 heures, un seul usage. Code : ${r.activationCode.replace(/(\d{4})(\d{4})/, '$1 $2')} — à ne communiquer à personne.)`,
      )}`;
      openSheet({
        title,
        content: h('div', { class: 'stack' },
          h('p', { class: 'lead' }, `Transmettez ce code à ${r.name}. Cette personne choisira elle-même son mot de passe : vous ne le connaîtrez jamais.`),
          codeLcd(r.activationCode),
          h('div', { class: 'stack' },
            h('a', { class: 'btn btn--primary btn--block', href: wa, target: '_blank', rel: 'noopener noreferrer' }, icon('phone'), h('span', {}, 'Envoyer par WhatsApp')),
            button('Copier le lien', {
              variant: 'ghost', block: true,
              onClick: async () => {
                try { await navigator.clipboard.writeText(link); toast('Lien copié.', 'ok'); }
                catch { toast('Copie impossible, notez le code à la main.', 'bad'); }
              },
            })),
          banner('warn',
            h('p', {}, `Ce code ne sera plus affiché. Il sert une seule fois et reste valable jusqu’au ${fmtDateTime(r.activationExpires)}.`),
            h('p', {}, `Numéro de téléphone : ${r.phone}.`))),
      });
    }

    async function newCode(m) {
      const flagged = m.role !== 'cashier';
      const ok = await confirmSheet({
        title: 'Nouveau code d’activation',
        message: `L’ancien mot de passe de ${m.name} cessera de fonctionner et ses connexions en cours seront fermées. Vérifiez l’identité de la personne avant de lui remettre le nouveau code.${flagged ? ' Cette action est signalée en rouge dans le journal.' : ''}`,
        confirmLabel: 'Générer un code', danger: true,
      });
      if (!ok) return;
      try {
        activationSheet(await api('POST', `/api/manager/staff/${m.id}/reset-access`, {}), `Code pour ${m.name}`);
      } catch (e) { showError(e); }
      load();
    }

    function staffForm() {
      const roles = user.role === 'admin' ? ['cashier', 'manager', 'admin'] : ['cashier'];
      const role = h('select', { class: 'input' }, roles.map((r) => h('option', { value: r }, ROLE[r])));
      const name = textInput({ placeholder: 'Prénom et nom', maxlength: 60 });
      const phone = textInput({ type: 'tel', inputmode: 'tel', placeholder: '77 123 45 67' });
      const station = h('select', { class: 'input' }, stations.map((s) => h('option', { value: s.id }, `${s.name} (${s.code})`)));
      const stationField = field('Station', station);
      const flag = banner('warn', 'La création d’un compte gérant ou administrateur est signalée en rouge dans le journal. Remettez le code vous-même, en main propre.');
      const syncRole = () => { stationField.classList.toggle('hide', role.value === 'admin'); flag.classList.toggle('hide', role.value === 'cashier'); };
      role.addEventListener('change', syncRole);
      syncRole();
      const error = h('p', { class: 'error', role: 'alert' });
      fill(formOut,
        h('h3', {}, 'Ajouter un membre du personnel'),
        field('Rôle', role), field('Nom', name), field('Téléphone', phone, 'Vous recevrez un code d’activation à 8 chiffres à remettre à la personne, qui choisira elle-même son mot de passe.'), stationField, flag, error,
        button('Créer le compte', {
          variant: 'primary', block: true, iconName: 'userplus',
          onClick: async () => {
            error.textContent = '';
            try {
              const r = await api('POST', '/api/manager/staff', { role: role.value, name: name.value, phone: phone.value, stationId: role.value === 'admin' ? null : Number(station.value) });
              toast('Compte créé.', 'ok');
              activationSheet(r, `Code pour ${r.name}`);
              load();
            } catch (e) { error.textContent = e.message; }
          },
        }));
    }

    // Fiche d'une station : l'adresse et la position servent à la page « Nos stations » du client (liste et itinéraire).
    function stationFields(init = {}) {
      const name = textInput({ placeholder: 'Nom de la station', maxlength: 60, value: init.name });
      const address = textInput({ placeholder: 'Ex. Avenue Cheikh Anta Diop, Dakar', maxlength: 120, value: init.address });
      const phone = textInput({ type: 'tel', inputmode: 'tel', placeholder: 'Ex. 33 800 00 00', maxlength: 20, value: init.phone });
      const hours = textInput({ placeholder: 'Ex. Ouvert 24h/24', maxlength: 80, value: init.hours });
      const lat = textInput({ inputmode: 'decimal', placeholder: 'Ex. 14.6928', maxlength: 12, value: init.lat });
      const lng = textInput({ inputmode: 'decimal', placeholder: 'Ex. -17.4467', maxlength: 12, value: init.lng });
      return {
        nodes: [
          field('Nom', name), field('Adresse', address), field('Téléphone', phone), field('Horaires', hours),
          field('Latitude', lat, 'Facultatif, mais nécessaire pour l’itinéraire exact. Sur Google Maps : touchez longuement la station, puis copiez les deux nombres affichés.'),
          field('Longitude', lng),
        ],
        body: () => ({ name: name.value, address: address.value, phone: phone.value, hours: hours.value, lat: lat.value, lng: lng.value }),
        clear: () => { for (const i of [name, address, phone, hours, lat, lng]) i.value = ''; },
      };
    }

    function editStation(s) {
      const f = stationFields(s);
      const error = h('p', { class: 'error', role: 'alert' });
      const sheet = openSheet({
        title: `Modifier ${s.name}`,
        content: h('div', { class: 'stack' }, ...f.nodes, error,
          button('Enregistrer', {
            variant: 'primary', block: true,
            onClick: async () => {
              error.textContent = '';
              try { await api('POST', `/api/manager/stations/${s.id}`, f.body()); toast('Station mise à jour.', 'ok'); sheet.close(); load(); } catch (e) { error.textContent = e.message; }
            },
          })),
      });
    }

    function stationForm() {
      if (user.role !== 'admin') return null;
      const code = textInput({ placeholder: 'Ex. DK2', maxlength: 20 });
      const f = stationFields();
      const error = h('p', { class: 'error', role: 'alert' });
      return h('div', { class: 'stack' }, h('h3', {}, 'Ajouter une station'), field('Code', code, 'Lettres et chiffres, sans espace. Le code ne pourra plus être modifié.'), ...f.nodes, error,
        button('Créer la station', {
          variant: 'sea', block: true,
          onClick: async () => {
            error.textContent = '';
            try { await api('POST', '/api/manager/stations', { code: code.value, ...f.body() }); toast('Station créée.', 'ok'); code.value = ''; f.clear(); load(); } catch (e) { error.textContent = e.message; }
          },
        }));
    }

    load();
    return { el: h('div', { class: 'stack stack--lg' }, h('h2', {}, 'Équipe et stations'), staffOut, formOut, h('h3', {}, 'Stations'), stationsOut, stationForm()) };
  }

  // ---------------------------------------------------------------- journal d'audit et export
  function auditView() {
    const out = h('div', { class: 'stack' });
    const from = h('input', { class: 'input', type: 'date', value: new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10), max: todayIso() });
    const to = h('input', { class: 'input', type: 'date', value: todayIso(), max: todayIso() });
    const link = h('a', { class: 'btn btn--sea btn--block', download: '' }, icon('download', 22), h('span', {}, 'Télécharger le journal (CSV)'));
    const setLink = () => { link.href = `/api/manager/ledger.csv?from=${encodeURIComponent(from.value)}&to=${encodeURIComponent(to.value)}`; };
    from.addEventListener('change', setLink);
    to.addEventListener('change', setLink);
    setLink();
    (async () => {
      try {
        const { items } = await api('GET', '/api/manager/audit?limit=150');
        fill(out, table(['Quand', 'Qui', 'Action', 'Détail', 'Adresse IP'], items.map((a) =>
          h('tr', { class: a.action.startsWith('ALERTE') ? 'alert' : '' },
            h('td', { class: 'nowrap' }, fmtDateTime(a.at)), h('td', { class: 'nowrap' }, a.actor ?? 'système'), h('td', {}, ACTIONS[a.action] ?? a.action),
            h('td', { class: 'small' }, [a.target ? `n° ${a.target}` : '', detailText(a.details)].filter(Boolean).join(', ')), h('td', { class: 'small' }, a.ip ?? '')))));
      } catch (e) { fill(out, banner('bad', e.message)); }
    })();
    return {
      el: h('div', { class: 'stack stack--lg' },
        h('h2', {}, 'Journal et export'),
        h('section', { class: 'stack' },
          h('h3', {}, 'Exporter les opérations'),
          h('p', { class: 'muted' }, 'Fichier CSV lisible dans Excel : recharges, paiements et remboursements, un par ligne (92 jours maximum).'),
          field('Du', from), field('Au', to), link),
        h('section', { class: 'stack' }, h('h3', {}, 'Dernières actions enregistrées'), h('p', { class: 'muted' }, 'Ce journal ne peut ni être modifié ni être effacé.'), out)),
    };
  }

  const router = mountRouter({
    container: view,
    routes: {
      'g/dashboard': dashboardView,
      ...(isManager
        ? { 'g/pending': pendingView, 'g/payments': () => paymentsView({ canPickDay: true }) }
        : { 'g/payments': () => paymentsView({ canPickDay: true, endpoint: '/api/manager/payments', showStation: true }) }),
      'g/customers': customersView,
      'g/reports': reportsView,
      'g/rewards': rewardsView,
      'g/team': teamView,
      'g/audit': auditView,
    },
    fallback: 'g/dashboard',
    onRoute: (key) => {
      fill(navHolder, ...nav.map((n) => h('a', { href: `#/${n.id}`, 'aria-current': n.id === key ? 'page' : undefined }, icon(n.icon, 22), h('span', {}, n.label))));
    },
  });
  return () => router.stop();
}
