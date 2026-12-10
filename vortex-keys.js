'use strict';
/* =====================================================================
   VORTEX · keys com validade / 1 dispositivo por vez / inspeção + contas por e-mail
   Sem dependências. Como ligar no server.js (ANTES das outras rotas):

       const vortexKeys = require('./vortex-keys');
       app.use(vortexKeys());

   Onde guardar os dados (escolha UM):
     - Upstash Redis (grátis, recomendado no Render free):
         UPSTASH_REDIS_REST_URL  e  UPSTASH_REDIS_REST_TOKEN
     - Arquivo JSON em disco: VX_DATA_DIR=/pasta/com/disco/persistente
       (no Render free o disco é apagado a cada deploy/reinício!)
   ===================================================================== */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { createVault } = require('./vortex-vault');

/* chave pública ANTIGA (códigos que já existem) e NOVA (login jontex). Só a NOVA manda no painel. */
const PUB_OLD = { kty: 'EC', crv: 'P-256', x: 'm7xqLSc-XTnGYcwJ3WFBUGmrM4NxJkn2vvqlQivCHJ8', y: 'MHLpHvkEs2Ax4Tb1hzhI2dIcsKMqhpzCTsgQFW_Q-5w' };
const PUB_NEW = { kty: 'EC', crv: 'P-256', x: 'tsZjUyqTMmvaOm92XVkAyPASXHatyisaXmQkNpSptNU', y: 'cWKKKVS9hvXUjZQUVS0CfcDA8kBKwP87ur0t1s2JnTI' };
const toKey = j => crypto.createPublicKey({ key: j, format: 'jwk' });
const VERIFY_KEYS = [toKey(PUB_NEW), toKey(PUB_OLD)];
const ADMIN_KEYS = [toKey(PUB_NEW)];

const LOCK_MS = 150000;           // sem sinal por 2,5 min => o aparelho "solta" a key
const MAX_BODY = 600000;
const MAX_SAVE = 400000;

/* ---------- armazenamento ---------- */
function makeStore() {
  const U = process.env.UPSTASH_REDIS_REST_URL, T = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (U && T) {
    const H = { Authorization: 'Bearer ' + T };
    return {
      kind: 'upstash',
      async get(k) {
        const r = await fetch(U.replace(/\/$/, '') + '/get/' + encodeURIComponent(k), { headers: H });
        const j = await r.json();
        return j && j.result ? JSON.parse(j.result) : null;
      },
      async set(k, v) {
        const r = await fetch(U.replace(/\/$/, ''), { method: 'POST', headers: H, body: JSON.stringify(['SET', k, JSON.stringify(v)]) });
        if (!r.ok) throw new Error('upstash ' + r.status);
      }
    };
  }
  const dir = process.env.VX_DATA_DIR || path.join(__dirname, 'vx-data');
  const file = path.join(dir, 'vortex-keys.json');
  const vault = createVault('vortex-keys');
  let db = {}, timer = null;
  try { fs.mkdirSync(dir, { recursive: true }); db = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { db = {}; }
  const flush = () => {
    timer = null;
    db.__savedAt = Date.now();
    try { fs.writeFileSync(file + '.tmp', JSON.stringify(db)); fs.renameSync(file + '.tmp', file); } catch (e) { console.error('[vortex-keys] erro ao gravar', e.message); }
    if (vault.enabled) vault.save(db);
  };
  const ready = (async () => {
    if (!vault.enabled) return;
    const remote = await vault.load();
    if (remote && typeof remote === 'object' && !Array.isArray(remote)) {
      const localAt = Number(db.__savedAt || 0), remoteAt = Number(remote.__savedAt || 0);
      if (!Object.keys(db).length || remoteAt > localAt) {
        db = remote;
        flush(); /* arquivo local espelha o backup — o shop lê esse arquivo */
      } else if (localAt > remoteAt) {
        flush(); /* dados locais mais novos: sobe pro cofre */
      }
    } else if (Object.keys(db).length) {
      flush(); /* primeira subida: manda o que já existe */
    }
  })();
  return {
    kind: vault.enabled ? 'file+github' : 'file',
    ready,
    async get(k) { return db[k] ? JSON.parse(JSON.stringify(db[k])) : null; },
    async set(k, v) { db[k] = v; if (!timer) timer = setTimeout(flush, 400); }
  };
}
const store = makeStore();

/* fila por registro: evita duas requisições mexerem na mesma key ao mesmo tempo */
const chains = new Map();
function withLock(k, fn) {
  const prev = chains.get(k) || Promise.resolve();
  const next = prev.then(fn, fn);
  const tail = next.catch(() => {});
  chains.set(k, tail);
  tail.then(() => { if (chains.get(k) === tail) chains.delete(k); });
  return next;
}

/* ---------- utilidades ---------- */
const cleanDev = d => { d = String(d || ''); return /^[A-Za-z0-9_-]{10,80}$/.test(d) ? d : ''; };
const cleanName = n => String(n || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 20);
function normEmail(e) {
  e = String(e || '').trim().toLowerCase();
  if (e.length > 120 || !/^[^\s@]{1,64}@[^\s@]+\.[^\s@]{2,}$/.test(e)) return '';
  let [l, d] = e.split('@');
  if (d === 'googlemail.com') d = 'gmail.com';
  if (d === 'gmail.com') l = l.split('+')[0].replace(/\./g, ''); // a.b+x@gmail.com == ab@gmail.com
  return l ? l + '@' + d : '';
}

function parseCode(code) {
  const m = /^VX-([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(String(code || '').replace(/\s+/g, ''));
  if (!m) return null;
  let pay, sig;
  try { pay = Buffer.from(m[1], 'base64url'); sig = Buffer.from(m[2], 'base64url'); } catch (e) { return null; }
  const ok = VERIFY_KEYS.some(k => { try { return crypto.verify('sha256', pay, { key: k, dsaEncoding: 'ieee-p1363' }, sig); } catch (e) { return false; } });
  if (!ok) return null;
  let a; try { a = JSON.parse(pay.toString('utf8')); } catch (e) { return null; }
  if (!Array.isArray(a) || typeof a[0] !== 'string') return null;
  return { id: a[0], mask: +a[1] || 0, coins: +a[2] || 0, lv: +a[3] || 0, exp: +a[4] || 0, dur: Math.max(0, +a[5] || 0), one: a[6] ? 1 : 0 };
}
function adminOk(action, b) {
  const ts = Number(b.ts), id = String(b.id || '');
  if (!id || !isFinite(ts) || Math.abs(Date.now() - ts) > 5 * 60000) return false;
  let sig; try { sig = Buffer.from(String(b.sig || ''), 'base64url'); } catch (e) { return false; }
  const msg = Buffer.from('vxadmin|' + action + '|' + id + '|' + ts);
  return ADMIN_KEYS.some(k => { try { return crypto.verify('sha256', msg, { key: k, dsaEncoding: 'ieee-p1363' }, sig); } catch (e) { return false; } });
}
function blankKey(p) {
  return { id: p.id, mask: p.mask, coins: p.coins, lv: p.lv, dur: p.dur, one: p.one, activatedAt: 0, expiresAt: 0, granted: false, revoked: false, lock: null, devices: {} };
}
function touch(r, dev, b, now) {
  const d = r.devices[dev] || (r.devices[dev] = { first: now, last: now, uses: 0, users: [] });
  d.last = now;
  const name = cleanName(b.name), email = normEmail(b.email);
  if (name || email) {
    let u = d.users.find(x => x.name === name && x.email === email);
    if (!u) { u = { name, email, first: now, last: now }; d.users.push(u); if (d.users.length > 20) d.users.shift(); }
    u.last = now;
  }
  return d;
}
const lockedByOther = (r, dev, now) => r.one && r.lock && r.lock.dev !== dev && now - r.lock.ts < LOCK_MS;
const MSG = {
  revoked: 'Essa key foi desativada pelo dono.',
  expired: 'Essa key expirou.',
  locked: 'Essa key está em uso em outro dispositivo. Feche o jogo nele e tente de novo em até 2 minutos.'
};

/* ---------- ações do jogo ---------- */
async function redeem(b) {
  const p = parseCode(b.code), dev = cleanDev(b.deviceId);
  if (!p) return { status: 400, error: 'Código inválido ou adulterado.' };
  if (!dev) return { status: 400, error: 'Aparelho não identificado.' };
  return withLock('key:' + p.id, async () => {
    const now = Date.now();
    const r = (await store.get('key:' + p.id)) || blankKey(p);
    if (r.revoked) return { status: 403, error: MSG.revoked, reason: 'revoked' };
    if (!r.activatedAt) {
      if (p.exp && now > p.exp) return { status: 410, error: 'Esse código expirou.', reason: 'expired' };
      r.activatedAt = now;
      r.expiresAt = p.dur ? now + p.dur : 0;
    }
    if (r.expiresAt && now >= r.expiresAt) return { status: 410, error: MSG.expired, reason: 'expired' };
    if (lockedByOther(r, dev, now)) return { status: 409, error: MSG.locked, reason: 'locked' };
    if (r.one) r.lock = { dev, ts: now };
    const d = touch(r, dev, b, now); d.uses++;
    const leased = !!(p.dur || p.one);
    let grant = true;
    if (leased) { grant = !r.granted; r.granted = true; }   // moedas/níveis de key com tempo só na 1ª ativação
    await store.set('key:' + p.id, r);
    return { ok: true, grant, leased, expiresAt: r.expiresAt, activatedAt: r.activatedAt, serverNow: now, mask: p.mask, coins: p.coins, lv: p.lv };
  });
}
async function ping(b) {
  const id = String(b.id || ''), dev = cleanDev(b.deviceId);
  if (!id || !dev) return { status: 400, error: 'Pedido inválido.' };
  return withLock('key:' + id, async () => {
    const now = Date.now();
    const r = await store.get('key:' + id);
    if (!r) return { status: 404, ok: false, reason: 'unknown', error: 'Key desconhecida.' };
    if (r.revoked) return { status: 403, ok: false, reason: 'revoked', error: MSG.revoked };
    if (r.expiresAt && now >= r.expiresAt) return { status: 410, ok: false, reason: 'expired', error: MSG.expired };
    if (lockedByOther(r, dev, now)) return { status: 409, ok: false, reason: 'locked', error: MSG.locked };
    if (r.one) r.lock = { dev, ts: now };
    touch(r, dev, b, now);
    await store.set('key:' + id, r);
    return { ok: true, expiresAt: r.expiresAt, serverNow: now };
  });
}
async function release(b) {
  const id = String(b.id || ''), dev = cleanDev(b.deviceId);
  if (!id || !dev) return { status: 400, error: 'Pedido inválido.' };
  return withLock('key:' + id, async () => {
    const r = await store.get('key:' + id);
    if (r && r.lock && r.lock.dev === dev) { r.lock = null; await store.set('key:' + id, r); }
    return { ok: true };
  });
}

/* ---------- ações do dono (assinadas com a chave do painel) ---------- */
function view(r, now) {
  const state = r.revoked ? 'revoked' : !r.activatedAt ? 'unused' : (r.expiresAt && now >= r.expiresAt) ? 'expired' : 'active';
  const devices = Object.keys(r.devices).map(k => {
    const d = r.devices[k];
    return { id: k, first: d.first, last: d.last, uses: d.uses, users: d.users, inUse: state === 'active' && !!(r.lock && r.lock.dev === k && now - r.lock.ts < LOCK_MS) };
  }).sort((a, b) => a.first - b.first);
  return { ok: true, found: true, id: r.id, state, activatedAt: r.activatedAt, expiresAt: r.expiresAt, dur: r.dur, one: !!r.one, revoked: !!r.revoked, devices, serverNow: now };
}
async function admin(action, b) {
  if (!adminOk(action, b)) return { status: 401, error: 'Assinatura do dono inválida (entre de novo no painel).' };
  const id = String(b.id);
  return withLock('key:' + id, async () => {
    const now = Date.now();
    const r = await store.get('key:' + id);
    if (!r) return { ok: true, found: false, serverNow: now };
    if (action === 'revoke') { r.revoked = !!b.on; if (r.revoked) r.lock = null; await store.set('key:' + id, r); }
    if (action === 'release') { r.lock = null; await store.set('key:' + id, r); }
    return view(r, now);
  });
}

/* ---------- contas por e-mail ---------- */
async function acctSave(b) {
  const email = normEmail(b.email), name = cleanName(b.name), dev = cleanDev(b.deviceId);
  if (!email) return { status: 400, error: 'E-mail inválido.' };
  if (typeof b.save !== 'string' || b.save.length > MAX_SAVE) return { status: 400, error: 'Save inválido ou grande demais.' };
  try { const o = JSON.parse(b.save); if (!o || typeof o !== 'object') throw 0; } catch (e) { return { status: 400, error: 'Save inválido.' }; }
  return withLock('acct:' + email, async () => {
    const now = Date.now();
    let a = await store.get('acct:' + email);
    if (a && !b.force && Number(b.baseRev) !== a.rev && a.dev !== dev) return { status: 409, error: 'conflict', rev: a.rev, name: a.name, updatedAt: a.updatedAt };
    if (!a) a = { email, rev: 0, created: now };
    a.save = b.save; a.sig = String(b.sig || '').slice(0, 100); a.name = name || a.name || ''; a.rev++; a.updatedAt = now; a.dev = dev;
    await store.set('acct:' + email, a);
    return { ok: true, rev: a.rev, name: a.name, updatedAt: now };
  });
}
async function acctLoad(b) {
  const email = normEmail(b.email);
  if (!email) return { status: 400, error: 'E-mail inválido.' };
  const a = await store.get('acct:' + email);
  if (!a) return { status: 404, error: 'Nenhuma conta encontrada com esse e-mail.' };
  return { ok: true, name: a.name, save: a.save, sig: a.sig || '', rev: a.rev, updatedAt: a.updatedAt };
}

/* ---------- CONFIGURAÇÃO PÚBLICA (o dono muda no painel, o jogo de todo mundo lê) ---------- */
const CFG_MAX = 200000;
async function getConfig() {
  const c = await store.get('cfg');
  return c ? { ok: true, rev: c.rev, updatedAt: c.updatedAt, cfg: c.cfg } : { ok: true, rev: 0, updatedAt: 0, cfg: {} };
}
async function setConfig(b) {
  if (!adminOk('config-set', b)) return { status: 401, error: 'Assinatura do dono inválida (entre de novo no painel).' };
  const str = typeof b.cfgStr === 'string' ? b.cfgStr : '';
  if (!str || str.length > CFG_MAX) return { status: 400, error: 'Configuração vazia ou grande demais.' };
  if (crypto.createHash('sha256').update(str).digest('hex') !== String(b.id)) return { status: 400, error: 'O conteúdo não confere com a assinatura.' };
  let cfg; try { cfg = JSON.parse(str); } catch (e) { return { status: 400, error: 'Configuração inválida.' }; }
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return { status: 400, error: 'Configuração inválida.' };
  return withLock('cfg', async () => {
    const rev = Date.now();
    await store.set('cfg', { rev, updatedAt: rev, cfg });
    return { ok: true, rev };
  });
}

/* ---------- RANK (jogadores) ---------- */
const PLAYERS_MAX = 8000;
const num = (v, max) => { v = Number(v); return isFinite(v) && v >= 0 ? Math.min(v, max) : 0; };
async function rankSubmit(b) {
  const email = normEmail(b.email);
  if (!email) return { status: 400, error: 'Conta necessária.' };
  const name = cleanName(b.name) || email.split('@')[0].slice(0, 20);
  return withLock('players', async () => {
    const all = (await store.get('players')) || {};
    all[email] = { n: name, t: num(b.time, 1e9), c: num(b.coins, 1e12), l: num(b.level, 1e6), u: Date.now() };
    const keys = Object.keys(all);
    if (keys.length > PLAYERS_MAX) {
      keys.sort((x, y) => all[x].u - all[y].u);
      for (const k of keys.slice(0, keys.length - PLAYERS_MAX)) delete all[k];
    }
    await store.set('players', all);
    return { ok: true };
  });
}

/* ---------- GUILDAS ---------- */
const GMAX = 50;
const gNeed = l => Math.round(400 * Math.pow(l, 1.35));
function gLevel(xp) { let l = 1, s = 0; while (l < GMAX && xp >= s + gNeed(l)) { s += gNeed(l); l++; } return l; }
const midOf = email => crypto.createHash('sha1').update(email).digest('hex').slice(0, 10);
const nameOK = n => /^[\p{L}\p{N} _\-]{3,16}$/u.test(n) && n.trim().length >= 3;
const cleanLogo = l => {
  l = l && typeof l === 'object' ? l : {};
  const ic = String(l.ic || '🛡️').slice(0, 8), col = /^#[0-9a-fA-F]{6}$/.test(String(l.col)) ? String(l.col) : '#ffd166';
  return { ic, col };
};
const cleanNote = n => String(n || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 80);
const newGid = all => { const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; for (;;) { let c = ''; for (let i = 0; i < 6; i++) c += A[crypto.randomInt(A.length)]; if (!all[c]) return c; } };
const ACTIVE_MS = 7 * 86400000;
function gActive(g, now) { const n = Object.values(g.members).filter(m => now - m.last < ACTIVE_MS).length; return Math.max(1, n); }
function gView(g, email, now) {
  const me = email ? midOf(email) : '';
  const members = Object.keys(g.members).map(k => { const m = g.members[k]; return { id: k, name: m.name, role: m.role, self: k === me }; })
    .sort((a, b) => (a.role === 'owner' ? -1 : 0) - (b.role === 'owner' ? -1 : 0));
  const mine = g.members[me];
  return { id: g.id, name: g.name, cap: g.cap, priv: !!g.priv, logo: g.logo, notice: g.notice || '', xp: g.xp, level: gLevel(g.xp), active: gActive(g, now), myRole: mine ? mine.role : 'member', members };
}
const findMine = (all, email) => { const me = midOf(email); return Object.values(all).find(g => g.members[me]) || null; };
async function guildOp(op, b) {
  const email = normEmail(b.email);
  if (!email) return { status: 400, error: 'Entre com a sua conta (Gmail) para usar guilda.' };
  const me = midOf(email), name = cleanName(b.name) || email.split('@')[0].slice(0, 20), now = Date.now();
  return withLock('guilds', async () => {
    const all = (await store.get('guilds')) || {};
    let changed = false, out;
    const gid = String(b.gid || '').trim().toUpperCase();
    const g = gid ? all[gid] : null;
    const mem = g ? g.members[me] : null;
    if (op === 'create') {
      if (findMine(all, email)) return { status: 409, error: 'Você já está em uma guilda. Saia dela antes.' };
      const gname = String(b.gname || '').replace(/\s+/g, ' ').trim();
      if (!nameOK(gname)) return { status: 400, error: 'Nome inválido (3 a 16 letras, números, espaço, - ou _).' };
      if (Object.values(all).some(x => x.name.toLowerCase() === gname.toLowerCase())) return { status: 409, error: 'Já existe uma guilda com esse nome.' };
      const id = newGid(all);
      all[id] = { id, name: gname, cap: +b.cap === 20 ? 20 : 15, priv: !!b.priv, logo: cleanLogo(b.logo), notice: '', xp: 0, created: now, members: { [me]: { email, name, role: 'owner', joined: now, last: now, xp: 0 } } };
      changed = true; out = { ok: true, id };
    } else if (op === 'join') {
      if (!g) return { status: 404, error: 'Guilda não encontrada.' };
      const cur = findMine(all, email);
      if (cur && cur.id !== g.id) return { status: 409, error: 'Você já está em outra guilda.' };
      if (!mem) {
        if (Object.keys(g.members).length >= g.cap) return { status: 409, error: 'Guilda cheia.' };
        g.members[me] = { email, name, role: 'member', joined: now, last: now, xp: 0 }; changed = true;
      }
      out = { ok: true, guild: gView(g, email, now) };
    } else if (op === 'leave') {
      if (g && mem) {
        if (mem.role === 'owner') { const dead = g.id; delete all[g.id]; await purgueChat(dead); }
        else delete g.members[me];
        changed = true;
      }
      out = { ok: true };
    } else if (op === 'sync') {
      if (!g || !mem) return { status: 404, error: 'Você não está nessa guilda.' };
      mem.last = now; mem.name = name; changed = true;
      out = Object.assign({ ok: true }, gView(g, email, now));
    } else if (op === 'update') {
      if (!g || !mem || mem.role === 'member') return { status: 403, error: 'Sem permissão.' };
      const pt = b.patch && typeof b.patch === 'object' ? b.patch : {};
      if (pt.notice !== undefined) g.notice = cleanNote(pt.notice);
      if (mem.role === 'owner') { if (pt.logo) g.logo = cleanLogo(pt.logo); if (pt.priv !== undefined) g.priv = !!pt.priv; }
      changed = true; out = { ok: true };
    } else if (op === 'kick') {
      if (!g || !mem || mem.role !== 'owner') return { status: 403, error: 'Só o dono expulsa.' };
      const t = String(b.mid || '');
      if (g.members[t] && g.members[t].role !== 'owner') { delete g.members[t]; changed = true; }
      out = { ok: true };
    } else if (op === 'role') {
      if (!g || !mem || mem.role !== 'owner') return { status: 403, error: 'Só o dono muda cargos.' };
      const t = String(b.mid || ''), r = b.role === 'sub' ? 'sub' : 'member';
      if (g.members[t] && g.members[t].role !== 'owner') { g.members[t].role = r; changed = true; }
      out = { ok: true };
    } else if (op === 'add') {
      if (!g || !mem) return { status: 404, error: 'Você não está nessa guilda.' };
      const x = Math.floor(num(b.xp, 3000));
      if (x > 0) { g.xp += x; mem.xp = (mem.xp || 0) + x; }
      mem.last = now; changed = true;
      out = { ok: true, xp: g.xp };
    } else if (op === 'list') {
      const rows = Object.values(all).filter(x => !x.priv).sort((a, c) => c.xp - a.xp).slice(0, 50)
        .map(x => ({ id: x.id, name: x.name, logo: x.logo, level: gLevel(x.xp), members: Object.keys(x.members).length, cap: x.cap }));
      out = { ok: true, guilds: rows };
    } else return { status: 404, error: 'Ação desconhecida.' };
    if (changed) await store.set('guilds', all);
    return out;
  });
}

/* ---------- BATE-PAPO DA GUILDA ---------- */
const GCHAT_MAX = 120;
const GCHAT_TEXT = 180;
function cleanChatText(s) {
  return String(s == null ? '' : s)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f<>]/g, '')
    .replace(/[ \t]+/g, ' ')
    .trim()
    .slice(0, GCHAT_TEXT);
}
const chatView = (m, me) => ({ s: m.s, t: m.t, name: m.name, role: m.role, text: m.text, self: m.mid === me });
async function purgueChat(gid) {
  try {
    const box = (await store.get('gchat')) || {};
    if (box[gid]) { delete box[gid]; await store.set('gchat', box); }
  } catch (e) { /* sem chat salvo */ }
}
async function guildChat(op, b) {
  const email = normEmail(b.email);
  if (!email) return { status: 400, error: 'Entre com a sua conta (Gmail) para usar o bate-papo.' };
  const me = midOf(email);
  const gid = String(b.gid || '').trim().toUpperCase();
  const all = (await store.get('guilds')) || {};
  const g = all[gid];
  if (!g || !g.members[me]) return { status: 403, error: 'Você não está nessa guilda.' };
  if (op === 'send') {
    const text = cleanChatText(b.text);
    if (!text) return { status: 400, error: 'Mensagem vazia.' };
    return withLock('gchat', async () => {
      const box = (await store.get('gchat')) || {};
      const c = box[gid] && typeof box[gid] === 'object' ? box[gid] : { seq: 0, msgs: [] };
      if (!Array.isArray(c.msgs)) c.msgs = [];
      const mem = g.members[me];
      const msg = { s: (c.seq || 0) + 1, t: Date.now(), mid: me, name: mem.name, role: mem.role, text };
      c.seq = msg.s;
      c.msgs.push(msg);
      if (c.msgs.length > GCHAT_MAX) c.msgs = c.msgs.slice(-GCHAT_MAX);
      box[gid] = c;
      await store.set('gchat', box);
      return { ok: true, seq: c.seq, msg: chatView(msg, me) };
    });
  }
  if (op === 'list') {
    const box = (await store.get('gchat')) || {};
    const c = box[gid] || { seq: 0, msgs: [] };
    const after = Math.max(0, Math.floor(num(b.after, 1e12)));
    const msgs = Array.isArray(c.msgs) ? c.msgs : [];
    const rows = after > 0 ? msgs.filter(m => m.s > after).slice(-60) : msgs.slice(-40);
    return { ok: true, seq: c.seq || 0, chat: rows.map(m => chatView(m, me)) };
  }
  return { status: 404, error: 'Ação desconhecida.' };
}
async function rankTop(b) {
  const email = normEmail(b.email), cat = String(b.cat || 'time');
  if (cat === 'guild') {
    const all = (await store.get('guilds')) || {}, me = email ? midOf(email) : '';
    const rows = Object.values(all).sort((a, c) => c.xp - a.xp).slice(0, 100).map(g => ({ name: g.name, value: g.xp, logo: g.logo, self: !!(me && g.members[me]) }));
    return { ok: true, rows };
  }
  const key = { time: 't', coins: 'c', level: 'l' }[cat];
  if (!key) return { status: 400, error: 'Ranking desconhecido.' };
  const all = (await store.get('players')) || {};
  const rows = Object.keys(all).map(e => ({ name: all[e].n, value: all[e][key], self: e === email })).filter(r => r.value > 0)
    .sort((a, c) => c.value - a.value).slice(0, 100);
  return { ok: true, rows };
}

/* ---------- visão geral do dono: jogadores, tops e guildas ---------- */
async function adminOverview(b) {
  if (!adminOk('overview', b)) return { status: 401, error: 'Assinatura do dono inválida (entre de novo no painel).' };
  const players = (await store.get('players')) || {}, guilds = (await store.get('guilds')) || {}, now = Date.now();
  const keys = Object.keys(players);
  const top = {};
  for (const [cat, k] of [['time', 't'], ['coins', 'c'], ['level', 'l']]) {
    top[cat] = keys.map(e => ({ name: players[e].n, email: e, value: players[e][k] })).filter(r => r.value > 0).sort((a, c) => c.value - a.value).slice(0, 10);
  }
  const gl = Object.values(guilds).sort((a, c) => c.xp - a.xp).slice(0, 200).map(g => ({
    id: g.id, name: g.name, logo: g.logo, priv: !!g.priv, cap: g.cap, xp: g.xp, level: gLevel(g.xp), created: g.created, notice: g.notice || '', active: gActive(g, now),
    members: Object.values(g.members).sort((a, c) => (a.role === 'owner' ? -1 : 0) - (c.role === 'owner' ? -1 : 0)).map(m => ({ name: m.name, email: m.email, role: m.role, last: m.last, xp: m.xp || 0 }))
  }));
  return { ok: true, serverNow: now, players: keys.length, guildCount: Object.keys(guilds).length, top, guilds: gl };
}
async function adminGuildDel(b) {
  if (!adminOk('guild-del', b)) return { status: 401, error: 'Assinatura do dono inválida (entre de novo no painel).' };
  const gid = String(b.id || '').toUpperCase();
  return withLock('guilds', async () => {
    const all = (await store.get('guilds')) || {};
    if (!all[gid]) return { ok: true, found: false };
    delete all[gid]; await store.set('guilds', all);
    await purgueChat(gid);
    return { ok: true, found: true };
  });
}

/* ---------- HTTP ---------- */
const hits = new Map();
function limited(ip) {
  const now = Date.now(), h = (hits.get(ip) || []).filter(t => now - t < 60000);
  h.push(now); hits.set(ip, h);
  if (hits.size > 5000) for (const [k, v] of hits) if (!v.length || now - v[v.length - 1] > 60000) hits.delete(k);
  return h.length > 90;
}
function readBody(req) {
  if (req.body && typeof req.body === 'object') return Promise.resolve(req.body);
  return new Promise(resolve => {
    let n = 0; const chunks = [];
    req.on('data', c => { n += c.length; if (n > MAX_BODY) { req.destroy(); resolve(null); } else chunks.push(c); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch (e) { resolve(null); } });
    req.on('error', () => resolve(null));
  });
}
const ROUTES = {
  'redeem': redeem, 'ping': ping, 'release': release,
  'account/save': acctSave, 'account/load': acctLoad,
  'admin/inspect': b => admin('inspect', b), 'admin/revoke': b => admin('revoke', b), 'admin/release': b => admin('release', b),
  'config': () => getConfig(), 'admin/config-set': setConfig,
  'rank/submit': rankSubmit, 'rank/top': rankTop,
  'guild/create': b => guildOp('create', b),
  'guild/chat/send': b => guildChat('send', b), 'guild/chat/list': b => guildChat('list', b),
  'guild/join': b => guildOp('join', b), 'guild/leave': b => guildOp('leave', b), 'guild/sync': b => guildOp('sync', b),
  'guild/update': b => guildOp('update', b), 'guild/kick': b => guildOp('kick', b), 'guild/role': b => guildOp('role', b),
  'guild/list': b => guildOp('list', b), 'guild/add': b => guildOp('add', b),
  'admin/overview': adminOverview, 'admin/guild-del': adminGuildDel
};

module.exports = function vortexKeys() {
  return async function (req, res, next) {
    const url = (req.originalUrl || req.url || '').split('?')[0];
    if (!url.startsWith('/api/vx/')) return next && next();
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Cache-Control', 'no-store');
    const send = (code, o) => { res.statusCode = code; res.setHeader('Content-Type', 'application/json; charset=utf-8'); res.end(JSON.stringify(o)); };
    if (req.method === 'OPTIONS') { res.statusCode = 204; return res.end(); }
    const route = url.slice('/api/vx/'.length).replace(/\/+$/, '');
    if (route === 'health') return send(200, { ok: true, store: store.kind, now: Date.now() });
    const fn = ROUTES[route];
    if (!fn || (req.method !== 'POST' && !(route === 'config' && req.method === 'GET'))) return send(404, { ok: false, error: 'Rota não encontrada.' });
    const ip = String(req.headers['x-forwarded-for'] || (req.socket && req.socket.remoteAddress) || '').split(',')[0].trim();
    if (limited(ip)) return send(429, { ok: false, error: 'Muitas tentativas. Aguarde um minuto.' });
    const b = req.method === 'GET' ? {} : await readBody(req);
    if (!b || typeof b !== 'object') return send(400, { ok: false, error: 'Pedido inválido.' });
    try {
      const out = await fn(b);
      const code = out.status || 200; delete out.status;
      if (code >= 400 && out.ok === undefined) out.ok = false;
      send(code, out);
    } catch (e) {
      console.error('[vortex-keys]', route, e && e.message);
      send(500, { ok: false, error: 'Erro no servidor.' });
    }
  };
};
module.exports.ready = store.ready;
module.exports._test = { parseCode, normEmail };
