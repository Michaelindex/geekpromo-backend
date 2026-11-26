import crypto from 'node:crypto';
import SiteConfig from '../models/SiteConfig.js';

export const CANAIS_CONFIG_KEY = 'canais_page_config';
const ALLOWED_ICONS = new Set(['whatsapp', 'telegram', 'globe', 'none']);
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const SAFE_LOCAL_IMAGE_RE = /^\/(images|uploads)\/[a-zA-Z0-9._/-]+$/;
const MAX_ITEMS = 50;

export const DEFAULT_CANAIS_PAGE = Object.freeze({
  title: 'Grupos e Canais',
  items: [
    {
      id: 'site',
      name: 'Site Geek Promo',
      description: '',
      buttonText: 'Acessar o site',
      cta: 'https://geekpromo.com.br',
      useDynamicWhatsAppLink: false,
      image: '',
      icon: 'globe',
      showIconInThumb: false,
      accent: '#F97316',
      active: true,
    },
    {
      id: 'club-do-smartphone',
      name: 'Club do Smartphone',
      description: 'Ofertas e cupons exclusivamente de smartphones de todas as marcas: Samsung, Motorola, Xiaomi, Apple e muito mais.',
      buttonText: 'Entrar no grupo',
      cta: 'https://chat.whatsapp.com/H4zMSWrUjap3APSs2qWV0F?s=cl&p=i&iam=2',
      useDynamicWhatsAppLink: false,
      image: '/images/canal-club-do-smartphone.jpg',
      icon: 'whatsapp',
      showIconInThumb: false,
      accent: '#25D366',
      active: true,
    },
    {
      id: 'samsung',
      name: 'Samsung',
      description: 'Ofertas e cupons exclusivos de smartphones Samsung, de todas as linhas Galaxy.',
      buttonText: 'Entrar no grupo',
      cta: 'https://chat.whatsapp.com/BLgk7JFJeDRCOAsoeGNI1c?s=cl&p=i&iam=2',
      useDynamicWhatsAppLink: false,
      image: '/images/canal-samsung.jpg',
      icon: 'whatsapp',
      showIconInThumb: false,
      accent: '#25D366',
      active: true,
    },
    {
      id: 'tecno',
      name: 'Tech no Preço',
      description: 'Smartphones, smartwatches, fones e gadgets tech com os melhores preços.',
      buttonText: 'Entrar no canal',
      cta: 'https://t.me/TechNoPrecoBR',
      useDynamicWhatsAppLink: false,
      image: '/images/canal-tecno-preco.webp',
      icon: 'telegram',
      showIconInThumb: false,
      accent: '#3B82F6',
      active: true,
    },
    {
      id: 'tenis',
      name: 'Tênis Pro',
      description: 'Tênis de corrida, casuais e de marca com descontos reais. Nike, Adidas, Mizuno e muito mais.',
      buttonText: 'Entrar no canal',
      cta: 'https://t.me/TenisPros',
      useDynamicWhatsAppLink: false,
      image: '/images/canal-tenis-pro.jpg',
      icon: 'telegram',
      showIconInThumb: false,
      accent: '#EC4899',
      active: true,
    },
    {
      id: 'beleza',
      name: 'Beleza em Conta',
      description: 'Batons, maquiagens, cremes e produtos de beleza com preços incríveis.',
      buttonText: 'Entrar no canal',
      cta: 'https://t.me/BelezaEmConta',
      useDynamicWhatsAppLink: false,
      image: '/images/canal-beleza-em-conta.webp',
      icon: 'telegram',
      showIconInThumb: false,
      accent: '#A855F7',
      active: true,
    },
    {
      id: 'whatsapp',
      name: 'WhatsApp',
      description: 'Receba as melhores promoções direto no WhatsApp. Canal oficial da Geek Promo.',
      buttonText: 'Entrar no canal',
      cta: '',
      useDynamicWhatsAppLink: true,
      image: '',
      icon: 'whatsapp',
      showIconInThumb: true,
      accent: '#25D366',
      active: true,
    },
  ],
});

function isSafeHttpUrl(raw) {
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
}

function isSafeImageSrc(raw) {
  if (!raw) return true;
  if (raw.includes('..') || raw.includes('\\')) return false;
  if (SAFE_LOCAL_IMAGE_RE.test(raw)) return true;
  return isSafeHttpUrl(raw);
}

export function validateCanaisPayload(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { error: 'Payload inválido.' };
  }

  const title = typeof body.title === 'string' ? body.title.trim() : '';
  if (!title || title.length > 80) {
    return { error: 'Título da página deve ter entre 1 e 80 caracteres.' };
  }

  if (!Array.isArray(body.items)) {
    return { error: 'Lista de cards inválida.' };
  }
  if (body.items.length > MAX_ITEMS) {
    return { error: `Máximo de ${MAX_ITEMS} cards permitidos.` };
  }

  const seenIds = new Set();
  const cleanItems = [];

  for (let i = 0; i < body.items.length; i += 1) {
    const raw = body.items[i];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { error: `Card #${i + 1} inválido.` };
    }

    let id = typeof raw.id === 'string' ? raw.id.trim() : '';
    if (!id || !SAFE_ID_RE.test(id) || seenIds.has(id)) {
      id = `item-${crypto.randomUUID().slice(0, 8)}`;
    }
    seenIds.add(id);

    const name = typeof raw.name === 'string' ? raw.name.trim() : '';
    if (!name || name.length > 100) {
      return { error: `Card #${i + 1}: título é obrigatório (máx. 100 caracteres).` };
    }

    const description = typeof raw.description === 'string' ? raw.description.trim() : '';
    if (description.length > 300) {
      return { error: `Card "${name}": descrição deve ter no máximo 300 caracteres.` };
    }

    const buttonText = typeof raw.buttonText === 'string' ? raw.buttonText.trim() : '';
    if (!buttonText || buttonText.length > 60) {
      return { error: `Card "${name}": texto do botão é obrigatório (máx. 60 caracteres).` };
    }

    const useDynamicWhatsAppLink = raw.useDynamicWhatsAppLink === true;
    const cta = typeof raw.cta === 'string' ? raw.cta.trim() : '';
    if (!useDynamicWhatsAppLink) {
      if (!cta || cta.length > 1000 || !isSafeHttpUrl(cta)) {
        return { error: `Card "${name}": informe um link válido começando com https:// ou http://.` };
      }
    } else if (cta && (cta.length > 1000 || !isSafeHttpUrl(cta))) {
      return { error: `Card "${name}": link inválido.` };
    }

    const image = typeof raw.image === 'string' ? raw.image.trim() : '';
    if (image.length > 1000 || !isSafeImageSrc(image)) {
      return { error: `Card "${name}": URL da imagem inválida (use upload ou link https://).` };
    }

    const icon = typeof raw.icon === 'string' && ALLOWED_ICONS.has(raw.icon) ? raw.icon : 'none';
    const accent = typeof raw.accent === 'string' && HEX_COLOR_RE.test(raw.accent.trim())
      ? raw.accent.trim()
      : '#25D366';

    cleanItems.push({
      id,
      name,
      description,
      buttonText,
      cta,
      useDynamicWhatsAppLink,
      image,
      icon,
      showIconInThumb: raw.showIconInThumb === true,
      accent,
      active: raw.active !== false,
    });
  }

  return { data: { title, items: cleanItems } };
}

async function loadStoredConfig() {
  const row = await SiteConfig.getByKey(CANAIS_CONFIG_KEY);
  if (!row || !row.config_value) {
    return {
      title: DEFAULT_CANAIS_PAGE.title,
      items: DEFAULT_CANAIS_PAGE.items.map((x) => ({ ...x })),
      fromDefault: true,
    };
  }
  try {
    const parsed = JSON.parse(row.config_value);
    const validated = validateCanaisPayload(parsed);
    if (validated.data) {
      return { ...validated.data, fromDefault: false };
    }
  } catch {
    // fallback seguro caso JSON salvo esteja corrompido
  }
  return {
    title: DEFAULT_CANAIS_PAGE.title,
    items: DEFAULT_CANAIS_PAGE.items.map((x) => ({ ...x })),
    fromDefault: true,
  };
}

// GET /api/canais-page (público)
export const getPublicCanaisPage = async (_req, res) => {
  try {
    const [cfg, whatsappLink] = await Promise.all([
      loadStoredConfig(),
      SiteConfig.getValue('whatsapp_group_link', 'https://geekpromo.com.br/geek-grupo/entrar'),
    ]);

    const items = cfg.items
      .filter((item) => item.active !== false)
      .map((item) => ({
        ...item,
        cta: item.useDynamicWhatsAppLink
          ? (isSafeHttpUrl(whatsappLink || '') ? whatsappLink : item.cta)
          : item.cta,
      }));

    res.json({
      success: true,
      data: {
        title: cfg.title,
        items,
      },
    });
  } catch (error) {
    console.error('❌ Erro ao carregar página /canais:', error.message);
    res.status(500).json({ success: false, error: 'Erro ao carregar canais' });
  }
};

// GET /api/canais-page/admin (admin autenticado)
export const getAdminCanaisPage = async (_req, res) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    const [cfg, whatsappLink] = await Promise.all([
      loadStoredConfig(),
      SiteConfig.getValue('whatsapp_group_link', 'https://geekpromo.com.br/geek-grupo/entrar'),
    ]);

    res.json({
      success: true,
      data: {
        title: cfg.title,
        items: cfg.items,
        whatsappGroupLink: isSafeHttpUrl(whatsappLink || '') ? whatsappLink : '',
        fromDefault: cfg.fromDefault,
      },
    });
  } catch (error) {
    console.error('❌ Erro ao carregar configuração admin de /canais:', error.message);
    res.status(500).json({ success: false, error: 'Erro ao carregar configuração de /canais' });
  }
};

// PUT /api/canais-page/admin (admin autenticado)
export const updateAdminCanaisPage = async (req, res) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    const validated = validateCanaisPayload(req.body);
    if (validated.error) {
      return res.status(400).json({ success: false, error: validated.error });
    }

    const serialized = JSON.stringify(validated.data);
    if (Buffer.byteLength(serialized, 'utf8') > 60000) {
      return res.status(400).json({ success: false, error: 'Configuração excede o tamanho máximo permitido.' });
    }

    const existing = await SiteConfig.getByKey(CANAIS_CONFIG_KEY);
    if (existing) {
      await SiteConfig.updateByKey(CANAIS_CONFIG_KEY, {
        config_value: serialized,
        description: 'Configuração de cards e textos da página pública /canais',
      });
    } else {
      await SiteConfig.create({
        config_key: CANAIS_CONFIG_KEY,
        config_value: serialized,
        description: 'Configuração de cards e textos da página pública /canais',
      });
    }

    const whatsappLink = await SiteConfig.getValue('whatsapp_group_link', 'https://geekpromo.com.br/geek-grupo/entrar');

    res.json({
      success: true,
      data: {
        title: validated.data.title,
        items: validated.data.items,
        whatsappGroupLink: isSafeHttpUrl(whatsappLink || '') ? whatsappLink : '',
        fromDefault: false,
      },
      message: 'Página /canais atualizada com sucesso',
    });
  } catch (error) {
    console.error('❌ Erro ao salvar configuração de /canais:', error.message);
    res.status(500).json({ success: false, error: 'Erro ao salvar configuração de /canais' });
  }
};
