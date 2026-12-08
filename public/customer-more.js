// Espace client, suite : messages, stations, récompenses de fidélité, signalement d'un problème, blocage du portefeuille.
// Aucun innerHTML : tout le texte passe par textContent (voir ui.js).
import { api, newKey } from './api.js';
import { balanceLcd, banner, button, disposer, field, fill, fmt, fmtDateTime, fmtDay, h, icon, money, openSheet, pill, textInput, toast } from './ui.js';

const KIND_ICON = {
  topup: 'plus', payment: 'pump', refund: 'refresh', low_balance: 'warn', security: 'lock', reward: 'gift', report: 'flag', info: 'bell',
};

const PAGE = 30;

// ------------------------------------------------------------------ messages
export function messagesView({ store }) {
  const d = disposer();
  const items = []; // du plus récent au plus ancien
  const fresh = new Set(); // messages non lus à l'ouverture : restent en évidence pendant la visite
  let last = null; // plus petit numéro chargé
  let hasMore = false;
  let busy = false;
  const list = h('ul', { class: 'list' });
  const empty = h('p', { class: 'muted hide' }, 'Aucun message pour le moment. Vous serez prévenu ici dès qu’une recharge arrive ou qu’un paiement est accepté.');
  const more = button('Voir plus', { variant: 'ghost', block: true, onClick: () => loadMore() });
  more.classList.add('hide');

  const row = (m) => h('li', { class: `msg msg--${m.kind}${fresh.has(m.id) ? ' msg--new' : ''}` },
    h('div', { class: 'msg__icon' }, icon(KIND_ICON[m.kind] ?? 'bell', 22)),
    h('div', { class: 'msg__main' },
      h('div', { class: 'msg__title' }, m.title),
      h('div', { class: 'msg__body' }, m.body),
      h('div', { class: 'msg__time' }, fmtDateTime(m.createdAt))));

  function render() {
    fill(list, ...items.map(row));
    empty.classList.toggle('hide', items.length > 0);
    more.classList.toggle('hide', !hasMore);
  }

  async function loadTop() {
    if (busy) return;
    busy = true;
    try {
      const r = await api('GET', `/api/customer/notifications?limit=${PAGE}`);
      const known = new Set(items.map((m) => m.id));
      for (const m of r.items) {
        if (known.has(m.id)) continue;
        if (!m.read) fresh.add(m.id);
        items.push(m);
      }
      items.sort((a, b) => b.id - a.id);
      if (last === null) {
        last = items.length ? items[items.length - 1].id : null;
        hasMore = r.items.length >= PAGE;
      }
      render();
      // « lu » = jusqu'au plus récent message réellement affiché ; un message arrivé juste après reste « non lu ».
      if (r.unread > 0 && items.length) {
        await api('POST', '/api/customer/notifications/read', { upTo: items[0].id });
        store.refresh().catch(() => {});
      }
    } catch { /* l'indicateur « hors connexion » suffit */ } finally { busy = false; }
  }

  async function loadMore() {
    try {
      const r = await api('GET', `/api/customer/notifications?limit=${PAGE}${last ? `&before=${last}` : ''}`);
      items.push(...r.items);
      if (r.items.length) last = r.items[r.items.length - 1].id;
      hasMore = r.items.length >= PAGE;
      render();
    } catch { /* silencieux */ }
  }

  loadTop();
  d.add(store.subscribe((w, err) => { if (!err && w && w.unread > 0) loadTop(); }));
  return { el: h('div', { class: 'stack stack--lg' }, h('h2', {}, 'Messages'), list, empty, more), dispose: () => d.run() };
}

// ------------------------------------------------------------------ stations
function mapsUrl(s) {
  // Seuls des nombres (jamais du texte saisi) entrent dans l'adresse ; le nom et l'adresse sont encodés.
  if (Number.isFinite(s.lat) && Number.isFinite(s.lng)) return `https://www.google.com/maps/dir/?api=1&destination=${s.lat},${s.lng}`;
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent([s.name, s.address].filter(Boolean).join(' '))}`;
}

const line = (ic, content) => h('div', { class: 'card__line' }, icon(ic, 20), h('span', {}, content));

function stationCard(s) {
  const tel = s.phone ? s.phone.replace(/[^0-9+]/g, '') : '';
  return h('section', { class: 'card', 'aria-label': s.name },
    h('h3', {}, s.name),
    s.address ? line('pin', s.address) : null,
    s.hours ? line('clock', s.hours) : null,
    s.phone ? line('phone', tel ? h('a', { href: `tel:${tel}` }, s.phone) : s.phone) : null,
    h('div', { class: 'actions' },
      h('a', { class: 'btn btn--sea btn--sm', href: mapsUrl(s), target: '_blank', rel: 'noopener noreferrer' }, icon('pin', 20), h('span', {}, 'Itinéraire'))));
}

export function stationsView() {
  const out = h('div', { class: 'stack' }, h('p', { class: 'muted' }, 'Chargement…'));
  (async () => {
    try {
      const { items } = await api('GET', '/api/customer/stations');
      fill(out, items.length ? items.map(stationCard) : h('p', { class: 'muted' }, 'La liste des stations sera bientôt disponible.'));
    } catch (e) { fill(out, banner('bad', e.message)); }
  })();
  return {
    el: h('div', { class: 'stack stack--lg' },
      h('h2', {}, 'Nos stations'),
      h('p', { class: 'muted' }, 'Votre solde se paie dans les stations de cette liste. Le bouton « Itinéraire » ouvre votre application de cartes.'),
      out),
  };
}

// ------------------------------------------------------------------ récompenses de fidélité
const VOUCHER_STATUS = { active: ['À utiliser', 'ok'], used: ['Utilisé', 'muted'], expired: ['Expiré', 'wait'], cancelled: ['Annulé', 'muted'] };
const plural = (n, word) => `${fmt(n)} ${word}${n > 1 ? 's' : ''}`;

function voucherDetail(v) {
  if (v.status === 'used') return `Utilisé le ${fmtDateTime(v.usedAt)}.`;
  if (v.status === 'expired') return `Expiré le ${fmtDay(v.expiresAt)}. Les points ne sont pas rendus.`;
  if (v.status === 'cancelled') return 'Annulé par la station : vos points vous ont été rendus.';
  return `Présentez ce code à la caisse avant le ${fmtDay(v.expiresAt)}.`;
}

// Le bon : le code se montre tant qu'il peut servir ; ensuite seul l'état reste affiché.
function voucherCard(v) {
  const [label, kind] = VOUCHER_STATUS[v.status] ?? [v.status, 'muted'];
  return h('li', { class: `voucher voucher--${v.status}` },
    h('div', { class: 'voucher__head' }, h('strong', {}, v.reward), pill(label, kind)),
    v.code ? h('div', { class: 'voucher__code' }, v.code) : null,
    h('p', { class: 'small muted' }, voucherDetail(v)));
}

export function rewardsView({ store, config, quiet }) {
  const d = disposer();
  let data = null;
  const body = h('div', { class: 'stack stack--lg' }, h('p', { class: 'muted' }, 'Chargement…'));
  const lcd = balanceLcd(store.wallet?.points ?? 0, { unit: 'points' });

  async function load() {
    try {
      data = await api('GET', '/api/customer/rewards');
      lcd.set(data.points);
      paint();
    } catch (e) { fill(body, banner('bad', e.message)); }
  }

  function exchange(reward) {
    const key = newKey(); // même clé tant que la fenêtre reste ouverte : un double clic ne retire pas les points deux fois
    const error = h('p', { class: 'error', role: 'alert' });
    const sheet = openSheet({
      title: 'Échanger mes points',
      content: h('div', { class: 'stack' },
        h('p', { class: 'lead' }, `${plural(reward.cost, 'point')} contre « ${reward.name} »`),
        h('p', {}, `Vous recevez un bon à présenter à la caisse, valable ${data.validDays} jours.`),
        h('p', { class: 'hint' }, 'Un bon n’est pas de l’argent. S’il n’est pas utilisé à temps, les points ne sont pas rendus.'),
        error,
        button('Échanger', {
          variant: 'primary', block: true, iconName: 'gift',
          onClick: async () => {
            error.textContent = '';
            try {
              const out = await api('POST', `/api/customer/rewards/${reward.id}/redeem`, { key });
              quiet?.(); // le bon est déjà affiché ici : pas de second bandeau
              sheet.setTitle('Votre bon est prêt');
              sheet.setContent(h('div', { class: 'stack' },
                h('p', { class: 'lead' }, out.voucher.reward),
                h('div', { class: 'voucher__code voucher__code--big' }, out.voucher.code),
                h('p', {}, voucherDetail(out.voucher)),
                h('p', { class: 'hint' }, 'Retrouvez ce bon à tout moment dans « Mes récompenses ».'),
                button('Terminé', { variant: 'primary', block: true, onClick: () => sheet.close() })));
              await load();
              store.refresh().catch(() => {});
            } catch (e) {
              error.textContent = e.message;
              if (['not_enough_points', 'reward_unavailable', 'wallet_blocked', 'too_many_vouchers'].includes(e.code)) load();
            }
          },
        }),
        button('Annuler', { variant: 'ghost', block: true, onClick: () => sheet.close() })),
    });
  }

  const rewardCard = (r, points, blocked) => {
    const missing = r.cost - points;
    return h('li', { class: `reward${r.affordable ? ' reward--ok' : ''}` },
      h('div', { class: 'reward__head' }, h('h3', {}, r.name), h('span', { class: 'reward__cost' }, plural(r.cost, 'point'))),
      r.description ? h('p', { class: 'muted' }, r.description) : null,
      r.affordable ? null : h('div', { class: 'meter', role: 'img', 'aria-label': `${points} points sur ${r.cost}` }, h('i', { style: { width: `${Math.max(2, Math.min(100, Math.round((points / r.cost) * 100)))}%` } })),
      h('div', { class: 'reward__foot' },
        h('span', { class: 'small muted' }, r.affordable ? 'Vous avez assez de points.' : `Il vous manque ${plural(missing, 'point')}.`),
        button('Échanger', { variant: r.affordable ? 'primary' : 'ghost', small: true, disabled: !r.affordable || blocked, onClick: () => exchange(r) })));
  };

  function paint() {
    if (!data) return;
    const blocked = data.status === 'blocked';
    const per = config.pointsPer1000;
    const open = data.vouchers.filter((v) => v.status === 'active');
    const past = data.vouchers.filter((v) => v.status !== 'active');
    fill(body,
      h('section', { class: 'plate', 'aria-label': 'Vos points de fidélité' },
        h('div', { class: 'plate__row' }, h('span', {}, 'Vos points'), h('span', {}, `${plural(per, 'point')} par 1 000 FCFA payés`)),
        lcd.el),
      blocked ? banner('bad', h('p', {}, 'Votre portefeuille est bloqué : les échanges sont suspendus. Présentez-vous à la station pour le débloquer.')) : null,
      open.length
        ? h('section', { class: 'stack' }, h('h3', {}, 'Mes bons à utiliser'), h('ul', { class: 'vouchers' }, ...open.map(voucherCard)))
        : null,
      h('section', { class: 'stack' },
        h('h3', {}, 'À échanger'),
        data.rewards.length
          ? h('ul', { class: 'rewards' }, ...data.rewards.map((r) => rewardCard(r, data.points, blocked)))
          : h('p', { class: 'muted' }, 'Les récompenses seront bientôt disponibles. Vos points s’accumulent à chaque paiement en station.'),
        h('p', { class: 'hint' }, 'Les points viennent des paiements en station, pas des recharges. Un bon se présente à la caisse : il ne se transforme pas en argent.')),
      past.length
        ? h('section', { class: 'stack' }, h('h3', {}, 'Mes anciens bons'), h('ul', { class: 'vouchers' }, ...past.map(voucherCard)))
        : null);
  }

  load();
  // Un paiement qui rapporte des points, ou un blocage, rafraîchit la page sans qu'on la quitte.
  d.add(store.subscribe((w) => { if (w && data && (w.points !== data.points || w.status !== data.status)) load(); }));
  return { el: h('div', { class: 'stack stack--lg' }, h('h2', {}, 'Mes récompenses'), body), dispose: () => d.run() };
}

// ------------------------------------------------------------------ signaler un problème
const REPORT_CATEGORIES = [
  ['payment', 'Un paiement'], ['topup', 'Une recharge'], ['points', 'Mes points ou mes récompenses'], ['app', 'L’application'], ['other', 'Autre chose'],
];
const OPERATION_LABEL = {
  payment: 'Paiement', refund: 'Remboursement', topup_cash: 'Recharge en espèces', topup_wave: 'Recharge Wave', topup_assisted: 'Recharge confirmée',
};
const operationText = (o) => `${OPERATION_LABEL[o.kind] ?? 'Opération'} de ${money(Math.abs(o.amount))}${o.station ? `, ${o.station}` : ''}, ${fmtDateTime(o.createdAt)}`;

function reportCard(r) {
  const answered = r.status === 'closed';
  return h('li', { class: 'report' },
    h('div', { class: 'report__head' }, h('strong', {}, r.categoryLabel), answered ? pill('Réponse reçue', 'ok') : pill('En attente', 'wait')),
    h('p', { class: 'small muted' }, `Envoyé le ${fmtDateTime(r.createdAt)}`),
    r.operation ? h('p', { class: 'small' }, `Opération : ${operationText(r.operation)}`) : null,
    h('p', { class: 'report__text' }, r.message),
    answered
      ? h('div', { class: 'report__answer' },
        h('strong', {}, 'Réponse du gérant'),
        h('p', { class: 'report__text' }, r.response),
        h('p', { class: 'small muted' }, fmtDateTime(r.closedAt)))
      : h('p', { class: 'small muted' }, 'Le gérant vous répondra ici.'));
}

export function reportsView({ store }) {
  const d = disposer();
  const category = h('select', { class: 'input' }, REPORT_CATEGORIES.map(([v, t]) => h('option', { value: v }, t)));
  const operation = h('select', { class: 'input' }, h('option', { value: '' }, 'Aucune en particulier'));
  const message = h('textarea', { class: 'input', rows: 5, maxlength: 500, placeholder: 'Décrivez ce qui s’est passé : quand, où, quel montant…' });
  const counter = h('p', { class: 'hint' }, '0 / 500');
  const error = h('p', { class: 'error', role: 'alert' });
  const list = h('ul', { class: 'reports' });
  const listBlock = h('section', { class: 'stack hide' }, h('h3', {}, 'Mes signalements'), list);
  message.addEventListener('input', () => { counter.textContent = `${message.value.length} / 500`; });

  async function loadOperations() {
    try {
      const { items } = await api('GET', '/api/customer/history?limit=15');
      for (const it of items.slice(0, 15)) {
        operation.append(h('option', { value: String(it.id) },
          `${OPERATION_LABEL[it.kind] ?? 'Opération'} ${money(Math.abs(it.amount))}, ${fmtDateTime(it.created_at)}`));
      }
    } catch { /* facultatif : on peut signaler sans choisir d'opération */ }
  }

  let seq = 0; // une réponse lente ne doit jamais écraser une liste plus récente
  let waiting = false; // au moins un signalement attend encore la réponse du gérant
  async function load() {
    const mine = ++seq;
    try {
      const { items } = await api('GET', '/api/customer/reports');
      if (mine !== seq) return;
      waiting = items.some((r) => r.status === 'open');
      fill(list, ...items.map(reportCard));
      listBlock.classList.toggle('hide', items.length === 0);
    } catch { /* silencieux : l'indicateur « hors connexion » suffit */ }
  }

  const send = button('Envoyer au gérant', {
    variant: 'primary', block: true, iconName: 'flag',
    onClick: async () => {
      error.textContent = '';
      if (message.value.trim().length < 10) { error.textContent = 'Décrivez le problème en quelques mots (10 caractères au moins).'; message.focus(); return; }
      try {
        const r = await api('POST', '/api/customer/reports', {
          category: category.value, message: message.value, ledgerId: operation.value ? Number(operation.value) : null,
        });
        toast(r.replayed ? 'Ce signalement a déjà été envoyé.' : 'Signalement envoyé. Le gérant vous répondra ici.', 'ok');
        message.value = '';
        counter.textContent = '0 / 500';
        await load();
      } catch (e) { error.textContent = e.message; }
    },
  });

  loadOperations();
  load();
  // Une réponse du gérant arrive par un message : on rafraîchit la liste sans quitter la page.
  // Le compteur de départ vient du portefeuille déjà chargé : une réponse arrivée avant le premier rafraîchissement n'est pas manquée.
  let lastUnread = store.wallet?.unread ?? null;
  d.add(store.subscribe((w) => {
    if (!w) return;
    if (lastUnread !== null && w.unread !== lastUnread) load();
    lastUnread = w.unread;
  }));
  // Filet de sécurité : le compteur peut ne pas bouger (un message lu pendant qu'une réponse arrive), donc tant qu'un signalement attend, on relit la liste.
  d.every(() => { if (waiting && !document.hidden) load(); }, 10_000);
  return {
    el: h('div', { class: 'stack stack--lg' },
      h('h2', {}, 'Signaler un problème'),
      h('p', { class: 'muted' }, 'Un paiement contesté, une recharge qui n’apparaît pas, des points manquants… Décrivez le problème : le gérant vous répond ici, dans l’application.'),
      h('section', { class: 'stack' },
        field('Sujet', category),
        field('Opération concernée (facultatif)', operation, 'Choisissez l’opération dans la liste si le problème en concerne une.'),
        field('Votre message', message), counter, error, send,
        h('p', { class: 'hint' }, 'Ne communiquez jamais votre code secret : le gérant ne vous le demandera jamais.')),
      listBlock),
    dispose: () => d.run(),
  };
}

// ------------------------------------------------------------------ blocage du portefeuille (téléphone perdu ou volé)
export function blockSection({ store, quiet }) {
  const d = disposer();
  const holder = h('section', { class: 'danger-zone' });

  function openBlockSheet() {
    const pin = textInput({ type: 'password', inputmode: 'numeric', autocomplete: 'current-password', maxlength: 6, placeholder: 'Code secret (6 chiffres)' });
    const error = h('p', { class: 'error', role: 'alert' });
    const sheet = openSheet({
      title: 'Bloquer mon portefeuille',
      content: h('div', { class: 'stack' },
        h('p', { class: 'lead' }, 'Plus personne ne pourra payer ni recharger avec ce portefeuille. Votre argent reste en sécurité.'),
        h('p', {}, 'Pour le débloquer, vous devrez vous présenter à la station avec une pièce d’identité.'),
        field('Code secret', pin, 'Saisissez votre code secret pour confirmer.'),
        error,
        button('Bloquer mon portefeuille', {
          variant: 'danger', block: true, iconName: 'lock',
          onClick: async () => {
            error.textContent = '';
            if (pin.value.length !== 6) { error.textContent = 'Saisissez votre code secret à 6 chiffres.'; pin.focus(); return; }
            try {
              await api('POST', '/api/customer/block', { pin: pin.value });
              quiet?.(); // le message « Portefeuille bloqué » est déjà annoncé ici : pas de second bandeau
              toast('Portefeuille bloqué.', 'ok');
              sheet.close();
              await store.refresh().catch(() => {});
            } catch (e) { error.textContent = e.message; pin.value = ''; pin.focus(); }
          },
        }),
        button('Annuler', { variant: 'ghost', block: true, onClick: () => sheet.close() })),
    });
  }

  function paint() {
    const w = store.wallet;
    if (w?.status === 'blocked') {
      fill(holder,
        h('h3', {}, 'Portefeuille bloqué'),
        h('p', {}, w.blockedBy === 'customer' ? 'Vous avez bloqué votre portefeuille.' : 'Votre portefeuille a été bloqué par la station.'),
        h('p', {}, 'Pour le débloquer, présentez-vous à la station avec une pièce d’identité.'));
      return;
    }
    fill(holder,
      h('h3', {}, 'Téléphone perdu ou volé ?'),
      h('p', {}, 'Bloquez votre portefeuille tout de suite : plus personne ne pourra payer avec votre solde. Votre argent reste là. Le gérant vous le débloquera à la station, sur présentation d’une pièce d’identité.'),
      button('Bloquer mon portefeuille', { variant: 'danger', block: true, iconName: 'lock', onClick: openBlockSheet }));
  }

  d.add(store.subscribe(paint));
  paint();
  return { el: holder, dispose: () => d.run() };
}
