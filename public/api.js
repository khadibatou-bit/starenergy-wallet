// Appels au serveur. Le cookie de session est HttpOnly : le navigateur l'envoie tout seul, le code JS ne le voit jamais.
export const clock = {
  offset: 0, // écart entre l'horloge du serveur et celle du téléphone
  now() { return Date.now() + this.offset; },
};

export class ApiError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    Object.assign(this, extra);
  }
}

let onUnauthorized = null;
export function setUnauthorizedHandler(fn) { onUnauthorized = fn; }

const OPEN_PATHS = new Set(['/api/login', '/api/activate', '/api/me', '/api/config', '/api/logout']);

export async function api(method, path, body) {
  let res;
  try {
    res = await fetch(path, {
      method,
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'star-wallet' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError(0, 'network', 'Pas de connexion au serveur. Vérifiez votre réseau puis réessayez.');
  }
  const date = Date.parse(res.headers.get('Date') ?? '');
  if (!Number.isNaN(date)) clock.offset = date - Date.now();
  let data = null;
  try { data = await res.json(); } catch { /* corps vide */ }
  if (!res.ok) {
    const e = data?.error ?? {};
    const err = new ApiError(res.status, e.code ?? 'error', e.message ?? 'Une erreur est survenue. Réessayez.', {
      balance: e.balance, retryAfterSec: e.retryAfterSec,
    });
    if (res.status === 401 && !OPEN_PATHS.has(path.split('?')[0]) && onUnauthorized) onUnauthorized(err);
    throw err;
  }
  return data;
}

// Clé d'opération : si la requête est renvoyée (réseau lent), le serveur ne fait l'opération qu'une fois.
export function newKey() {
  if (globalThis.crypto?.randomUUID) return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  return [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
}
