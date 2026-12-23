const DAY = 86400000;
const HOUR = 3600000;
const clock = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'America/Sao_Paulo',
  dateStyle: 'short',
  timeStyle: 'medium',
});

export function check(condition, message) {
  if (!condition) throw Object.assign(new Error(message), { status: 400 });
}

function day(value) {
  const ms = Date.parse(value + 'T00:00:00Z');
  check(
    /^\d{4}-\d{2}-\d{2}$/.test(value) &&
      Number.isFinite(ms) &&
      new Date(ms).toISOString().slice(0, 10) === value,
    'Data inválida.',
  );
  return ms;
}

// Aritmética de calendário em dias civis. Consulta o fuso também na conversão
// de volta para UTC, independentemente do fuso configurado na VPS.
function localTime(ms) {
  return Date.parse(clock.format(ms).replace(' ', 'T') + 'Z');
}
function instant(local) {
  const estimate = local + 3 * HOUR;
  return estimate + local - localTime(estimate);
}

function distinct(values) {
  check(Array.isArray(values), 'Seleção inválida.');
  return [...new Set(values)];
}

export function nextTimes(rule, after, used = 0, count = 1) {
  check(rule && ['once', 'days', 'hours', 'week', 'dates'].includes(rule.kind), 'Escolha a recorrência.');
  const start = day(rule.start);
  const last = rule.end ? day(rule.end) : Infinity;
  check(start <= last, 'A data final deve ser igual ou posterior ao início.');
  const limit = rule.limit ?? Infinity;
  check(
    rule.limit == null || (Number.isInteger(limit) && limit > 0 && limit <= 100000),
    'Quantidade inválida.',
  );
  const times = distinct(rule.times).sort();
  check(
    times.length && times.length <= 48 && times.every((t) => /^([01]\d|2[0-3]):[0-5]\d$/.test(t)),
    'Informe horários válidos.',
  );
  const offsets = times.map((t) => Number(t.slice(0, 2)) * HOUR + Number(t.slice(3)) * 60000);
  const interval = rule.interval;
  if (['hours', 'days'].includes(rule.kind)) {
    check(Number.isInteger(interval) && interval >= 1 && interval <= 365, 'Intervalo inválido (1 a 365).');
  }
  const wanted = Math.min(limit - used, count);
  const result = [];
  if (rule.kind === 'hours') {
    check(times.length === 1, 'Escolha um horário inicial.');
    const first = instant(start + offsets[0]);
    const step = interval * HOUR;
    let at = first + Math.max(0, Math.floor((after - first) / step) + 1) * step;
    while (result.length < wanted && localTime(at) < last + DAY) {
      result.push(at);
      at += step;
    }
    return result;
  }
  const weekdays = rule.kind === 'week' ? distinct(rule.weekdays) : null;
  if (weekdays)
    check(
      weekdays.length && weekdays.every((n) => Number.isInteger(n) && n >= 0 && n <= 6),
      'Escolha os dias da semana.',
    );
  const dates =
    rule.kind === 'dates'
      ? distinct(rule.dates)
          .map(day)
          .sort((a, b) => a - b)
      : null;
  if (dates)
    check(dates.length && dates.every((d) => d >= start && d <= last), 'Escolha datas dentro do período.');
  if (rule.kind === 'once') check(times.length === 1, 'Escolha apenas um horário.');
  const today = Math.floor(localTime(after) / DAY) * DAY;
  const step = rule.kind === 'days' ? interval * DAY : DAY;
  const first = start + Math.max(0, Math.ceil((today - start) / step)) * step;
  for (let index = 0; result.length < wanted; index++) {
    const date = dates ? dates[index] : first + index * step;
    if (date === undefined || date > last || (rule.kind === 'once' && date !== start)) break;
    if (weekdays && !weekdays.includes(new Date(date).getUTCDay())) continue;
    for (const offset of offsets) {
      const at = instant(date + offset);
      if (at > after && result.length < wanted) result.push(at);
    }
  }
  return result;
}

const brl = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' });

function readPrice(value, label) {
  if (value == null) return null;
  let text = String(value).trim();
  if (typeof value === 'string' && !text) return null;
  if (/^\d{1,3}(\.\d{3})+,\d{1,2}$/.test(text)) text = text.replaceAll('.', '');
  const price = Number(text.replace(',', '.'));
  check(
    (typeof value === 'number' || typeof value === 'string') &&
      /^\d+([,.]\d{1,2})?$/.test(text) && price >= 0.01 && price <= 99999999.99,
    'Informe um ' + label + ' válido, com até duas casas decimais.',
  );
  return price;
}

export const tags = [
  'titulo', 'preco', 'preco_normal', 'preco_desconto', 'codigo', 'link',
  'link_cupom', 'descricao', 'instrucoes', 'loja',
];
export function renderPost(post, storeName = '') {
  const normal = post.price ? brl.format(post.price) : '';
  const discounted = post.discountPrice ? brl.format(post.discountPrice) : '';
  const values = {
    titulo: post.title,
    preco: discounted ? `De ${normal} por ${discounted}` : normal,
    preco_normal: normal,
    preco_desconto: discounted,
    codigo: post.coupon,
    link: post.link,
    link_cupom: post.couponLink,
    descricao: post.description,
    instrucoes: post.instructions,
    loja: storeName,
  };
  function render(input) {
    return input
      .split('\n')
      .map((line) => {
        let empty = false;
        let filled = false;
        const text = line.replace(/\{([\w]+)\}/g, (_, key) => {
          check(tags.includes(key), 'Tag desconhecida {' + key + '}.');
          if (!values[key]) empty = true;
          else filled = true;
          return values[key] || '';
        });
        return empty && !filled ? '' : text;
      })
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }
  return {
    price: values.preco,
    whatsapp: render(post.message),
    telegram: render(post.telegramMessage || post.message),
    site: render(post.siteText || post.description || post.message),
  };
}

export function validatePost(input) {
  check(input && typeof input === 'object', 'Campanha inválida.');
  const post = { schedule: input.schedule, priority: 'maximum' };
  for (const [key, max] of Object.entries({
    name: 150,
    title: 500,
    message: 4000,
    telegramMessage: 4000,
    siteText: 4000,
    description: 4000,
    coupon: 50,
    instructions: 1000,
    couponLink: 2048,
    link: 2048,
    image: 2048,
    storeId: 36,
  })) {
    const value = input[key] ?? '';
    check(typeof value === 'string' && value.length <= max, 'Campo inválido ou longo demais (' + key + ').');
    post[key] = value.trim();
  }
  for (const url of [post.link, post.image, post.couponLink].filter(Boolean)) {
    check(
      URL.canParse(url) && /^https?:\/\//i.test(url) && !/\s/.test(url),
      'Use URLs completas com https://.',
    );
  }
  post.price = readPrice(input.price, 'preço normal');
  post.discountPrice = readPrice(input.discountPrice, 'preço com desconto');
  if (post.discountPrice != null) {
    check(post.price != null, 'Informe o preço normal para oferecer desconto.');
    check(post.discountPrice < post.price, 'O preço com desconto precisa ser menor que o preço normal.');
  }
  check(post.name && post.title, 'Preencha o nome da campanha e o título.');
  const targets = input.targets;
  check(
    targets && typeof targets.site === 'boolean' && typeof targets.allGroups === 'boolean',
    'Selecione os destinos.',
  );
  post.targets = { site: targets.site, allGroups: targets.allGroups };
  for (const key of ['groups', 'channels', 'telegram']) {
    const ids = distinct(targets[key]);
    check(
      ids.every((id) => typeof id === 'string' && id.length > 0 && id.length <= 36),
      'Destino inválido.',
    );
    post.targets[key] = ids;
  }
  post.categories = distinct(input.categories);
  check(
    post.categories.every((id) => typeof id === 'string' && id.length <= 36),
    'Categoria inválida.',
  );
  const wa = targets.allGroups || targets.groups.length || targets.channels.length;
  check(wa || targets.site || targets.telegram.length, 'Escolha pelo menos um destino.');
  if (wa) check(post.message, 'Escreva a mensagem do WhatsApp.');
  if (targets.site) check(post.link && post.storeId, 'Para o site, informe a loja e o link do produto.');
  return post;
}

export function telegramHtml(text) {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replace(/\x60{3}([^\n\x60]+)\x60{3}/g, '<code>$1</code>')
    .replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,!?:;]|$)/g, '$1<b>$2</b>');
}
