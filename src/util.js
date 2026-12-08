import { createHash, timingSafeEqual } from 'node:crypto';

export class HttpError extends Error {
  constructor(status, code, message, extra) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

export const sha256 = (s) => createHash('sha256').update(s).digest('hex');

// Gérant et administrateur : toute création, activation ou relance d'accès de ces comptes est signalée en rouge au journal.
export const isPrivileged = (role) => role === 'manager' || role === 'admin';

// Comparaison en temps constant (évite de deviner un secret par le temps de réponse).
export function safeEqual(a, b) {
  const ha = createHash('sha256').update(String(a)).digest();
  const hb = createHash('sha256').update(String(b)).digest();
  return timingSafeEqual(ha, hb);
}

export const fcfa = (n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');

export function normalizePhone(input) {
  if (typeof input !== 'string') throw new HttpError(400, 'bad_phone', 'Numéro de téléphone invalide');
  let p = input.replace(/[\s().-]/g, '');
  if (p.startsWith('00')) p = '+' + p.slice(2);
  if (/^7[0-9]{8}$/.test(p)) p = '+221' + p;
  else if (/^221[0-9]{9}$/.test(p)) p = '+' + p;
  const ok = /^\+[1-9][0-9]{7,14}$/.test(p) && (!p.startsWith('+221') || /^\+221[0-9]{9}$/.test(p));
  if (!ok) throw new HttpError(400, 'bad_phone', 'Numéro de téléphone invalide');
  return p;
}

export const maskPhone = (p) => `${p.slice(0, 4)} ••• •• ${p.slice(-2)}`;

export function shortName(name) {
  const parts = String(name).trim().split(/\s+/);
  if (parts.length < 2) return parts[0];
  return `${parts[0]} ${parts[parts.length - 1][0].toUpperCase()}.`;
}

export function cleanName(name) {
  // eslint-disable-next-line no-control-regex
  const s = String(name ?? '').replace(/[\u0000-\u001f\u007f<>]/g, '').replace(/\s+/g, ' ').trim();
  if (s.length < 2 || s.length > 60) throw new HttpError(400, 'bad_name', 'Nom invalide (2 à 60 caractères)');
  return s;
}

// Texte libre (adresse d'une station, message d'un client…) : uniquement du texte, caractères de contrôle et < > retirés,
// espaces réduits, longueur bornée. Un objet, un nombre ou un tableau n'est jamais converti en texte.
export function cleanText(value, { min = 0, max = 200, label = 'Texte', multiline = false } = {}) {
  if (value !== undefined && value !== null && typeof value !== 'string') throw new HttpError(400, 'bad_text', `${label} invalide`);
  let s = String(value ?? '');
  if (multiline) {
    s = s.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f<>]/g, ' ').replace(/[^\S\n]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  } else {
    s = s.replace(/[\u0000-\u001f\u007f<>]/g, ' ').replace(/\s+/g, ' ').trim();
  }
  if (s.length < min || s.length > max) {
    throw new HttpError(400, 'bad_text', min > 0 ? `${label} invalide (${min} à ${max} caractères)` : `${label} trop long (${max} caractères au plus)`);
  }
  return s;
}

// Entier ≥ 0 (par exemple des espèces comptées). Refuse tout ce qui n'est pas un vrai nombre entier :
// null, "", [], false, "0x10", "1e3"… ne sont jamais convertis silencieusement.
export function parseCount(value, { max = 100_000_000, label = 'Montant' } = {}) {
  const n = typeof value === 'string' && /^[0-9]{1,9}$/.test(value.trim()) ? Number(value.trim()) : value;
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0 || n > max) {
    throw new HttpError(400, 'bad_amount', `${label} invalide (nombre entier ≥ 0, en FCFA)`);
  }
  return n;
}

// Montants : entiers positifs en FCFA, jamais de décimales.
export function parseAmount(value, { max, label = 'Montant' } = {}) {
  const n = typeof value === 'string' && /^[0-9]{1,9}$/.test(value.trim()) ? Number(value.trim()) : value;
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n <= 0) {
    throw new HttpError(400, 'bad_amount', `${label} invalide (nombre entier positif, en FCFA)`);
  }
  if (max !== undefined && n > max) {
    throw new HttpError(409, 'amount_cap', `${label} supérieur au plafond de ${fcfa(max)} FCFA`);
  }
  return n;
}

// Clé d'idempotence envoyée par l'application : évite un double débit si l'on renvoie la requête.
export function cleanKey(key, actorId) {
  if (typeof key !== 'string' || !/^[A-Za-z0-9_.:-]{8,100}$/.test(key)) {
    throw new HttpError(400, 'key_required', "Clé d'opération manquante ou invalide");
  }
  return `cli:${actorId}:${key}`;
}

export async function readBody(req, limit = 64 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, 'too_large', 'Requête trop volumineuse');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export function parseJson(buf) {
  if (!buf || buf.length === 0) return {};
  let v;
  try {
    v = JSON.parse(buf.toString('utf8'));
  } catch {
    throw new HttpError(400, 'bad_json', 'Corps JSON invalide');
  }
  if (v === null || typeof v !== 'object' || Array.isArray(v)) throw new HttpError(400, 'bad_json', 'Corps JSON invalide');
  return v;
}

export function parseCookies(header = '') {
  const out = {};
  for (const part of String(header).split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    let v = part.slice(i + 1).trim();
    try { v = decodeURIComponent(v); } catch { continue; }
    if (k) out[k] = v;
  }
  return out;
}

export function serializeCookie(name, value, { maxAge, secure = false, sameSite = 'Strict', path = '/' } = {}) {
  let c = `${name}=${encodeURIComponent(value)}; Path=${path}; HttpOnly; SameSite=${sameSite}`;
  if (maxAge !== undefined) c += `; Max-Age=${maxAge}`;
  if (secure) c += '; Secure';
  return c;
}

export class RateLimiter {
  constructor({ windowMs, max, now = Date.now }) {
    this.windowMs = windowMs;
    this.max = max;
    this.now = now;
    this.map = new Map();
  }
  _entry(key) {
    const t = this.now();
    let e = this.map.get(key);
    if (!e || e.reset <= t) {
      e = { count: 0, reset: t + this.windowMs };
      this.map.set(key, e);
    }
    return e;
  }
  _state(e) {
    const allowed = e.count <= this.max;
    return { allowed, retryAfterSec: allowed ? 0 : Math.max(1, Math.ceil((e.reset - this.now()) / 1000)) };
  }
  hit(key) { const e = this._entry(key); e.count += 1; return this._state(e); } // compte un événement
  peek(key) { return this._state(this._entry(key)); } // lit sans compter
  reset(key) { this.map.delete(key); }
  sweep() { const t = this.now(); for (const [k, e] of this.map) if (e.reset <= t) this.map.delete(k); }
}

// Export CSV : on neutralise les cellules qui commencent par = + - @ (injection de formules Excel).
export function csvCell(v) {
  if (v === null || v === undefined) return '';
  if (typeof v === 'number') return String(v);
  let s = String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  if (/[";\n\r]/.test(s)) s = `"${s.replace(/"/g, '""')}"`;
  return s;
}

// Avec UN reverse proxy de confiance, la dernière valeur de X-Forwarded-For est l'IP vue par le proxy.
export function clientIp(req, trustProxy) {
  if (trustProxy) {
    const xff = req.headers['x-forwarded-for'];
    if (xff) return String(xff).split(',').pop().trim();
  }
  return req.socket.remoteAddress || '';
}

export const DAY_MS = 86_400_000;
export const dayStart = (ms) => ms - (ms % DAY_MS); // Dakar = UTC+0 toute l'année

export function parseDay(str) {
  if (!str) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(str)) throw new HttpError(400, 'bad_date', 'Date invalide (AAAA-MM-JJ)');
  const t = Date.parse(`${str}T00:00:00Z`);
  if (Number.isNaN(t)) throw new HttpError(400, 'bad_date', 'Date invalide (AAAA-MM-JJ)');
  return t;
}
