'use strict';
/* VORTEX vault — snapshot do store JSON num repositório privado do GitHub.
   O disco do Render free é efêmero (some a cada deploy/restart). Aqui o
   GitHub vira o disco real: carrega no boot e salva com debounce a cada write.
   Ativação: VX_GITHUB_REPO=owner/repo  VX_GITHUB_TOKEN=...  (branch/path opcionais)
   Sem as duas variáveis o módulo fica inerte e o store local continua como antes. */

const REPO = String(process.env.VX_GITHUB_REPO || '').trim();
const TOKEN = String(process.env.VX_GITHUB_TOKEN || '').trim();
const BRANCH = String(process.env.VX_GITHUB_BRANCH || 'main').trim() || 'main';
const BASE_PATH = String(process.env.VX_GITHUB_PATH || 'data').trim().replace(/^\/+|\/+$/g, '') || 'data';
const API = 'https://api.github.com';
const ENABLED = !!(REPO && TOKEN);

async function gh(method, p, body) {
  const r = await fetch(API + p, {
    method,
    headers: {
      Authorization: 'Bearer ' + TOKEN,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'vortex-vault',
      'Content-Type': 'application/json'
    },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  if (method === 'GET' && r.status === 404) return null;
  if (!r.ok) {
    const t = await r.text().catch(() => '');
    throw new Error('github ' + r.status + ' ' + t.slice(0, 180));
  }
  if (r.status === 204) return null;
  return r.json();
}

function createVault(name) {
  if (!ENABLED) {
    return { enabled: false, load: async () => null, save: () => {}, kind: null };
  }
  const path = BASE_PATH + '/' + name + '.json';
  const url = '/repos/' + REPO + '/contents/' + path.split('/').map(encodeURIComponent).join('/');
  let sha = null;
  let timer = null;
  let writing = null;
  let dirty = false;

  async function read() {
    const j = await gh('GET', url + '?ref=' + encodeURIComponent(BRANCH));
    if (!j || !j.content) return null;
    sha = j.sha;
    try { return JSON.parse(Buffer.from(j.content, 'base64').toString('utf8')); }
    catch (e) { return null; }
  }

  async function put(obj) {
    const body = {
      message: 'vault: ' + name + ' ' + new Date().toISOString(),
      content: Buffer.from(JSON.stringify(obj)).toString('base64'),
      branch: BRANCH
    };
    if (sha) body.sha = sha;
    const j = await gh('PUT', url, body);
    if (j && j.content && j.content.sha) sha = j.content.sha;
  }

  async function write(obj) {
    for (let attempt = 0; attempt < 3; attempt++) {
      try { return await put(obj); }
      catch (e) {
        console.error('[vortex-vault] ' + name + ' tentativa ' + (attempt + 1) + ': ' + e.message);
        try { await read(); } catch (_) { /* segue */ }
      }
    }
    console.error('[vortex-vault] ' + name + ': desisti de salvar neste ciclo');
  }

  function save(obj) {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      if (writing) { dirty = true; return; }
      writing = write(obj).finally(() => {
        writing = null;
        if (dirty) { dirty = false; save(obj); }
      });
    }, 1200);
    if (timer.unref) timer.unref();
  }

  const ready = read().catch(e => {
    console.error('[vortex-vault] ' + name + ' load: ' + e.message);
    return null;
  });

  return { enabled: true, load: () => ready, save, kind: 'github', path };
}

module.exports = { createVault, ENABLED: ENABLED, REPO: REPO };
