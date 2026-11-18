import { Router } from 'express';
import { requireAdmin } from '../middleware/auth.js';
import { adminProxy, agentSync, installerDownload } from '../controllers/waDisparoController.js';

// Montado em /api. Só responde aos próprios caminhos; o resto segue adiante.
const router = Router();

router.get('/admin/wa-disparo/installer/download', requireAdmin, installerDownload); // ZIP do instalador (binário)
router.all(/^\/admin\/wa-disparo(\/.*)?$/, requireAdmin, adminProxy); // painel (login de admin)
router.post('/wa-disparo/agent/sync', agentSync);                      // agente do Mac (token próprio)

export default router;
