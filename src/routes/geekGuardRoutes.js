import { Router } from 'express';
import { isIP } from 'node:net';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { requireAdmin } from '../middleware/auth.js';

function limit(max) {
  return rateLimit({
    windowMs: 15 * 60_000, max, standardHeaders: 'draft-7', legacyHeaders: false,
    keyGenerator(req) {
      const remote = req.socket.remoteAddress?.replace(/^::ffff:/, '');
      // O proxy local substitui x-client-socket-ip pelo endereço da conexão.
      const client = req.get('x-client-socket-ip');
      const local = remote === '127.0.0.1' || remote === '::1';
      return ipKeyGenerator(local && client && isIP(client) ? client : remote);
    },
    message: { success: false, error: 'Muitas tentativas. Aguarde alguns minutos.' },
  });
}

export function geekGuardRoutes({
  mode = process.env.GEEK_GUARD_MODE,
  publicRoutes = true,
  base = process.env.GEEKAUTO_WHATSAPP_URL || 'http://127.0.0.1:3011',
} = {}) {
  const router = Router();
  if (mode !== 'shadow') return router;

  function proxy(resource) {
    return async (req, res) => {
      res.set('Cache-Control', 'no-store');
      const body = { ...req.body, actor: req.admin?.email || req.admin?.id };
      if (resource === 'report' && body.image != null) {
        return res.status(400).json({ success: false, error: 'Envie apenas texto.' });
      }
      try {
        const response = await fetch(base + '/guard/' + resource, {
          signal: AbortSignal.timeout(15_000), method: req.method, redirect: 'error',
          headers: { 'Content-Type': 'application/json' },
          body: req.method === 'POST' ? JSON.stringify(body) : undefined,
        });
        const result = await response.json().catch(() => ({ success: false, error: 'Recurso indisponível.' }));
        return res.status(response.status).json(result);
      } catch {
        return res.status(502).json({ success: false, error: 'Geek Guard indisponível.' });
      }
    };
  }

  if (publicRoutes) {
    router.post('/geek-guard/verify', limit(60), proxy('verify'));
    router.post('/geek-guard/report', limit(6), proxy('report'));
  }
  router.get('/admin/geek-guard/connections', requireAdmin, proxy('connections'));
  router.get('/admin/geek-guard/overview', requireAdmin, proxy('overview'));
  for (const action of ['review', 'rules', 'session', 'access', 'analyze']) {
    router.post('/admin/geek-guard/' + action, requireAdmin, proxy(action));
  }
  return router;
}
