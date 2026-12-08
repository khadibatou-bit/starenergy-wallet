// Wave Checkout API (https://docs.wave.com) — vérifié dans la documentation officielle.
//  - POST /v1/checkout/sessions      → crée une session de paiement (le client est envoyé vers wave_launch_url)
//  - GET  /v1/checkout/sessions/:id  → relit l'état d'une session
//  - Webhooks signés : en-tête « Wave-Signature: t=<horodatage>,v1=<hmac> », HMAC-SHA256(secret, horodatage + corps brut)
// La clé d'API (WAVE_API_KEY) et le secret de webhook ne sont lus QUE depuis les variables d'environnement.
import { createHmac } from 'node:crypto';
import { HttpError, safeEqual } from '../util.js';

const TIMEOUT_MS = 8000;

export function verifyWaveSignature({ header, rawBody, secret, now, toleranceSec = 300 }) {
  if (!secret || typeof header !== 'string' || header.length > 1000) return false;
  let t = null;
  const sigs = [];
  for (const part of header.split(',')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k === 't') t = v;
    else if (k === 'v1') sigs.push(v);
  }
  if (!t || !/^[0-9]{9,13}$/.test(t) || sigs.length === 0) return false;
  const ts = Number(t);
  const tsMs = ts > 1e12 ? ts : ts * 1000; // secondes ou millisecondes
  const expected = createHmac('sha256', secret).update(t).update(rawBody).digest('hex');
  const match = sigs.map((s) => safeEqual(s, expected)).some(Boolean);
  return match && Math.abs(now - tsMs) <= toleranceSec * 1000;
}

async function waveFetch(ctx, method, path, body) {
  const { wave } = ctx.cfg;
  if (!wave.apiKey) throw new HttpError(503, 'wave_not_configured', 'Recharge Wave automatique indisponible');
  let res;
  try {
    res = await ctx.fetch(`${wave.baseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${wave.apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw new HttpError(502, 'wave_unreachable', 'Wave ne répond pas pour le moment. Réessayez dans un instant.');
  }
  let json = null;
  try {
    json = await res.json();
  } catch {
    /* corps vide ou non JSON */
  }
  if (!res.ok) {
    // Le détail reste côté serveur (journal d'audit) ; le client voit un message simple.
    throw new HttpError(502, 'wave_error', 'Wave a refusé la demande. Réessayez ou contactez la station.', {
      status: res.status,
      waveCode: json && typeof json.code === 'string' ? json.code : undefined,
    });
  }
  if (!json || typeof json !== 'object') throw new HttpError(502, 'wave_error', 'Réponse inattendue de Wave');
  return json;
}

function safeLaunchUrl(u) {
  try {
    const url = new URL(u);
    if (url.protocol === 'https:' && (url.hostname === 'wave.com' || url.hostname.endsWith('.wave.com'))) return url.toString();
  } catch {
    /* ignoré */
  }
  return null;
}

export async function createCheckoutSession(ctx, { amount, clientReference, successUrl, errorUrl, payerMobile }) {
  const body = {
    amount: String(amount),
    currency: 'XOF',
    client_reference: clientReference,
    success_url: successUrl,
    error_url: errorUrl,
  };
  if (payerMobile) body.restrict_payer_mobile = payerMobile;
  const s = await waveFetch(ctx, 'POST', '/v1/checkout/sessions', body);
  const launchUrl = safeLaunchUrl(s.wave_launch_url);
  if (typeof s.id !== 'string' || s.id.length > 100 || !launchUrl) {
    throw new HttpError(502, 'wave_error', 'Réponse inattendue de Wave');
  }
  return { id: s.id, launchUrl };
}

export async function getCheckoutSession(ctx, id) {
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{3,100}$/.test(id)) throw new HttpError(400, 'bad_session', 'Session Wave invalide');
  return waveFetch(ctx, 'GET', `/v1/checkout/sessions/${encodeURIComponent(id)}`);
}
