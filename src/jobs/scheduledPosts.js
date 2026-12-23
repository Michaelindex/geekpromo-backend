import { randomUUID } from 'node:crypto';
import pool from '../config/database.js';
import { sendTelegramMessage } from '../config/telegram.js';
import Product from '../models/Product.js';
import { check, nextTimes, renderPost, telegramHtml } from './postSchedule.js';

export async function transaction(fn, db = pool) {
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const query = async (sql, params = []) => (await conn.query(sql, params))[0];
    const result = await fn(query);
    await conn.commit();
    return result;
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

export async function options(query) {
  const groups = await query(
    'SELECT id,name FROM wa_disparo_groups WHERE active=1 AND is_mock=0 ORDER BY name',
  );
  const channels = await query(
    'SELECT id,name FROM wa_disparo_channels WHERE active=1 AND is_mock=0 ORDER BY name',
  );
  const outputs = await query(
    "SELECT id,title AS name,chat_id,username FROM telegram_output_channels WHERE active=1 AND status='verified' AND chat_id IS NOT NULL ORDER BY title",
  );
  const telegram = [{ id: 'main', name: 'Canal principal' }];
  const main = String(process.env.TELEGRAM_CHAT_ID || '').replace(/^@/, '').toLowerCase();
  const seen = new Set([main]);
  for (const output of outputs) {
    const chat = String(output.chat_id);
    if (seen.has(chat) || (main && String(output.username).replace(/^@/, '').toLowerCase() === main)) continue;
    seen.add(chat);
    telegram.push({ id: output.id, name: output.name });
  }
  const stores = await query('SELECT id,name FROM stores ORDER BY name');
  const categories = await query("SELECT id,name FROM categories WHERE status='active' ORDER BY name");
  return { groups, channels, telegram, stores, categories };
}

export function prepare(post, available) {
  for (const key of ['groups', 'channels', 'telegram']) {
    check(
      post.targets[key].every((id) => available[key].some((item) => item.id === id)),
      'Um destino foi desativado. Revise a seleção.',
    );
  }
  if (post.targets.allGroups) check(available.groups.length, 'Nenhum grupo ativo.');
  const store = available.stores.find((item) => item.id === post.storeId);
  if (post.targets.site) {
    check(store, 'Selecione uma loja cadastrada.');
    check(
      post.categories.every((id) => available.categories.some((item) => item.id === id)),
      'Categoria indisponível.',
    );
  }
  const texts = renderPost(post, store?.name);
  if (post.targets.allGroups || post.targets.groups.length || post.targets.channels.length) {
    check(
      texts.whatsapp && texts.whatsapp.length <= 4000,
      'Mensagem do WhatsApp vazia ou acima de 4.000 caracteres.',
    );
  }
  if (post.targets.telegram.length) {
    const max = post.image ? 1024 : 4096;
    check(
      texts.telegram && texts.telegram.length <= max,
      'Mensagem do Telegram vazia ou acima de ' + max + ' caracteres.',
    );
  }
  return texts;
}

async function publishSite(query, post, productId, description) {
  const [store] = await query('SELECT id FROM stores WHERE id=?', [post.storeId]);
  check(store, 'Loja indisponível.');
  const [current] = productId
    ? await query('SELECT id,slug FROM promotions WHERE id=? FOR UPDATE', [productId])
    : [];
  const id = current?.id || randomUUID();
  const slug = current?.slug || (await Product.generateSlug(post.title.slice(0, 230), null, query)) || id;
  const fields = {
    title: post.title,
    description: description
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('\n', '<br>'),
    store_id: post.storeId,
    partner_url: post.link,
    image_url: post.image || null,
    price_before: post.discountPrice != null ? post.price : null,
    price_now: post.discountPrice ?? post.price,
    has_discount: post.discountPrice != null ? 1 : 0,
    has_coupon: !!post.coupon,
    coupon_code: post.coupon || null,
    has_coupon_url: !!post.couponLink,
    coupon_url: post.couponLink || null,
    status: 'published',
    promotion_type: 'product',
    starts_at: null,
    expires_at: new Date(Date.now() + Number(process.env.PIPELINE_EXPIRES_DAYS || 7) * 86400000),
  };
  if (current) {
    await query('UPDATE promotions SET ?, created_at=NOW(), updated_at=NOW() WHERE id=?', [fields, id]);
    await query('DELETE FROM promotion_categories WHERE promotion_id=?', [id]);
  } else {
    await query('INSERT INTO promotions SET ?', [{ ...fields, id, slug }]);
  }
  if (post.categories.length) {
    await query('INSERT INTO promotion_categories (promotion_id,category_id) VALUES ?', [
      post.categories.map((category) => [id, category]),
    ]);
  }
  return { status: 'published', id, slug };
}

// Política máxima: cada ocorrência recebe jobs próprios, fora das regras da
// fila de ofertas. A escolha "todos" é resolvida novamente em cada disparo.
async function enqueueWhatsApp(query, runId, post, text, available) {
  const [setting] = await query(
    "SELECT JSON_UNQUOTE(JSON_EXTRACT(v,'$.mode')) AS mode FROM wa_disparo_settings WHERE k='global'",
  );
  check(setting?.mode === 'production', 'WhatsApp fora do modo de produção.');
  const groups = post.targets.allGroups ? available.groups.map((g) => g.id) : post.targets.groups;
  const destinations = [];
  const missing = [];
  for (const [key, ids] of [
    ['groups', groups],
    ['channels', post.targets.channels],
  ]) {
    for (const id of ids) {
      const target = available[key].find((t) => t.id === id);
      if (!target) missing.push(id);
      else destinations.push({ ...target, channel: key === 'channels' });
    }
  }
  check(destinations.length, 'Nenhum destino ativo no WhatsApp.');
  const now = Date.now();
  const rows = destinations.map((t) => [
    randomUUID(),
    'campaign',
    runId,
    t.id,
    t.channel,
    text,
    post.image || null,
    post.image ? 'image' : 'send',
    new Date(now - (t.channel ? 1 : 0)).toISOString().slice(0, 23).replace('T', ' '),
    new Date(now + 3600000).toISOString().slice(0, 23).replace('T', ' '),
    'planned',
    0,
  ]);
  await query(
    `INSERT INTO wa_disparo_sends
    (id,kind,offer_id,group_id,channel,text,image_url,no_preview_action,scheduled_at,expires_at,status,is_mock)
    VALUES ?`,
    [rows],
  );
  return { destinations, missing };
}

async function attempt(query, fn) {
  await query('SAVEPOINT destination');
  try {
    return await fn();
  } catch (error) {
    await query('ROLLBACK TO SAVEPOINT destination');
    console.error('[Agendados]', error.message);
    return {
      status: 'failed',
      error: error.status === 400 ? error.message : 'Falha ao preparar a publicação.',
    };
  }
}

export async function dispatchDue(query, now = Date.now()) {
  const [row] = await query(
    `SELECT * FROM scheduled_posts
    WHERE state='active' AND (next_at<=? OR manual_at<=?)
    ORDER BY COALESCE(manual_at,next_at) LIMIT 1 FOR UPDATE SKIP LOCKED`,
    [now, now],
  );
  if (!row) return null;
  const post = row.config;
  const runId = randomUUID();
  const available = await options(query);
  const texts = renderPost(post, available.stores.find((s) => s.id === post.storeId)?.name);
  const { targets } = post;
  const manual = row.manual_at != null && row.next_at > now;
  const due = manual ? row.manual_at : row.next_at;
  const occurrences = row.occurrences + (manual ? 0 : 1);
  // Após indisponibilidade, executa uma vez e pula os horários acumulados.
  const next = manual ? row.next_at : (nextTimes(post.schedule, now, occurrences)[0] ?? null);
  const wa =
    targets.allGroups || targets.groups.length || targets.channels.length
      ? await attempt(query, () => enqueueWhatsApp(query, runId, post, texts.whatsapp, available))
      : null;
  const site = targets.site
    ? await attempt(query, () => publishSite(query, post, row.product_id, texts.site))
    : null;
  const telegram = targets.telegram.length
    ? {
        text: texts.telegram,
        image: post.image,
        sends: targets.telegram.map((id) => ({
          id,
          name: available.telegram.find((t) => t.id === id)?.name || id,
          status: 'pending',
        })),
      }
    : null;
  await query(
    `INSERT INTO scheduled_post_runs (id,post_id,due_at,source,site,whatsapp,telegram,telegram_pending)
    VALUES (?,?,?,?,?,?,?,?)`,
    [
      runId,
      row.id,
      due,
      manual ? 'manual' : 'schedule',
      JSON.stringify(site),
      JSON.stringify(wa),
      JSON.stringify(telegram),
      !!telegram,
    ],
  );
  await query(
    `UPDATE scheduled_posts SET next_at=?,manual_at=NULL,occurrences=?,product_id=?,state=?,version=version+1 WHERE id=?`,
    [next, occurrences, site?.id || row.product_id, next ? 'active' : 'done', row.id],
  );
  return { runId, notify: !!wa?.destinations };
}

// Marca a tentativa antes de chamar a API. Se a conexão cair após o envio,
// o histórico mostra a incerteza e a recuperação não duplica a mensagem.
export async function sendNextTelegram(db = pool, send = sendTelegramMessage) {
  const job = await transaction(async (query) => {
    const [run] = await query(`SELECT id,telegram FROM scheduled_post_runs WHERE telegram_pending=1
      ORDER BY due_at LIMIT 1 FOR UPDATE SKIP LOCKED`);
    if (!run) return null;
    const index = run.telegram.sends.findIndex((t) => t.status === 'pending');
    const target = run.telegram.sends[index];
    const [channel] =
      target.id === 'main'
        ? [{ chat_id: process.env.TELEGRAM_CHAT_ID }]
        : await query(
            "SELECT chat_id FROM telegram_output_channels WHERE id=? AND status='verified' AND active=1",
            [target.id],
          );
    const path = '$.sends[' + index + '].status';
    await query(
      'UPDATE scheduled_post_runs SET telegram=JSON_SET(telegram,?,?), telegram_pending=? WHERE id=?',
      [path, 'unconfirmed', index + 1 < run.telegram.sends.length, run.id],
    );
    return { ...run, path, chatId: channel?.chat_id };
  }, db);
  if (!job) return false;
  let status = 'sent';
  try {
    if (!job.chatId || !process.env.TELEGRAM_BOT_TOKEN) throw new Error('Destino ou bot indisponível');
    await send(telegramHtml(job.telegram.text), job.telegram.image || null, {
      chatId: job.chatId,
      timeoutMs: 20000,
    });
  } catch (error) {
    status = 'failed';
    console.error('[Agendados] Telegram', error.message);
  }
  await db.query('UPDATE scheduled_post_runs SET telegram=JSON_SET(telegram,?,?) WHERE id=?', [
    job.path,
    status,
    job.id,
  ]);
  return true;
}

export function startPostScheduler() {
  let busy = false;
  let sending = false;
  async function tick() {
    if (busy) return;
    busy = true;
    try {
      for (let i = 0; i < 20; i++) {
        const result = await transaction((query) => dispatchDue(query));
        if (!result) break;
        if (result.notify) {
          const url = process.env.GEEKAUTO_WA_DISPARO_URL || 'http://127.0.0.1:3012';
          fetch(url + '/internal/campaign-ready', {
            method: 'POST',
            signal: AbortSignal.timeout(5000),
          }).catch((err) => console.error('[Agendados] WhatsApp aguardando sincronização', err.message));
        }
      }
    } catch (error) {
      console.error('[Agendados]', error.message);
    } finally {
      busy = false;
    }
    if (sending) return;
    sending = true;
    try {
      while (await sendNextTelegram()) {
        /* esgota a fila persistida */
      }
    } catch (error) {
      console.error('[Agendados] Telegram', error.message);
    } finally {
      sending = false;
    }
  }
  const timer = setInterval(tick, 1000);
  return () => clearInterval(timer);
}
