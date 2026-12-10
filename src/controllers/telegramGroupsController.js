// Controller dos grupos monitorados pelo geekpromo-auto (listener MTProto).
//
// Fonte da verdade em disco:
//   /root/Geekloko/geekpromo-auto/data/groups.json     ← lista + estado ativo/inativo
//   /root/Geekloko/geekpromo-auto/data/groups.refresh  ← pedido de refresh de metadata (o server.js consome e apaga)
//   /root/Geekloko/geekpromo-auto/data/avatars/*.jpg   ← fotos dos grupos (baixadas via MTProto)
//
// Este controller NÃO abre porta nova nem faz chamada de rede: mesmo padrão do pipelineController,
// tudo é I/O em arquivos no mesmo host. Toggle/list roda em ms; refresh é assíncrono (server.js
// vê o pedido no próximo tick, chama o Telegram e regrava groups.json).
//
// Ativar/desativar um grupo aqui NÃO toca em pipeline.lock, mode, nem no ctl.sh — só muda
// quais grupos o listener escuta.

import fs from 'node:fs';
import path from 'node:path';

const DATA_DIR = process.env.GEEKAUTO_DATA_DIR || '/root/Geekloko/geekpromo-auto/data';
const GROUPS_FILE = path.join(DATA_DIR, 'groups.json');
const REFRESH_FILE = path.join(DATA_DIR, 'groups.refresh');
const CAPTURE_FILE = path.join(DATA_DIR, 'telegram-capture.json');
const AVATARS_DIR = path.join(DATA_DIR, 'avatars');

// Base do processo geekauto (listener MTProto) — único com sessão Telegram viva.
// Usado só pelas ações de resolve/entrar/sair, que precisam falar com o Telegram de verdade.
const GEEKAUTO_BASE_URL = process.env.GEEKAUTO_BASE_URL || 'http://127.0.0.1:3010/geekauto';

const USERNAME_RE = /^[a-zA-Z0-9_]{3,64}$/;

// Chaves canônicas de loja usadas pelo filtro por canal. Precisa bater 1:1 com o
// que o worker/scheduler resolve como "loja efetiva" (ver isBlockedByChannelFilter
// em pipeline/scheduler.js). Ordem = ordem de exibição no dialog do front.
export const STORE_FILTER_KEYS = [
  'amazon',
  'mercado_livre',
  'shopee',
  'magazine',
  'aliexpress',
  'awin:nike',
  'awin:asics',
  'awin:centauro',
  'awin:samsung',
  'awin:kabum',
];
const STORE_FILTER_KEY_SET = new Set(STORE_FILTER_KEYS);
export const ROUTING_DESTINATIONS = ['site', 'telegram', 'whatsapp'];
const ROUTING_DEST_SET = new Set(ROUTING_DESTINATIONS);

// Valida e sanitiza o objeto `routing` contra allow-list estrita de destinos e lojas.
export function validateRoutingPayload(routing) {
  if (!routing || typeof routing !== 'object' || Array.isArray(routing)) {
    return { error: 'routing deve ser objeto' };
  }
  const clean = {};
  for (const [dest, cfg] of Object.entries(routing)) {
    if (!ROUTING_DEST_SET.has(dest)) {
      return { error: `destino desconhecido: ${dest}` };
    }
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) {
      return { error: `routing.${dest} deve ser objeto` };
    }
    if (typeof cfg.enabled !== 'boolean') {
      return { error: `routing.${dest}.enabled deve ser boolean` };
    }
    const cleanStores = {};
    if (cfg.stores !== undefined) {
      if (!cfg.stores || typeof cfg.stores !== 'object' || Array.isArray(cfg.stores)) {
        return { error: `routing.${dest}.stores deve ser objeto` };
      }
      for (const [k, v] of Object.entries(cfg.stores)) {
        if (!STORE_FILTER_KEY_SET.has(k)) {
          return { error: `loja desconhecida em ${dest}: ${k}` };
        }
        if (typeof v !== 'boolean') {
          return { error: `routing.${dest}.stores.${k} deve ser boolean` };
        }
        cleanStores[k] = v;
      }
    }
    clean[dest] = { enabled: cfg.enabled, stores: cleanStores };
  }
  for (const dest of ROUTING_DESTINATIONS) {
    if (!clean[dest]) {
      return { error: `destino obrigatório ausente: ${dest}` };
    }
  }
  return { clean };
}

function readGroups() {
  try {
    const raw = fs.readFileSync(GROUPS_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed.groups)) return { updated_at: null, groups: [] };
    return parsed;
  } catch {
    return { updated_at: null, groups: [] };
  }
}

function writeGroups(groups) {
  const out = { updated_at: new Date().toISOString(), groups };
  const tmp = GROUPS_FILE + '.tmp';
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify(out, null, 2));
  fs.renameSync(tmp, GROUPS_FILE);
  return out;
}

function requestRefresh(usernames) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(
    REFRESH_FILE,
    JSON.stringify({ usernames, requested_at: new Date().toISOString() }, null, 2)
  );
}

// GET /api/admin/telegram-groups
export const listGroups = (req, res) => {
  const data = readGroups();
  return res.json({ success: true, data });
};

function readCapture() {
  try {
    return { enabled: JSON.parse(fs.readFileSync(CAPTURE_FILE, 'utf8')).enabled !== false };
  } catch {
    return { enabled: true };
  }
}

// GET /api/admin/telegram-groups/capture
export const getCapture = (req, res) => res.json({ success: true, data: readCapture() });

// PUT /api/admin/telegram-groups/capture  { enabled: bool }
// Chave geral: o listener para de ler tudo, sem mexer no ativo/inativo de cada grupo.
// resumed_at faz o listener ignorar o que foi postado enquanto ela estava desligada.
export const setCapture = (req, res) => {
  const { enabled } = req.body || {};
  if (typeof enabled !== 'boolean') {
    return res.status(400).json({ success: false, error: 'enabled deve ser boolean' });
  }
  const now = new Date().toISOString();
  const tmp = CAPTURE_FILE + '.tmp';
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify({ enabled, updated_at: now, resumed_at: enabled ? now : null }, null, 2));
  fs.renameSync(tmp, CAPTURE_FILE);
  console.log(`[TG-GROUPS] captação geral → ${enabled ? 'LIGADA' : 'DESLIGADA'} por ${req.admin?.email || 'admin'}`);
  return res.json({ success: true, data: { enabled } });
};

// POST /api/admin/telegram-groups/:username/toggle  { active: bool }
export const toggleGroup = (req, res) => {
  const { username } = req.params;
  const { active } = req.body || {};
  if (!USERNAME_RE.test(username)) {
    return res.status(400).json({ success: false, error: 'username inválido' });
  }
  if (typeof active !== 'boolean') {
    return res.status(400).json({ success: false, error: 'active deve ser boolean' });
  }
  const data = readGroups();
  const entry = data.groups.find((g) => g.username === username);
  if (!entry) {
    return res.status(404).json({ success: false, error: 'grupo não encontrado' });
  }
  entry.active = active;
  const saved = writeGroups(data.groups);
  console.log(`[TG-GROUPS] ${username} → ${active ? 'ATIVO' : 'INATIVO'} por ${req.admin?.email || 'admin'}`);
  return res.json({ success: true, data: saved });
};

// POST /api/admin/telegram-groups/refresh  { usernames?: string[] }
// Sem body → refresh de todos os grupos conhecidos.
export const refreshGroups = (req, res) => {
  const data = readGroups();
  let usernames = req.body?.usernames;
  if (!Array.isArray(usernames) || usernames.length === 0) {
    usernames = data.groups.map((g) => g.username);
  }
  const invalid = usernames.filter((u) => !USERNAME_RE.test(u));
  if (invalid.length) {
    return res.status(400).json({ success: false, error: `username(s) inválido(s): ${invalid.join(', ')}` });
  }
  const known = new Set(data.groups.map((g) => g.username));
  const unknown = usernames.filter((u) => !known.has(u));
  if (unknown.length) {
    return res.status(404).json({ success: false, error: `desconhecido(s): ${unknown.join(', ')}` });
  }
  requestRefresh(usernames);
  return res.json({ success: true, data: { queued: usernames } });
};

async function proxyToGeekauto(pathname, body) {
  const res = await fetch(`${GEEKAUTO_BASE_URL}${pathname}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  let json;
  try { json = await res.json(); } catch { json = null; }
  return { status: res.status, json };
}

// POST /api/admin/telegram-groups/resolve  { input }
// Só consulta o Telegram (link, @user ou username puro) — não entra em nada ainda.
export const resolveGroup = async (req, res) => {
  const input = req.body?.input;
  if (!input || typeof input !== 'string') {
    return res.status(400).json({ success: false, error: 'informe o link ou @username' });
  }
  try {
    const { status, json } = await proxyToGeekauto('/groups/resolve', { input });
    return res.status(status).json(json || { success: false, error: 'sem resposta do listener' });
  } catch (err) {
    return res.status(502).json({ success: false, error: 'listener do Telegram indisponível' });
  }
};

// POST /api/admin/telegram-groups/join  { username }
// Entra no canal de verdade e adiciona na lista, sempre inativo por padrão.
export const joinGroup = async (req, res) => {
  const username = req.body?.username;
  if (!username || typeof username !== 'string') {
    return res.status(400).json({ success: false, error: 'informe o username do canal' });
  }
  try {
    const { status, json } = await proxyToGeekauto('/groups/join', { username });
    if (json?.success) {
      console.log(`[TG-GROUPS] entrou em ${username} por ${req.admin?.email || 'admin'}`);
    }
    return res.status(status).json(json || { success: false, error: 'sem resposta do listener' });
  } catch (err) {
    return res.status(502).json({ success: false, error: 'listener do Telegram indisponível' });
  }
};

// DELETE /api/admin/telegram-groups/:username
// Sai do canal de verdade e remove da lista.
export const leaveGroup = async (req, res) => {
  const { username } = req.params;
  if (!USERNAME_RE.test(username)) {
    return res.status(400).json({ success: false, error: 'username inválido' });
  }
  try {
    const { status, json } = await proxyToGeekauto('/groups/leave', { username });
    if (json?.success) {
      console.log(`[TG-GROUPS] saiu de ${username} por ${req.admin?.email || 'admin'}`);
    }
    return res.status(status).json(json || { success: false, error: 'sem resposta do listener' });
  } catch (err) {
    return res.status(502).json({ success: false, error: 'listener do Telegram indisponível' });
  }
};

// PUT /api/admin/telegram-groups/:username/store-filters
// Body: { storeFilters: Record<string, boolean> }
// Ausência de uma chave = permitido (default seguro). Só chaves conhecidas passam.
export const updateStoreFilters = (req, res) => {
  const { username } = req.params;
  const { storeFilters } = req.body || {};
  if (!USERNAME_RE.test(username)) {
    return res.status(400).json({ success: false, error: 'username inválido' });
  }
  if (!storeFilters || typeof storeFilters !== 'object' || Array.isArray(storeFilters)) {
    return res.status(400).json({ success: false, error: 'storeFilters deve ser objeto' });
  }
  const clean = {};
  for (const [k, v] of Object.entries(storeFilters)) {
    if (!STORE_FILTER_KEY_SET.has(k)) {
      return res.status(400).json({ success: false, error: `loja desconhecida: ${k}` });
    }
    if (typeof v !== 'boolean') {
      return res.status(400).json({ success: false, error: `storeFilters.${k} deve ser boolean` });
    }
    clean[k] = v;
  }
  const data = readGroups();
  const entry = data.groups.find((g) => g.username === username);
  if (!entry) {
    return res.status(404).json({ success: false, error: 'grupo não encontrado' });
  }
  entry.storeFilters = clean;
  const saved = writeGroups(data.groups);
  const blocked = Object.entries(clean).filter(([, v]) => v === false).map(([k]) => k);
  console.log(`[TG-GROUPS] ${username} storeFilters bloqueadas=[${blocked.join(',')}] por ${req.admin?.email || 'admin'}`);
  return res.json({ success: true, data: saved });
};

// PUT /api/admin/telegram-groups/:username/routing
// Body: { routing: { site, telegram, whatsapp } }
export const updateRouting = (req, res) => {
  const { username } = req.params;
  if (!USERNAME_RE.test(username)) {
    return res.status(400).json({ success: false, error: 'username inválido' });
  }
  const { clean, error } = validateRoutingPayload(req.body?.routing);
  if (error) {
    return res.status(400).json({ success: false, error });
  }
  const data = readGroups();
  const entry = data.groups.find((g) => g.username === username);
  if (!entry) {
    return res.status(404).json({ success: false, error: 'grupo não encontrado' });
  }
  entry.routing = clean;
  const saved = writeGroups(data.groups);
  const summary = ROUTING_DESTINATIONS.map((d) => {
    const c = clean[d];
    if (!c.enabled) return `${d}=off`;
    const on = STORE_FILTER_KEYS.filter((k) => c.stores[k] !== false).length;
    return `${d}=${on}/${STORE_FILTER_KEYS.length}`;
  }).join(' ');
  console.log(`[TG-GROUPS] ${username} routing [${summary}] por ${req.admin?.email || 'admin'}`);
  return res.json({ success: true, data: saved });
};

// GET /api/admin/telegram-groups/:username/avatar
// Serve a foto do grupo do cache local. 404 se não houver.
export const getAvatar = (req, res) => {
  const { username } = req.params;
  if (!USERNAME_RE.test(username)) return res.status(400).send('username inválido');
  const p = path.join(AVATARS_DIR, `${username}.jpg`);
  if (!fs.existsSync(p)) return res.status(404).send('sem foto');
  res.set('Cache-Control', 'private, max-age=60');
  return res.sendFile(p);
};
