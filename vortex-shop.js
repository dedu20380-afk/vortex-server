'use strict';
/* =====================================================================
   VORTEX SHOP v2 — PIX de verdade (Mercado Pago) + entrega automática
   ---------------------------------------------------------------------
   Fluxo:
     1. o jogo chama POST /api/vx/shop/order {itemId,deviceId,...}
     2. o servidor CALCULA o preço (config do dono) e cria o PIX no MP
     3. o jogador paga; o webhook do MP confirma e marca o pedido como pago
     4. o jogo consulta /status (ou /pending ao abrir) e entrega o item
     5. o jogo confirma a entrega em /ack (nunca entrega duas vezes)

   ENV:
     VXPAY_PROVIDER=mock|mercadopago   (default: mock)
     MP_ACCESS_TOKEN=APP_USR-...       (obrigatório no mercadopago)
     MP_WEBHOOK_SECRET=...             (valida assinatura do webhook)
     VXSHOP_PUBLIC_URL=https://...     (URL pública do servidor)
     VXSHOP_MOCK_DELAY_MS=4000         (modo teste: tempo até confirmar)
     VXSHOP_CATALOG={"item":1990}      (opcional: preço fixo em centavos)
     VXSHOP_FALLBACK_EMAIL=...         (e-mail do pagador quando o jogo não manda)

   Dados: Upstash (UPSTASH_REDIS_REST_URL/TOKEN) ou arquivo (VX_DATA_DIR).
   O preço é lido da MESMA config remota do painel do dono (chave 'cfg'),
   então promoção e mudança de preço valem na hora para a loja.

   ROTAS:
     POST /api/vx/shop/order
       {itemId,deviceId,meta,clientRef,name,email,title}
       -> {ok,order:{id,status,amountCents,pix,...}}
     POST /api/vx/shop/status      {orderId}
     POST /api/vx/shop/pending     {deviceId}
     POST /api/vx/shop/ack         {orderId,deviceId,txId?}
     POST /api/vx/shop/webhook/mercadopago
     GET  /api/vx/shop/health
   ===================================================================== */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { createVault } = require('./vortex-vault');

const MAX_BODY = 200000;
const ORDER_TTL = 30 * 60 * 1000;
const MIN_CENTS = 1;
const MAX_CENTS = 10000000;
const ORDER_ID_RE = /^vxord_[A-Za-z0-9_-]{8,40}$/;
const ITEM_ID_RE = /^[a-z][a-z0-9_]{1,79}$/;

const PROVIDER = String(process.env.VXPAY_PROVIDER || 'mock').toLowerCase() === 'mercadopago' ? 'mercadopago' : 'mock';
const MP_TOKEN = process.env.MP_ACCESS_TOKEN || '';
const MP_SECRET = process.env.MP_WEBHOOK_SECRET || '';
const PUBLIC_URL = String(process.env.VXSHOP_PUBLIC_URL || '').replace(/\/+$/, '');
const MOCK_DELAY = Math.max(1000, Number(process.env.VXSHOP_MOCK_DELAY_MS) || 4000);
const FALLBACK_EMAIL = process.env.VXSHOP_FALLBACK_EMAIL || 'comprador@vortexgame.com.br';
const DATA_DIR = process.env.VX_DATA_DIR || path.join(__dirname, 'vx-data');
const UPSTASH_URL = process.env.UPSTASH_REDIS_REST_URL || '';
const UPSTASH_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || '';

/* catálogo de emergência: preço fixo em centavos, sobrepõe o calculado */
const CATALOG_OVERRIDE = (() => {
  try {
    const o = JSON.parse(process.env.VXSHOP_CATALOG || '{}');
    const out = {};
    if (o && typeof o === 'object' && !Array.isArray(o)) {
      for (const k of Object.keys(o)) {
        const v = Math.round(Number(o[k]));
        if (Number.isFinite(v) && v >= MIN_CENTS && v <= MAX_CENTS) out[k] = v;
      }
    }
    return out;
  } catch (e) { return {}; }
})();

/* ---------------- preços base (iguais aos do jogo) ---------------- */
const BASE_PRICE = {
  coins: [99, 390, 990, 2990, 7990],
  levels: [50, 190, 490, 1290, 2990],
  coinChest: [99, 390, 990, 2990, 7990],
  levelChest: [50, 190, 490, 1290, 2990],
  random: [99, 290, 690, 1490, 2990],
  diamonds: [190, 690, 1490, 3290, 7990],
  charsAll: 3990,
  mapsAll: 1290,
  maps: { 1: 190, 2: 290, 3: 490, 4: 690 },
  chars: {
    get: 15, maria: 149, tk: 199, mythic: 249, carlos: 299, luna: 349,
    rex: 399, iris: 449, nox: 499, kira: 599, sol: 699, vera: 799,
    kai: 899, aria: 999, drake: 1099, mara: 1199, thorne: 1299, vesper: 1499
  }
};
const CHAR_COST = {
  get: 500, maria: 1500, tk: 3000, mythic: 5500, carlos: 9000, luna: 14000,
  rex: 20000, iris: 28000, nox: 38000, kira: 52000, sol: 70000, vera: 95000,
  kai: 125000, aria: 165000, drake: 220000, mara: 280000, thorne: 340000, vesper: 420000
};

/* ---------------- armazenamento (Upstash ou arquivo) ---------------- */
function makeStore() {
  if (UPSTASH_URL && UPSTASH_TOKEN) {
    const H = { Authorization: 'Bearer ' + UPSTASH_TOKEN };
    return {
      kind: 'upstash',
      async get(k) {
        const r = await fetch(UPSTASH_URL.replace(/\/$/, '') + '/get/' + encodeURIComponent(k), { headers: H });
        const j = await r.json().catch(() => null);
        return j && j.result ? JSON.parse(j.result) : null;
      },
      async set(k, v) {
        const r = await fetch(UPSTASH_URL.replace(/\/$/, ''), {
          method: 'POST', headers: H, body: JSON.stringify(['SET', k, JSON.stringify(v)])
        });
        if (!r.ok) throw new Error('upstash ' + r.status);
      }
    };
  }
  const file = path.join(DATA_DIR, 'vortex-shop.json');
  const vault = createVault('vortex-shop');
  let db = {};
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    db = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) { db = {}; }
  const flush = () => {
    db.__savedAt = Date.now();
    try {
      fs.writeFileSync(file + '.tmp', JSON.stringify(db));
      fs.renameSync(file + '.tmp', file);
    } catch (e) { console.error('[vortex-shop] erro ao gravar', e.message); }
    if (vault.enabled) vault.save(db);
  };
  const ready = (async () => {
    if (!vault.enabled) return;
    const remote = await vault.load();
    if (remote && typeof remote === 'object' && !Array.isArray(remote)) {
      const localAt = Number(db.__savedAt || 0), remoteAt = Number(remote.__savedAt || 0);
      if (!Object.keys(db).length || remoteAt > localAt) { db = remote; flush(); }
      else if (localAt > remoteAt) flush();
    } else if (Object.keys(db).length) flush();
  })();
  return {
    kind: vault.enabled ? 'file+github' : 'file',
    ready,
    async get(k) { return db[k] ? JSON.parse(JSON.stringify(db[k])) : null; },
    async set(k, v) { db[k] = v; flush(); }
  };
}
const store = makeStore();

/* ---------------- trava por chave (evita corrida de status) ---------------- */
const locks = new Map();
function withLock(key, fn) {
  const prev = locks.get(key) || Promise.resolve();
  const run = prev.then(() => fn(), () => fn());
  const keep = run.then(() => {}, () => {});
  locks.set(key, keep);
  keep.then(() => { if (locks.get(key) === keep) locks.delete(key); });
  return run;
}

/* ---------------- config remota do dono (mesma do painel) ---------------- */
let cfgCache = { at: 0, cfg: {}, src: 'defaults' };
async function remoteCfg() {
  if (Date.now() - cfgCache.at < 5000) return cfgCache.cfg;
  let cfg = cfgCache.cfg, src = cfgCache.src;
  try {
    if (UPSTASH_URL && UPSTASH_TOKEN) {
      const r = await fetch(UPSTASH_URL.replace(/\/$/, '') + '/get/cfg', {
        headers: { Authorization: 'Bearer ' + UPSTASH_TOKEN }
      });
      const j = await r.json();
      const rec = j && j.result ? JSON.parse(j.result) : null;
      cfg = (rec && rec.cfg && typeof rec.cfg === 'object') ? rec.cfg : {};
      src = 'upstash';
    } else {
      const db = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'vortex-keys.json'), 'utf8'));
      cfg = (db && db.cfg && db.cfg.cfg && typeof db.cfg.cfg === 'object') ? db.cfg.cfg : {};
      src = 'file';
    }
  } catch (e) { src = cfgCache.src; }
  cfgCache = { at: Date.now(), cfg, src };
  return cfg;
}

/* ---------------- cálculo de preço (espelho do catálogo do jogo) ---------------- */
function charPrice(P, k) {
  if (P.chars[k] != null) return Math.round(P.chars[k]);
  const cost = CHAR_COST[k];
  if (cost == null) return null;
  return Math.max(99, Math.round((0.99 + cost / 30000) * 10) * 10 - 1);
}
function mapPrice(P, i) {
  if (P.maps[i] != null) return Math.round(P.maps[i]);
  return 690 + (i - 4) * 300;
}
function applyCfg(cfg) {
  const P = JSON.parse(JSON.stringify(BASE_PRICE));
  const pr = (cfg && cfg.prices) || {};
  for (const k of ['coins', 'levels', 'coinChest', 'levelChest', 'random', 'diamonds']) {
    const a = pr[k];
    if (Array.isArray(a)) a.forEach((v, i) => {
      v = Math.round(+v);
      if (Number.isFinite(v) && v >= 1 && v <= 1e7 && i < P[k].length) P[k][i] = v;
    });
  }
  for (const k of ['charsAll', 'mapsAll']) {
    const v = Math.round(+pr[k]);
    if (Number.isFinite(v) && v >= 1 && v <= 1e7) P[k] = v;
  }
  for (const k of ['maps', 'chars']) {
    const o = pr[k] || {};
    for (const kk of Object.keys(o)) {
      const v = Math.round(+o[kk]);
      if (Number.isFinite(v) && v >= 1 && v <= 1e7) P[k][kk] = v;
    }
  }
  return P;
}
function activePromo(cfg) {
  const pm = cfg && cfg.promo;
  if (!pm || !pm.on) return null;
  const pct = Math.max(1, Math.min(90, +pm.pct || 0));
  if (!(pct > 0)) return null;
  const now = Date.now();
  if (pm.start && now < +pm.start) return null;
  if (pm.end && now >= +pm.end) return null;
  return { pct, scope: Array.isArray(pm.scope) ? pm.scope : null };
}
function applyPromo(cents, promo, tab) {
  if (!promo) return cents;
  if (promo.scope && promo.scope.length && promo.scope.indexOf(tab) === -1) return cents;
  return Math.max(1, Math.round(cents * (100 - promo.pct) / 100));
}
function priceForItem(itemId, meta, cfg) {
  const P = applyCfg(cfg);
  const promo = activePromo(cfg);
  const id = String(itemId || '');
  const metaObj = (meta && typeof meta === 'object') ? meta : {};
  let cents = null, tab = '', m;

  if ((m = /^coins_(\d{1,2})$/.exec(id))) {
    const i = +m[1];
    if (i >= P.coins.length) return null;
    cents = P.coins[i]; tab = 'coins';
  } else if ((m = /^levels_(\d{1,2})$/.exec(id))) {
    const i = +m[1];
    if (i >= P.levels.length) return null;
    cents = P.levels[i]; tab = 'levels';
  } else if ((m = /^dia_(\d{1,2})$/.exec(id))) {
    const i = +m[1];
    if (i >= P.diamonds.length) return null;
    cents = P.diamonds[i]; tab = 'dia';
  } else if ((m = /^cochest_(\d{1,2})$/.exec(id))) {
    const i = +m[1];
    if (i >= P.coinChest.length) return null;
    cents = P.coinChest[i]; tab = 'coChest';
  } else if ((m = /^lvchest_(\d{1,2})$/.exec(id))) {
    const i = +m[1];
    if (i >= P.levelChest.length) return null;
    cents = P.levelChest[i]; tab = 'lvChest';
  } else if ((m = /^random_(\d{1,2})$/.exec(id))) {
    const i = +m[1];
    if (i >= P.random.length) return null;
    cents = P.random[i]; tab = 'random';
  } else if ((m = /^char_([a-z0-9]{1,24})$/.exec(id))) {
    cents = charPrice(P, m[1]);
    if (cents == null) return null;
    tab = 'chars';
  } else if (id === 'chars_all') {
    const keys = Array.isArray(metaObj.keys) ? metaObj.keys.slice(0, 64) : [];
    let sum = 0;
    for (const k of keys) {
      const c = charPrice(P, String(k));
      if (c == null) return null;
      sum += c;
    }
    cents = Math.min(P.charsAll, sum);
    tab = 'chars';
  } else if ((m = /^map_(\d{1,3})$/.exec(id))) {
    const i = +m[1];
    if (i < 1 || i > 99) return null;
    cents = mapPrice(P, i); tab = 'maps';
  } else if (id === 'maps_all') {
    const maps = Array.isArray(metaObj.maps) ? metaObj.maps.slice(0, 60) : [];
    let sum = 0;
    for (const i of maps) {
      const n = Math.round(+i);
      if (!(n >= 1 && n <= 99)) return null;
      sum += mapPrice(P, n);
    }
    cents = Math.min(P.mapsAll, sum);
    tab = 'maps';
  } else if (/^prime_s\d{1,3}$/.test(id)) {
    let v = Math.round(+((cfg && cfg.pass && cfg.pass.primeCents) || 1500));
    if (!(v >= 100 && v <= 1e6)) v = 1500;
    cents = v; tab = 'prime';
  } else {
    return null;
  }

  if (!(cents >= 1 && cents <= 1e7)) return null;
  cents = applyPromo(cents, promo, tab);
  return { cents, tab };
}

/* ---------------- utilidades ---------------- */
const cleanDev = d => { d = String(d || ''); return /^[A-Za-z0-9_-]{10,80}$/.test(d) ? d : ''; };
const cleanName = n => String(n || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 20);
const cleanTitle = t => String(t || 'Item VORTEX').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 120) || 'Item VORTEX';
const cleanRef = r => String(r || '').replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, 80);
const newId = () => 'vxord_' + crypto.randomBytes(9).toString('base64url');
function normEmail(e) {
  e = String(e || '').trim().toLowerCase();
  if (e.length > 120 || !/^[^\s@]{1,64}@[^\s@]+\.[^\s@]{2,}$/.test(e)) return '';
  let [l, d] = e.split('@');
  if (d === 'googlemail.com') d = 'gmail.com';
  if (d === 'gmail.com') l = l.split('+')[0].replace(/\./g, '');
  return l ? l + '@' + d : '';
}
function readBody(req) {
  if (req.body && typeof req.body === 'object') return Promise.resolve(req.body);
  if (typeof req.body === 'string') {
    try { return Promise.resolve(JSON.parse(req.body || '{}')); } catch (e) { return Promise.resolve(null); }
  }
  return new Promise(resolve => {
    let n = 0; const chunks = [];
    req.on('data', c => { n += c.length; if (n > MAX_BODY) { req.destroy(); resolve(null); } else chunks.push(c); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch (e) { resolve(null); } });
    req.on('error', () => resolve(null));
  });
}
function queryOf(req) {
  const raw = (req.originalUrl || req.url || '').split('?')[1] || '';
  try { return new URLSearchParams(raw); } catch (e) { return new URLSearchParams(''); }
}

/* limite simples por IP (memória do processo) */
const hits = new Map();
function limited(ip) {
  const now = Date.now(), h = (hits.get(ip) || []).filter(t => now - t < 60000);
  h.push(now); hits.set(ip, h);
  if (hits.size > 5000) for (const [k, v] of hits) if (!v.length || now - v[v.length - 1] > 60000) hits.delete(k);
  return h.length > 120;
}

/* ---------------- Mercado Pago ---------------- */
/* MP_API_BASE existe só para testes locais; em produção fica o padrão. */
const MP_API = String(process.env.MP_API_BASE || 'https://api.mercadopago.com').replace(/\/+$/, '');
async function mpCreatePix(order) {
  const body = {
    transaction_amount: Math.round(order.amountCents) / 100,
    description: String(order.title || 'Compra VORTEX').slice(0, 120),
    payment_method_id: 'pix',
    external_reference: order.id,
    payer: { email: order.player.email || FALLBACK_EMAIL },
    date_of_expiration: new Date(order.expiresAt).toISOString()
  };
  if (PUBLIC_URL) body.notification_url = PUBLIC_URL + '/api/vx/shop/webhook/mercadopago';
  const r = await fetch(MP_API + '/v1/payments', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + MP_TOKEN,
      'X-Idempotency-Key': order.id
    },
    body: JSON.stringify(body)
  });
  const j = await r.json().catch(() => null);
  if (!r.ok) throw new Error('MP ' + r.status + ' ' + ((j && (j.message || j.error)) || ''));
  const td = (j && j.point_of_interaction && j.point_of_interaction.transaction_data) || {};
  return {
    paymentId: String(j.id),
    code: td.qr_code || '',
    image: td.qr_code_base64 || '',
    ticketUrl: td.ticket_url || ''
  };
}
async function mpGetPayment(id) {
  const r = await fetch(MP_API + '/v1/payments/' + encodeURIComponent(id), {
    headers: { Authorization: 'Bearer ' + MP_TOKEN }
  });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error('MP get ' + r.status);
  return r.json().catch(() => null);
}
async function mpSearchPayment(ref) {
  const url = MP_API + '/v1/payments/search?sort=date_created&criteria=desc&limit=5&external_reference=' + encodeURIComponent(ref);
  const r = await fetch(url, { headers: { Authorization: 'Bearer ' + MP_TOKEN } });
  if (!r.ok) throw new Error('MP search ' + r.status);
  const j = await r.json().catch(() => null);
  const rs = (j && Array.isArray(j.results)) ? j.results : [];
  return rs.find(p => String(p.external_reference) === String(ref)) || null;
}
function mpSignatureOk(req, body) {
  if (!MP_SECRET) return true;
  const q = queryOf(req);
  const sig = String(req.headers['x-signature'] || '');
  const rid = String(req.headers['x-request-id'] || '');
  const tm = /ts=([^,]+)/.exec(sig), vm = /v1=([^,]+)/.exec(sig);
  if (!tm || !vm) return false;
  const dataId = String(q.get('data.id') || (body && body.data && body.data.id) || q.get('id') || '').toLowerCase();
  if (!dataId) return false;
  const manifest = 'id:' + dataId + ';request-id:' + rid + ';ts:' + tm[1] + ';';
  const expect = crypto.createHmac('sha256', MP_SECRET).update(manifest).digest('hex');
  try { return crypto.timingSafeEqual(Buffer.from(expect), Buffer.from(vm[1])); } catch (e) { return false; }
}
function paymentIdFrom(req, body) {
  const q = queryOf(req);
  const type = String(q.get('type') || q.get('topic') || (body && body.type) || (body && body.topic) || '').toLowerCase();
  if (type === 'merchant_order') return '';
  const fromQuery = q.get('data.id');
  if (fromQuery) return String(fromQuery);
  if (body && body.data && body.data.id) return String(body.data.id);
  if (type === 'payment') {
    if (q.get('id')) return String(q.get('id'));
    if (body && body.id && !body.data) return String(body.id);
  }
  return q.get('id') ? String(q.get('id')) : '';
}

/* ---------------- pedidos ---------------- */
const orderKey = id => 'shop:o:' + id;
function publicOrder(o) {
  return {
    id: o.id, itemId: o.itemId, title: o.title, amountCents: o.amountCents,
    currency: o.currency, status: o.status, createdAt: o.createdAt, expiresAt: o.expiresAt,
    txId: o.txId || null, paidAt: o.paidAt || 0, provider: o.provider,
    paymentId: o.mpPaymentId || null,
    pix: o.pix || null, acked: !!o.ackedAt
  };
}
async function indexOrder(dev, id) {
  if (!dev) return;
  await withLock('dev:' + dev, async () => {
    const rec = (await store.get('shop:d:' + dev)) || { ids: [] };
    const ids = Array.isArray(rec.ids) ? rec.ids.filter(x => x !== id) : [];
    ids.push(id);
    if (ids.length > 100) ids.splice(0, ids.length - 100);
    await store.set('shop:d:' + dev, { ids, updatedAt: Date.now() });
  });
}
function applyPayment(o, p) {
  if (!o || !p) return o;
  if (p.external_reference && String(p.external_reference) !== o.id) return o;
  const st = String(p.status || '');
  if (st === 'approved') {
    o.status = 'paid';
    o.txId = String(p.id);
    if (!o.paidAt) o.paidAt = Date.parse(p.date_approved || '') || Date.now();
  } else if (st === 'rejected' || st === 'cancelled' || st === 'refunded' || st === 'charged_back' || st === 'expired') {
    if (o.status !== 'paid') o.status = st;
    if (st === 'refunded' || st === 'charged_back') o.refundedAt = Date.now();
  }
  return o;
}
async function createOrder(b) {
  if (PROVIDER === 'mercadopago' && !MP_TOKEN) {
    return { status: 503, ok: false, error: 'PIX ainda não configurado no servidor (MP_ACCESS_TOKEN).' };
  }
  const itemId = String(b.itemId || '').slice(0, 80);
  const deviceId = cleanDev(b.deviceId);
  if (!itemId || !ITEM_ID_RE.test(itemId)) return { status: 400, ok: false, error: 'Item inválido.' };
  if (!deviceId) return { status: 400, ok: false, error: 'deviceId inválido.' };

  let meta = {};
  if (b.meta && typeof b.meta === 'object' && !Array.isArray(b.meta)) {
    try {
      const s = JSON.stringify(b.meta);
      if (s.length <= 4000) meta = JSON.parse(s);
    } catch (e) { meta = {}; }
  }

  const cfg = await remoteCfg();
  const computed = priceForItem(itemId, meta, cfg);
  if (!computed && CATALOG_OVERRIDE[itemId] == null) {
    return { status: 400, ok: false, error: 'Item não encontrado.' };
  }
  let amount = CATALOG_OVERRIDE[itemId] != null ? CATALOG_OVERRIDE[itemId] : computed.cents;
  amount = Math.round(amount);
  if (!(amount >= MIN_CENTS && amount <= MAX_CENTS)) {
    return { status: 400, ok: false, error: 'Valor inválido.' };
  }

  const now = Date.now();
  const order = {
    id: newId(), itemId, title: cleanTitle(b.title),
    amountCents: amount, currency: 'BRL',
    status: 'creating', createdAt: now, expiresAt: now + ORDER_TTL,
    clientRef: cleanRef(b.clientRef),
    meta,
    player: { email: normEmail(b.email), name: cleanName(b.name), deviceId },
    provider: PROVIDER, txId: null, paidAt: 0, pix: null, ackedAt: 0
  };

  await store.set(orderKey(order.id), order);
  await indexOrder(deviceId, order.id);

  if (PROVIDER === 'mercadopago') {
    try {
      const p = await mpCreatePix(order);
      order.mpPaymentId = p.paymentId;
      order.pix = { code: p.code, image: p.image, ticketUrl: p.ticketUrl };
      order.status = 'pending';
      await store.set(orderKey(order.id), order);
    } catch (e) {
      order.status = 'error';
      await store.set(orderKey(order.id), order);
      console.error('[vortex-shop] MP create', e && e.message);
      return { status: 502, ok: false, error: 'Não foi possível gerar o PIX agora. Tente de novo.' };
    }
  } else {
    order.status = 'pending';
    await store.set(orderKey(order.id), order);
  }

  return { status: 200, ok: true, order: publicOrder(order), mock: PROVIDER === 'mock' };
}
async function refreshOrder(o) {
  if (!o) return o;
  if (o.provider === 'mock') {
    return withLock('o:' + o.id, async () => {
      const fresh = await store.get(orderKey(o.id));
      if (!fresh) return o;
      if (fresh.status === 'pending') {
        const now = Date.now();
        if (now >= fresh.createdAt + MOCK_DELAY) {
          fresh.status = 'paid'; fresh.txId = 'mock_' + fresh.id; fresh.paidAt = now;
        } else if (now >= fresh.expiresAt) {
          fresh.status = 'expired';
        }
        await store.set(orderKey(fresh.id), fresh);
      }
      return fresh;
    });
  }
  return withLock('o:' + o.id, async () => {
    const fresh = await store.get(orderKey(o.id));
    if (!fresh) return o;
    if (fresh.status !== 'pending' && fresh.status !== 'creating') return fresh;
    const now = Date.now();
    if (now - (fresh.lastCheck || 0) < 4000) return fresh;
    fresh.lastCheck = now;
    try {
      let p = null;
      if (fresh.mpPaymentId) p = await mpGetPayment(fresh.mpPaymentId);
      else p = await mpSearchPayment(fresh.id);
      if (p) {
        if (!fresh.mpPaymentId) fresh.mpPaymentId = String(p.id);
        applyPayment(fresh, p);
      }
      if (fresh.status === 'pending' && now >= fresh.expiresAt) fresh.status = 'expired';
      if (fresh.status === 'creating' && now - fresh.createdAt > 60000) fresh.status = 'error';
    } catch (e) { /* rede: tenta de novo no próximo poll */ }
    await store.set(orderKey(fresh.id), fresh);
    return fresh;
  });
}
async function orderStatus(b) {
  const id = String(b.orderId || '');
  if (!ORDER_ID_RE.test(id)) return { status: 400, ok: false, error: 'Pedido inválido.' };
  let o = await store.get(orderKey(id));
  if (!o) return { status: 404, ok: false, error: 'Pedido não encontrado.' };
  if (o.status === 'pending' || o.status === 'creating') o = await refreshOrder(o);
  return { status: 200, ok: true, order: publicOrder(o) };
}
async function pendingOrders(b) {
  const dev = cleanDev(b.deviceId);
  if (!dev) return { status: 400, ok: false, error: 'deviceId inválido.' };
  const rec = (await store.get('shop:d:' + dev)) || { ids: [] };
  const ids = Array.isArray(rec.ids) ? rec.ids.slice(-50).reverse() : [];
  const out = [];
  for (const id of ids) {
    let o = await store.get(orderKey(id));
    if (!o) continue;
    if (o.status === 'pending' || o.status === 'creating') o = await refreshOrder(o);
    if (o.status === 'paid' && !o.ackedAt) {
      out.push(publicOrder(o));
      if (out.length >= 20) break;
    }
  }
  return { status: 200, ok: true, orders: out };
}
async function ackOrder(b) {
  const id = String(b.orderId || '');
  const dev = cleanDev(b.deviceId);
  if (!ORDER_ID_RE.test(id) || !dev) return { status: 400, ok: false, error: 'Pedido inválido.' };
  return withLock('o:' + id, async () => {
    const o = await store.get(orderKey(id));
    if (!o || !o.player || o.player.deviceId !== dev) return { status: 404, ok: false, error: 'Pedido não encontrado.' };
    if (o.status !== 'paid') return { status: 409, ok: false, error: 'Pedido ainda não foi pago.' };
    if (b.txId && String(b.txId) !== String(o.txId || '')) return { status: 409, ok: false, error: 'Transação não confere.' };
    if (!o.ackedAt) {
      o.ackedAt = Date.now();
      await store.set(orderKey(id), o);
    }
    return { status: 200, ok: true };
  });
}
async function webhookMp(req, b) {
  if (!mpSignatureOk(req, b)) return { status: 401, ok: false, error: 'Assinatura inválida.' };
  const pid = paymentIdFrom(req, b);
  if (!pid || !MP_TOKEN) return { status: 200, ok: true, ignored: true };
  let p = null;
  try { p = await mpGetPayment(pid); }
  catch (e) { return { status: 500, ok: false, error: 'Falha ao consultar o pagamento.' }; }
  if (!p || p.status !== 'approved') return { status: 200, ok: true, ignored: true };
  const ref = String(p.external_reference || '');
  if (!ref) return { status: 200, ok: true, ignored: true };
  await withLock('o:' + ref, async () => {
    const o = await store.get(orderKey(ref));
    if (!o) return;
    applyPayment(o, p);
    await store.set(orderKey(o.id), o);
  });
  return { status: 200, ok: true };
}

/* ---------------- roteador ---------------- */
module.exports = function vortexShop() {
  return async function (req, res, next) {
    const rawUrl = req.originalUrl || req.url || '';
    const url = rawUrl.split('?')[0];
    if (!url.startsWith('/api/vx/shop/')) return next && next();
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Cache-Control', 'no-store');
    const send = (code, o) => {
      res.statusCode = code;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify(o));
    };
    if (req.method === 'OPTIONS') { res.statusCode = 204; return res.end(); }

    const route = url.slice('/api/vx/shop/'.length).replace(/\/+$/, '');
    if (route === 'health') {
      return send(200, {
        ok: true, v: 2, provider: PROVIDER, store: store.kind, mp: !!MP_TOKEN,
        webhookSecret: !!MP_SECRET, publicUrl: PUBLIC_URL || null,
        pricing: cfgCache.src, now: Date.now()
      });
    }

    const ip = String(req.headers['x-forwarded-for'] || (req.socket && req.socket.remoteAddress) || '').split(',')[0].trim();
    if (limited(ip)) return send(429, { ok: false, error: 'Muitas tentativas. Aguarde um minuto.' });

    const b = req.method === 'GET' ? {} : await readBody(req);
    if (!b || typeof b !== 'object') return send(400, { ok: false, error: 'Pedido inválido.' });

    try {
      let out;
      if (route === 'order' && req.method === 'POST') out = await createOrder(b);
      else if (route === 'status' && req.method === 'POST') out = await orderStatus(b);
      else if (route === 'pending' && req.method === 'POST') out = await pendingOrders(b);
      else if (route === 'ack' && req.method === 'POST') out = await ackOrder(b);
      else if (route === 'webhook/mercadopago' && req.method === 'POST') out = await webhookMp(req, b);
      else return send(404, { ok: false, error: 'Rota não encontrada.' });
      const code = out.status || 200; delete out.status;
      send(code, out);
    } catch (e) {
      console.error('[vortex-shop]', route, e && e.message);
      send(500, { ok: false, error: 'Erro no servidor.' });
    }
  };
};
module.exports.ready = store.ready;
module.exports._test = { normEmail, cleanDev, newId, mpSignatureOk, priceForItem, applyCfg, activePromo };
