import express from 'express';
import { requireAdmin } from '../middleware/auth.js';
import {
  getPublicCanaisPage,
  getAdminCanaisPage,
  updateAdminCanaisPage,
} from '../controllers/canaisPageController.js';

const router = express.Router();

// Rate limiter simples por IP (sem dependência externa) para proteger leitura pública e gravação admin.
// TODO(security): autenticação do painel admin usa JWT em Bearer header (authFetch); migrar para cookies HttpOnly + CSRF é escopo global do projeto.
function createRateLimiter({ windowMs, max }) {
  const hits = new Map();
  return (req, res, next) => {
    const key = req.ip || req.socket?.remoteAddress || 'unknown';
    const now = Date.now();
    const entry = hits.get(key);
    if (!entry || now >= entry.resetAt) {
      hits.set(key, { count: 1, resetAt: now + windowMs });
      if (hits.size > 5000) {
        for (const [k, v] of hits) if (now >= v.resetAt) hits.delete(k);
      }
      return next();
    }
    entry.count += 1;
    if (entry.count > max) {
      return res.status(429).json({ success: false, error: 'Muitas requisições. Tente novamente em instantes.' });
    }
    return next();
  };
}

const publicLimiter = createRateLimiter({ windowMs: 60_000, max: 120 });
const adminLimiter = createRateLimiter({ windowMs: 60_000, max: 60 });

// Público: dados da página /canais
router.get('/', publicLimiter, getPublicCanaisPage);

// Admin: leitura e edição completa da página /canais
router.get('/admin', adminLimiter, requireAdmin, getAdminCanaisPage);
router.put('/admin', adminLimiter, requireAdmin, updateAdminCanaisPage);

export default router;
