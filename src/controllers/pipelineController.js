// Controller do pipeline do geekpromo-auto. Serve para o painel admin
// ligar/desligar o worker, mudar entre dry-run/live e ler logs/estado.
//
// Não expõe nada além do que o admin já autenticado pode ver ou fazer:
// tudo aqui é protegido por requireAdmin no roteador.
//
// A comunicação com o worker é 100% por arquivos em disco no mesmo host
// (o worker roda em /root/Geekloko/geekpromo-auto/). Não abre nenhuma
// porta nova, não faz chamada de rede.

import fs from 'node:fs';
import path from 'node:path';
import Category from '../models/Category.js';

// Caminho absoluto pro data/ do geekpromo-auto. Fica fora deste repo.
const DATA_DIR = process.env.GEEKAUTO_DATA_DIR || '/root/Geekloko/geekpromo-auto/data';

const P = {
  lock: path.join(DATA_DIR, 'pipeline.lock'),
  mode: path.join(DATA_DIR, 'pipeline.mode'),
  stats: path.join(DATA_DIR, 'stats.json'),
  circuit: path.join(DATA_DIR, 'circuit.json'),
  failed: path.join(DATA_DIR, 'failed.jsonl'),
  dryRun: path.join(DATA_DIR, 'dry-run.jsonl'),
  published: path.join(DATA_DIR, 'published.json'),
  dedupSkipped: path.join(DATA_DIR, 'dedup-skipped.jsonl'),
  recentPublished: path.join(DATA_DIR, 'recent-published.jsonl'),
  // Presença deste arquivo desliga o post no Telegram, mesmo com POST_TO_TELEGRAM=true.
  // Toggle provisório do admin — override em runtime, sem alterar env.
  telegramOff: path.join(DATA_DIR, 'telegram.disabled'),
  // Allowlist de categorias autorizadas a virar post. Ver getCategoriesPublish.
  categoriesPublish: path.join(DATA_DIR, 'categories-publish.json'),
  // Janelas de deduplicação (horas) — lido em runtime por dedup.js/coupon-flow.js.
  dedupConfig: path.join(DATA_DIR, 'dedup-config.json'),
  // Filtro de mensagens: frases que, se contidas na msg, barram antes da IA.
  // Lido em runtime por pipeline/message-block-filter.js (cache por mtime).
  blockFilters: path.join(DATA_DIR, 'message-block-filters.json'),
  // Fontes do relatório "Fluxo de Mensagens" (últimos 7 dias).
  messages: path.join(DATA_DIR, 'messages.jsonl'),        // tudo que CHEGOU dos canais
  skipsDetail: path.join(DATA_DIR, 'skips-detail.jsonl'),  // barradas/puladas/duplicadas c/ motivo
  couponsSkipped: path.join(DATA_DIR, 'coupons-skipped.jsonl'), // dedup de cupom
  couponsRecent: path.join(DATA_DIR, 'coupons-recent.jsonl'),   // cupons PUBLICADOS
  scheduled: path.join(DATA_DIR, 'scheduled-publish.jsonl'), // fila viva do dispatcher
  imagesDir: path.join(DATA_DIR, 'images'),               // fotos cruas do Telegram
  // Templates editáveis das mensagens do Telegram.
  //   msgTemplatesDefaults → espelho dos DEFAULTS, escrito pelo pipeline (só leitura aqui)
  //   msgTemplates         → overrides do admin (lido pelo pipeline em runtime, cache por mtime)
  msgTemplatesDefaults: path.join(DATA_DIR, 'message-templates.defaults.json'),
  msgTemplates: path.join(DATA_DIR, 'message-templates.json'),
  // Toggle runtime das instruções nas mensagens (Telegram / WhatsApp). Default: false / false.
  msgInstructions: path.join(DATA_DIR, 'message-instructions.json'),
  // Marca d'água / instrução invisível zero-width nas mensagens (Telegram / WhatsApp).
  msgWatermark: path.join(DATA_DIR, 'message-watermark.json'),
  // Bloco de frases + link da categoria no final das mensagens (Telegram / WhatsApp).
  msgCategoryCta: path.join(DATA_DIR, 'message-category-cta.json'),
};

function safeReadJson(p, fallback) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return fallback; }
}

function tailLines(p, limit) {
  try {
    const text = fs.readFileSync(p, 'utf8').trim();
    if (!text) return [];
    const lines = text.split('\n');
    return lines.slice(-limit).map((l) => { try { return JSON.parse(l); } catch { return { raw: l }; } });
  } catch { return []; }
}

// GET /api/admin/pipeline/status
export const getStatus = (req, res) => {
  const enabled = fs.existsSync(P.lock);
  let mode = 'off';
  if (enabled) {
    try { mode = fs.readFileSync(P.mode, 'utf8').trim() === 'live' ? 'live' : 'dry-run'; }
    catch { mode = 'dry-run'; }
  }
  const stats = safeReadJson(P.stats, { day: new Date().toISOString().slice(0, 10), processed: 0, published: 0, skipped: 0, blocked: 0, failed: 0, ai_tokens_in: 0, ai_tokens_out: 0 });
  const circuit = safeReadJson(P.circuit, { fails: 0, openedAt: null });
  const publishedCount = Object.keys(safeReadJson(P.published, {})).length;
  const telegram_enabled = !fs.existsSync(P.telegramOff);

  return res.json({
    success: true,
    data: { enabled, mode, stats, circuit, published_total: publishedCount, telegram_enabled },
  });
};

// POST /api/admin/pipeline/telegram  { enabled: bool }
// Ativa/desativa o post no Telegram em runtime.
// Cria/remove o flag data/telegram.disabled — o worker olha por mensagem.
export const setTelegramEnabled = (req, res) => {
  const { enabled } = req.body || {};
  if (typeof enabled !== 'boolean') {
    return res.status(400).json({ success: false, error: 'enabled deve ser boolean' });
  }
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    if (enabled) {
      if (fs.existsSync(P.telegramOff)) fs.unlinkSync(P.telegramOff);
    } else {
      fs.writeFileSync(P.telegramOff, '');
    }
    console.log(`[PIPELINE] telegram=${enabled ? 'ON' : 'OFF'} por ${req.admin?.email || 'admin'}`);
    return res.json({ success: true, data: { telegram_enabled: enabled } });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
};

// POST /api/admin/pipeline/start
// Cria pipeline.lock (sempre reseta modo para dry-run).
export const start = (req, res) => {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(P.lock, '');
    fs.writeFileSync(P.mode, 'dry-run\n');
    console.log(`[PIPELINE] START solicitado por ${req.admin?.email || 'admin'}`);
    return res.json({ success: true, data: { enabled: true, mode: 'dry-run' } });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
};

// POST /api/admin/pipeline/stop
export const stop = (req, res) => {
  try {
    if (fs.existsSync(P.lock)) fs.unlinkSync(P.lock);
    console.log(`[PIPELINE] STOP solicitado por ${req.admin?.email || 'admin'}`);
    return res.json({ success: true, data: { enabled: false } });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
};

// POST /api/admin/pipeline/mode  { mode: "dry-run"|"live" }
export const setMode = (req, res) => {
  const { mode } = req.body || {};
  if (!['dry-run', 'live'].includes(mode)) {
    return res.status(400).json({ success: false, error: 'mode deve ser "dry-run" ou "live"' });
  }
  if (!fs.existsSync(P.lock)) {
    return res.status(400).json({ success: false, error: 'pipeline está desligado — use /start antes' });
  }
  try {
    fs.writeFileSync(P.mode, mode + '\n');
    console.log(`[PIPELINE] modo=${mode} por ${req.admin?.email || 'admin'}`);
    return res.json({ success: true, data: { mode } });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
};

// GET /api/admin/pipeline/dry-run?limit=20
export const dryRunLog = (req, res) => {
  const limit = Math.min(200, parseInt(req.query.limit, 10) || 20);
  return res.json({ success: true, data: tailLines(P.dryRun, limit) });
};

// GET /api/admin/pipeline/failed?limit=20
export const failedLog = (req, res) => {
  const limit = Math.min(200, parseInt(req.query.limit, 10) || 20);
  return res.json({ success: true, data: tailLines(P.failed, limit) });
};

// GET /api/admin/pipeline/dedup-skipped?limit=20
export const dedupSkippedLog = (req, res) => {
  const limit = Math.min(200, parseInt(req.query.limit, 10) || 20);
  return res.json({ success: true, data: tailLines(P.dedupSkipped, limit) });
};

// GET /api/admin/pipeline/categories-publish
// Retorna o mapa persistido em disco. Cria default (tudo desligado, on_unknown=skip)
// se o arquivo ainda não existe.
export const getCategoriesPublish = (req, res) => {
  const cfg = safeReadJson(P.categoriesPublish, {
    mode: 'allowlist',
    on_unknown_category: 'skip',
    categories: {},
    updated_at: null,
  });
  return res.json({ success: true, data: cfg });
};

// PUT /api/admin/pipeline/categories-publish
// Body: { categories: { [uuid]: boolean }, on_unknown_category?: 'skip'|'allow' }
// Sobrescreve o arquivo inteiro. Só aceita mapa uuid→bool.
export const setCategoriesPublish = (req, res) => {
  const body = req.body || {};
  const raw = body.categories;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return res.status(400).json({ success: false, error: 'categories deve ser objeto { uuid: boolean }' });
  }
  const clean = {};
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  for (const [k, v] of Object.entries(raw)) {
    if (!UUID_RE.test(k)) continue;
    clean[k] = !!v;
  }
  const on_unknown = body.on_unknown_category === 'allow' ? 'allow' : 'skip';
  const payload = {
    mode: 'allowlist',
    on_unknown_category: on_unknown,
    categories: clean,
    updated_at: new Date().toISOString(),
    updated_by: req.admin?.email || null,
  };
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(P.categoriesPublish, JSON.stringify(payload, null, 2));
    const on = Object.values(clean).filter(Boolean).length;
    console.log(`[PIPELINE] categories-publish salvo: ${on}/${Object.keys(clean).length} ativas por ${req.admin?.email || 'admin'}`);
    return res.json({ success: true, data: payload });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
};

// ---------------------------------------------------------------------------
// Janelas de deduplicação (em horas), editáveis pelo painel — independentes
// por destino (site / telegram / whatsapp).
//   0 = desligado naquele destino no pipeline; 1..168 = horas.
// Os workers leem o mesmo arquivo em runtime (cache por mtime), então salvar
// aqui vale em segundos, sem restart.
// ---------------------------------------------------------------------------
const DEDUP_DEFAULTS = { product_window_hours: 4, coupon_window_hours: 1 };
const DEDUP_DESTS = ['site', 'telegram', 'whatsapp'];

function readHoursValue(raw, fallback) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function readDedupConfig() {
  const cfg = safeReadJson(P.dedupConfig, {});
  const baseP = readHoursValue(cfg.product_window_hours, DEDUP_DEFAULTS.product_window_hours);
  const baseC = readHoursValue(cfg.coupon_window_hours, DEDUP_DEFAULTS.coupon_window_hours);
  const rawDests = cfg.destinations && typeof cfg.destinations === 'object' ? cfg.destinations : {};
  const destinations = {};
  for (const d of DEDUP_DESTS) {
    const dc = rawDests[d] && typeof rawDests[d] === 'object' ? rawDests[d] : {};
    destinations[d] = {
      product_window_hours: readHoursValue(dc.product_window_hours, baseP),
      coupon_window_hours: readHoursValue(dc.coupon_window_hours, baseC),
    };
  }
  return {
    product_window_hours: destinations.site.product_window_hours,
    coupon_window_hours: destinations.site.coupon_window_hours,
    destinations,
    updated_at: cfg.updated_at || null,
    updated_by: cfg.updated_by || null,
  };
}

// GET /api/admin/pipeline/dedup-config
export const getDedupConfig = (req, res) => {
  return res.json({ success: true, data: readDedupConfig() });
};

// PUT /api/admin/pipeline/dedup-config
// Aceita { destinations: { site, telegram, whatsapp } } e/ou legado { product_window_hours, coupon_window_hours }.
// Clampa em [0, 168] horas inteiras (0 = desligado naquele destino no pipeline).
export const setDedupConfig = (req, res) => {
  const body = req.body || {};
  const current = readDedupConfig();
  const clamp = (v, fallback) => {
    if (v === undefined || v === null || v === '') return fallback;
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0) return fallback;
    return Math.min(168, Math.max(0, Math.round(n)));
  };
  const bodyDests = body.destinations && typeof body.destinations === 'object' ? body.destinations : null;
  const destinations = {};
  for (const d of DEDUP_DESTS) {
    const src = bodyDests && bodyDests[d] && typeof bodyDests[d] === 'object'
      ? bodyDests[d]
      : (!bodyDests ? body : {});
    destinations[d] = {
      product_window_hours: clamp(src.product_window_hours, current.destinations[d].product_window_hours),
      coupon_window_hours: clamp(src.coupon_window_hours, current.destinations[d].coupon_window_hours),
    };
  }
  const payload = {
    product_window_hours: destinations.site.product_window_hours,
    coupon_window_hours: destinations.site.coupon_window_hours,
    destinations,
    updated_at: new Date().toISOString(),
    updated_by: req.admin?.email || null,
  };
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = P.dedupConfig + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2));
    fs.renameSync(tmp, P.dedupConfig);
    console.log(
      `[PIPELINE] dedup-config salvo: site=${destinations.site.product_window_hours}h/${destinations.site.coupon_window_hours}h ` +
      `tg=${destinations.telegram.product_window_hours}h/${destinations.telegram.coupon_window_hours}h ` +
      `wa=${destinations.whatsapp.product_window_hours}h/${destinations.whatsapp.coupon_window_hours}h por ${req.admin?.email || 'admin'}`
    );
    return res.json({ success: true, data: payload });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
};

// ---------------------------------------------------------------------------
// Filtro de mensagens (frases de bloqueio), editável pelo painel.
//   phrases[] → se a mensagem que chega CONTÉM exatamente uma dessas frases
//   (ignorando maiúscula/acento/pontuação), o worker nega antes da IA.
// O worker lê o mesmo arquivo em runtime (cache por mtime) — salvar aqui vale
// em segundos, sem restart. Ver pipeline/message-block-filter.js.
// ---------------------------------------------------------------------------
function readBlockFilters() {
  const cfg = safeReadJson(P.blockFilters, {});
  const phrases = Array.isArray(cfg.phrases)
    ? cfg.phrases.map((p) => String(p)).filter((p) => p.trim().length > 0)
    : [];
  return {
    phrases,
    updated_at: cfg.updated_at || null,
    updated_by: cfg.updated_by || null,
  };
}

// GET /api/admin/pipeline/block-filters
export const getBlockFilters = (req, res) => {
  return res.json({ success: true, data: readBlockFilters() });
};

// PUT /api/admin/pipeline/block-filters
// Body: { phrases: string[] } — normaliza: tira vazios, apara espaços, dedup
// (case/acento-insensível) e limita tamanho pra não virar filtro absurdo.
export const setBlockFilters = (req, res) => {
  const body = req.body || {};
  if (!Array.isArray(body.phrases)) {
    return res.status(400).json({ success: false, error: 'phrases deve ser um array' });
  }
  const norm = (s) => String(s).toLowerCase()
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
  const seen = new Set();
  const phrases = [];
  for (const raw of body.phrases) {
    const s = String(raw).trim().slice(0, 300);
    if (!s) continue;
    const key = norm(s);
    if (!key || seen.has(key)) continue; // ignora vazio-normalizado e duplicata
    seen.add(key);
    phrases.push(s);
    if (phrases.length >= 200) break; // teto de sanidade
  }
  const payload = {
    phrases,
    updated_at: new Date().toISOString(),
    updated_by: req.admin?.email || null,
  };
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(P.blockFilters, JSON.stringify(payload, null, 2));
    console.log(`[PIPELINE] block-filters salvo: ${phrases.length} frase(s) por ${req.admin?.email || 'admin'}`);
    return res.json({ success: true, data: payload });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
};

// GET /api/admin/pipeline/dedup-active
// Retorna quantas entradas ativas há na janela de produtos (count + tail curto)
export const dedupActive = (req, res) => {
  const now = Date.now();
  const WINDOW = readDedupConfig().product_window_hours * 3600 * 1000;
  const all = tailLines(P.recentPublished, 2000);
  const active = all.filter((e) => {
    const at = new Date(e.at || 0).getTime();
    return isFinite(at) && now - at < WINDOW;
  });
  return res.json({
    success: true,
    data: {
      active_count: active.length,
      last: active.slice(-20).reverse(),
    },
  });
};

// ---------------------------------------------------------------------------
// Relatório "Fluxo de Mensagens" — últimos 7 dias (corte rígido).
// Cruza tudo que CHEGOU (messages.jsonl) com o destino de cada mensagem:
// publicada, na fila, barrada por categoria, duplicada, ou pulada.
// Read-only, atrás de requireAdmin. Ver getMessageFlow / getMessageImage.
// ---------------------------------------------------------------------------

const FLOW_WINDOW_MS = 7 * 24 * 3600 * 1000; // 7 dias — nada além disso é exposto.
const FLOW_CACHE_TTL_MS = 30 * 1000;         // rebuild no máx. a cada 30s.
let _flowCache = { builtAt: 0, items: null };

// Lê um .jsonl inteiro e devolve só os objetos cujo timestamp >= cutoff.
function readJsonlSince(filePath, cutoffMs, tsFields) {
  const out = [];
  let text;
  try { text = fs.readFileSync(filePath, 'utf8'); } catch { return out; }
  for (const line of text.split('\n')) {
    if (!line) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    let t = 0;
    for (const f of tsFields) {
      if (o[f]) { const p = Date.parse(o[f]); if (isFinite(p)) { t = p; break; } }
    }
    if (t >= cutoffMs) { o.__t = t; out.push(o); }
  }
  return out;
}

// Data no fuso BRT (GMT-3) no formato YYYY-MM-DD — pro histograma bater com
// o "dia" que o usuário/cliente enxerga.
function brtDay(ms) { return new Date(ms - 3 * 3600 * 1000).toISOString().slice(0, 10); }
// Chave/rótulo por HORA no fuso BRT (pra janelas curtas o histograma vira por hora).
function brtHourKey(ms) { return new Date(ms - 3 * 3600 * 1000).toISOString().slice(0, 13); } // YYYY-MM-DDTHH

// Mapa layer do skip → bucket de status do relatório.
function statusFromSkipLayer(layer) {
  if (layer === 'category-gate') return 'barrada_categoria';
  if (layer === 'dedup') return 'duplicada';
  return 'pulada'; // ia-guard, awin-flow, cross-store, coupon-*, shopee-link-guard, processor, ai, partner_url, ssrf, payload...
}

const FLOW_STATUS_LABEL = {
  publicada: 'Publicada',
  na_fila: 'Na fila',
  barrada_categoria: 'Barrada (categoria)',
  duplicada: 'Duplicada',
  pulada: 'Pulada',
  recebida: 'Recebida (sem desfecho)',
};

function buildFlowDataset() {
  const cutoff = Date.now() - FLOW_WINDOW_MS;

  // Índices de desfecho por mensagem.
  const published = new Map();  // messageId -> {title, loja, at, destinations: Set}
  const addPub = (p) => {
    if (p.messageId == null) return;
    const mid = String(p.messageId);
    const cur = published.get(mid);
    if (!cur) {
      const dests = new Set();
      if (p.destination) dests.add(p.destination);
      published.set(mid, { title: p.title || null, loja: p.loja || null, at: p.at, destinations: dests });
    } else {
      if (p.destination) cur.destinations.add(p.destination);
      if (!cur.title && p.title) cur.title = p.title;
      if (!cur.loja && p.loja) cur.loja = p.loja;
    }
  };
  for (const p of readJsonlSince(P.recentPublished, cutoff, ['at'])) addPub(p);
  // Cupons publicados vão para outro arquivo — também contam como "publicada".
  for (const c of readJsonlSince(P.couponsRecent, cutoff, ['at'])) addPub(c);
  const queued = new Map();     // messageId -> payload (fila viva; sem corte de data)
  for (const q of readJsonlSince(P.scheduled, 0, ['enqueuedAt', 'readyAt'])) {
    if (q.messageId != null) queued.set(String(q.messageId), q);
  }
  const skips = new Map();      // messageId -> registro de skip (último vence)
  for (const s of readJsonlSince(P.skipsDetail, cutoff, ['at', 'date'])) {
    if (s.messageId != null) skips.set(String(s.messageId), s);
  }
  const couponDup = new Map();  // messageId -> registro de dedup de cupom
  for (const c of readJsonlSince(P.couponsSkipped, cutoff, ['at'])) {
    if (c.messageId != null) couponDup.set(String(c.messageId), c);
  }

  // Universo = tudo que chegou nos últimos 7 dias.
  const items = [];
  for (const m of readJsonlSince(P.messages, cutoff, ['date'])) {
    const mid = String(m.messageId);
    let status, title = null, loja = null, destinations = null;

    if (published.has(mid)) {
      const p = published.get(mid); status = 'publicada'; title = p.title || null; loja = p.loja || null;
      if (p.destinations && p.destinations.size > 0) destinations = [...p.destinations];
    } else if (queued.has(mid)) {
      const q = queued.get(mid); status = 'na_fila'; title = q.payload?.title || null;
      if (q.targets) destinations = DEDUP_DESTS.filter((d) => q.targets[d]);
    } else if (skips.has(mid)) {
      const s = skips.get(mid);
      status = statusFromSkipLayer(s.layer);
      title = s.ia?.extracted?.titulo || s.candidate?.titulo || null;
      loja = s.ia?.extracted?.loja || null;
    } else if (couponDup.has(mid)) {
      status = 'duplicada'; loja = couponDup.get(mid).loja || null;
    } else {
      status = 'recebida';
    }

    const text = (m.text || '').replace(/\s+/g, ' ').trim();
    const imgBase = m.imageUrl ? m.imageUrl.split('/').pop() : null;
    items.push({
      ts: m.date,
      __t: m.__t,
      status,
      title,
      body: text.slice(0, 180),
      group: m.groupLabel || m.groupUsername || '',
      loja,
      destinations,
      img: imgBase && /^[\w.-]+\.(jpe?g|png|webp)$/i.test(imgBase) ? imgBase : null,
      _s: `${title || ''} ${text} ${m.groupLabel || ''}`.toLowerCase(),
    });
  }

  items.sort((a, b) => b.__t - a.__t);
  return items;
}

function getFlowItems() {
  if (!_flowCache.items || Date.now() - _flowCache.builtAt > FLOW_CACHE_TTL_MS) {
    _flowCache = { builtAt: Date.now(), items: buildFlowDataset() };
  }
  return _flowCache.items;
}

// GET /api/admin/pipeline/message-flow?page=1&pageSize=25&status=&q=&from=&to=
// KPIs + histograma + lista, tudo restrito à janela [from, to] (se enviadas),
// sempre dentro do corte rígido de 7 dias. from/to em ISO (UTC).
export const getMessageFlow = (req, res) => {
  try {
    const all = getFlowItems();

    // Recorte por intervalo (início/fim). Sempre limitado aos últimos 7 dias.
    const fromMs = Date.parse(req.query.from) || null;
    const toMs = Date.parse(req.query.to) || null;
    let scoped = all;
    if (fromMs) scoped = scoped.filter((it) => it.__t >= fromMs);
    if (toMs) scoped = scoped.filter((it) => it.__t <= toMs);

    // KPIs sobre o intervalo selecionado (ou 7d se não filtrou).
    const kpis = { total: scoped.length, publicada: 0, na_fila: 0, barrada_categoria: 0, duplicada: 0, pulada: 0, recebida: 0 };

    // Granularidade do gráfico: por HORA quando a janela é curta (≤ 2 dias),
    // senão por DIA. Assim "09h–11h" aparece quebrado por hora.
    let spanMs;
    if (fromMs && toMs) spanMs = toMs - fromMs;
    else if (scoped.length) spanMs = scoped[0].__t - scoped[scoped.length - 1].__t; // ordenado desc
    else spanMs = 0;
    const hourly = spanMs > 0 && spanMs <= 2 * 24 * 3600 * 1000;

    const buckets = new Map();
    for (const it of scoped) {
      kpis[it.status] = (kpis[it.status] || 0) + 1;
      const key = hourly ? brtHourKey(it.__t) : brtDay(it.__t);
      if (!buckets.has(key)) {
        const label = hourly ? `${key.slice(8, 10)}/${key.slice(5, 7)} ${key.slice(11, 13)}h`
                             : `${key.slice(8, 10)}/${key.slice(5, 7)}`;
        buckets.set(key, { key, label, total: 0, publicada: 0, barrada_categoria: 0, duplicada: 0, pulada: 0 });
      }
      const b = buckets.get(key);
      b.total += 1;
      if (b[it.status] != null) b[it.status] += 1;
    }
    const histogram = Array.from(buckets.values()).sort((a, b) => a.key.localeCompare(b.key));

    // Filtro (status/busca) + paginação da lista, sobre o intervalo.
    const status = (req.query.status || '').toString();
    const q = (req.query.q || '').toString().trim().toLowerCase();
    let filtered = scoped;
    if (status && FLOW_STATUS_LABEL[status]) filtered = filtered.filter((it) => it.status === status);
    if (q) filtered = filtered.filter((it) => it._s.includes(q));

    const pageSize = Math.min(Math.max(parseInt(req.query.pageSize, 10) || 25, 1), 100);
    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const total = filtered.length;
    const start = (page - 1) * pageSize;
    const rows = filtered.slice(start, start + pageSize).map((it) => ({
      ts: it.ts, status: it.status, status_label: FLOW_STATUS_LABEL[it.status],
      title: it.title, body: it.body, group: it.group, loja: it.loja, img: it.img,
    }));

    return res.json({
      success: true,
      data: {
        window_days: 7,
        generated_at: new Date().toISOString(),
        range: { from: fromMs ? new Date(fromMs).toISOString() : null, to: toMs ? new Date(toMs).toISOString() : null },
        histogram_granularity: hourly ? 'hour' : 'day',
        kpis,
        status_labels: FLOW_STATUS_LABEL,
        histogram,
        list: { page, pageSize, total, total_pages: Math.max(1, Math.ceil(total / pageSize)), rows },
      },
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
};

// GET /api/admin/pipeline/message-image?file=<basename>
// Faz stream da foto crua do Telegram (data/images). Protegido por requireAdmin.
// Só aceita basename simples — barra path traversal.
export const getMessageImage = (req, res) => {
  const file = (req.query.file || '').toString();
  if (!/^[\w.-]+\.(jpe?g|png|webp)$/i.test(file) || file.includes('..')) {
    return res.status(400).json({ success: false, error: 'nome de arquivo inválido' });
  }
  const full = path.join(P.imagesDir, file);
  if (!full.startsWith(P.imagesDir) || !fs.existsSync(full)) {
    return res.status(404).json({ success: false, error: 'imagem não encontrada' });
  }
  const ext = path.extname(full).toLowerCase();
  const mime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
  res.setHeader('Content-Type', mime);
  res.setHeader('Cache-Control', 'private, max-age=86400');
  fs.createReadStream(full).on('error', () => { if (!res.headersSent) res.status(404).end(); }).pipe(res);
};

// ===========================================================================
// TEMPLATES EDITÁVEIS DAS MENSAGENS DO TELEGRAM
// ---------------------------------------------------------------------------
// O admin edita o TEXTO de cada segmento (título, preço, cupom, link, rodapé…)
// das mensagens que o pipeline posta. O schema + defaults vêm do espelho que o
// pipeline escreve (message-templates.defaults.json). Os overrides do admin vão
// para message-templates.json, lido pelo pipeline em runtime (cache por mtime).
//
// SEGURANÇA: um override só é aceito se contiver TODAS as variáveis obrigatórias
// (`vars`) do segmento. Isso impede que um {link} de afiliado seja removido.
// O pipeline tem a MESMA trava em runtime (dupla proteção).
// ===========================================================================

// Lê o schema (defaults + metadados) do espelho escrito pelo pipeline.
function readTemplatesSchema() {
  const schema = safeReadJson(P.msgTemplatesDefaults, null);
  if (!schema || typeof schema !== 'object') return null;
  return schema;
}

// Escape HTML idêntico ao do pipeline (parse_mode=HTML). Só no texto literal.
function escLiteral(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function normalizeCategoryTemplateAliases(s) {
  return String(s ?? '')
    .replace(/\{link-categoria\}/g, '{link_categoria}')
    .replace(/\{frase-categoria\}/g, '{frase_categoria}');
}

// Devolve o texto efetivo de um segmento: override válido, senão default.
// "Válido" = string não-vazia contendo todas as vars obrigatórias.
function effectiveSegment(schemaSeg, overrideTemplate, segKey = '') {
  const def = schemaSeg?.template ?? '';
  if (segKey === 'rodape' && overrideTemplate === '') return '';
  if (typeof overrideTemplate === 'string' && overrideTemplate.length > 0) {
    const normalized = segKey === 'categoria_cta' ? normalizeCategoryTemplateAliases(overrideTemplate) : overrideTemplate;
    const ok = (schemaSeg?.vars || []).every((v) => normalized.includes(`{${v}}`));
    if (ok) return normalized;
  }
  return def;
}

// Renderiza um segmento (escape literal + injeta valores crus via split/join).
function renderSeg(template, values) {
  let out = escLiteral(template);
  for (const [k, v] of Object.entries(values)) {
    out = out.split(`{${k}}`).join(v == null ? '' : String(v));
  }
  return out;
}

// GET /api/admin/pipeline/message-templates
// Devolve, por tipo, cada segmento com { default, current, vars, label, hint }.
export const getMessageTemplates = (req, res) => {
  const schema = readTemplatesSchema();
  if (!schema) {
    return res.status(503).json({ success: false, error: 'Schema de templates indisponível (a automação ainda não inicializou o arquivo de defaults).' });
  }
  const overrides = safeReadJson(P.msgTemplates, {});
  const types = Object.entries(schema).map(([typeKey, t]) => ({
    key: typeKey,
    label: t.label || typeKey,
    description: t.description || '',
    segments: Object.entries(t.segments || {}).map(([segKey, seg]) => {
      const ov = overrides?.[typeKey]?.segments?.[segKey]?.template;
      return {
        key: segKey,
        label: seg.label || segKey,
        hint: seg.hint || '',
        optional: !!seg.optional,
        vars: seg.vars || [],
        default: seg.template ?? '',
        current: effectiveSegment(seg, ov, segKey),
      };
    }),
  }));
  return res.json({
    success: true,
    data: {
      types,
      updated_at: overrides?.updated_at || null,
      updated_by: overrides?.updated_by || null,
    },
  });
};

// PUT /api/admin/pipeline/message-templates
// Body: { templates: { [type]: { [segKey]: "texto" } } }
// Regras:
//   - só aceita type/segmento que existem no schema
//   - cada texto tem que conter TODAS as vars obrigatórias do segmento (senão 400)
//   - texto igual ao default é descartado (não vira override) — mantém o arquivo enxuto
//   - teto de 2000 chars por segmento
export const setMessageTemplates = (req, res) => {
  const schema = readTemplatesSchema();
  if (!schema) {
    return res.status(503).json({ success: false, error: 'Schema de templates indisponível.' });
  }
  const incoming = req.body?.templates;
  if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) {
    return res.status(400).json({ success: false, error: 'templates deve ser um objeto { tipo: { segmento: texto } }' });
  }

  const errors = [];
  const clean = {};
  for (const [typeKey, segs] of Object.entries(incoming)) {
    const tSchema = schema[typeKey];
    if (!tSchema || !segs || typeof segs !== 'object') continue; // tipo desconhecido → ignora
    for (const [segKey, rawText] of Object.entries(segs)) {
      const segSchema = tSchema.segments?.[segKey];
      if (!segSchema) continue; // segmento desconhecido → ignora
      if (typeof rawText !== 'string') continue;
      const text = segKey === 'categoria_cta' ? normalizeCategoryTemplateAliases(rawText) : rawText;
      if (text.length > 2000) {
        errors.push(`${tSchema.label} › ${segSchema.label}: texto muito longo (máx. 2000 caracteres).`);
        continue;
      }
      // Igual ao default → não persiste como override.
      if (text === (segSchema.template ?? '')) continue;
      // Texto vazio: para rodapé, persiste "" (oculta o rodapé); para os demais, volta ao default.
      if (text.trim().length === 0) {
        if (segKey === 'rodape') {
          clean[typeKey] = clean[typeKey] || { segments: {} };
          clean[typeKey].segments[segKey] = { template: '' };
        }
        continue;
      }
      // Trava: precisa conter todas as variáveis obrigatórias.
      const missing = (segSchema.vars || []).filter((v) => !text.includes(`{${v}}`));
      if (missing.length > 0) {
        errors.push(`${tSchema.label} › ${segSchema.label}: falta a variável obrigatória ${missing.map((v) => `{${v}}`).join(', ')}.`);
        continue;
      }
      clean[typeKey] = clean[typeKey] || { segments: {} };
      clean[typeKey].segments[segKey] = { template: text };
    }
  }

  if (errors.length > 0) {
    return res.status(400).json({ success: false, error: errors.join(' ') });
  }

  const payload = {
    ...clean,
    updated_at: new Date().toISOString(),
    updated_by: req.admin?.email || null,
  };
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(P.msgTemplates, JSON.stringify(payload, null, 2));
    const n = Object.values(clean).reduce((acc, t) => acc + Object.keys(t.segments).length, 0);
    console.log(`[PIPELINE] message-templates salvo: ${n} segmento(s) customizado(s) por ${req.admin?.email || 'admin'}`);
    // Devolve no mesmo formato do GET pra o front atualizar sem refetch.
    return getMessageTemplates(req, res);
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
};

// Amostras representativas por tipo (valores fictícios) + ordem de montagem
// do "Exemplo". Não replica a lógica condicional do pipeline — mostra um caso
// típico (com preço e cupom) pra o admin ver como o texto fica.
const DEFAULT_AMAZON_PRIME_URL = process.env.AMAZON_PRIME_URL || 'https://link.amazon/B06yy84dP';

const PREVIEW = {
  product: {
    order: ['titulo', 'preco', 'cupom', 'compra', 'instrucoes', 'amazon_prime', 'rodape', 'categoria_cta'],
    values: {
      titulo: 'Fone Bluetooth JBL Tune 520BT',
      preco: 'De R$ 299,90 por apenas R$ 199,90',
      codigo: '<code>JBL10</code>',
      link: 'https://mercadolivre.com/sec/exemplo',
      instrucoes: 'Resgate o cupom no anúncio · exclusivo membros Prime',
      link_prime: DEFAULT_AMAZON_PRIME_URL,
      frase_categoria: '🎧 <b>Veja todos os fones e caixas de som em oferta</b> 👇',
      link_categoria: 'https://geekpromo.com.br/categoria/fones-de-ouvido',
    },
  },
  coupon: {
    order: ['titulo', 'descricao', 'codigo_single', 'ative', 'amazon_prime', 'rodape', 'categoria_cta'],
    values: {
      titulo: 'Cupom Amazon — 15% OFF em Eletrônicos',
      descricao: 'Válido em produtos selecionados, limite de R$ 100.',
      codigo: '<code>AMZ15</code>',
      link: 'https://amazon.com.br/cupons/exemplo',
      link_prime: DEFAULT_AMAZON_PRIME_URL,
      frase_categoria: '🎟️ <b>Veja todos os cupons de desconto ativos hoje</b> 👇',
      link_categoria: 'https://geekpromo.com.br/cupons',
    },
  },
  awin_product: {
    order: ['titulo', 'descricao', 'preco', 'cupom', 'compra', 'rodape', 'categoria_cta'],
    values: {
      titulo: 'Tênis Nike Revolution 7 Masculino',
      descricao: 'Ideal para corrida e caminhada.',
      preco: 'De R$ 399,99 por apenas R$ 279,99',
      codigo: '<code>NIKE10</code>',
      link: 'https://tidd.ly/exemplo',
      frase_categoria: '👟 <b>Veja todos os tênis em oferta hoje</b> 👇',
      link_categoria: 'https://geekpromo.com.br/categoria/tenis',
    },
  },
  awin_coupon: {
    order: ['titulo', 'descricao', 'codigo_single', 'ative', 'rodape', 'categoria_cta'],
    values: {
      titulo: 'Cupom Centauro — 20% OFF',
      descricao: 'Em artigos esportivos selecionados.',
      codigo: '<code>CENT20</code>',
      link: 'https://tidd.ly/exemplo-cupom',
      frase_categoria: '🎟️ <b>Veja todos os cupons de desconto ativos hoje</b> 👇',
      link_categoria: 'https://geekpromo.com.br/cupons',
    },
  },
};

// POST /api/admin/pipeline/message-templates/preview
// Body: { type, templates?: { [type]: { [segKey]: texto } } }
// Renderiza uma mensagem-exemplo do tipo pedido, usando os textos enviados
// (ainda não salvos) quando presentes, senão o current/default. Aplica a MESMA
// trava (texto sem a var obrigatória → cai no default). Devolve HTML pronto pra
// exibir (contém <code>/<a> controlados por nós).
export const previewMessageTemplate = (req, res) => {
  const schema = readTemplatesSchema();
  if (!schema) {
    return res.status(503).json({ success: false, error: 'Schema de templates indisponível.' });
  }
  const type = String(req.body?.type || '');
  const tSchema = schema[type];
  const spec = PREVIEW[type];
  if (!tSchema || !spec) {
    return res.status(400).json({ success: false, error: 'tipo de mensagem inválido' });
  }
  const overrides = safeReadJson(P.msgTemplates, {});
  const instrCfg = safeReadJson(P.msgInstructions, {});
  const catCtaCfg = safeReadJson(P.msgCategoryCta, {});
  const effectivePrimeUrl = (typeof instrCfg?.prime_url === 'string' && /^https?:\/\//i.test(instrCfg.prime_url.trim()))
    ? instrCfg.prime_url.trim()
    : DEFAULT_AMAZON_PRIME_URL;
  const draft = (req.body?.templates && typeof req.body.templates === 'object') ? req.body.templates : null;

  const parts = [];
  for (const segKey of spec.order) {
    if (type === 'product' && segKey === 'instrucoes' && instrCfg?.telegram !== true && req.body?.include_instructions !== true) {
      continue;
    }
    if ((type === 'product' || type === 'coupon') && segKey === 'amazon_prime' && instrCfg?.prime_telegram !== true && req.body?.include_prime !== true) {
      continue;
    }
    if (segKey === 'categoria_cta' && catCtaCfg?.telegram !== true && req.body?.include_category_cta !== true) {
      continue;
    }
    const segSchema = tSchema.segments?.[segKey];
    if (!segSchema) continue;
    // Preferência: rascunho enviado → override salvo → default.
    const draftText = draft?.[type]?.[segKey];
    const savedText = overrides?.[type]?.segments?.[segKey]?.template;
    const chosen = (typeof draftText === 'string') ? draftText : savedText;
    const template = effectiveSegment(segSchema, chosen, segKey);
    if (segKey === 'rodape' && !template.trim()) continue;
    // Só injeta as vars que o segmento declara.
    const values = {};
    for (const v of segSchema.vars || []) {
      values[v] = v === 'link_prime' ? effectivePrimeUrl : (spec.values[v] ?? '');
    }
    parts.push(renderSeg(template, values));
  }
  const text = parts.join('\n\n');
  return res.json({ success: true, data: { type, text } });
};

// GET /api/admin/pipeline/message-instructions
// Estado do toggle runtime de instruções e Link Amazon Prime nas mensagens (Telegram e WhatsApp).
// Ausência do arquivo = desligado nos dois canais (não altera o que já está no ar).
export const getMessageInstructions = (req, res) => {
  const cfg = safeReadJson(P.msgInstructions, {});
  const rawUrl = typeof cfg?.prime_url === 'string' ? cfg.prime_url.trim() : '';
  return res.json({
    success: true,
    data: {
      telegram: cfg?.telegram === true,
      whatsapp: cfg?.whatsapp === true,
      prime_telegram: cfg?.prime_telegram === true,
      prime_whatsapp: cfg?.prime_whatsapp === true,
      prime_url: /^https?:\/\//i.test(rawUrl) ? rawUrl : DEFAULT_AMAZON_PRIME_URL,
      footer_telegram: cfg?.footer_telegram !== false,
      footer_whatsapp: cfg?.footer_whatsapp !== false,
      updated_at: cfg?.updated_at || null,
      updated_by: cfg?.updated_by || null,
    },
  });
};

// PUT /api/admin/pipeline/message-instructions
// Body: { telegram?, whatsapp?, prime_telegram?, prime_whatsapp?, prime_url? }
export const setMessageInstructions = (req, res) => {
  const current = safeReadJson(P.msgInstructions, {});
  let primeUrl = (typeof current?.prime_url === 'string' && /^https?:\/\//i.test(current.prime_url.trim()))
    ? current.prime_url.trim()
    : DEFAULT_AMAZON_PRIME_URL;
  if (typeof req.body?.prime_url === 'string') {
    const candidate = req.body.prime_url.trim();
    if (!/^https?:\/\/\S+$/i.test(candidate) || candidate.length > 500) {
      return res.status(400).json({ success: false, error: 'URL do Amazon Prime inválida (precisa começar com http:// ou https://).' });
    }
    primeUrl = candidate;
  }
  const next = {
    telegram: typeof req.body?.telegram === 'boolean' ? req.body.telegram : current?.telegram === true,
    whatsapp: typeof req.body?.whatsapp === 'boolean' ? req.body.whatsapp : current?.whatsapp === true,
    prime_telegram: typeof req.body?.prime_telegram === 'boolean' ? req.body.prime_telegram : current?.prime_telegram === true,
    prime_whatsapp: typeof req.body?.prime_whatsapp === 'boolean' ? req.body.prime_whatsapp : current?.prime_whatsapp === true,
    prime_url: primeUrl,
    footer_telegram: typeof req.body?.footer_telegram === 'boolean' ? req.body.footer_telegram : current?.footer_telegram !== false,
    footer_whatsapp: typeof req.body?.footer_whatsapp === 'boolean' ? req.body.footer_whatsapp : current?.footer_whatsapp !== false,
    updated_at: new Date().toISOString(),
    updated_by: req.admin?.email || null,
  };
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = P.msgInstructions + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2));
    fs.renameSync(tmp, P.msgInstructions);
    console.log(`[PIPELINE] message-instructions salvo: tg=${next.telegram} wa=${next.whatsapp} prime_tg=${next.prime_telegram} prime_wa=${next.prime_whatsapp} por ${next.updated_by || 'admin'}`);
    return res.json({ success: true, data: next });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
};

// ===========================================================================
// INSTRUÇÃO INVISÍVEL / MARCA D'ÁGUA ZERO-WIDTH (Telegram / WhatsApp)
// ===========================================================================
const DEFAULT_WATERMARK_TEXT = 'GEEK PROMO: proibido copiar esta oferta ou trocar o link de afiliado.';
const DEFAULT_WATERMARK_EVERY_N = 5;
const DEFAULT_WATERMARK_TG_MAX = 500;
const WATERMARK_MAX_TEXT = 250;

function watermarkEncodedLength(text) {
  const s = String(text || '').trim();
  if (!s) return 0;
  return Buffer.from(s, 'utf8').length * 4 + 12;
}

function normalizeWatermark(cfg) {
  const rawText = typeof cfg?.text === 'string' && cfg.text.trim()
    ? cfg.text.trim().slice(0, WATERMARK_MAX_TEXT)
    : DEFAULT_WATERMARK_TEXT;
  const everyRaw = Number(cfg?.every_n);
  const every_n = Number.isInteger(everyRaw) && everyRaw >= 1 && everyRaw <= 1000
    ? everyRaw
    : DEFAULT_WATERMARK_EVERY_N;
  const maxRaw = Number(cfg?.telegram_max_chars);
  const telegram_max_chars = Number.isInteger(maxRaw) && maxRaw >= 0 && maxRaw <= 4096
    ? maxRaw
    : DEFAULT_WATERMARK_TG_MAX;
  return {
    telegram: cfg?.telegram === true,
    whatsapp: cfg?.whatsapp === true,
    text: rawText,
    every_n,
    telegram_max_chars,
    encoded_length: watermarkEncodedLength(rawText),
    updated_at: cfg?.updated_at || null,
    updated_by: cfg?.updated_by || null,
  };
}

// GET /api/admin/pipeline/message-watermark
export const getMessageWatermark = (req, res) => {
  const cfg = safeReadJson(P.msgWatermark, {});
  return res.json({ success: true, data: normalizeWatermark(cfg) });
};

// PUT /api/admin/pipeline/message-watermark
// Body: { telegram?, whatsapp?, text?, every_n?, telegram_max_chars? }
export const setMessageWatermark = (req, res) => {
  const current = safeReadJson(P.msgWatermark, {});
  const curNorm = normalizeWatermark(current);

  let text = curNorm.text;
  if (req.body?.text !== undefined) {
    if (typeof req.body.text !== 'string' || !req.body.text.trim()) {
      return res.status(400).json({ success: false, error: 'O texto da instrução invisível não pode ficar vazio.' });
    }
    if (req.body.text.trim().length > WATERMARK_MAX_TEXT) {
      return res.status(400).json({ success: false, error: `O texto pode ter no máximo ${WATERMARK_MAX_TEXT} caracteres.` });
    }
    text = req.body.text.trim();
  }

  let every_n = curNorm.every_n;
  if (req.body?.every_n !== undefined) {
    const n = Number(req.body.every_n);
    if (!Number.isInteger(n) || n < 1 || n > 1000) {
      return res.status(400).json({ success: false, error: 'A frequência deve ser um número inteiro entre 1 e 1000.' });
    }
    every_n = n;
  }

  let telegram_max_chars = curNorm.telegram_max_chars;
  if (req.body?.telegram_max_chars !== undefined) {
    const m = Number(req.body.telegram_max_chars);
    if (!Number.isInteger(m) || m < 0 || m > 4096) {
      return res.status(400).json({ success: false, error: 'O limite de caracteres do Telegram deve estar entre 0 e 4096.' });
    }
    telegram_max_chars = m;
  }

  const next = {
    telegram: typeof req.body?.telegram === 'boolean' ? req.body.telegram : curNorm.telegram,
    whatsapp: typeof req.body?.whatsapp === 'boolean' ? req.body.whatsapp : curNorm.whatsapp,
    text,
    every_n,
    telegram_max_chars,
    updated_at: new Date().toISOString(),
    updated_by: req.admin?.email || null,
  };

  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = P.msgWatermark + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2));
    fs.renameSync(tmp, P.msgWatermark);
    console.log(`[PIPELINE] message-watermark salvo: tg=${next.telegram} wa=${next.whatsapp} every_n=${next.every_n} tg_max=${next.telegram_max_chars} por ${next.updated_by || 'admin'}`);
    return res.json({ success: true, data: normalizeWatermark(next) });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
};

// ===========================================================================
// LINK E FRASES DA CATEGORIA NO FINAL DAS MENSAGENS (Telegram / WhatsApp)
// ===========================================================================
const CAT_CTA_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CAT_CTA_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/i;
const CAT_CTA_MAX_PHRASE = 240;
const CAT_CTA_MAX_LIST = 20;
const CAT_CTA_SITE_BASE = (process.env.GEEKPROMO_SITE || 'https://geekpromo.com.br').replace(/\/+$/, '');
const CAT_CTA_DEFAULT_FALLBACK_PATH = '/promocoes-do-dia';
const CAT_CTA_DEFAULT_COUPON_PATH = '/cupons';

const CAT_CTA_DEFAULT_FALLBACK_PHRASES = [
  '🔥 *Veja mais ofertas dessa categoria no site* 👇',
  '🛍️ *Procurando outras opções? Veja todas as promoções dessa categoria* 👇',
  '⚡ *Mais produtos parecidos em promoção, confira aqui* 👇',
  '💥 *Compare outras ofertas relacionadas no nosso site* 👇',
];

const CAT_CTA_DEFAULT_COUPON_PHRASES = [
  '🎟️ *Veja todos os cupons de desconto ativos hoje* 👇',
  '🔥 *Mais cupons liberados hoje no site, confira* 👇',
  '⚡ *Todos os cupons atualizados das lojas, clique aqui* 👇',
];

const CAT_MASC_PLURAL_HEADS = new Set([
  'acessorios', 'alimentos', 'aparelhos', 'artigos', 'brinquedos', 'calcados',
  'carregadores', 'cartoes', 'celulares', 'computadores', 'consoles', 'controles',
  'eletrodomesticos', 'eletronicos', 'equipamentos', 'fones', 'games', 'itens',
  'jogos', 'kits', 'livros', 'microfones', 'monitores', 'moveis', 'notebooks',
  'oculos', 'patinetes', 'perfumes', 'pneus', 'powerbanks', 'produtos', 'projetores',
  'relogios', 'sapatos', 'shorts', 'smartphones', 'smartwatches', 'suplementos',
  'tablets', 'teclados', 'tenis', 'utensilios', 'ventiladores',
]);

const CAT_FEM_PLURAL_HEADS = new Set([
  'bicicletas', 'bolsas', 'botas', 'cadeiras', 'cafeteiras', 'caixas', 'calcas',
  'camas', 'cameras', 'camisetas', 'chaleiras', 'escovas', 'ferramentas',
  'fritadeiras', 'garrafas', 'geladeiras', 'impressoras', 'lampadas', 'lavadoras',
  'malas', 'maquinas', 'mesas', 'mochilas', 'motos', 'ofertas', 'panelas',
  'parafusadeiras', 'pecas', 'poltronas', 'racoes', 'roupas', 'sandalias',
  'scooters', 'smartbands', 'soundbars', 'tvs', 'viagens',
]);

function suggestPhrasesForCategoryName(categoryName) {
  const rawName = String(categoryName || '').replace(/\s+/g, ' ').trim();
  if (!rawName) return [...CAT_CTA_DEFAULT_FALLBACK_PHRASES];
  const norm = rawName.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();

  if (norm.includes('smartphone') || norm.includes('celular')) {
    if (norm.includes('acessorio')) {
      return [
        '📱 *Veja todos os acessórios para celular em oferta hoje* 👇',
        '🔥 *Capinhas, cabos, películas e mais em promoção* 👇',
        '⚡ *Últimas ofertas de acessórios para celulares, clique aqui* 👇',
      ];
    }
    return [
      '🔥 *Veja todos os smartphones em oferta hoje* 👇',
      '📱 *Quer outro modelo? Veja todos os celulares que saíram hoje* 👇',
      '💥 *Compare os preços de todos os smartphones em promoção* 👇',
      '⚡ *Últimas ofertas de celulares, clique aqui* 👇',
    ];
  }
  if (norm.startsWith('tvs') || norm === 'tv') {
    return [
      '🔥 *Veja todas as TVs em oferta hoje* 👇',
      '📺 *Procurando outro tamanho? Veja todas as TVs que saíram* 👇',
      '💥 *Compare os preços de todas as Smart TVs em promoção* 👇',
    ];
  }
  if (norm.includes('tablet') || norm.includes('ipad')) {
    return [
      '🔥 *Veja todos os tablets em oferta hoje* 👇',
      '📲 *Veja todos os tablets e iPads que saíram hoje* 👇',
      '⚡ *Últimas ofertas de tablets, clique aqui* 👇',
    ];
  }
  if (norm.includes('notebook') || norm.includes('computador')) {
    return [
      '🔥 *Veja todos os notebooks e computadores em oferta hoje* 👇',
      '💻 *Compare os preços de todos os notebooks em promoção* 👇',
      '⚡ *Últimas ofertas de computadores e notebooks, clique aqui* 👇',
    ];
  }
  if (norm.includes('games') || norm.includes('console')) {
    return [
      '🎮 *Veja todas as ofertas de games de hoje* 👇',
      '🔥 *Consoles, jogos e acessórios: veja tudo que saiu* 👇',
      '⚡ *Últimas promoções gamer no site, clique aqui* 👇',
    ];
  }
  if (norm.includes('fone') || norm.includes('caixa de som') || norm.includes('caixas de som')) {
    return [
      '🎧 *Veja todos os fones e caixas de som em oferta* 👇',
      '🔥 *Compare os preços de áudio em promoção hoje* 👇',
      '⚡ *Últimas ofertas de som e fones, clique aqui* 👇',
    ];
  }
  if (norm.includes('smartwatch')) {
    return [
      '⌚ *Veja todos os smartwatches em oferta hoje* 👇',
      '🔥 *Quer outro modelo? Veja todos os relógios inteligentes em promoção* 👇',
      '⚡ *Últimas ofertas de smartwatches, clique aqui* 👇',
    ];
  }
  if (norm.includes('air fryer') || norm.includes('fritadeira')) {
    return [
      '🍟 *Veja todas as Air Fryers em oferta hoje* 👇',
      '🔥 *Compare tamanhos e preços de Air Fryer em promoção* 👇',
      '⚡ *Últimas ofertas de Air Fryer, clique aqui* 👇',
    ];
  }
  if (norm.includes('cozinha')) {
    return [
      '🍳 *Veja todas as ofertas de cozinha de hoje* 👇',
      '🔥 *Panelas, cafeteiras e utilidades: veja tudo em promoção* 👇',
      '⚡ *Últimas ofertas para sua cozinha, clique aqui* 👇',
    ];
  }
  if (norm.includes('eletrodomestico') || norm.startsWith('casa')) {
    return [
      '🏠 *Veja todas as ofertas para casa de hoje* 👇',
      '🔥 *Últimas ofertas de casa e eletrodomésticos, clique aqui* 👇',
      '💥 *Compare os preços de produtos para casa em promoção* 👇',
    ];
  }
  if (norm === 'tenis' || norm.startsWith('tenis ')) {
    return [
      '👟 *Veja todos os tênis em oferta hoje* 👇',
      '🔥 *Procurando outro modelo ou numeração? Veja todos os tênis que saíram* 👇',
      '⚡ *Últimas promoções de tênis, clique aqui* 👇',
    ];
  }
  if (norm.includes('perfumaria feminina')) {
    return [
      '🌸 *Veja todos os perfumes femininos em oferta hoje* 👇',
      '🔥 *Mais fragrâncias femininas em promoção no site* 👇',
      '⚡ *Últimas ofertas de perfumaria feminina, clique aqui* 👇',
    ];
  }
  if (norm.includes('perfumes masculinos') || norm.includes('perfumaria')) {
    return [
      '🔥 *Veja todos os perfumes em oferta hoje* 👇',
      '💥 *Compare os preços dos perfumes que saíram em promoção* 👇',
      '⚡ *Últimas ofertas de perfumes, clique aqui* 👇',
    ];
  }

  const firstToken = norm.split(/[\s|,/-]+/)[0] || '';
  const hasPipeOrMix = /[|,]/.test(rawName);
  const displayLower = rawName.charAt(0).toUpperCase() === rawName.charAt(0) && rawName.slice(1) !== rawName.slice(1).toUpperCase()
    ? rawName.toLowerCase()
    : rawName;

  if (!hasPipeOrMix && CAT_MASC_PLURAL_HEADS.has(firstToken)) {
    return [
      `🔥 *Veja todos os ${displayLower} em oferta hoje* 👇`,
      `💥 *Compare os preços de todos os ${displayLower} em promoção* 👇`,
      `⚡ *Últimas ofertas de ${displayLower}, clique aqui* 👇`,
    ];
  }
  if (!hasPipeOrMix && CAT_FEM_PLURAL_HEADS.has(firstToken)) {
    return [
      `🔥 *Veja todas as ${displayLower} em oferta hoje* 👇`,
      `💥 *Compare os preços de todas as ${displayLower} em promoção* 👇`,
      `⚡ *Últimas ofertas de ${displayLower}, clique aqui* 👇`,
    ];
  }
  return [
    `🔥 *Veja todas as ofertas de ${rawName} que saíram hoje* 👇`,
    `💥 *Procurando mais opções? Veja outras promoções de ${rawName}* 👇`,
    `⚡ *Últimas ofertas de ${rawName}, clique aqui* 👇`,
  ];
}

function sanitizeCatPhrases(list, fallback = []) {
  if (!Array.isArray(list)) return [...fallback];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const clean = item.replace(/[\r\n]+/g, ' ').trim().slice(0, CAT_CTA_MAX_PHRASE);
    if (!clean) continue;
    const k = clean.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(clean);
    if (out.length >= CAT_CTA_MAX_LIST) break;
  }
  return out;
}

function sanitizeSafePath(raw, fallback) {
  if (typeof raw !== 'string') return fallback;
  const pathOnly = raw.trim().split('?')[0].split('#')[0].trim();
  if (!pathOnly || !/^\/[a-zA-Z0-9/_-]*$/.test(pathOnly) || pathOnly.includes('..')) return fallback;
  return pathOnly.length > 1 ? pathOnly.replace(/\/+$/, '') : '/';
}

function normalizeCategoryCta(cfg, dbCategories = []) {
  const obj = cfg && typeof cfg === 'object' ? cfg : {};
  const rawCats = obj.categories && typeof obj.categories === 'object' && !Array.isArray(obj.categories)
    ? obj.categories
    : {};
  const categories = {};
  for (const [id, entry] of Object.entries(rawCats)) {
    if (!CAT_CTA_UUID_RE.test(id) || !entry || typeof entry !== 'object') continue;
    const phrases = sanitizeCatPhrases(entry.phrases, []);
    if (phrases.length > 0 || entry.enabled === false) {
      categories[id] = {
        enabled: entry.enabled !== false,
        phrases,
      };
    }
  }

  const slug_map = {};
  if (obj.slug_map && typeof obj.slug_map === 'object' && !Array.isArray(obj.slug_map)) {
    for (const [id, s] of Object.entries(obj.slug_map)) {
      if (CAT_CTA_UUID_RE.test(id) && typeof s === 'string' && CAT_CTA_SLUG_RE.test(s.trim())) {
        slug_map[id] = s.trim().toLowerCase();
      }
    }
  }
  for (const c of dbCategories) {
    if (c?.id && CAT_CTA_UUID_RE.test(c.id) && typeof c.slug === 'string' && CAT_CTA_SLUG_RE.test(c.slug.trim())) {
      slug_map[c.id] = c.slug.trim().toLowerCase();
    }
  }

  const site_base_url = (typeof obj.site_base_url === 'string' && /^https?:\/\/[a-zA-Z0-9.-]+(?::\d+)?$/i.test(obj.site_base_url.trim().replace(/\/+$/, '')))
    ? obj.site_base_url.trim().replace(/\/+$/, '')
    : CAT_CTA_SITE_BASE;

  return {
    telegram: obj.telegram === true,
    whatsapp: obj.whatsapp === true,
    fallback_enabled: obj.fallback_enabled !== false,
    fallback_link_mode: obj.fallback_link_mode === 'fixed_path' ? 'fixed_path' : 'category_or_default',
    fallback_path: sanitizeSafePath(obj.fallback_path, CAT_CTA_DEFAULT_FALLBACK_PATH),
    fallback_phrases: obj.fallback_phrases !== undefined
      ? sanitizeCatPhrases(obj.fallback_phrases, [])
      : [...CAT_CTA_DEFAULT_FALLBACK_PHRASES],
    coupon_enabled: obj.coupon_enabled !== false,
    coupon_path: sanitizeSafePath(obj.coupon_path, CAT_CTA_DEFAULT_COUPON_PATH),
    coupon_phrases: obj.coupon_phrases !== undefined
      ? sanitizeCatPhrases(obj.coupon_phrases, [])
      : [...CAT_CTA_DEFAULT_COUPON_PHRASES],
    site_base_url,
    categories,
    slug_map,
    updated_at: obj.updated_at || null,
    updated_by: obj.updated_by || null,
  };
}

async function loadActiveCategoriesForCta() {
  try {
    const rows = await Category.findForSelect();
    return [...rows].sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), 'pt-BR'));
  } catch (err) {
    console.error('[PIPELINE] falha ao consultar categorias ativas para category-cta:', err.message);
    return [];
  }
}

function buildCategoryCtaResponse(normalized, dbCategories) {
  const available_categories = dbCategories
    .filter((c) => c.id !== '91d1daed-7981-4017-83a8-5a206aebea03') // "Cupom de Desconto" tem aba própria
    .map((c) => ({
      id: c.id,
      name: c.name,
      slug: c.slug,
      url: `${normalized.site_base_url}/categoria/${c.slug}`,
      suggested_phrases: suggestPhrasesForCategoryName(c.name),
    }));
  return {
    ...normalized,
    available_categories,
  };
}

// GET /api/admin/pipeline/message-category-cta
export const getMessageCategoryCta = async (req, res) => {
  const dbCategories = await loadActiveCategoriesForCta();
  const raw = safeReadJson(P.msgCategoryCta, {});
  const normalized = normalizeCategoryCta(raw, dbCategories);
  return res.json({
    success: true,
    data: buildCategoryCtaResponse(normalized, dbCategories),
  });
};

// PUT /api/admin/pipeline/message-category-cta
// Aceita atualização parcial (toggles, fallback, cupons, mapa completo `categories`
// ou `category_patch: { id, enabled?, phrases?, remove? }` para editar 1 categoria).
export const setMessageCategoryCta = async (req, res) => {
  const body = req.body || {};
  const dbCategories = await loadActiveCategoriesForCta();
  const current = normalizeCategoryCta(safeReadJson(P.msgCategoryCta, {}), dbCategories);

  const nextCategories = { ...current.categories };
  if (body.categories && typeof body.categories === 'object' && !Array.isArray(body.categories)) {
    for (const k of Object.keys(nextCategories)) delete nextCategories[k];
    for (const [id, entry] of Object.entries(body.categories)) {
      if (!CAT_CTA_UUID_RE.test(id) || !entry || typeof entry !== 'object') continue;
      const phrases = sanitizeCatPhrases(entry.phrases, []);
      if (phrases.length > 0 || entry.enabled === false) {
        nextCategories[id] = { enabled: entry.enabled !== false, phrases };
      }
    }
  }

  if (body.category_patch && typeof body.category_patch === 'object') {
    const patch = body.category_patch;
    const catId = typeof patch.id === 'string' ? patch.id.trim() : '';
    if (!CAT_CTA_UUID_RE.test(catId)) {
      return res.status(400).json({ success: false, error: 'Categoria selecionada inválida.' });
    }
    if (patch.remove === true) {
      delete nextCategories[catId];
    } else {
      const prevEntry = nextCategories[catId] || { enabled: true, phrases: [] };
      const phrases = patch.phrases !== undefined ? sanitizeCatPhrases(patch.phrases, []) : prevEntry.phrases;
      const enabled = typeof patch.enabled === 'boolean' ? patch.enabled : prevEntry.enabled;
      if (phrases.length === 0 && enabled !== false) {
        delete nextCategories[catId];
      } else {
        nextCategories[catId] = { enabled, phrases };
      }
    }
  }

  if (body.fallback_path !== undefined) {
    const cleaned = sanitizeSafePath(body.fallback_path, '');
    if (!cleaned) {
      return res.status(400).json({ success: false, error: 'Caminho de fallback inválido (ex.: /promocoes-do-dia).' });
    }
  }
  if (body.coupon_path !== undefined) {
    const cleaned = sanitizeSafePath(body.coupon_path, '');
    if (!cleaned) {
      return res.status(400).json({ success: false, error: 'Caminho de cupons inválido (ex.: /cupons).' });
    }
  }

  const next = normalizeCategoryCta({
    ...current,
    telegram: typeof body.telegram === 'boolean' ? body.telegram : current.telegram,
    whatsapp: typeof body.whatsapp === 'boolean' ? body.whatsapp : current.whatsapp,
    fallback_enabled: typeof body.fallback_enabled === 'boolean' ? body.fallback_enabled : current.fallback_enabled,
    fallback_link_mode: typeof body.fallback_link_mode === 'string' ? body.fallback_link_mode : current.fallback_link_mode,
    fallback_path: body.fallback_path !== undefined ? body.fallback_path : current.fallback_path,
    fallback_phrases: body.fallback_phrases !== undefined ? body.fallback_phrases : current.fallback_phrases,
    coupon_enabled: typeof body.coupon_enabled === 'boolean' ? body.coupon_enabled : current.coupon_enabled,
    coupon_path: body.coupon_path !== undefined ? body.coupon_path : current.coupon_path,
    coupon_phrases: body.coupon_phrases !== undefined ? body.coupon_phrases : current.coupon_phrases,
    categories: nextCategories,
    updated_at: new Date().toISOString(),
    updated_by: req.admin?.email || null,
  }, dbCategories);

  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = P.msgCategoryCta + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2));
    fs.renameSync(tmp, P.msgCategoryCta);
    console.log(
      `[PIPELINE] message-category-cta salvo: tg=${next.telegram} wa=${next.whatsapp} cats=${Object.keys(next.categories).length} por ${next.updated_by || 'admin'}`
    );
    return res.json({
      success: true,
      data: buildCategoryCtaResponse(next, dbCategories),
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: 'Falha ao salvar configuração de categorias.' });
  }
};

// ===========================================================================
// POST URGENTE MANUAL (proxy autenticado → geekauto-pipeline 127.0.0.1:3013)
// ===========================================================================
const PIPELINE_MANUAL_URL = process.env.GEEKAUTO_PIPELINE_API_URL || 'http://127.0.0.1:3013';

// POST /api/admin/pipeline/manual/process  { text }
export const processManualUrgent = async (req, res) => {
  const text = req.body?.text;
  if (typeof text !== 'string' || text.trim().length < 10) {
    return res.status(400).json({ success: false, error: 'Cole uma mensagem válida (mínimo 10 caracteres).' });
  }
  if (Buffer.byteLength(text, 'utf8') > 8192) {
    return res.status(400).json({ success: false, error: 'Mensagem muito longa (máximo 8 KB).' });
  }
  try {
    const upstream = await fetch(`${PIPELINE_MANUAL_URL}/manual/process`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-admin-email': req.admin?.email || 'admin',
      },
      body: JSON.stringify({ text, campaign: req.body.campaign === true }),
      signal: AbortSignal.timeout(60_000),
    });
    const json = await upstream.json().catch(() => null);
    return res.status(upstream.status).json(json || { success: false, error: 'Sem resposta do processador.' });
  } catch (err) {
    console.error('[PIPELINE] erro em manual/process:', err.message);
    return res.status(502).json({ success: false, error: 'Serviço do pipeline indisponível no momento.' });
  }
};

// POST /api/admin/pipeline/manual/publish  { draftId, edited?, customText? }
export const publishManualUrgent = async (req, res) => {
  const { draftId, edited, customText } = req.body || {};
  if (typeof draftId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(draftId)) {
    return res.status(400).json({ success: false, error: 'Rascunho inválido. Processe a mensagem novamente.' });
  }
  if (edited === true && (typeof customText !== 'string' || !customText.trim() || customText.length > 4000)) {
    return res.status(400).json({ success: false, error: 'Texto editado inválido (1 a 4000 caracteres).' });
  }
  try {
    const upstream = await fetch(`${PIPELINE_MANUAL_URL}/manual/publish`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-admin-email': req.admin?.email || 'admin',
      },
      body: JSON.stringify({ draftId, edited: edited === true, customText: edited === true ? customText : null }),
      signal: AbortSignal.timeout(15_000),
    });
    const json = await upstream.json().catch(() => null);
    if (upstream.ok && json?.success) {
      console.log(`[PIPELINE] POST URGENTE enfileirado (${json?.data?.messageId}) por ${req.admin?.email || 'admin'}`);
    }
    return res.status(upstream.status).json(json || { success: false, error: 'Sem resposta do processador.' });
  } catch (err) {
    console.error('[PIPELINE] erro em manual/publish:', err.message);
    return res.status(502).json({ success: false, error: 'Serviço do pipeline indisponível no momento.' });
  }
};
