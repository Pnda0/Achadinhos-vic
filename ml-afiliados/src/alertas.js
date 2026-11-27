/**
 * Alerta de preço no privado do @achadinhosvic_bot (27/11/2026, o dono: "a pessoa pede um produto e o bot busca pra
 * ela... nas 3 lojas, onde tiver melhor chega a promoção... pesquisa só 2x ao dia e no outro dia manda de novo",
 * com botões "Adicionar produto / Meus produtos / Ajuda" como os do Sentinela Promo).
 *
 * Como funciona:
 *  - Qualquer pessoa abre o bot e toca em "➕ Adicionar produto" (ou manda /alerta <produto>). No máximo 3 por pessoa.
 *  - O bot busca na hora no Mercado Livre (API oficial, pelo catálogo) e na Shopee (API de afiliados) e responde
 *    com o melhor preço de hoje. A Amazon não deixa robô buscar (Associados): entra quando aparece num dos canais e
 *    grupos que o bot já lê (a "vitrine", anotada pelo espelho).
 *  - Às 9h confere de novo e manda o melhor preço do dia (uma vez por dia); às 19h confere e só manda se baixou em
 *    relação ao último enviado.
 *  - O histórico de cada alerta começa quando ele é criado: "menor já visto" e "caiu X% desde..." vêm dele.
 *  - Todos os links saem com as etiquetas do dono.
 *
 * Os comandos do dono (/status, /reiniciar...) continuam só na conversa dele (src/index.js).
 */
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';
import { paraHTML } from './telegram.js';
import { diaLocal, formatBRL, log, normalizar } from './util.js';

export const BOTOES = { adicionar: '➕ Adicionar produto', meus: '📋 Meus produtos', ajuda: '❓ Ajuda' };
export const TECLADO = {
  keyboard: [[{ text: BOTOES.adicionar }, { text: BOTOES.meus }], [{ text: BOTOES.ajuda }]],
  resize_keyboard: true,
  is_persistent: true,
};
export const MAX_ALERTAS = 3;
const DIA = 86_400_000;
const HORA = 3_600_000;
const MAX_PONTOS = 120; // ~2 meses de histórico com 2 buscas por dia
const VITRINE_HORAS = 36; // oferta da Amazon vista num canal vale até a próxima conferência do dia seguinte

export const AJUDA_ALERTA = [
  '🔔 *Alerta de preço dos Achadinhos da Vic*',
  '',
  'Me diga um produto que eu procuro o melhor preço no *Mercado Livre*, na *Shopee* e na *Amazon* para você.',
  '',
  `• Toque em *${BOTOES.adicionar}* e escreva o produto (ex.: _TV Samsung 55 Mini LED_, _Air Fryer Mondial 4L_).`,
  '• Todo dia às 9h eu te mando o melhor preço; às 19h confiro de novo e aviso se baixou.',
  '• Eu guardo o histórico e te conto se é o menor preço que já vi e quanto caiu.',
  `• Em *${BOTOES.meus}* você vê e apaga os seus (até ${MAX_ALERTAS}).`,
  '',
  'Quanto mais detalhes (marca, modelo, tamanho), melhor eu acho.',
].join('\n');

const PARADAS = new Set(['de', 'da', 'do', 'das', 'dos', 'e', 'com', 'para', 'pra', 'p', 'o', 'a', 'os', 'as', 'um', 'uma', 'em', 'no', 'na', 'quero', 'procuro', 'polegadas', 'pol']);
// Acessório que cita o produto ("Suporte para TV Samsung 55"): só entra se a pessoa pediu o acessório.
const ACESSORIOS = ['suporte', 'controle', 'capa', 'capinha', 'pelicula', 'cabo', 'peca', 'refil', 'case', 'adesivo', 'skin', 'protetor', 'placa', 'fonte', 'carregador', 'bateria', 'usado', 'usada', 'recondicionado', 'recondicionada', 'vitrine', 'mostruario', 'compativel', 'reposicao', 'replica'];

/** As palavras que importam na busca ("TV Samsung 55 Mini LED" -> tv, samsung, 55, mini, led). */
export function palavrasDaBusca(termo) {
  return [...new Set(normalizar(termo).split(' ').filter((p) => p && !PARADAS.has(p)))];
}

/** O nome do anúncio é do produto pedido? Todas as palavras da busca e nenhum acessório que a pessoa não pediu. */
export function casaComBusca(nome, termo) {
  const n = ` ${normalizar(nome)} `;
  const palavras = palavrasDaBusca(termo);
  if (!palavras.length) return false;
  const tem = (p) => n.includes(` ${p} `) || n.includes(` ${p}s `) || (p.length > 3 && p.endsWith('s') && n.includes(` ${p.slice(0, -1)} `));
  if (!palavras.every(tem)) return false;
  return !ACESSORIOS.some((a) => !palavras.includes(a) && n.includes(` ${a} `));
}

/**
 * Entre os achados, os que fazem sentido: preço muito abaixo dos outros é acessório ou falsificação (fica de fora
 * o que custa menos de 40% da mediana quando há pelo menos 3 achados).
 */
export function semForaDaCurva(achados) {
  const validos = achados.filter((a) => a.preco > 0);
  if (validos.length < 3) return validos;
  const precos = validos.map((a) => a.preco).sort((a, b) => a - b);
  const mediana = precos[Math.floor(precos.length / 2)];
  return validos.filter((a) => a.preco >= mediana * 0.4);
}

const dataCurta = (t, tz) => new Date(t).toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit', timeZone: tz });

/** Comparação com uns 7 dias atrás (ou com o começo do alerta): { pct, antes, desde } ou null. */
export function comparacao(historico, agora, preco) {
  const anteriores = historico.filter((h) => h.t < agora - 12 * HORA);
  if (!anteriores.length) return null;
  const semanaAtras = anteriores.filter((h) => h.t <= agora - 6 * DIA);
  const ref = semanaAtras.length ? semanaAtras.at(-1) : anteriores[0];
  const pct = Math.round((1 - preco / ref.preco) * 100);
  return { pct, antes: ref.preco, desde: ref.t };
}

export class Alertas {
  /**
   * `buscadores`: { ml: async (termo) => [...], shopee: async (termo) => [...] } — cada achado é
   * { nome, preco, precoOriginal?, loja, link? , gerarLink?: async () => url, cupom? }.
   */
  constructor({ sender, buscadores = {}, arquivo = path.join(DATA_DIR, 'alertas.json'), agora = () => Date.now(), tz = 'America/Sao_Paulo', dono = '' } = {}) {
    this.sender = sender;
    this.buscadores = buscadores;
    this.arquivo = arquivo;
    this.agora = agora;
    this.tz = tz;
    this.dono = String(dono || '');
    this.fila = Promise.resolve();
    this.recentes = new Map(); // chat -> horários das últimas mensagens (contra enxurrada)
    try {
      this.data = JSON.parse(fs.readFileSync(arquivo, 'utf8'));
    } catch {
      this.data = {};
    }
    this.data.alertas ??= [];
    this.data.usuarios ??= {};
    this.data.vitrine ??= [];
    this.data.seq ??= 0;
  }

  salvar() {
    fs.writeFileSync(this.arquivo, JSON.stringify(this.data, null, 1));
  }

  doChat(chat) {
    return this.data.alertas.filter((a) => a.chat === String(chat));
  }

  async enviar(chat, texto, teclado = TECLADO) {
    await this.sender.call('sendMessage', { chat_id: chat, text: paraHTML(texto), parse_mode: 'HTML', link_preview_options: { is_disabled: false }, ...(teclado && { reply_markup: teclado }) });
  }

  /** Mensagem no privado (de qualquer pessoa). Em fila: uma de cada vez, sem segurar a leitura das outras. */
  receber(m) {
    return this.enfileirar(() => this.aoMensagem(m));
  }

  /** Toque num botão (📈 / 🗑️), também em fila. */
  botao(cq) {
    return this.enfileirar(() => this.aoBotao(cq));
  }

  enfileirar(fn) {
    this.fila = this.fila.then(fn).catch((e) => log(`⚠️  alerta de preço: ${String(e.message).split('\n')[0]}`));
    return this.fila;
  }

  /** Conversa do dono: só o que é do alerta (botões, /alerta, /meusalertas ou a resposta "qual produto?"). */
  ehDoAlerta(m) {
    const t = String(m.texto || '').trim();
    const cmd = t.split(/\s+/)[0].toLowerCase().replace(/@\w+$/, '');
    return Object.values(BOTOES).includes(t) || ['/alerta', '/alertas', '/meusalertas'].includes(cmd) || Boolean(this.esperando(String(m.jid)) && t && !t.startsWith('/') && !/https?:\/\//i.test(t));
  }

  /** Pediu "➕ Adicionar produto" há menos de 15 min e ainda não respondeu. */
  esperando(chat) {
    const e = this.data.usuarios[chat]?.esperando;
    return typeof e === 'number' && this.agora() - e < 15 * 60_000;
  }

  async aoMensagem(m) {
    const chat = String(m.jid);
    const texto = String(m.texto || '').trim();
    const agora = this.agora();
    const vezes = (this.recentes.get(chat) || []).filter((t) => agora - t < 10 * 60_000);
    vezes.push(agora);
    this.recentes.set(chat, vezes);
    if (vezes.length > 30) return; // enxurrada: ignora até acalmar
    const u = (this.data.usuarios[chat] ??= { criadoEm: new Date(agora).toISOString() });
    if (m.nome) u.nome = m.nome;
    const cmd = texto.split(/\s+/)[0].toLowerCase().replace(/@\w+$/, '');
    const resto = texto.slice(cmd.length).trim();

    if (cmd === '/start' || texto === BOTOES.ajuda || cmd === '/ajuda') {
      u.esperando = false;
      this.salvar();
      return this.enviar(chat, AJUDA_ALERTA);
    }
    if (texto === BOTOES.meus || cmd === '/meusalertas' || cmd === '/alertas') {
      u.esperando = false;
      this.salvar();
      return this.listar(chat);
    }
    if (texto === BOTOES.adicionar || (cmd === '/alerta' && !resto)) {
      if (this.doChat(chat).length >= MAX_ALERTAS) return this.enviar(chat, `Você já tem ${MAX_ALERTAS} alertas. Apague um em *${BOTOES.meus}* para pôr outro.`);
      u.esperando = agora; // a resposta "qual produto?" vale por 15 min
      this.salvar();
      return this.enviar(chat, '🛍️ Qual produto você quer? Escreva com marca e modelo, ex.: _TV Samsung 55 Mini LED_.');
    }
    if (cmd === '/alerta') return this.criar(chat, resto);
    if (this.esperando(chat) && texto && !texto.startsWith('/')) return this.criar(chat, texto);
    return this.enviar(chat, `Não entendi 🙂 Toque em *${BOTOES.adicionar}* para eu procurar um produto para você.`);
  }

  async criar(chat, termo) {
    const u = this.data.usuarios[chat];
    termo = termo.replace(/\s+/g, ' ').trim().slice(0, 80);
    const palavras = palavrasDaBusca(termo);
    if (palavras.length < 2 || termo.length < 5) return this.enviar(chat, 'Me diga um pouco mais: marca e modelo, ex.: _Air Fryer Mondial 4L_.');
    if (this.doChat(chat).length >= MAX_ALERTAS) {
      u.esperando = false;
      this.salvar();
      return this.enviar(chat, `Você já tem ${MAX_ALERTAS} alertas. Apague um em *${BOTOES.meus}* para pôr outro.`);
    }
    if (this.doChat(chat).some((a) => normalizar(a.termo) === normalizar(termo))) return this.enviar(chat, 'Esse você já está acompanhando 😉');
    u.esperando = false;
    const alerta = { id: String(++this.data.seq), chat, termo, criadoEm: new Date(this.agora()).toISOString(), historico: [] };
    this.data.alertas.push(alerta);
    this.salvar();
    log(`🔔 Alerta novo (${chat}): "${termo}"`);
    await this.enviar(chat, `🔎 Anotado! Vou procurar *${termo}*. Já te mostro o preço de hoje...`);
    const melhor = await this.conferir(alerta);
    if (!melhor) {
      this.salvar();
      return this.enviar(chat, `Ainda não achei *${termo}* com bom preço. Confiro todo dia às 9h e às 19h e te aviso quando aparecer.`);
    }
    return this.avisar(alerta, melhor, { titulo: '📊 *Preço de hoje*' });
  }

  async listar(chat) {
    const meus = this.doChat(chat);
    if (!meus.length) return this.enviar(chat, `Você ainda não tem alertas. Toque em *${BOTOES.adicionar}*.`);
    const linhas = meus.map((a, i) => {
      const ult = a.historico.at(-1);
      const menor = a.historico.length ? Math.min(...a.historico.map((h) => h.preco)) : null;
      return `${i + 1}. *${a.termo}*\n   ${ult ? `hoje ${formatBRL(ult.preco)} (${ult.loja})${menor < ult.preco ? ` · menor já visto ${formatBRL(menor)}` : ''}` : 'ainda procurando'}`;
    });
    const botoes = meus.map((a, i) => [
      { text: `📈 Histórico ${i + 1}`, callback_data: `h:${a.id}` },
      { text: `🗑️ Apagar ${i + 1}`, callback_data: `x:${a.id}` },
    ]);
    return this.enviar(chat, `📋 *Seus alertas*\n\n${linhas.join('\n\n')}`, { inline_keyboard: botoes });
  }

  /** Botão embaixo de uma mensagem (📈 Histórico / 🗑️ Apagar). */
  async aoBotao(cq) {
    const chat = String(cq.message?.chat?.id || cq.from?.id || '');
    const [acao, id] = String(cq.data || '').split(':');
    const alerta = this.data.alertas.find((a) => a.id === id && a.chat === chat);
    await this.sender.call('answerCallbackQuery', { callback_query_id: cq.id, ...(!alerta && { text: 'Esse alerta não existe mais.' }) }).catch(() => {});
    if (!alerta) return;
    if (acao === 'x') {
      this.data.alertas = this.data.alertas.filter((a) => a !== alerta);
      this.salvar();
      log(`🔕 Alerta apagado (${chat}): "${alerta.termo}"`);
      return this.enviar(chat, `🗑️ Pronto, parei de acompanhar *${alerta.termo}*.`);
    }
    if (acao === 'h') return this.enviar(chat, this.textoHistorico(alerta));
  }

  textoHistorico(alerta) {
    if (!alerta.historico.length) return `📈 *${alerta.termo}*\nAinda não tenho preços guardados.`;
    const porDia = new Map();
    for (const h of alerta.historico) {
      const d = dataCurta(h.t, this.tz);
      if (!porDia.has(d) || h.preco < porDia.get(d).preco) porDia.set(d, h);
    }
    const dias = [...porDia.entries()].slice(-10).map(([d, h]) => `${d}  ${formatBRL(h.preco)} (${h.loja})`);
    const precos = alerta.historico.map((h) => h.preco);
    return [`📈 *Histórico: ${alerta.termo}*`, `desde ${dataCurta(alerta.historico[0].t, this.tz)}`, '', ...dias, '', `⬇️ Menor: ${formatBRL(Math.min(...precos))}`, `⬆️ Maior: ${formatBRL(Math.max(...precos))}`].join('\n');
  }

  /** A oferta da Amazon (ou outra) que um canal/grupo lido postou: fica na vitrine para os alertas. */
  anotarVitrine(oferta) {
    if (!(oferta?.preco > 0) || !oferta.nome || !oferta.link) return;
    if (!this.data.alertas.some((a) => casaComBusca(oferta.nome, a.termo))) return;
    const agora = this.agora();
    this.data.vitrine = this.data.vitrine.filter((v) => agora - v.t < VITRINE_HORAS * HORA && v.link !== oferta.link);
    this.data.vitrine.push({ ...oferta, t: agora });
    this.salvar();
  }

  /** Algum alerta se interessa por esse nome? (o espelho só resolve o link da Amazon se sim) */
  interessa(nome) {
    return this.data.alertas.some((a) => casaComBusca(nome, a.termo));
  }

  /** Busca nas lojas e anota no histórico. Devolve o melhor achado (ou null). */
  async conferir(alerta) {
    const agora = this.agora();
    const achados = [];
    for (const [loja, buscar] of Object.entries(this.buscadores)) {
      try {
        for (const a of (await buscar(alerta.termo)) || []) if (casaComBusca(a.nome, alerta.termo)) achados.push(a);
      } catch (e) {
        log(`  🔔 alerta "${alerta.termo}": ${loja} falhou (${String(e.message).split('\n')[0]})`);
      }
    }
    for (const v of this.data.vitrine) if (agora - v.t < VITRINE_HORAS * HORA && casaComBusca(v.nome, alerta.termo)) achados.push(v);
    const melhor = semForaDaCurva(achados).sort((a, b) => a.preco - b.preco)[0] || null;
    if (!melhor) return null;
    alerta.historico.push({ t: agora, preco: melhor.preco, loja: melhor.loja });
    if (alerta.historico.length > MAX_PONTOS) alerta.historico.splice(0, alerta.historico.length - MAX_PONTOS);
    return melhor;
  }

  /** Monta e manda a mensagem do alerta (com o link do dono). */
  async avisar(alerta, melhor, { titulo } = {}) {
    const agora = this.agora();
    let link = melhor.link || null;
    if (!link && melhor.gerarLink) link = await melhor.gerarLink().catch((e) => (log(`  🔔 link do ${melhor.loja} não saiu (${String(e.message).split('\n')[0]})`), null));
    if (!link) return null;
    const anteriores = alerta.historico.slice(0, -1);
    const menorAntes = anteriores.length ? Math.min(...anteriores.map((h) => h.preco)) : null;
    const recorde = menorAntes != null && melhor.preco < menorAntes * 0.995;
    const comp = comparacao(alerta.historico.slice(0, -1), agora, melhor.preco);
    const cab = titulo || (recorde ? '🔔 *Baixou!* · menor já visto' : '📊 *Melhor preço de hoje*');
    const linhas = [cab, `🎯 Seu alerta: ${alerta.termo}`, '', `*${melhor.nome}*`, `💰 *${formatBRL(melhor.preco)}* ${melhor.loja === 'Mercado Livre' ? 'no' : 'na'} ${melhor.loja}`];
    if (melhor.precoOriginal > melhor.preco) linhas.push(`🏷️ de ~${formatBRL(melhor.precoOriginal)}~ na loja`);
    if (comp && comp.pct >= 1) linhas.push(`📉 Caiu ${comp.pct}% desde ${dataCurta(comp.desde, this.tz)} (era ${formatBRL(comp.antes)})`);
    else if (comp && comp.pct <= -1) linhas.push(`📈 Subiu ${-comp.pct}% desde ${dataCurta(comp.desde, this.tz)} (era ${formatBRL(comp.antes)})`);
    else if (comp) linhas.push(`➖ Mesmo preço de ${dataCurta(comp.desde, this.tz)}`);
    if (!recorde && menorAntes != null && menorAntes < melhor.preco) {
      const quando = anteriores.find((h) => h.preco === menorAntes);
      linhas.push(`🏆 Menor que já vi: ${formatBRL(menorAntes)} em ${dataCurta(quando.t, this.tz)}`);
    }
    if (melhor.cupom) linhas.push(`🎟️ Cupom: \`${melhor.cupom}\``);
    linhas.push(`🛒 ${link}`);
    await this.enviar(alerta.chat, linhas.join('\n'), {
      inline_keyboard: [[{ text: '📈 Histórico', callback_data: `h:${alerta.id}` }, { text: '🗑️ Parar alerta', callback_data: `x:${alerta.id}` }]],
    });
    alerta.enviado = { t: agora, preco: melhor.preco };
    this.salvar();
    return true;
  }

  /**
   * Conferência do dia (cron): `manha` = manda o melhor preço do dia a todos (uma vez por dia); `noite` = só para quem
   * o preço baixou em relação ao último enviado.
   */
  async conferirTodos({ momento = 'manha', esperar = (ms) => new Promise((r) => setTimeout(r, ms)), pausaMs = 1500 } = {}) {
    const resumo = { conferidos: 0, enviados: 0 };
    for (const alerta of [...this.data.alertas]) {
      if (!this.data.alertas.includes(alerta)) continue; // apagado no meio da rodada
      const melhor = await this.conferir(alerta);
      resumo.conferidos++;
      this.salvar();
      if (melhor) {
        const ult = alerta.enviado;
        const baixou = !ult || melhor.preco < ult.preco * 0.99;
        const jaHoje = ult && diaLocal(new Date(ult.t), this.tz) === diaLocal(new Date(this.agora()), this.tz);
        const mandar = momento === 'manha' ? !jaHoje || baixou : baixou;
        if (mandar && (await this.avisar(alerta, melhor).catch((e) => log(`  🔔 alerta "${alerta.termo}" não foi (${String(e.message).split('\n')[0]})`)))) resumo.enviados++;
      }
      await esperar(pausaMs);
    }
    // A vitrine guarda só o que ainda vale.
    this.data.vitrine = this.data.vitrine.filter((v) => this.agora() - v.t < VITRINE_HORAS * HORA);
    this.salvar();
    if (resumo.conferidos) log(`🔔 Alertas de preço (${momento}): ${resumo.conferidos} conferido(s), ${resumo.enviados} aviso(s) enviado(s).`);
    return resumo;
  }
}

/**
 * Busca do alerta no Mercado Livre: catálogo da API oficial pelo nome, o melhor anúncio novo de cada produto que
 * casa com a busca (loja oficial quando há). O link de afiliado só é pedido para o vencedor (gerarLink).
 */
export function buscadorML({ api, affiliate, montar, escolher, minutosRefresh = 30 }) {
  let ultimoRefresh = 0;
  return async (termo) => {
    if (!api?.configurada) return [];
    const busca = await api.get(`/products/search?status=active&site_id=MLB&limit=10&q=${encodeURIComponent(termo)}`);
    const out = [];
    for (const r of (busca?.results || []).filter((x) => x.name && casaComBusca(x.name, termo)).slice(0, 4)) {
      const anuncio = escolher((await api.get(`/products/${r.id}/items?limit=20`))?.results || []);
      if (!anuncio) continue;
      const p = montar({ nome: r.name }, anuncio, { produtoId: r.id });
      out.push({
        nome: r.name,
        preco: p.precoAtual,
        precoOriginal: p.precoOriginal,
        loja: 'Mercado Livre',
        gerarLink: async () => {
          if (Date.now() - ultimoRefresh > minutosRefresh * 60_000) {
            await affiliate.refresh();
            ultimoRefresh = Date.now();
          }
          const mapa = await affiliate.createLinks([p.url]);
          return mapa.get(p.url) || [...mapa.values()][0] || null;
        },
      });
    }
    return out;
  };
}

/** Busca do alerta na Shopee (API de afiliados): só o que já vendeu e tem nota boa; o link já vem com a etiqueta. */
export function buscadorShopee(shopee) {
  return async (termo) => {
    if (!shopee?.ligada()) return [];
    const itens = await shopee.buscar(termo, { limite: 20 });
    return itens
      .filter((p) => p.nome && p.precoAtual > 0 && p.linkAfiliado && p.vendas >= 5 && (!p.nota || p.nota >= 4.3))
      .map((p) => ({ nome: p.nome, preco: p.precoAtual, precoOriginal: p.precoOriginal, loja: 'Shopee', link: p.linkAfiliado }));
  };
}
