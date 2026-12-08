// Fichiers de l'interface : servis avec les bons en-têtes, et RIEN d'autre que le dossier public/ n'est accessible.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { createApp } from '../src/app.js';
import { world } from './helpers.js';

const servers = [];
after(() => { for (const s of servers) s.close(); });

async function boot() {
  const w = await world({ publicUrl: 'http://127.0.0.1', secureCookies: false });
  const app = createApp(w.ctx);
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  servers.push(app.server);
  return `http://127.0.0.1:${app.server.address().port}`;
}

test('interface : page d’accueil, scripts, styles et icônes sont servis avec le bon type', async () => {
  const base = await boot();
  const expectations = [
    ['/', /text\/html/],
    ['/index.html', /text\/html/],
    ['/main.js', /javascript/],
    ['/styles.css', /text\/css/],
    ['/manifest.webmanifest', /manifest\+json|application\/json/],
    ['/icons/icon.svg', /image\/svg\+xml/],
    ['/icons/icon-192.png', /image\/png/],
    ['/icons/apple-touch-icon.png', /image\/png/],
  ];
  for (const [path, type] of expectations) {
    const res = await fetch(base + path);
    assert.equal(res.status, 200, path);
    assert.match(res.headers.get('content-type'), type, path);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff', path);
    assert.match(res.headers.get('content-security-policy'), /default-src 'self'/, path);
    await res.arrayBuffer();
  }
});

test('interface : aucun script ni style « en ligne » (la politique de sécurité du navigateur les bloquerait)', () => {
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i, 'script en ligne');
  assert.doesNotMatch(html, /<style[\s>]/i, 'style en ligne');
  assert.doesNotMatch(html, /\son[a-z]+\s*=/i, 'gestionnaire d’événement en ligne');
  const files = readdirSync(new URL('../public/', import.meta.url)).filter((f) => f.endsWith('.js'));
  for (const f of files) {
    const src = readFileSync(new URL(`../public/${f}`, import.meta.url), 'utf8');
    assert.doesNotMatch(src, /\.innerHTML\s*=|insertAdjacentHTML|document\.write\(|\beval\(|new Function\(/, `${f} : écriture HTML dangereuse`);
  }
});

test('interface : les fichiers sensibles et le code du serveur ne sont jamais accessibles', async () => {
  const base = await boot();
  const forbidden = [
    '/../package.json', '/..%2fpackage.json', '/%2e%2e/package.json', '/%2e%2e%2fserver.js', '/../src/config.js',
    '/.env', '/.git/config', '/data/wallet.db', '/src/db.js', '/server.js', '/package.json', '/test/helpers.js',
    '/icons/../../server.js', '/main.js%00.png', '//etc/passwd', '/..\\package.json',
  ];
  for (const path of forbidden) {
    const res = await fetch(base + path, { redirect: 'manual' });
    const body = await res.text();
    assert.ok([400, 403, 404].includes(res.status) || /<!doctype html>/i.test(body.slice(0, 40)), `${path} → ${res.status}`);
    assert.doesNotMatch(body, /DatabaseSync|loadConfig|"scripts"|SQLite format/, `${path} a révélé du contenu sensible`);
  }
});

test('interface : méthodes non autorisées et chemins inconnus', async () => {
  const base = await boot();
  assert.equal((await fetch(`${base}/main.js`, { method: 'POST', headers: { 'X-Requested-With': 'star-wallet' } })).status, 405);
  assert.equal((await fetch(`${base}/n-existe-pas.js`)).status, 404);
});

test('interface : ETag — un fichier inchangé est confirmé par un 304 sans corps (économise les données mobiles)', async () => {
  const base = await boot();
  const first = await fetch(`${base}/main.js`);
  const etag = first.headers.get('etag');
  assert.match(etag, /^W\/"[0-9a-f]+-[0-9a-f]+"$/);
  assert.equal(first.headers.get('cache-control'), 'no-cache');
  await first.arrayBuffer();
  const again = await fetch(`${base}/main.js`, { headers: { 'If-None-Match': etag } });
  assert.equal(again.status, 304);
  assert.equal(await again.text(), '');
  assert.equal(again.headers.get('x-content-type-options'), 'nosniff');
  assert.match(again.headers.get('content-security-policy'), /default-src 'self'/);
  const other = await fetch(`${base}/main.js`, { headers: { 'If-None-Match': 'W/"0-0"' } });
  assert.equal(other.status, 200);
  await other.arrayBuffer();
});
