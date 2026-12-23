import test from 'node:test';
import assert from 'node:assert/strict';
import { nextTimes, renderPost, telegramHtml, validatePost } from './postSchedule.js';

const start = '2027-01-04'; // segunda
const at = (day, time) => Date.parse('2027-01-' + day + 'T' + time + ':00-03:00');
const rule = { start, kind: 'once', times: ['14:00'] };

test('horário de Brasília, inclusive na virada do dia UTC, sem disparo antecipado ou repetido', () => {
  const once = { ...rule, times: ['23:30'] };
  const ms = at('04', '23:30');
  assert.deepEqual(nextTimes(once, ms - 1), [ms]);
  assert.deepEqual(nextTimes(once, ms), []);
});

test('dias da semana e horários únicos, fim inclusivo e limite de ocorrências', () => {
  const weekly = {
    ...rule,
    kind: 'week',
    weekdays: [1, 3],
    times: ['18:00', '14:00', '14:00'],
    end: '2027-01-06',
  };
  const after = at('04', '14:00');
  assert.deepEqual(nextTimes(weekly, after, 1, 6), [at('04', '18:00'), at('06', '14:00'), at('06', '18:00')]);
  assert.deepEqual(nextTimes({ ...weekly, limit: 2 }, after, 1, 6), [at('04', '18:00')]);
  assert.deepEqual(nextTimes({ ...weekly, limit: 1 }, after, 1), []);
});

test('intervalos ancorados no início e datas personalizadas após interrupção', () => {
  const after = at('07', '15:00');
  assert.deepEqual(nextTimes({ ...rule, kind: 'hours', interval: 8 }, after), [at('07', '22:00')]);
  assert.deepEqual(nextTimes({ ...rule, kind: 'days', interval: 2 }, after), [at('08', '14:00')]);
  assert.deepEqual(nextTimes({ ...rule, kind: 'dates', dates: ['2027-01-11', start] }, after), [
    at('11', '14:00'),
  ]);
  assert.throws(() => nextTimes({ ...rule, start: '2027-02-29' }, after));
  assert.throws(() => nextTimes({ ...rule, kind: 'week', weekdays: [] }, after));
  assert.throws(() => nextTimes({ ...rule, kind: 'days', interval: 0 }, after));
});

test('campanha sem preço, seleção explícita e sobrescritas por destino', () => {
  const input = {
    name: 'Janeiro',
    title: 'Reno',
    message: '{titulo}\n💰 {preco}\n{link}',
    link: 'https://example.org',
    siteText: '{loja}',
    telegramMessage: '*{titulo}* & <teste>',
    categories: [],
    targets: { site: false, allGroups: false, groups: ['a', 'a'], channels: [], telegram: ['main'] },
  };
  const post = validatePost(input);
  assert.deepEqual(post.targets.groups, ['a']);
  assert.equal(post.priority, 'maximum');
  const texts = renderPost(post, 'OPPO');
  assert.equal(texts.whatsapp, 'Reno\n\nhttps://example.org');
  assert.equal(texts.site, 'OPPO');
  assert.equal(texts.price, '');
  assert.equal(telegramHtml(texts.telegram), '<b>Reno</b> &amp; &lt;teste&gt;');
  assert.throws(() => validatePost({ ...input, targets: { ...input.targets, site: true } }));
  assert.throws(() => validatePost({ ...input, targets: { ...input.targets, groups: [], telegram: [] } }));
  assert.throws(() => renderPost({ ...post, message: '{invalida}' }));
});

const offer = {
  name: 'Oferta', title: 'Fone', message: '{titulo}\n{preco}',
  categories: [],
  targets: { site: false, allGroups: true, groups: [], channels: [], telegram: ['main'] },
};

test('preço normal e promocional nas mensagens e na prévia do site', () => {
  const post = validatePost({
    ...offer, price: '1.299,90', discountPrice: '999.5',
    siteText: '{preco_normal}\n{preco_desconto}',
  });
  assert.equal(post.price, 1299.9);
  assert.equal(post.discountPrice, 999.5);
  const texts = renderPost(post);
  assert.equal(texts.price, 'De R$\u00a01.299,90 por R$\u00a0999,50');
  assert.equal(texts.whatsapp, 'Fone\n' + texts.price);
  assert.equal(texts.telegram, texts.whatsapp);
  assert.equal(texts.site, 'R$\u00a01.299,90\nR$\u00a0999,50');
});

test('campanhas antigas e remoção de desconto mantêm só o valor normal', () => {
  const old = { ...offer, price: 100, message: '{preco}\nPromoção {preco_desconto}' };
  assert.equal(renderPost(old).whatsapp, 'R$\u00a0100,00');
  const post = validatePost({ ...old, discountPrice: ' ' });
  assert.equal(post.discountPrice, null);
  assert.equal(renderPost(post).whatsapp, 'R$\u00a0100,00');
});

test('rejeita preços inválidos e desconto sem redução real', () => {
  for (const price of [true, [], 0, -1, '0,009', '1.23,40', '1e3', '100000000']) {
    assert.throws(() => validatePost({ ...offer, price }), /preço normal/);
  }
  assert.throws(() => validatePost({ ...offer, discountPrice: '10' }), /preço normal/);
  for (const discountPrice of ['10,00', 12, -2, 0, '9,999']) {
    assert.throws(() => validatePost({ ...offer, price: 10, discountPrice }), /preço com desconto/);
  }
});
