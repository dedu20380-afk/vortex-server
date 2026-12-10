'use strict';
/* VORTEX server — jogo + painel + API (keys, contas, guildas, rank, loja)
   Sem dependências. Rodar: node server.js
   ENV: PORT, VX_DATA_DIR, VXPAY_PROVIDER, MP_ACCESS_TOKEN,
        MP_WEBHOOK_SECRET, VXSHOP_PUBLIC_URL
   Também lê um arquivo .env na mesma pasta (variáveis já definidas ganham). */
const fs = require('fs');
const path = require('path');

/* .env local sem dependência (não sobrescreve variáveis do ambiente) */
(function loadDotEnv() {
  try {
    const text = fs.readFileSync(path.join(__dirname, '.env'), 'utf8');
    for (const line of text.split(/\r?\n/)) {
      const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
      if (!m) continue;
      let v = m[2];
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
      if (!(m[1] in process.env)) process.env[m[1]] = v;
    }
  } catch (e) { /* sem .env */ }
})();

const http = require('http');

process.env.VX_DATA_DIR = process.env.VX_DATA_DIR || path.join(__dirname, 'data');
process.env.VXPAY_PROVIDER = process.env.VXPAY_PROVIDER || 'mock';

const vortexShop = require('./vortex-shop');
const vortexKeys = require('./vortex-keys');

const PORT = Number(process.env.PORT) || 3000;
const ROOT = __dirname;
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.apk': 'application/vnd.android.package-archive'
};

const shopMw = vortexShop();
const keysMw = vortexKeys();

function serveFile(req, res, file) {
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) {
      res.statusCode = 404;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      return res.end('404');
    }
    const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
    res.statusCode = 200;
    res.setHeader('Content-Type', type);
    res.setHeader('Content-Length', st.size);
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file).pipe(res);
  });
}

const DENY_BASE = new Set([
  'server.js', 'vortex-shop.js', 'vortex-keys.js', 'vortex-vault.js', 'package.json', 'package-lock.json',
  '.env', 'vortex-keys.json', 'vortex-shop.json', 'server.log', 'tunnel.log'
]);

/* jogo servido para o loader do APK: ETag + 304 para só baixar quando muda,
    CORS liberado porque o app lê de file:// (Origin: null) */
/* sonda de boot remoto: prova que o loader baixou e executou o jogo do servidor */
const VX_GAME_HITS = [];
const VX_GAME_BOOTS = [];
const VX_PUBLIC_BASE = (process.env.VXSHOP_PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || 'https://vortex-server-nuo2.onrender.com').replace(/\/+$/, '');
function vxPush(arr, o) { arr.push(o); if (arr.length > 80) arr.splice(0, arr.length - 80); }
const VX_BOOT_TAG = '<img src="' + VX_PUBLIC_BASE + '/api/vx/gameboot?t=' + Date.now() + '" width="1" height="1" alt="" style="position:fixed;left:-20px;top:-20px;opacity:0;pointer-events:none">';

function serveGame(req, res, file) {
  if (req.method === 'OPTIONS') {
    res.statusCode = 204;
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET,HEAD,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Access-Control-Max-Age', '86400');
    return res.end();
  }
  const hit = { t: Date.now(), ua: String(req.headers['user-agent'] || '').slice(0, 160), inm: String(req.headers['if-none-match'] || ''), st: 0 };
  vxPush(VX_GAME_HITS, hit);
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) {
      res.statusCode = 404;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      return res.end('404');
    }
    const etag = 'W/"' + Math.floor(st.mtimeMs) + '-' + st.size + '"';
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET,HEAD,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Access-Control-Expose-Headers', 'ETag');
    res.setHeader('Vary', 'Origin');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('ETag', etag);
    if (req.headers['if-none-match'] === etag) {
      hit.st = 304;
      res.statusCode = 304;
      return res.end();
    }
    res.statusCode = 200;
    res.setHeader('Content-Type', MIME['.html']);
    if (req.method === 'HEAD') { hit.st = 200; return res.end(); }
    fs.readFile(file, 'utf8', (e2, html) => {
      if (e2) { hit.st = 500; res.statusCode = 500; return res.end('500'); }
      let out = html;
      const i = out.lastIndexOf('</body>');
      out = i > 0 ? out.slice(0, i) + VX_BOOT_TAG + out.slice(i) : out + VX_BOOT_TAG;
      hit.st = 200;
      res.setHeader('Content-Length', Buffer.byteLength(out));
      res.end(out);
    });
  });
}

function staticHandler(req, res) {
  let p;
  try { p = decodeURIComponent((req.url || '/').split('?')[0]) || '/'; } catch (e) { p = '/'; }
  if (p === '/game.html' || p === '/game') return serveGame(req, res, path.join(ROOT, 'index.html'));
  if (p === '/' || p === '/index.html') return serveFile(req, res, path.join(ROOT, 'index.html'));
  if (p === '/dono' || p === '/dono.html' || p === '/painel') return serveFile(req, res, path.join(ROOT, 'dono.html'));

  const segs = p.split('/').filter(Boolean);
  const base = (segs[segs.length - 1] || '').toLowerCase();
  const blocked =
    segs.some(s => s.startsWith('.')) ||
    segs.some(s => /^(data|backup.*|deploy_render)$/i.test(s)) ||
    DENY_BASE.has(base) ||
    /\.(env|log|bak|tmp)$/i.test(base);
  if (blocked) {
    res.statusCode = 404;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    return res.end('404');
  }

  const file = path.normalize(path.join(ROOT, p));
  if (!file.startsWith(ROOT + path.sep)) { res.statusCode = 403; return res.end('403'); }
  serveFile(req, res, file);
}

const server = http.createServer((req, res) => {
  req.originalUrl = req.originalUrl || req.url;
  const p0 = (req.url || '').split('?')[0];
  if (p0 === '/api/vx/gamehits' || p0 === '/api/vx/gameboots' || p0 === '/api/vx/gameboot') {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cache-Control', 'no-store');
    if (p0 === '/api/vx/gameboot') {
      vxPush(VX_GAME_BOOTS, { t: Date.now(), ip: String(req.headers['x-forwarded-for'] || '').split(',')[0].trim(), ua: String(req.headers['user-agent'] || '').slice(0, 160), ref: String(req.headers['referer'] || '').slice(0, 80) });
      res.statusCode = 204;
      return res.end();
    }
    if ((req.url || '').includes('clear=1')) { VX_GAME_HITS.length = 0; VX_GAME_BOOTS.length = 0; }
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    return res.end(JSON.stringify(p0 === '/api/vx/gameboots' ? { ok: true, boots: VX_GAME_BOOTS } : { ok: true, hits: VX_GAME_HITS }));
  }
  shopMw(req, res, () => {
    keysMw(req, res, () => staticHandler(req, res));
  });
});

/* espera o cofre do GitHub antes de aceitar request (senão o 1º acesso vê store vazio) */
Promise.all([
  vortexShop.ready || Promise.resolve(),
  vortexKeys.ready || Promise.resolve()
]).catch(e => console.error('[vortex] readiness:', e && e.message)).then(() => {
  server.listen(PORT, '0.0.0.0', () => {
    console.log('[vortex] http://0.0.0.0:' + PORT
      + ' | data=' + process.env.VX_DATA_DIR
      + ' | pay=' + process.env.VXPAY_PROVIDER
      + ' | mp=' + (process.env.MP_ACCESS_TOKEN ? 'sim' : 'não')
      + ' | vault=' + (process.env.VX_GITHUB_REPO ? process.env.VX_GITHUB_REPO : 'off')
      + ' | url=' + (process.env.VXSHOP_PUBLIC_URL || 'local'));
  });
});

/* keep-alive: um ping interno a cada 10 min evita o spin-down do Render free.
   Se a instância dormir, o primeiro acesso externo acorda e isto mantém viva. */
const SELF_URL = (process.env.VXSHOP_PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || '').replace(/\/+$/, '');
if (SELF_URL) {
  setInterval(() => {
    fetch(SELF_URL + '/api/vx/health', { cache: 'no-store' }).catch(() => {});
  }, 10 * 60 * 1000).unref();
}
