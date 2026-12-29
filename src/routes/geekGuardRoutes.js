import { Router } from 'express';
import { isIP } from 'node:net';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import sharp from 'sharp';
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

async function capture(data) {
  if (typeof data !== 'string' || data.length > 6_000_000) throw new Error('Tamanho inválido');
  const image = sharp(Buffer.from(data, 'base64'), { limitInputPixels: 20_000_000 });
  const info = await image.metadata();
  if (!['png', 'jpeg', 'webp'].includes(info.format)) throw new Error('Formato inválido');
  const bytes = await image.rotate().resize(1200, 1200, { fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 78 }).toBuffer();
  if (bytes.length > 540_000) throw new Error('Imagem grande');
  return bytes.toString('base64');
}

export function geekGuardRoutes({
  mode = process.env.GEEK_GUARD_MODE,
  base = process.env.GEEKAUTO_WHATSAPP_URL || 'http://127.0.0.1:3011',
} = {}) {
  const router = Router();
  if (mode !== 'shadow') return router;

  function proxy(resource) {
    return async (req, res) => {
      res.set('Cache-Control', 'no-store');
      const body = { ...req.body, actor: req.admin?.email || req.admin?.id };
      if (resource === 'report' && body.image) {
        try {
          body.image = await capture(body.image);
        } catch {
          return res.status(400).json({ success: false, error: 'Envie uma captura menor em PNG, JPEG ou WebP.' });
        }
      }
      try {
        const endpoint = resource === 'evidence' ? resource + '/' + req.params.id : resource;
        const response = await fetch(base + '/guard/' + endpoint, {
          signal: AbortSignal.timeout(15_000), method: req.method, redirect: 'error',
          headers: { 'Content-Type': 'application/json' },
          body: req.method === 'POST' ? JSON.stringify(body) : undefined,
        });
        if (resource === 'evidence' && response.ok) {
          return res.type('image/jpeg').send(Buffer.from(await response.arrayBuffer()));
        }
        const result = await response.json().catch(() => ({ success: false, error: 'Recurso indisponível.' }));
        return res.status(response.status).json(result);
      } catch {
        return res.status(502).json({ success: false, error: 'Geek Guard indisponível.' });
      }
    };
  }

  router.post('/geek-guard/verify', limit(60), proxy('verify'));
  router.post('/geek-guard/report', limit(6), proxy('report'));
  router.get('/admin/geek-guard/overview', requireAdmin, proxy('overview'));
  router.get('/admin/geek-guard/evidence/:id([0-9a-f-]{36})', requireAdmin, proxy('evidence'));
  for (const action of ['review', 'rules', 'session', 'analyze']) {
    router.post('/admin/geek-guard/' + action, requireAdmin, proxy(action));
  }
  return router;
}
