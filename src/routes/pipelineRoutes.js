import { Router } from 'express';
import { requireAdmin } from '../middleware/auth.js';
import scheduledPostRoutes from './scheduledPostRoutes.js';
import {
  getStatus, start, stop, setMode, dryRunLog, failedLog,
  dedupSkippedLog, dedupActive, setTelegramEnabled,
  getCategoriesPublish, setCategoriesPublish,
  getDedupConfig, setDedupConfig,
  getBlockFilters, setBlockFilters,
  getMessageFlow, getMessageImage,
  getMessageTemplates, setMessageTemplates, previewMessageTemplate,
  getMessageInstructions, setMessageInstructions,
  getMessageWatermark, setMessageWatermark,
  getMessageCategoryCta, setMessageCategoryCta,
  processManualUrgent, publishManualUrgent,
} from '../controllers/pipelineController.js';

const router = Router();

// Todas as rotas exigem JWT admin
router.use(requireAdmin);
router.use('/scheduled-posts', scheduledPostRoutes);

router.get('/status', getStatus);
router.post('/start', start);
router.post('/stop', stop);
router.post('/mode', setMode);
router.post('/telegram', setTelegramEnabled);
router.get('/dry-run', dryRunLog);
router.get('/failed', failedLog);
router.get('/dedup-skipped', dedupSkippedLog);
router.get('/dedup-active', dedupActive);
router.get('/categories-publish', getCategoriesPublish);
router.put('/categories-publish', setCategoriesPublish);
router.get('/dedup-config', getDedupConfig);
router.put('/dedup-config', setDedupConfig);
router.get('/block-filters', getBlockFilters);
router.put('/block-filters', setBlockFilters);

// Relatório "Fluxo de Mensagens" — últimos 7 dias (read-only).
router.get('/message-flow', getMessageFlow);
router.get('/message-image', getMessageImage);

// Templates editáveis das mensagens do Telegram.
router.get('/message-templates', getMessageTemplates);
router.put('/message-templates', setMessageTemplates);
router.post('/message-templates/preview', previewMessageTemplate);

// Toggle runtime das instruções de compra nas mensagens (Telegram / WhatsApp).
router.get('/message-instructions', getMessageInstructions);
router.put('/message-instructions', setMessageInstructions);

// Instrução invisível (marca d'água zero-width) nas mensagens (Telegram / WhatsApp).
router.get('/message-watermark', getMessageWatermark);
router.put('/message-watermark', setMessageWatermark);

// Frase + link da categoria no final das mensagens (Telegram / WhatsApp).
router.get('/message-category-cta', getMessageCategoryCta);
router.put('/message-category-cta', setMessageCategoryCta);

// Post Urgente manual (processar mensagem crua → enfileirar em 1º lugar).
router.post('/manual/process', processManualUrgent);
router.post('/manual/publish', publishManualUrgent);

export default router;
