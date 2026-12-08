// Démarrage : connexion / activation, puis l'espace qui correspond au rôle (client, caisse, gestion).
import { api, setUnauthorizedHandler } from './api.js';
import {
  banner, button, digitsInput, field, fill, h, sevenSeg, showError, textInput, toast,
} from './ui.js';
import { startCustomer } from './customer.js';
import { startCounter } from './staff.js';
import { startDesk } from './manager.js';

const root = document.getElementById('app');
let stopApp = null;
let config = null;

if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  navigator.serviceWorker.register('/sw.js').catch(() => { /* l'application fonctionne sans */ });
}

function plateIdle(brand) {
  return h('section', { class: 'plate', 'aria-hidden': 'true' },
    h('div', { class: 'plate__row' }, h('span', {}, brand), h('span', {}, 'Prêt')),
    h('div', { class: 'lcd' }, sevenSeg('- - - -')));
}

// ------------------------------------------------------------------ connexion
function showLogin(notice, startMode = 'client') {
  stopApp?.();
  stopApp = null;
  let mode = startMode;
  let phoneValue = '';

  function render() {
    const phone = textInput({ type: 'tel', inputmode: 'tel', autocomplete: 'tel', placeholder: '77 123 45 67', value: phoneValue });
    phone.addEventListener('input', () => { phoneValue = phone.value; });
    const secret = mode === 'client'
      ? textInput({ type: 'password', inputmode: 'numeric', autocomplete: 'current-password', maxlength: 6, placeholder: '••••••' })
      : textInput({ type: 'password', autocomplete: 'current-password', placeholder: 'Votre mot de passe' });
    const error = h('p', { class: 'error', role: 'alert' });
    const submit = async (e) => {
      e?.preventDefault();
      error.textContent = '';
      try {
        const r = await api('POST', '/api/login', { phone: phone.value, secret: secret.value });
        start(r.user);
      } catch (err) {
        error.textContent = err.message;
        secret.value = '';
        secret.focus();
      }
    };
    const switcher = h('div', { class: 'seg-switch', role: 'group', 'aria-label': 'Type de compte' },
      ...[['client', 'Client'], ['staff', 'Personnel']].map(([id, label]) =>
        h('button', { type: 'button', 'aria-pressed': String(mode === id), onClick: () => { mode = id; render(); } }, label)));
    const form = h('form', { class: 'stack', onSubmit: submit, novalidate: true },
      field('Numéro de téléphone', phone),
      field(mode === 'client' ? 'Code secret (6 chiffres)' : 'Mot de passe', secret),
      error,
      h('button', { type: 'submit', class: 'btn btn--primary btn--block' }, h('span', {}, 'Se connecter')));
    fill(root, h('main', { class: 'login' },
      plateIdle(config.brand),
      h('h1', {}, 'Connexion'),
      notice ? banner('warn', notice) : null,
      switcher,
      form,
      h('div', { class: 'stack' },
        button('Activer mon compte', { variant: 'ghost', block: true, onClick: () => showActivation(mode) }),
        h('p', { class: 'hint' }, mode === 'client'
          ? 'Première connexion ? Demandez au caissier de la station de créer votre compte : il vous remettra un code d’activation.'
          : 'Première connexion, ou mot de passe oublié ? Le gérant ou l’administrateur vous remet un code d’activation.'))));
    phone.focus();
  }
  render();
}

// Activation d'un compte : le client choisit un code secret à 6 chiffres, le personnel un mot de passe d'au moins 10 caractères.
// Dans les deux cas, c'est la personne elle-même qui choisit : le caissier ou le gérant qui lui remet le code d'activation ne le connaît jamais.
function showActivation(kind = 'client') {
  const staff = kind === 'staff';
  const phone = textInput({ type: 'tel', inputmode: 'tel', autocomplete: 'tel', placeholder: '77 123 45 67' });
  const code = digitsInput({ length: 8, group: 4, placeholder: '0000 0000' });
  const newSecret = () => (staff
    ? textInput({ type: 'password', autocomplete: 'new-password', placeholder: '10 caractères minimum' })
    : textInput({ type: 'password', inputmode: 'numeric', autocomplete: 'new-password', maxlength: 6, placeholder: '6 chiffres' }));
  const secret = newSecret();
  const secret2 = newSecret();
  const error = h('p', { class: 'error', role: 'alert' });
  const submit = async (e) => {
    e.preventDefault();
    error.textContent = '';
    if (secret.value !== secret2.value) { error.textContent = staff ? 'Les deux mots de passe ne sont pas identiques.' : 'Les deux codes secrets ne sont pas identiques.'; return; }
    try {
      const r = staff
        ? await api('POST', '/api/activate-staff', { phone: phone.value, code: code.value, password: secret.value })
        : await api('POST', '/api/activate', { phone: phone.value, code: code.value, pin: secret.value });
      toast('Compte activé. Bienvenue !', 'ok');
      start(r.user);
    } catch (err) {
      error.textContent = err.message;
    }
  };
  fill(root, h('main', { class: 'login' },
    plateIdle(config.brand),
    h('h1', {}, 'Activer mon compte'),
    h('p', { class: 'lead' }, staff
      ? 'Saisissez le code d’activation remis par le gérant ou l’administrateur, puis choisissez votre mot de passe.'
      : 'Saisissez le code d’activation remis par le caissier, puis choisissez votre code secret.'),
    h('form', { class: 'stack', onSubmit: submit, novalidate: true },
      field('Numéro de téléphone', phone),
      field('Code d’activation (8 chiffres)', code.input),
      staff
        ? field('Choisissez un mot de passe', secret, '10 caractères au moins, difficile à deviner. Ne le communiquez à personne, pas même au gérant.')
        : field('Choisissez un code secret', secret, '6 chiffres, pas de suite simple comme 123456. Ne le communiquez à personne.'),
      field(staff ? 'Confirmez le mot de passe' : 'Confirmez le code secret', secret2),
      error,
      h('button', { type: 'submit', class: 'btn btn--primary btn--block' }, h('span', {}, 'Activer mon compte')),
      button('Retour à la connexion', { variant: 'ghost', block: true, onClick: () => showLogin(undefined, kind) }))));
  phone.focus();
}

// ------------------------------------------------------------------ espaces par rôle
function start(user) {
  stopApp?.();
  const exit = async () => {
    try { await api('POST', '/api/logout', {}); } catch { /* déjà déconnecté */ }
    showLogin();
  };
  if (user.role === 'customer') {
    stopApp = startCustomer(root, { config, user, onLogout: exit });
    return;
  }
  const mode = () => (user.role === 'admin' || (user.role === 'manager' && location.hash.startsWith('#/g'))) ? 'desk' : 'counter';
  let current = mode();
  const launch = (m) => (m === 'desk' ? startDesk(root, { config, user, onLogout: exit }) : startCounter(root, { config, user, onLogout: exit }));
  let stop;
  const onHash = () => {
    const m = mode();
    if (m !== current) { stop(); current = m; stop = launch(m); }
  };
  window.addEventListener('hashchange', onHash);
  stop = launch(current);
  stopApp = () => { window.removeEventListener('hashchange', onHash); stop(); };
}

// ------------------------------------------------------------------ démarrage
let expiredShown = false;
setUnauthorizedHandler(() => {
  if (expiredShown) return;
  expiredShown = true;
  showLogin('Votre session a expiré. Reconnectez-vous.');
  setTimeout(() => { expiredShown = false; }, 1000);
});

(async function boot() {
  try {
    config = await api('GET', '/api/config');
  } catch (e) {
    fill(root, h('main', { class: 'login' }, h('h1', {}, 'Connexion impossible'), banner('bad', e.message),
      button('Réessayer', { variant: 'primary', block: true, onClick: () => location.reload() })));
    return;
  }
  document.title = config.brand;
  try {
    const { user } = await api('GET', '/api/me');
    start(user);
  } catch (e) {
    if (e.status === 401) showLogin();
    else { showError(e); showLogin(); }
  }
})();
