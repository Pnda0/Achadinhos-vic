import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Alertas, BOTOES, MAX_ALERTAS, buscadorShopee, casaComBusca, comparacao, palavrasDaBusca, semForaDaCurva } from '../src/alertas.js';
import { TelegramSender } from '../src/telegram.js';

const DIA = 86_400_000;
const arquivo = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mla-alerta-')), 'alertas.json');

/** Telegram de mentira: guarda o que foi enviado. */
function senderFalso() {
  const s = { msgs: [], respostas: [] };
  s.call = async (metodo, corpo) => {
    if (metodo === 'sendMessage') s.msgs.push(corpo);
    if (metodo === 'answerCallbackQuery') s.respostas.push(corpo);
    return {};
  };
  return s;
}

function montar({ precos = { ml: 2499, shopee: null }, agora } = {}) {
  const sender = senderFalso();
  const relogio = { t: Date.parse('2026-11-27T12:00:00-03:00') };
  const buscadores = {
    ml: async () => (precos.ml ? [{ nome: 'Smart TV 55" Samsung 4K Mini LED M75H', preco: precos.ml, loja: 'Mercado Livre', gerarLink: async () => 'https://meli.la/abc' }, { nome: 'Suporte Para TV Samsung 55 Mini LED', preco: 49, loja: 'Mercado Livre', link: 'x' }] : []),
    shopee: async () => (precos.shopee ? [{ nome: 'TV Samsung 55 polegadas Mini LED QN55', preco: precos.shopee, loja: 'Shopee', link: 'https://s.shopee.com.br/xyz' }] : []),
  };
  const a = new Alertas({ sender, buscadores, arquivo: arquivo(), agora: agora || (() => relogio.t) });
  return { a, sender, relogio, precos };
}

const texto = (m) => m.text.replace(/<[^>]+>/g, '');

test('busca: palavras que importam e o produto certo (acessório que cita a TV fica de fora)', () => {
  assert.deepEqual(palavrasDaBusca('Quero TV Samsung 55" Mini LED'), ['tv', 'samsung', '55', 'mini', 'led']);
  assert.ok(casaComBusca('Smart TV 55" Samsung 4K Mini LED M75H', 'TV Samsung 55 Mini LED'));
  assert.ok(!casaComBusca('Suporte Para TV Samsung 55 Mini LED', 'TV Samsung 55 Mini LED'));
  assert.ok(!casaComBusca('Smart TV 50" Samsung Mini LED', 'TV Samsung 55 Mini LED'));
  assert.ok(casaComBusca('Suporte Articulado TV 55', 'suporte tv 55'), 'pediu o acessório: vale');
  assert.equal(semForaDaCurva([{ preco: 2500 }, { preco: 2400 }, { preco: 300 }, { preco: 2600 }]).length, 3);
});

test('comparação: com o preço de uns 7 dias atrás (ou do começo do alerta)', () => {
  const agora = Date.parse('2026-12-04T09:00:00-03:00');
  const h = [{ t: agora - 8 * DIA, preco: 2600 }, { t: agora - 7 * DIA, preco: 2500 }, { t: agora - 2 * DIA, preco: 2400 }];
  assert.deepEqual(comparacao(h, agora, 2300), { pct: 8, antes: 2500, desde: agora - 7 * DIA });
  assert.equal(comparacao([{ t: agora - HORA(1), preco: 2500 }], agora, 2300), null, 'só o ponto de hoje: sem comparação');
});
function HORA(n) {
  return n * 3_600_000;
}

test('alerta: botões, "qual produto?", busca na hora e o preço de hoje com o link do dono', async () => {
  const { a, sender } = montar({ precos: { ml: 2499, shopee: 2399 } });
  await a.aoMensagem({ jid: '111', texto: '/start', nome: 'Ana' });
  assert.deepEqual(sender.msgs[0].reply_markup.keyboard.flat().map((b) => b.text), [BOTOES.adicionar, BOTOES.meus, BOTOES.ajuda]);
  await a.aoMensagem({ jid: '111', texto: BOTOES.adicionar });
  assert.match(texto(sender.msgs.at(-1)), /Qual produto/);
  await a.aoMensagem({ jid: '111', texto: 'TV Samsung 55 Mini LED' });
  const ultima = texto(sender.msgs.at(-1));
  assert.match(ultima, /Preço de hoje/);
  assert.match(ultima, /R\$ 2\.399 na Shopee/, 'o mais barato entre as lojas');
  assert.match(ultima, /s\.shopee\.com\.br\/xyz/);
  assert.deepEqual(sender.msgs.at(-1).reply_markup.inline_keyboard[0].map((b) => b.callback_data), ['h:1', 'x:1']);
  assert.equal(a.data.alertas[0].historico.length, 1);
  // 📋 Meus produtos e 🗑️ Apagar
  await a.aoMensagem({ jid: '111', texto: BOTOES.meus });
  assert.match(texto(sender.msgs.at(-1)), /TV Samsung 55 Mini LED[\s\S]*hoje R\$ 2\.399/);
  await a.aoBotao({ id: 'cq1', data: 'x:1', message: { chat: { id: 222 } } });
  assert.equal(a.data.alertas.length, 1, 'outra pessoa não apaga o alerta de ninguém');
  await a.aoBotao({ id: 'cq2', data: 'x:1', message: { chat: { id: 111 } } });
  assert.equal(a.data.alertas.length, 0);
});

test(`alerta: no máximo ${MAX_ALERTAS} por pessoa, sem repetir, e nome curto demais pede mais detalhe`, async () => {
  const { a, sender } = montar();
  await a.aoMensagem({ jid: '111', texto: '/alerta TV' });
  assert.match(texto(sender.msgs.at(-1)), /marca e modelo/);
  for (const t of ['TV Samsung 55 Mini LED', 'Air Fryer Mondial 4L', 'Whey Growth 1kg']) await a.aoMensagem({ jid: '111', texto: `/alerta ${t}` });
  await a.aoMensagem({ jid: '111', texto: '/alerta Creatina Max Titanium' });
  assert.match(texto(sender.msgs.at(-1)), new RegExp(`já tem ${MAX_ALERTAS} alertas`));
  assert.equal(a.doChat('111').length, MAX_ALERTAS);
});

test('rodadas: 9h manda o melhor do dia; 19h só se baixou; "menor já visto" e "caiu X%"', async () => {
  const { a, sender, relogio, precos } = montar({ precos: { ml: 2499 } });
  await a.aoMensagem({ jid: '111', texto: '/alerta TV Samsung 55 Mini LED' });
  const n0 = sender.msgs.length;
  // 19h do mesmo dia, mesmo preço: nada.
  relogio.t += HORA(7);
  await a.conferirTodos({ momento: 'noite', esperar: async () => {} });
  assert.equal(sender.msgs.length, n0);
  // Dia seguinte 9h, mesmo preço: manda o melhor do dia.
  relogio.t += HORA(14);
  await a.conferirTodos({ momento: 'manha', esperar: async () => {} });
  assert.equal(sender.msgs.length, n0 + 1);
  assert.match(texto(sender.msgs.at(-1)), /Melhor preço de hoje[\s\S]*Mesmo preço de 27\/11/);
  // 19h: baixou para 2.291 = menor já visto, caiu 8%.
  precos.ml = 2291;
  relogio.t += HORA(10);
  await a.conferirTodos({ momento: 'noite', esperar: async () => {} });
  assert.equal(sender.msgs.length, n0 + 2);
  assert.match(texto(sender.msgs.at(-1)), /Baixou! · menor já visto[\s\S]*R\$ 2\.291[\s\S]*Caiu 8% desde 27\/11 \(era R\$ 2\.499\)/);
  // Dia seguinte subiu: manda o do dia lembrando o menor.
  precos.ml = 2399;
  relogio.t += HORA(14);
  await a.conferirTodos({ momento: 'manha', esperar: async () => {} });
  assert.match(texto(sender.msgs.at(-1)), /Menor que já vi: R\$ 2\.291 em 28\/11/);
  await a.aoBotao({ id: 'c', data: 'h:1', message: { chat: { id: 111 } } });
  assert.match(texto(sender.msgs.at(-1)), /Histórico[\s\S]*Menor: R\$ 2\.291[\s\S]*Maior: R\$ 2\.499/);
});

test('vitrine: a Amazon que um canal posta vale para o alerta (a Amazon não deixa buscar)', async () => {
  const { a, sender } = montar({ precos: { ml: 2499 } });
  await a.aoMensagem({ jid: '111', texto: '/alerta TV Samsung 55 Mini LED' });
  assert.ok(a.interessa('Smart TV Samsung 55" Mini LED 2026'));
  assert.ok(!a.interessa('Whey Growth 1kg'));
  a.anotarVitrine({ nome: 'Smart TV Samsung 55" Mini LED M75H', preco: 2199, loja: 'Amazon', link: 'https://www.amazon.com.br/dp/B0TEST1234?tag=achadin09027e-20' });
  await a.conferirTodos({ momento: 'noite', esperar: async () => {} });
  assert.match(texto(sender.msgs.at(-1)), /R\$ 2\.199 na Amazon[\s\S]*amazon\.com\.br\/dp\/B0TEST1234\?tag=achadin09027e-20/);
});

test('Shopee: só o que já vendeu e tem nota boa', async () => {
  const shopee = {
    ligada: () => true,
    buscar: async () => [
      { nome: 'TV Samsung 55 Mini LED', precoAtual: 2300, linkAfiliado: 'https://s.shopee.com.br/a', vendas: 30, nota: 4.8 },
      { nome: 'TV Samsung 55 Mini LED barata', precoAtual: 900, linkAfiliado: 'https://s.shopee.com.br/b', vendas: 0, nota: null },
      { nome: 'TV Samsung 55 Mini LED nota ruim', precoAtual: 1900, linkAfiliado: 'https://s.shopee.com.br/c', vendas: 50, nota: 3.1 },
    ],
  };
  const r = await buscadorShopee(shopee)('TV Samsung 55 Mini LED');
  assert.deepEqual(r.map((x) => x.link), ['https://s.shopee.com.br/a']);
});

test('Telegram: conversa privada de qualquer pessoa e toque em botão vão para o alerta; a do dono segue no espelho', async () => {
  const updates = [
    { update_id: 1, message: { message_id: 5, date: 1, chat: { id: 111, type: 'private' }, from: { first_name: 'Ana' }, text: '➕ Adicionar produto' } },
    { update_id: 2, callback_query: { id: 'q', data: 'h:1', message: { chat: { id: 111 } } } },
    { update_id: 3, message: { message_id: 6, date: 1, chat: { id: 999, type: 'private' }, text: '/status' } },
  ];
  const tg = new TelegramSender({ token: 't', fetchImpl: async () => ({ json: async () => ({ ok: true, result: updates }) }) });
  const privadas = [];
  const botoes = [];
  tg.aoPrivado = (m) => privadas.push(m);
  tg.aoBotao = (cq) => botoes.push(cq);
  const doDono = await tg.lerMensagens(['999']);
  assert.deepEqual(privadas, [{ jid: '111', texto: '➕ Adicionar produto', nome: 'Ana' }]);
  assert.equal(botoes[0].data, 'h:1');
  assert.deepEqual(doDono.map((m) => m.texto), ['/status']);
});

test('dono: só o que é do alerta sai do espelho (botões, /alerta e a resposta ao "qual produto?")', async () => {
  const { a } = montar();
  assert.ok(a.ehDoAlerta({ jid: '999', texto: BOTOES.meus }));
  assert.ok(a.ehDoAlerta({ jid: '999', texto: '/alerta TV Samsung 55' }));
  assert.ok(!a.ehDoAlerta({ jid: '999', texto: 'https://amzn.to/abc Whey Growth R$ 99' }));
  await a.aoMensagem({ jid: '999', texto: BOTOES.adicionar });
  assert.ok(a.ehDoAlerta({ jid: '999', texto: 'Air Fryer Mondial 4L' }));
  assert.ok(!a.ehDoAlerta({ jid: '999', texto: 'https://meli.la/abc' }), 'link continua sendo oferta para o grupo');
});
