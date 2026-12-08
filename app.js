// Serveur HTTP : fichiers statiques, API JSON, webhook Wave, en-têtes de sécurité, limitation de débit.
import http from 'node:http';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { purgeAttempts, purgeSessions, userFromToken } from './auth.js';
import { expireStale, purgeOld } from './ledger.js';
import { buildRoutes, matchRoute } from './routes.js';
import { expireAssisted, handleWaveWebhook, reconcileWave } from './topups.js';
import { audit } from './audit.js';
import { HttpError, RateLimiter, clientIp, parseCookies, parseJson, readBody, serializeCookie } from './util.js';

const PUBLIC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

const CSP = [
  "default-src 'self'", "script-src 'self'", "style-src 'self'", "img-src 'self' data:", "connect-src 'self'",
  "font-src 'self'", "manifest-src 'self'", "worker-src 'self'", "object-src 'none'", "base-uri 'none'",
  "form-action 'self'", "frame-ancestors 'none'",
].join('; ');

function securityHeaders(res, cfg) {
  res.setHeader('Content-Security-Policy', CSP);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  if (cfg.secureCookies) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
}

function limit(state) {
  if (!state.allowed) {
    throw new HttpError(429, 'rate_limited', 'Trop de demandes. Patientez un instant puis réessayez.', { retryAfterSec: state.retryAfterSec });
  }
}

function sendJson(res, status, obj, extraHeaders = {}) {
  const body = Buffer.from(JSON.stringify(obj));
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': body.length, ...extraHeaders });
  res.end(body);
}

function sendError(res, e) {
  if (res.headersSent) {
    res.end();
    return 500;
  }
  if (e instanceof HttpError) {
    const err = { code: e.code, message: e.message };
    if (e.extra?.balance !== undefined) err.balance = e.extra.balance;
    const headers = {};
    if (e.extra?.retryAfterSec) {
      err.retryAfterSec = e.extra.retryAfterSec;
      headers['Retry-After'] = String(e.extra.retryAfterSec);
    }
    sendJson(res, e.status, { error: err }, headers);
    return e.status;
  }
  console.error(JSON.stringify({ t: new Date().toISOString(), level: 'error', msg: String(e?.message), stack: String(e?.stack).split('\n').slice(0, 5) }));
  sendJson(res, 500, { error: { code: 'internal', message: 'Erreur interne. Réessayez dans un instant.' } });
  return 500;
}

export function createApp(ctx) {
  const { cfg } = ctx;
  const COOKIE = cfg.secureCookies ? '__Host-sw' : 'sw';
  const routes = buildRoutes();
  const now = ctx.now;

  const limits = (ctx.limits = {
    api: new RateLimiter({ windowMs: 60_000, max: 1500, now }),
    loginIp: new RateLimiter({ windowMs: 15 * 60_000, max: 60, now }),
    paycode: new RateLimiter({ windowMs: 60_000, max: 10, now }),
    approve: new RateLimiter({ windowMs: 60_000, max: 20, now }),
    codeAttempts: new RateLimiter({ windowMs: 60_000, max: 5, now }),
    topupStart: new RateLimiter({ windowMs: 3_600_000, max: 12, now }),
    refresh: new RateLimiter({ windowMs: 3_000, max: 1, now }),
    lookup: new RateLimiter({ windowMs: 60_000, max: 40, now }),
    secretChange: new RateLimiter({ windowMs: 15 * 60_000, max: 6, now }),
    selfBlock: new RateLimiter({ windowMs: 15 * 60_000, max: 6, now }),
    redeem: new RateLimiter({ windowMs: 3_600_000, max: 10, now }),
    voucherAttempts: new RateLimiter({ windowMs: 60_000, max: 5, now }),
    reportCreate: new RateLimiter({ windowMs: 3_600_000, max: 6, now }),
    register: new RateLimiter({ windowMs: 3_600_000, max: 5, now }),
    webhook: new RateLimiter({ windowMs: 60_000, max: 300, now }),
    webhookRejected: new RateLimiter({ windowMs: 3_600_000, max: 20, now }),
  });

  let publicOrigin = '';
  try {
    publicOrigin = new URL(cfg.publicUrl).origin;
  } catch { /* ignoré */ }

  function csrfCheck(req) {
    if (req.headers['x-requested-with'] !== 'star-wallet') throw new HttpError(403, 'csrf', 'Requête refusée');
    const site = req.headers['sec-fetch-site'];
    if (site && site !== 'same-origin' && site !== 'none') throw new HttpError(403, 'csrf', 'Requête refusée');
    const origin = req.headers.origin;
    if (origin) {
      let host = '';
      try { host = new URL(origin).host; } catch { /* ignoré */ }
      if (origin !== publicOrigin && host !== req.headers.host) throw new HttpError(403, 'csrf', 'Requête refusée');
    }
  }

  async function api(req, res, url, ip) {
    res.setHeader('Cache-Control', 'no-store');
    if (req.method !== 'GET' && req.method !== 'POST') throw new HttpError(405, 'method_not_allowed', 'Méthode non autorisée');
    limit(limits.api.hit(ip));
    if (req.method === 'POST') csrfCheck(req);
    const m = matchRoute(routes, req.method, url.pathname);
    if (!m) throw new HttpError(404, 'not_found', 'Introuvable');
    const { route, params } = m;
    const token = parseCookies(req.headers.cookie)[COOKIE];
    let user = null;
    if (route.opts.auth !== false) {
      user = token ? userFromToken(ctx, token) : null;
      if (!user) throw new HttpError(401, 'unauthenticated', 'Veuillez vous reconnecter');
      if (route.opts.roles && !route.opts.roles.includes(user.role)) throw new HttpError(403, 'forbidden', 'Action non autorisée');
      if (route.opts.counter && !user.station_id) throw new HttpError(403, 'no_station', 'Aucune station n’est affectée à ce compte');
    }
    const body = req.method === 'POST' ? parseJson(await readBody(req)) : {};
    const cookies = [];
    const c = {
      ctx, user, body, query: url.searchParams, params, ip, ua: req.headers['user-agent'], limits, token, status: 200,
      setSession: (s) => cookies.push(serializeCookie(COOKIE, s.token, { maxAge: s.maxAge, secure: cfg.secureCookies })),
      clearSession: () => cookies.push(serializeCookie(COOKIE, '', { maxAge: 0, secure: cfg.secureCookies })),
    };
    const out = await route.handler(c);
    const headers = {};
    if (cookies.length) headers['Set-Cookie'] = cookies;
    if (out && typeof out === 'object' && typeof out.raw === 'string') {
      const buf = Buffer.from(out.raw);
      res.writeHead(c.status, {
        'Content-Type': out.contentType,
        'Content-Length': buf.length,
        'Content-Disposition': `attachment; filename="${out.filename}"`,
        ...headers,
      });
      res.end(buf);
      return c.status;
    }
    sendJson(res, c.status, out ?? { ok: true }, headers);
    return c.status;
  }

  async function webhook(req, res, ip) {
    res.setHeader('Cache-Control', 'no-store');
    if (req.method !== 'POST') throw new HttpError(405, 'method_not_allowed', 'Méthode non autorisée');
    limit(limits.webhook.hit(ip));
    const rawBody = await readBody(req, 256 * 1024);
    try {
      const out = await handleWaveWebhook(ctx, { rawBody, headers: req.headers });
      sendJson(res, 200, out);
      return 200;
    } catch (e) {
      if (e instanceof HttpError && (e.status === 401 || e.status === 503) && limits.webhookRejected.hit('all').allowed) {
        audit(ctx, { action: 'wave_webhook_rejected', ip, details: { code: e.code } });
      }
      throw e;
    }
  }

  async function serveStatic(req, res, pathname) {
    if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'method_not_allowed', 'Méthode non autorisée');
    let rel;
    try { rel = decodeURIComponent(pathname); } catch { throw new HttpError(400, 'bad_request', 'Requête invalide'); }
    if (rel.includes('\0') || rel.split('/').some((p) => p.startsWith('.'))) throw new HttpError(404, 'not_found', 'Introuvable');
    if (rel === '/') rel = '/index.html';
    const full = path.resolve(PUBLIC_DIR, `.${rel}`);
    if (!full.startsWith(PUBLIC_DIR + path.sep)) throw new HttpError(404, 'not_found', 'Introuvable');
    const type = MIME[path.extname(full).toLowerCase()];
    if (!type) throw new HttpError(404, 'not_found', 'Introuvable');
    let st;
    try { st = await stat(full); } catch { throw new HttpError(404, 'not_found', 'Introuvable'); }
    if (!st.isFile()) throw new HttpError(404, 'not_found', 'Introuvable');
    // ETag faible (taille + date) : le navigateur redemande le fichier mais le serveur répond « inchangé » (304),
    // ce qui économise les données mobiles des clients.
    const etag = `W/"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
    const seen = String(req.headers['if-none-match'] ?? '').split(',').map((v) => v.trim());
    if (seen.includes(etag)) {
      res.writeHead(304, { ETag: etag, 'Cache-Control': 'no-cache' });
      res.end();
      return 304;
    }
    res.writeHead(200, { 'Content-Type': type, 'Content-Length': st.size, 'Cache-Control': 'no-cache', ETag: etag });
    if (req.method === 'HEAD') { res.end(); return 200; }
    await new Promise((resolve, reject) => {
      const s = createReadStream(full);
      s.on('error', reject);
      s.on('end', resolve);
      s.pipe(res);
    });
    return 200;
  }

  async function handler(req, res) {
    const started = Date.now();
    const ip = clientIp(req, cfg.trustProxy);
    securityHeaders(res, cfg);
    let status = 500;
    let isApi = false;
    let pathname = '';
    try {
      const url = new URL(req.url, 'http://localhost');
      pathname = url.pathname;
      if (pathname === '/webhooks/wave') { isApi = true; status = await webhook(req, res, ip); }
      else if (pathname.startsWith('/api/')) { isApi = true; status = await api(req, res, url, ip); }
      else status = await serveStatic(req, res, pathname);
    } catch (e) {
      status = e instanceof TypeError && /Invalid URL/.test(String(e.message))
        ? sendError(res, new HttpError(400, 'bad_request', 'Requête invalide'))
        : sendError(res, e);
    } finally {
      if (isApi) {
        console.log(JSON.stringify({ t: new Date(started).toISOString(), m: req.method, p: pathname, s: status, ms: Date.now() - started }));
      }
    }
  }

  const server = http.createServer(handler);
  server.headersTimeout = 15_000;
  server.requestTimeout = 20_000;
  server.keepAliveTimeout = 5_000;
  return { server, handler, limits };
}

let maintaining = false;
export async function runMaintenance(ctx) {
  if (maintaining) return;
  maintaining = true;
  try {
    expireStale(ctx);
    purgeSessions(ctx);
    expireAssisted(ctx);
    purgeAttempts(ctx);
    if (!ctx.lastPurgeAt || ctx.now() - ctx.lastPurgeAt >= 3_600_000) { // le grand nettoyage : une fois par heure suffit
      purgeOld(ctx);
      ctx.lastPurgeAt = ctx.now();
    }
    for (const l of Object.values(ctx.limits ?? {})) l.sweep();
    await reconcileWave(ctx);
  } catch (e) {
    console.error(JSON.stringify({ t: new Date().toISOString(), level: 'error', msg: `maintenance: ${e?.message}` }));
  } finally {
    maintaining = false;
  }
}
