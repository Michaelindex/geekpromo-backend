// WhatsApp Disparo: proxy autenticado para o processo geekauto-wa-disparo
// (127.0.0.1:3012), no mesmo padrão do WhatsApp captação. Aqui não há regra de
// negócio: só repasse, com o e-mail do admin para a auditoria.

const SERVICE_URL = process.env.GEEKAUTO_WA_DISPARO_URL || 'http://127.0.0.1:3012';

async function forward(req, res, pathname, headers) {
  try {
    const qs = req.originalUrl.includes('?') ? req.originalUrl.slice(req.originalUrl.indexOf('?')) : '';
    const hasBody = !['GET', 'HEAD', 'DELETE'].includes(req.method);
    const upstream = await fetch(`${SERVICE_URL}${pathname}${qs}`, {
      method: req.method,
      headers: { 'Content-Type': 'application/json', ...headers },
      body: hasBody ? JSON.stringify(req.body ?? {}) : undefined,
      signal: AbortSignal.timeout(30_000),
    });
    const json = await upstream.json().catch(() => null);
    return res.status(upstream.status).json(json || { success: false, error: 'sem resposta do serviço' });
  } catch {
    return res.status(502).json({ success: false, error: 'serviço do WhatsApp Disparo indisponível' });
  }
}

// /api/admin/wa-disparo/<resto> → /admin/<resto>
export const adminProxy = (req, res) => forward(req, res, `/admin${req.path.replace(/^\/admin\/wa-disparo/, '')}`, {
  'x-wa-actor': req.admin?.email || 'admin',
});

// Agente do Mac (polling): autenticação pelo token do agente, validada no serviço.
export const agentSync = (req, res) => forward(req, res, '/agent/sync', {
  Authorization: req.headers.authorization || '',
});

// Download do instalador do Mac (binário): o proxy acima é só JSON.
export const installerDownload = async (req, res) => {
  try {
    const upstream = await fetch(`${SERVICE_URL}/admin/installer/download`, {
      headers: { 'x-wa-actor': req.admin?.email || 'admin' }, signal: AbortSignal.timeout(30_000),
    });
    if (!upstream.ok) {
      const json = await upstream.json().catch(() => null);
      return res.status(upstream.status).json(json || { success: false, error: 'instalador indisponível' });
    }
    for (const h of ['content-type', 'content-disposition', 'x-installer-sha256']) {
      const v = upstream.headers.get(h);
      if (v) res.setHeader(h, v);
    }
    res.setHeader('Cache-Control', 'no-store');
    return res.send(Buffer.from(await upstream.arrayBuffer()));
  } catch {
    return res.status(502).json({ success: false, error: 'serviço do WhatsApp Disparo indisponível' });
  }
};
