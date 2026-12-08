// Espace caisse : encaisser, recharger en espèces, créer un client, confirmer les recharges, rembourser, clôturer.
import { api, clock, newKey } from './api.js';
import {
  appBar, balanceLcd, banner, button, chips, codeLcd, confirmSheet, digitsInput, disposer, field, fill, fmt,
  fmtDateTime, fmtDay, fmtTime, h, highlightChips, icon, mmss, money, moneyInput, mountRouter, openSheet, pill, showError,
  textInput, toast, todayIso,
} from './ui.js';

const PROVIDER = { wave: 'Wave', orange: 'Orange Money' };

// ------------------------------------------------------------------ outils communs (réutilisés par la gestion)
export function reasonSheet({ title, message, confirmLabel, choices, danger = true, cancelLabel = 'Annuler' }) {
  return new Promise((resolve) => {
    let done = false;
    const select = h('select', { class: 'input' }, choices.map((c) => h('option', { value: c }, c)));
    const other = h('textarea', { class: 'input', rows: 3, maxlength: 200, placeholder: 'Précisez le motif' });
    const otherField = h('div', { class: 'hide' }, field('Motif', other));
    select.addEventListener('change', () => { otherField.classList.toggle('hide', select.value !== 'Autre'); });
    const error = h('p', { class: 'error', role: 'alert' });
    const finish = (v) => { done = true; sheet.close(); resolve(v); };
    const sheet = openSheet({
      title,
      content: h('div', { class: 'stack' },
        message ? h('p', { class: 'lead' }, message) : null,
        field('Motif', select), otherField, error,
        button(confirmLabel, {
          variant: danger ? 'danger' : 'primary', block: true,
          onClick: () => {
            const reason = select.value === 'Autre' ? other.value.trim() : select.value;
            if (reason.length < 3) { error.textContent = 'Précisez le motif (3 caractères au moins).'; return; }
            finish(reason);
          },
        }),
        button(cancelLabel, { variant: 'ghost', block: true, onClick: () => finish(null) })),
      onClose: () => { if (!done) resolve(null); },
    });
  });
}

function pendingRow(t, reload) {
  return h('li', { class: 'row row--actions' },
    h('div', { class: 'row__main' },
      h('div', { class: 'row__title' }, `${t.customer}, ${money(t.amount)}`),
      h('div', { class: 'row__sub' }, `${PROVIDER[t.provider] ?? t.provider}, référence ${t.reference}`),
      h('div', { class: 'row__sub' }, `${t.phone}, déclaré à ${fmtTime(t.createdAt)}`),
      t.canConfirm === false ? h('div', { class: 'row__why', role: 'note' }, t.whyNot) : null),
    h('div', { class: 'actions' },
      button('Confirmer', {
        variant: 'primary', small: true, disabled: t.canConfirm === false,
        onClick: async () => {
          const ok = await confirmSheet({
            title: 'Confirmer la recharge',
            message: `Vérifiez dans le SMS ou le relevé marchand ${PROVIDER[t.provider]} : la référence ${t.reference} et le montant ${money(t.amount)} doivent correspondre. Créditer ${t.customer} ?`,
            confirmLabel: `Créditer ${money(t.amount)}`,
          });
          if (!ok) return;
          try { await api('POST', `/api/staff/topups/${encodeURIComponent(t.id)}/confirm`, {}); toast('Solde crédité.', 'ok'); } catch (e) { showError(e); }
          reload();
        },
      }),
      button('Refuser', {
        variant: 'ghost', small: true,
        onClick: async () => {
          const reason = await reasonSheet({
            title: 'Refuser la recharge',
            choices: ['Référence introuvable', 'Montant différent', 'Paiement non reçu', 'Autre'],
            confirmLabel: 'Refuser la recharge',
          });
          if (!reason) return;
          try { await api('POST', `/api/staff/topups/${encodeURIComponent(t.id)}/reject`, { reason }); toast('Recharge refusée.'); } catch (e) { showError(e); }
          reload();
        },
      })));
}

export function pendingView() {
  const d = disposer();
  const list = h('ul', { class: 'list' });
  const empty = h('p', { class: 'muted hide' }, 'Aucune recharge à confirmer.');
  async function load() {
    try {
      const { items } = await api('GET', '/api/staff/topups/pending');
      fill(list, ...items.map((t) => pendingRow(t, load)));
      empty.classList.toggle('hide', items.length > 0);
    } catch (e) { showError(e); }
  }
  load();
  d.every(() => { if (!document.hidden && !document.querySelector('.scrim')) load(); }, 15000);
  return {
    el: h('div', { class: 'stack stack--lg' },
      h('h2', {}, 'Recharges à confirmer'),
      banner('info', 'Ces clients ont payé par Wave ou Orange Money au code marchand. Confirmez seulement si la référence et le montant figurent dans le SMS ou le relevé marchand.'),
      list, empty),
    dispose: () => d.run(),
  };
}

export function paymentsView({ canPickDay = false, endpoint = '/api/staff/payments', showStation = false } = {}) {
  const list = h('ul', { class: 'list' });
  const empty = h('p', { class: 'muted hide' }, 'Aucun paiement ce jour-là.');
  const day = h('input', { class: 'input', type: 'date', value: todayIso(), max: todayIso() });
  async function load() {
    try {
      const { items } = await api('GET', `${endpoint}?day=${encodeURIComponent(day.value || todayIso())}`);
      fill(list, ...items.map(row));
      empty.classList.toggle('hide', items.length > 0);
    } catch (e) { showError(e); }
  }
  function row(p) {
    const where = showStation && p.station ? `${p.station} — ` : '';
    return h('li', { class: 'row row--actions' },
      h('div', { class: 'row__main' },
        h('div', { class: 'row__title' }, `${money(p.amount)}, ${p.customer}`),
        h('div', { class: 'row__sub' }, `${where}${fmtTime(p.at)}, encaissé par ${p.cashier ?? 'caisse'}`)),
      p.refunded
        ? pill('Remboursé', 'muted')
        : p.canRefund
          ? button('Rembourser', {
            variant: 'ghost', small: true,
            onClick: async () => {
              const reason = await reasonSheet({
                title: 'Rembourser ce paiement',
                message: `${money(p.amount)} seront remboursés sur le solde de ${p.customer}.`,
                choices: ['Erreur de saisie du montant', 'Carburant non servi', 'Le client a changé d’avis', 'Autre'],
                confirmLabel: 'Rembourser le client',
              });
              if (!reason) return;
              try {
                const r = await api('POST', '/api/staff/refunds', { ledgerId: p.id, reason });
                toast(`Remboursé. Nouveau solde du client : ${money(r.balance)}`, 'ok');
              } catch (e) { showError(e); }
              load();
            },
          })
          : null);
  }
  day.addEventListener('change', load);
  load();
  return {
    el: h('div', { class: 'stack stack--lg' },
      h('h2', {}, 'Paiements'),
      canPickDay ? field('Jour', day) : null,
      list, empty,
      canPickDay ? null : h('p', { class: 'hint' }, `Vous pouvez annuler vos propres paiements pendant les premières minutes. Au-delà, demandez au gérant.`)),
  };
}

// ------------------------------------------------------------------ caisse
export function startCounter(root, { config, user, onLogout }) {
  const barHolder = h('div');
  const view = h('div', { class: 'view' });
  fill(root, h('div', { class: 'app app--staff' }, barHolder, view));
  const stationName = user.station?.name ?? '';

  const TITLES = {
    c: 'Caisse', 'c/charge': 'Encaisser', 'c/cash': 'Recharge en espèces', 'c/new': 'Nouveau client',
    'c/pending': 'À confirmer', 'c/payments': 'Paiements du jour', 'c/closing': 'Clôture de caisse', 'c/voucher': 'Bon de fidélité',
    'c/card': 'Encaisser par carte',
  };

  function bar(key) {
    const home = key === 'c';
    return appBar({
      title: TITLES[key] ?? 'Caisse',
      subtitle: home ? stationName : undefined,
      left: home ? null : h('a', { class: 'iconbtn', href: '#/c', 'aria-label': 'Retour à la caisse' }, icon('back')),
      right: h('div', { class: 'bar__right' },
        user.role === 'manager' ? h('a', { class: 'barlink', href: '#/g/dashboard' }, 'Gestion') : null,
        h('button', { class: 'iconbtn', type: 'button', 'aria-label': 'Me déconnecter', onClick: () => onLogout() }, icon('logout'))),
    });
  }

  // ---------------------------------------------------------------- accueil
  function homeView() {
    const d = disposer();
    const badge = h('span', { class: 'badge hide' });
    async function count() {
      try {
        const { items } = await api('GET', '/api/staff/topups/pending');
        badge.textContent = String(items.length);
        badge.classList.toggle('hide', items.length === 0);
      } catch { /* silencieux */ }
    }
    count();
    d.every(() => { if (!document.hidden) count(); }, 20000);
    const tile = (href, ic, label, extra, cls = '') => h('a', { class: `tile ${cls}`.trim(), href }, extra ?? null, icon(ic), h('span', {}, label));
    return {
      el: h('div', { class: 'stack stack--lg' },
        h('div', { class: 'tiles' },
          tile('#/c/charge', 'pump', 'Encaisser un client', null, 'tile--primary'),
          tile('#/c/card', 'gift', 'Encaisser par carte'),
          tile('#/c/cash', 'cash', 'Recharger en espèces'),
          tile('#/c/voucher', 'gift', 'Bon de fidélité'),
          tile('#/c/new', 'userplus', 'Nouveau client'),
          tile('#/c/pending', 'check', 'À confirmer', badge),
          tile('#/c/payments', 'list', 'Paiements du jour'),
          tile('#/c/closing', 'lock', 'Clôture de caisse'))),
      dispose: () => d.run(),
    };
  }

  // ---------------------------------------------------------------- encaisser
  function chargeView() {
    const d = disposer();
    const el = h('div', { class: 'stack stack--lg' });
    let key = newKey();
    const code = digitsInput({ length: 8, group: 4, placeholder: '0000 0000', onChange: () => { key = newKey(); } });
    const picker = chips([2000, 5000, 10000, 20000], (v) => { amount.set(v); });
    const amount = moneyInput({ placeholder: 'Montant en FCFA', onChange: (v) => { key = newKey(); highlightChips(picker, v); } });
    const codeError = h('p', { class: 'error', role: 'alert' });
    const amountError = h('p', { class: 'error', role: 'alert' });

    function renderForm() {
      key = newKey();
      code.clear();
      amount.set(0);
      codeError.textContent = '';
      amountError.textContent = '';
      fill(el,
        field('Code du client', code.input, 'Le client l’affiche dans son application : bouton « Payer à la caisse ».'),
        codeError,
        field('Montant (FCFA)', amount.input), picker, amountError,
        button('Envoyer au client', {
          variant: 'primary', block: true, iconName: 'pump',
          onClick: async () => {
            codeError.textContent = '';
            amountError.textContent = '';
            if (code.value.length !== 8) { codeError.textContent = 'Le code compte 8 chiffres.'; code.input.focus(); return; }
            if (!amount.value) { amountError.textContent = 'Saisissez le montant.'; amount.input.focus(); return; }
            try {
              const r = await api('POST', '/api/cashier/payment-requests', { code: code.value, amount: amount.value, key });
              waiting(r);
            } catch (e) {
              if (e.code === 'bad_code') codeError.textContent = 'Code invalide ou expiré. Demandez au client d’afficher un nouveau code.';
              else if (e.code === 'insufficient_funds') amountError.textContent = `Solde insuffisant : le client peut payer au maximum ${money(e.balance ?? 0)}.`;
              else if (e.code === 'amount_cap') amountError.textContent = e.message;
              else showError(e);
            }
          },
        }));
      code.input.focus();
    }

    function waiting(req) {
      const poll = disposer();
      const bar = h('i');
      const timer = h('div', { class: 'timer' }, bar);
      const left = h('p', { class: 'muted' });
      const lcd = balanceLcd(req.amount);
      fill(el, h('div', { class: 'result result--wait' },
        icon('clock'), h('h2', {}, `En attente de ${req.customer}`),
        h('p', {}, 'Le client valide le paiement sur son téléphone.'),
        lcd.el, timer, left,
        button('Annuler la demande', {
          variant: 'ghost', block: true,
          onClick: async () => { poll.run(); try { await api('POST', `/api/cashier/payment-requests/${encodeURIComponent(req.id)}/cancel`, {}); } catch (e) { showError(e); } renderForm(); },
        })));
      const tick = () => {
        const s = Math.max(0, (req.expiresAt - clock.now()) / 1000);
        bar.style.transform = `scaleX(${Math.min(1, s / config.paymentRequestTtlSeconds)})`;
        left.textContent = s > 0 ? `Délai restant ${mmss(s)}` : 'Délai dépassé';
      };
      poll.every(tick, 250);
      tick();
      poll.every(async () => {
        try {
          const r = await api('GET', `/api/cashier/payment-requests/${encodeURIComponent(req.id)}`);
          if (r.status !== 'awaiting') { poll.run(); outcome(r); }
        } catch { /* on réessaie */ }
      }, 1500);
      d.add(() => poll.run());
    }

    function outcome(r) {
      const again = button('Nouvel encaissement', { variant: 'primary', block: true, onClick: renderForm });
      if (r.status === 'approved') {
        fill(el, h('div', { class: 'result result--ok' },
          icon('check'), h('h2', {}, 'Paiement reçu'), h('p', {}, `${r.customer}, opération n° ${r.ledgerId}`), balanceLcd(r.amount).el), again);
      } else {
        const why = { declined: 'Le client a refusé la demande.', expired: 'Le client n’a pas validé à temps.', cancelled: 'La demande a été annulée.' }[r.status] ?? 'La demande n’a pas abouti.';
        fill(el, h('div', { class: 'result result--bad' }, icon('warn'), h('h2', {}, 'Pas de paiement'), h('p', {}, why), h('p', {}, 'Aucun montant n’a été débité.')), again);
      }
    }

    renderForm();
    return { el, dispose: () => d.run() };
  }

  // ---------------------------------------------------------------- recharge en espèces
  function cashView() {
    const el = h('div', { class: 'stack stack--lg' });
    let key = newKey();
    let customerName = '';
    let lookupTimer = null;
    const phone = textInput({ type: 'tel', inputmode: 'tel', autocomplete: 'off', placeholder: '77 123 45 67' });
    const who = h('div');
    const picker = chips([5000, 10000, 20000, 50000], (v) => { amount.set(v); });
    const amount = moneyInput({ placeholder: 'Montant reçu en FCFA', onChange: (v) => { key = newKey(); highlightChips(picker, v); } });
    const error = h('p', { class: 'error', role: 'alert' });

    phone.addEventListener('input', () => {
      key = newKey();
      customerName = '';
      clearTimeout(lookupTimer);
      fill(who);
      if (phone.value.replace(/\D/g, '').length < 9) return;
      lookupTimer = setTimeout(async () => {
        try {
          const r = await api('GET', `/api/cashier/customers/lookup?phone=${encodeURIComponent(phone.value)}`);
          if (!r.found) fill(who, banner('warn', h('p', {}, 'Aucun client avec ce numéro.'), h('a', { href: '#/c/new' }, 'Créer son compte')));
          else if (r.status === 'blocked') fill(who, banner('bad', `${r.name} : portefeuille bloqué. Ne pas recharger.`));
          else { customerName = r.name; fill(who, banner('ok', r.activated ? `${r.name}, compte actif` : `${r.name}, compte pas encore activé (le solde sera disponible après activation)`)); }
        } catch (e) { fill(who, banner('bad', e.message)); }
      }, 400);
    });

    function form() {
      key = newKey();
      phone.value = '';
      amount.set(0);
      fill(who);
      customerName = '';
      error.textContent = '';
      fill(el,
        field('Numéro de téléphone du client', phone), who,
        field('Montant reçu en espèces (FCFA)', amount.input), picker, error,
        button('Créditer le solde', {
          variant: 'primary', block: true, iconName: 'cash',
          onClick: async () => {
            error.textContent = '';
            if (!customerName) { error.textContent = 'Saisissez le numéro d’un client existant.'; phone.focus(); return; }
            if (!amount.value) { error.textContent = 'Saisissez le montant reçu.'; amount.input.focus(); return; }
            const ok = await confirmSheet({
              title: 'Confirmer la recharge',
              message: `Vous avez reçu ${money(amount.value)} en espèces de ${customerName} ?`,
              confirmLabel: `Oui, créditer ${money(amount.value)}`,
            });
            if (!ok) return;
            try {
              const r = await api('POST', '/api/cashier/topups/cash', { phone: phone.value, amount: amount.value, key });
              const lcd = balanceLcd(r.balance);
              fill(el,
                h('div', { class: 'result result--ok' }, icon('check'), h('h2', {}, `${money(r.amount)} crédités`), h('p', {}, `Nouveau solde de ${r.customer ?? customerName}`), lcd.el),
                button('Nouvelle recharge', { variant: 'primary', block: true, onClick: form }));
            } catch (e) { error.textContent = e.message; }
          },
        }));
      phone.focus();
    }
    form();
    return { el, dispose: () => clearTimeout(lookupTimer) };
  }

  // ---------------------------------------------------------------- bon de fidélité
  // Ordre voulu : on valide le bon D'ABORD (il devient inutilisable), puis on remet la récompense.
  function voucherView() {
    const el = h('div', { class: 'stack stack--lg' });
    const error = h('p', { class: 'error', role: 'alert' });
    const code = textInput({ placeholder: 'ABCD-EFGH', autocomplete: 'off', maxlength: 9 });
    code.classList.add('input--code');
    code.setAttribute('autocapitalize', 'characters');
    code.setAttribute('enterkeyhint', 'search');
    code.addEventListener('input', () => { // le code n'a ni I, L, O, 0 ni 1 : ces caractères sont ignorés
      const c = code.value.toUpperCase().replace(/[^ABCDEFGHJKMNPQRSTUVWXYZ23456789]/g, '').slice(0, 8);
      code.value = c.length > 4 ? `${c.slice(0, 4)}-${c.slice(4)}` : c;
      error.textContent = '';
    });
    code.addEventListener('keydown', (e) => { if (e.key === 'Enter') check(); });

    function form() {
      code.value = '';
      error.textContent = '';
      fill(el,
        banner('info', 'Le client affiche son bon dans « Mes récompenses ». Vérifiez le code, validez le bon, puis remettez la récompense. Un bon ne sert qu’une fois.'),
        field('Code du bon', code, '8 lettres et chiffres, par exemple K7MQ-4XPD.'),
        error,
        button('Vérifier le bon', { variant: 'primary', block: true, iconName: 'gift', onClick: check }));
      code.focus();
    }

    async function check() {
      error.textContent = '';
      if (code.value.replace('-', '').length !== 8) { error.textContent = 'Le code compte 8 caractères.'; code.focus(); return; }
      try {
        show(await api('GET', `/api/cashier/vouchers/lookup?code=${encodeURIComponent(code.value)}`));
      } catch (e) {
        error.textContent = e.code === 'bad_voucher' ? 'Bon introuvable. Vérifiez le code ou demandez au client de le réafficher.' : e.message;
      }
    }

    function show(v) {
      const another = (variant) => button('Vérifier un autre bon', { variant, block: true, onClick: form });
      if (!v.usable) {
        fill(el,
          h('div', { class: 'result result--bad' }, icon('warn'), h('h2', {}, 'Ne remettez rien'), h('p', {}, v.reason), h('p', {}, `${v.reward}, ${v.customer}`)),
          another('primary'));
        return;
      }
      fill(el,
        h('div', { class: 'result result--ok' },
          icon('gift'), h('h2', {}, v.reward), h('p', {}, `Client : ${v.customer}`), h('p', {}, `Valable jusqu’au ${fmtDay(v.expiresAt)}`)),
        h('p', { class: 'hint' }, 'Un bon validé ne peut plus être annulé. Validez-le seulement si le client est devant vous.'),
        button('Valider le bon', {
          variant: 'primary', block: true, iconName: 'check',
          onClick: async () => {
            try {
              const r = await api('POST', '/api/cashier/vouchers/use', { code: v.code });
              fill(el,
                h('div', { class: 'result result--ok' }, icon('check'), h('h2', {}, 'Bon validé'), h('p', {}, `Remettez « ${r.reward} » à ${r.customer}.`), h('p', {}, 'Ce bon ne peut plus servir.')),
                button('Valider un autre bon', { variant: 'primary', block: true, onClick: form }));
            } catch (e) {
              fill(el, h('div', { class: 'result result--bad' }, icon('warn'), h('h2', {}, 'Bon non validé'), h('p', {}, e.message), h('p', {}, 'Ne remettez pas la récompense.')), another('primary'));
            }
          },
        }),
        another('ghost'));
    }

    form();
    return { el };
  }

  // ---------------------------------------------------------------- nouveau client
  function newCustomerView() {
    const el = h('div', { class: 'stack stack--lg' });
    let key = 0;
    const name = textInput({ autocomplete: 'off', placeholder: 'Prénom et nom', maxlength: 60 });
    const phone = textInput({ type: 'tel', inputmode: 'tel', autocomplete: 'off', placeholder: '77 123 45 67' });
    const error = h('p', { class: 'error', role: 'alert' });
    function form() {
      name.value = '';
      phone.value = '';
      error.textContent = '';
      fill(el,
        banner('info', 'Vérifiez le numéro de téléphone avec le client avant de créer son compte.'),
        field('Nom du client', name), field('Numéro de téléphone', phone), error,
        button('Créer le compte', {
          variant: 'primary', block: true, iconName: 'userplus',
          onClick: async () => {
            error.textContent = '';
            if (name.value.trim().length < 2) { error.textContent = 'Saisissez le nom du client.'; name.focus(); return; }
            try {
              const { customer } = await api('POST', '/api/cashier/customers', { name: name.value, phone: phone.value });
              key += 1;
              fill(el,
                h('div', { class: 'result result--ok' }, icon('check'), h('h2', {}, `Compte créé pour ${customer.name}`)),
                h('p', { class: 'lead' }, 'Remettez ce code d’activation au client :'),
                codeLcd(customer.activationCode),
                banner('warn',
                  h('p', {}, 'Ce code ne sera plus affiché. Il est valable 72 heures.'),
                  h('p', {}, 'Le client ouvre l’application, touche « Activer mon compte », puis saisit son numéro, ce code et choisit son code secret.')),
                button('Créer un autre client', { variant: 'primary', block: true, onClick: form }),
                h('a', { class: 'btn btn--ghost btn--block', href: '#/c/cash' }, icon('cash', 22), h('span', {}, 'Recharger ce client')));
            } catch (e) { error.textContent = e.message; }
          },
        }));
      name.focus();
    }
    form();
    return { el };
  }

  // ---------------------------------------------------------------- clôture
  // ---------------------------------------------------------------- encaisser par carte carburant
  // Le caissier tape le numéro imprimé sur la carte (12 chiffres) OU colle le payload complet lu dans le QR.
  // Le serveur identifie le client, puis envoie une demande sur son téléphone. Le client valide avec son code secret.
  function cardChargeView() {
    const d = disposer();
    const el = h('div', { class: 'stack stack--lg' });
    let key = newKey();
    const card = textInput({ placeholder: 'Numéro 12 chiffres, ou payload du QR', autocomplete: 'off', maxlength: 160 });
    const picker = chips([2000, 5000, 10000, 20000], (v) => amount.set(v));
    const amount = moneyInput({ placeholder: 'Montant en FCFA', onChange: (v) => { key = newKey(); highlightChips(picker, v); } });
    const err = h('p', { class: 'error', role: 'alert' });

    function renderForm() {
      key = newKey(); card.value = ''; amount.set(0); err.textContent = '';
      fill(el,
        banner('info', 'Le client vous présente sa carte. Tapez son numéro à 12 chiffres, ou collez ce qu’a lu le scanner QR. Son code secret lui est redemandé sur son téléphone.'),
        field('Numéro de la carte', card, 'Exemple : 1234 5678 9012'),
        field('Montant à payer', amount.el, picker),
        err,
        button('Envoyer au client', {
          variant: 'primary', block: true, iconName: 'send',
          onClick: async () => {
            err.textContent = '';
            const raw = card.value.trim();
            if (!raw) { err.textContent = 'Numéro de carte obligatoire.'; return; }
            const amt = amount.get();
            if (amt < 100) { err.textContent = 'Montant minimum : 100 FCFA.'; return; }
            // Le serveur reconnaît soit un numéro 12 chiffres, soit « 12chiffres:jeton » : on envoie les deux cas.
            const body = /^\d{12}$/.test(raw.replace(/\s/g, ''))
              ? { number: raw.replace(/\s/g, ''), amount: amt, key }
              : { qr: raw, amount: amt, key };
            try {
              const r = await api('POST', '/api/cashier/cards/pay', body);
              waitForClient(r);
            } catch (e) { err.textContent = e.message; }
          },
        }),
        button('Retour', { variant: 'ghost', block: true, onClick: () => { location.hash = '#/c'; } }));
      card.focus();
    }

    function waitForClient(r0) {
      let req = r0.request;
      const polled = h('div', { class: 'result result--wait' },
        icon('clock', 48),
        h('h2', {}, 'En attente du client'),
        h('p', {}, `Carte de ${r0.card.customer} — n° ${r0.card.number}.`),
        h('p', {}, `Le client voit sur son téléphone :`),
        h('div', { class: 'big' }, `${fmt(req.amount)} FCFA`),
        h('p', { class: 'muted' }, 'Il valide avec son code secret.'));
      fill(el, polled, button('Annuler la demande', { variant: 'ghost', block: true, onClick: async () => {
        try { await api('POST', `/api/cashier/payment-requests/${encodeURIComponent(req.id)}/cancel`, {}); } catch { /* déjà résolue */ }
        renderForm();
      } }));
      const tick = async () => {
        try {
          const fresh = await api('GET', `/api/cashier/payment-requests/${encodeURIComponent(req.id)}`);
          if (fresh.status === 'completed') {
            fill(el, h('div', { class: 'result result--ok' }, icon('check', 60), h('h2', {}, 'Paiement reçu'), h('div', { class: 'big' }, `${fmt(req.amount)} FCFA`), h('p', { class: 'muted' }, `Client : ${r0.card.customer}`)),
              button('Encaisser un autre client', { variant: 'primary', block: true, onClick: renderForm }),
              button('Retour', { variant: 'ghost', block: true, onClick: () => { location.hash = '#/c'; } }));
            return;
          }
          if (fresh.status === 'declined' || fresh.status === 'cancelled' || fresh.status === 'expired') {
            fill(el, h('div', { class: 'result result--bad' }, icon('close', 48), h('h2', {}, { declined: 'Demande refusée par le client', cancelled: 'Demande annulée', expired: 'Demande expirée' }[fresh.status])),
              button('Réessayer', { variant: 'primary', block: true, onClick: renderForm }));
            return;
          }
        } catch { /* on réessaie */ }
      };
      d.every(tick, 1500);
      tick();
    }

    renderForm();
    return { el, dispose: () => d.run() };
  }

  function closingView() {
    const el = h('div', { class: 'stack stack--lg' });
    const counted = moneyInput({ placeholder: 'Total compté en FCFA' });
    const error = h('p', { class: 'error', role: 'alert' });
    fill(el,
      banner('info', 'Comptez les espèces reçues depuis votre dernière clôture (recharges au comptoir), puis saisissez le total. Le système compare ensuite avec ses enregistrements.'),
      field('Espèces comptées (FCFA)', counted.input), error,
      button('Clôturer ma caisse', {
        variant: 'primary', block: true, iconName: 'lock',
        onClick: async () => {
          error.textContent = '';
          const ok = await confirmSheet({ title: 'Clôturer la caisse', message: `Vous déclarez avoir compté ${money(counted.value)}. Cette déclaration est définitive.`, confirmLabel: 'Clôturer' });
          if (!ok) return;
          try {
            const r = await api('POST', '/api/cashier/closing', { countedCash: counted.value });
            const good = r.difference === 0;
            fill(el,
              h('div', { class: `result ${good ? 'result--ok' : 'result--bad'}` },
                icon(good ? 'check' : 'warn'),
                h('h2', {}, good ? 'Caisse juste' : `Écart de ${r.difference > 0 ? '+' : '−'}${money(Math.abs(r.difference))}`),
                h('p', {}, `Attendu ${money(r.expected)}, compté ${money(r.counted)} (${r.operations} recharge${r.operations > 1 ? 's' : ''}).`),
                good ? null : h('p', {}, 'Le gérant verra cet écart dans son rapport.')),
              h('a', { class: 'btn btn--primary btn--block', href: '#/c' }, h('span', {}, 'Retour à la caisse')));
          } catch (e) { error.textContent = e.message; }
        },
      }));
    return { el };
  }

  const router = mountRouter({
    container: view,
    routes: {
      c: homeView, 'c/charge': chargeView, 'c/cash': cashView, 'c/voucher': voucherView, 'c/new': newCustomerView,
      'c/pending': pendingView, 'c/payments': () => paymentsView({ canPickDay: false }), 'c/closing': closingView,
      'c/card': cardChargeView,
    },
    fallback: 'c',
    onRoute: (key) => fill(barHolder, bar(key)),
  });
  return () => router.stop();
}
