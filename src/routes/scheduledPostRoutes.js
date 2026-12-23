import { Router } from 'express';
import { randomUUID } from 'node:crypto';
import { query } from '../config/database.js';
import { transaction, options, prepare } from '../jobs/scheduledPosts.js';
import { check, nextTimes, tags, validatePost } from '../jobs/postSchedule.js';

const router = Router();

function handle(fn) {
  return async (req, res) => {
    try {
      const data = await fn(req);
      res.json({ success: true, data });
    } catch (error) {
      if (!error.status) console.error('[Agendados]', error.message);
      res
        .status(error.status || 500)
        .json({ success: false, error: error.status ? error.message : 'Falha ao acessar as campanhas.' });
    }
  };
}

router.get(
  '/',
  handle(async () => {
    const posts = await query('SELECT * FROM scheduled_posts ORDER BY created_at DESC');
    return { posts, tags, ...(await options(query)) };
  }),
);

router.get(
  '/:id/history',
  handle(async (req) => {
    const runs = await query(
      `SELECT id,due_at,source,site,whatsapp,telegram FROM scheduled_post_runs
    WHERE post_id=? ORDER BY due_at DESC LIMIT 100`,
      [req.params.id],
    );
    if (!runs.length) return [];
    const sends = await query(
      `SELECT offer_id,group_id,status,detail FROM wa_disparo_sends
    WHERE kind='campaign' AND offer_id IN (?)`,
      [runs.map((r) => r.id)],
    );
    return runs.map((run) => ({
      ...run,
      sends: sends
        .filter((s) => s.offer_id === run.id)
        .map((s) => ({
          ...s,
          name: run.whatsapp?.destinations?.find((t) => t.id === s.group_id)?.name || s.group_id,
        })),
    }));
  }),
);

router.post(
  '/preview',
  handle(async (req) => {
    const post = validatePost(req.body.config);
    const texts = prepare(post, await options(query));
    return { texts, times: nextTimes(post.schedule, Date.now(), Number(req.body.used) || 0, 6) };
  }),
);

router.post(
  '/',
  handle(async (req) => {
    const post = validatePost(req.body.config);
    prepare(post, await options(query));
    const [next] = nextTimes(post.schedule, Date.now());
    check(next, 'Não há horário futuro. Revise a agenda.');
    const id = randomUUID();
    await query("INSERT INTO scheduled_posts (id,config,state,next_at,actor) VALUES (?,?,'active',?,?)", [
      id,
      JSON.stringify(post),
      next,
      req.admin?.email || 'admin',
    ]);
    return { id };
  }),
);

router.put(
  '/:id',
  handle((req) =>
    transaction(async (run) => {
      const [row] = await run('SELECT * FROM scheduled_posts WHERE id=? FOR UPDATE', [req.params.id]);
      check(
        row && row.version === req.body.version,
        'Campanha atualizada em outra operação. Recarregue o painel.',
      );
      check(
        ['active', 'paused'].includes(row.state) && !row.manual_at,
        'Esta campanha já encerrou ou tem um disparo em andamento.',
      );
      const { action } = req.body;
      let next = row.next_at;
      let state = row.state;
      let config = row.config;
      let manual = null;
      const now = Date.now();
      switch (action) {
        case 'edit':
          config = validatePost(req.body.config);
          prepare(config, await options(run));
          [next] = nextTimes(config.schedule, now, row.occurrences);
          check(next, 'Não há horário futuro. Revise a agenda.');
          break;
        case 'pause':
          state = 'paused';
          break;
        case 'resume':
          [next] = nextTimes(config.schedule, now, row.occurrences);
          check(next, 'Edite a campanha para adicionar um horário futuro.');
          state = 'active';
          break;
        case 'cancel':
          next = null;
          state = 'cancelled';
          break;
        case 'skip':
          [next] = nextTimes(config.schedule, Math.max(now, next), row.occurrences);
          if (!next) state = 'done';
          break;
        case 'send':
          check(state === 'active', 'Retome a campanha antes de disparar.');
          manual = now;
          break;
        default:
          check(false, 'Ação inválida.');
      }
      await run(
        `UPDATE scheduled_posts SET config=?,state=?,next_at=?,manual_at=?,actor=?,version=version+1 WHERE id=?`,
        [JSON.stringify(config), state, next ?? null, manual, req.admin?.email || 'admin', row.id],
      );
      return { id: row.id };
    }),
  ),
);

export default router;
