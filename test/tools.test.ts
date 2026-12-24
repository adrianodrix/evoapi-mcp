/**
 * Ferramentas MCP contra a Evolution simulada, por transporte em memória.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { buildServer } from '../src/tools.js';
import { EvolutionClient, EvolutionError } from '../src/evolution.js';
import { loadConfig } from '../src/config.js';
import { startMockEvolution, API_KEY, INSTANCE, type MockEvolution } from './mockEvolution.js';

let mock: MockEvolution;

before(async () => {
  mock = await startMockEvolution();
});
after(async () => {
  await mock.close();
});

function config(extra: Record<string, string> = {}) {
  return loadConfig({
    PUBLIC_URL: 'https://mcp.exemplo.com.br',
    EVOLUTION_URL: mock.url,
    EVOLUTION_API_KEY: API_KEY,
    EVOLUTION_INSTANCE: INSTANCE,
    OWNER_PASSWORD: 'senha-do-dono-longa',
    ...extra,
  });
}

async function connect(extra: Record<string, string> = {}) {
  const cfg = config(extra);
  const evo = new EvolutionClient({ baseUrl: cfg.evolution.url, apiKey: cfg.evolution.apiKey });
  const server = buildServer(cfg, evo);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'teste', version: '0' });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const res = (await client.callTool({ name, arguments: args })) as any;
  const text = res.content?.[0]?.text ?? '';
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { isError: !!res.isError, text, json };
}

function lastRequest(prefix: string) {
  return [...mock.requests].reverse().find((r) => r.path.startsWith(prefix));
}

test('lista as 8 ferramentas, com envio marcado como destrutivo', async () => {
  const client = await connect();
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name).sort();
  assert.deepEqual(names, [
    'whatsapp_buscar_contato',
    'whatsapp_buscar_mensagens',
    'whatsapp_enviar_midia',
    'whatsapp_enviar_texto',
    'whatsapp_ler_mensagens',
    'whatsapp_listar_conversas',
    'whatsapp_marcar_lidas',
    'whatsapp_status',
  ]);
  for (const t of tools) {
    const send = t.name.startsWith('whatsapp_enviar');
    const changesState = send || t.name === 'whatsapp_marcar_lidas';
    assert.equal(t.annotations?.readOnlyHint, !changesState, `${t.name} readOnlyHint`);
    assert.equal(t.annotations?.destructiveHint, send, `${t.name} destructiveHint`);
    assert.ok(t.description && t.description.length > 40, `${t.name} tem descrição`);
  }
});

test('READ_ONLY=true esconde as ferramentas de envio e a de marcar como lida', async () => {
  const client = await connect({ READ_ONLY: 'true' });
  const { tools } = await client.listTools();
  assert.ok(!tools.some((t) => t.name.startsWith('whatsapp_enviar')));
  assert.ok(!tools.some((t) => t.name === 'whatsapp_marcar_lidas'));
  assert.equal(tools.length, 5);
});

test('status mostra a conexão e erro de instância inexistente', async () => {
  const client = await connect({ EVOLUTION_INSTANCES: 'loja,fantasma' });
  const r = await call(client, 'whatsapp_status');
  assert.equal(r.isError, false);
  const byName = Object.fromEntries(r.json.instancias.map((i: any) => [i.instancia, i]));
  assert.equal(byName.pistano.conectada, true);
  assert.equal(byName.loja.estado, 'close');
  assert.match(byName.fantasma.erro, /não encontrou/);
  assert.equal(lastRequest('/instance/connectionState/pistano')?.apikey, API_KEY);
});

test('enviar texto manda number limpo e text', async () => {
  const client = await connect();
  const r = await call(client, 'whatsapp_enviar_texto', { destino: '+55 44 99999-0001', texto: 'Olá, *Alysson*' });
  assert.equal(r.isError, false, r.text);
  assert.equal(r.json.enviado, true);
  assert.equal(r.json.idMensagem, 'ENVIADA1');
  const req = lastRequest('/message/sendText/');
  assert.equal(req?.method, 'POST');
  assert.equal(req?.path, `/message/sendText/${INSTANCE}`);
  assert.deepEqual(req?.body, { number: '5544999990001', text: 'Olá, *Alysson*', linkPreview: false });
});

test('enviar texto com link só pede a prévia quando previa_link é true', async () => {
  const client = await connect();
  const base = { destino: '5544999990001', texto: 'Entra em https://exemplo.com.br/entrar' };
  for (const [previa_link, esperado] of [
    [undefined, false],
    [false, false],
    [true, true],
  ] as const) {
    const r = await call(client, 'whatsapp_enviar_texto', previa_link === undefined ? base : { ...base, previa_link });
    assert.equal(r.isError, false, r.text);
    assert.deepEqual(lastRequest('/message/sendText/')?.body, { number: base.destino, text: base.texto, linkPreview: esperado });
  }
});

test('enviar texto recusa número curto e instância fora da lista', async () => {
  const client = await connect();
  const a = await call(client, 'whatsapp_enviar_texto', { destino: '1234', texto: 'x' });
  assert.equal(a.isError, true);
  assert.match(a.text, /não parece um número/);
  const b = await call(client, 'whatsapp_enviar_texto', { destino: '5544999990001', texto: 'x', instancia: 'outra' });
  assert.equal(b.isError, true);
  assert.match(b.text, /não está liberada/);
});

test('enviar mídia: documento usa sendMedia com fileName; áudio usa sendWhatsAppAudio', async () => {
  const client = await connect();
  const d = await call(client, 'whatsapp_enviar_midia', {
    destino: '120363000000000000@g.us',
    tipo: 'documento',
    url: 'https://arquivos.exemplo.com/tabela%20freios.pdf',
    legenda: 'Tabela',
  });
  assert.equal(d.isError, false, d.text);
  assert.deepEqual(lastRequest('/message/sendMedia/')?.body, {
    number: '120363000000000000@g.us',
    mediatype: 'document',
    media: 'https://arquivos.exemplo.com/tabela%20freios.pdf',
    caption: 'Tabela',
    fileName: 'tabela freios.pdf',
  });

  const i = await call(client, 'whatsapp_enviar_midia', { destino: '5544999990001', tipo: 'imagem', url: 'https://x.com/a.jpg' });
  assert.equal(i.isError, false);
  assert.equal(lastRequest('/message/sendMedia/')?.body.mediatype, 'image');
  assert.equal(lastRequest('/message/sendMedia/')?.body.fileName, undefined);

  const a = await call(client, 'whatsapp_enviar_midia', { destino: '5544999990001', tipo: 'audio', url: 'https://x.com/a.ogg' });
  assert.equal(a.isError, false);
  assert.deepEqual(lastRequest('/message/sendWhatsAppAudio/')?.body, { number: '5544999990001', audio: 'https://x.com/a.ogg' });
});

test('listar conversas resume e filtra não lidas', async () => {
  const client = await connect();
  const r = await call(client, 'whatsapp_listar_conversas', { limite: 10 });
  assert.equal(r.json.quantidade, 2);
  assert.equal(r.json.conversas[0].nome, 'Alysson');
  assert.equal(r.json.conversas[0].naoLidas, 2);
  assert.equal(r.json.conversas[0].ultimaMensagem.texto, 'Fechou a carga da TRW?');
  assert.equal(r.json.conversas[1].grupo, true);
  assert.equal(r.json.conversas[1].ultimaMensagem.texto, '[imagem] catálogo novo');
  assert.deepEqual(lastRequest('/chat/findChats/')?.body, { take: 10 });

  const u = await call(client, 'whatsapp_listar_conversas', { so_nao_lidas: true });
  assert.equal(u.json.quantidade, 1);
});

test('ler mensagens resolve número para JID e devolve da mais antiga à mais nova', async () => {
  const client = await connect();
  const r = await call(client, 'whatsapp_ler_mensagens', { conversa: '5544999990001', quantidade: 10 });
  assert.equal(r.isError, false, r.text);
  assert.equal(r.json.conversa, '5544999990001@s.whatsapp.net');
  assert.equal(r.json.total, 3);
  assert.deepEqual(
    r.json.mensagens.map((m: any) => m.id),
    ['M1', 'M2', 'M3'],
  );
  assert.equal(r.json.mensagens[1].autor, 'eu');
  assert.equal(r.json.mensagens[1].status, 'READ');
  assert.equal(r.json.mensagens[0].texto, '[documento: tabela-FREIOS.pdf]');
  const body = lastRequest('/chat/findMessages/')?.body;
  assert.deepEqual(body, { where: { key: { remoteJid: '5544999990001@s.whatsapp.net' } }, page: 1, offset: 10 });
});

test('ler mensagens usa o JID que a Evolution devolve (nono dígito) e o filtro de datas com as duas pontas', async () => {
  const client = await connect();
  await call(client, 'whatsapp_ler_mensagens', { conversa: '5531988887777', desde: '2025-12-01' });
  const body = lastRequest('/chat/findMessages/')?.body;
  assert.equal(body.where.key.remoteJid, '553188887777@s.whatsapp.net');
  assert.equal(body.where.messageTimestamp.gte, '2025-12-01T00:00:00.000Z');
  assert.ok(body.where.messageTimestamp.lte, 'manda lte junto');
  assert.deepEqual(lastRequest('/chat/whatsappNumbers/')?.body, { numbers: ['5531988887777'] });

  const s = await call(client, 'whatsapp_ler_mensagens', { conversa: '5544999990001', so_recebidas: true });
  assert.ok(s.json.mensagens.every((m: any) => m.deMim === false));

  const n = await call(client, 'whatsapp_ler_mensagens', { conversa: '5500111112222' });
  assert.equal(n.isError, true);
  assert.match(n.text, /não tem WhatsApp/);
});

test('buscar mensagens acha texto sem acento e nome de arquivo', async () => {
  const client = await connect();
  const r = await call(client, 'whatsapp_buscar_mensagens', { termo: 'ORCAMENTO' });
  assert.equal(r.json.encontradas, 1);
  assert.equal(r.json.mensagens[0].id, 'M2');
  assert.equal(r.json.buscaCompleta, true);
  const f = await call(client, 'whatsapp_buscar_mensagens', { termo: 'freio', conversa: '5544999990001@s.whatsapp.net' });
  assert.deepEqual(
    f.json.mensagens.map((m: any) => m.id),
    ['M2', 'M1'],
  );
  assert.equal(lastRequest('/chat/findMessages/')?.body.offset, 100);
});

test('buscar contato por nome (sem acento) e por número', async () => {
  const client = await connect();
  const n = await call(client, 'whatsapp_buscar_contato', { termo: 'joao' });
  assert.equal(n.json.encontrados, 1);
  assert.equal(n.json.contatos[0].nome, 'João Peças');
  assert.equal(n.json.contatos[0].numero, '5511988887777');

  const g = await call(client, 'whatsapp_buscar_contato', { termo: 'sócios' });
  assert.equal(g.json.contatos[0].grupo, true);

  const num = await call(client, 'whatsapp_buscar_contato', { termo: '+55 44 99999-0001' });
  assert.equal(num.json.whatsapp.existe, true);
  assert.equal(num.json.contatos[0].nome, 'Alysson');

  const no = await call(client, 'whatsapp_buscar_contato', { termo: '5500111112222' });
  assert.equal(no.json.whatsapp.existe, false);
  assert.deepEqual(no.json.contatos, []);
});

test('marcar lidas marca as recebidas mais recentes, sem as do dono e sem mandar mensagem', async () => {
  const client = await connect();
  const before = mock.requests.length;
  const r = await call(client, 'whatsapp_marcar_lidas', { conversa: '+55 44 99999-0001' });
  assert.equal(r.isError, false, r.text);
  assert.equal(r.json.conversa, '5544999990001@s.whatsapp.net');
  assert.equal(r.json.nome, 'Alysson');
  assert.equal(r.json.naoLidasAntes, 2);
  assert.equal(r.json.marcadas, 2);
  assert.equal(r.json.pedidoAceito, true);
  assert.equal(r.json.avisos, undefined);
  assert.deepEqual(lastRequest('/chat/findChats/')?.body, { where: { remoteJid: '5544999990001@s.whatsapp.net' } });
  assert.deepEqual(lastRequest('/chat/findMessages/')?.body, {
    where: { key: { remoteJid: '5544999990001@s.whatsapp.net' } },
    page: 1,
    offset: 100,
  });
  const mark = lastRequest('/chat/markMessageAsRead/');
  assert.equal(mark?.method, 'POST');
  assert.equal(mark?.path, `/chat/markMessageAsRead/${INSTANCE}`);
  assert.equal(mark?.apikey, API_KEY);
  // M2 é do dono e fica de fora.
  assert.deepEqual(mark?.body, {
    readMessages: [
      { remoteJid: '5544999990001@s.whatsapp.net', fromMe: false, id: 'M3' },
      { remoteJid: '5544999990001@s.whatsapp.net', fromMe: false, id: 'M1' },
    ],
  });
  assert.ok(mock.requests.slice(before).every((q) => !q.path.startsWith('/message/')), 'não envia mensagem');
});

test('marcar lidas não para na contagem de não lidas da Evolution, que fica abaixo da do celular', async () => {
  const client = await connect();
  // A Evolution diz 0 não lidas no grupo, mas o celular pode ter mais: marca mesmo assim.
  const g = await call(client, 'whatsapp_marcar_lidas', { conversa: '120363000000000000@g.us' });
  assert.equal(g.isError, false, g.text);
  assert.equal(g.json.naoLidasAntes, 0);
  assert.equal(g.json.marcadas, 1);
});

test('marcar lidas com quantidade marca as N recebidas mais recentes', async () => {
  const client = await connect();
  const r = await call(client, 'whatsapp_marcar_lidas', { conversa: '5544999990001@s.whatsapp.net', quantidade: 1 });
  assert.equal(r.json.marcadas, 1);
  assert.deepEqual(lastRequest('/chat/markMessageAsRead/')?.body.readMessages, [
    { remoteJid: '5544999990001@s.whatsapp.net', fromMe: false, id: 'M3' },
  ]);
});

test('marcar lidas em grupo manda o autor de cada mensagem e avisa do limite da Evolution', async () => {
  const client = await connect();
  const r = await call(client, 'whatsapp_marcar_lidas', { conversa: '120363000000000000@g.us' });
  assert.equal(r.isError, false, r.text);
  assert.equal(r.json.grupo, true);
  assert.equal(r.json.comAutor, true);
  assert.match(r.json.avisos[0], /grupos/);
  assert.deepEqual(lastRequest('/chat/markMessageAsRead/')?.body.readMessages, [
    { remoteJid: '120363000000000000@g.us', fromMe: false, id: 'G2', participant: '5511988887777@s.whatsapp.net' },
  ]);
});

test('marcar lidas em conversa @lid usa o número de telefone que vem na mensagem', async () => {
  const client = await connect();
  const r = await call(client, 'whatsapp_marcar_lidas', { conversa: '67000000000001@lid' });
  assert.equal(r.isError, false, r.text);
  assert.equal(r.json.marcadas, 1);
  assert.deepEqual(r.json.numeroNoLugarDoLid, ['5511977776666@s.whatsapp.net']);
  assert.equal(r.json.avisos, undefined);
  assert.deepEqual(lastRequest('/chat/markMessageAsRead/')?.body.readMessages, [
    { remoteJid: '5511977776666@s.whatsapp.net', fromMe: false, id: 'L1' },
  ]);
});

test('marcar lidas em conversa @lid sem número na mensagem avisa', async () => {
  const client = await connect();
  const r = await call(client, 'whatsapp_marcar_lidas', { conversa: '67000000000002@lid' });
  assert.equal(r.isError, false, r.text);
  assert.equal(r.json.numeroNoLugarDoLid, undefined);
  assert.match(r.json.avisos.join(' '), /@lid/);
  assert.equal(lastRequest('/chat/markMessageAsRead/')?.body.readMessages[0].remoteJid, '67000000000002@lid');
});

test('marcar lidas em grupo usa o número do autor quando o participant é @lid', async () => {
  const client = await connect();
  const r = await call(client, 'whatsapp_marcar_lidas', { conversa: '120363111111111111@g.us' });
  assert.equal(r.isError, false, r.text);
  assert.deepEqual(lastRequest('/chat/markMessageAsRead/')?.body.readMessages, [
    { remoteJid: '120363111111111111@g.us', fromMe: false, id: 'G3', participant: '5511966665555@s.whatsapp.net' },
  ]);
});

test('marcar lidas manda de novo sem o autor se a Evolution recusar o campo', async () => {
  const client = await connect();
  const before = mock.requests.length;
  mock.failNext('/chat/markMessageAsRead/', 400, { status: 400, error: 'Bad Request', response: { message: ['participant not allowed'] } });
  const r = await call(client, 'whatsapp_marcar_lidas', { conversa: '120363000000000000@g.us' });
  assert.equal(r.isError, false, r.text);
  assert.equal(r.json.marcadas, 1);
  assert.equal(r.json.comAutor, undefined);
  const marks = mock.requests.slice(before).filter((q) => q.path.startsWith('/chat/markMessageAsRead/'));
  assert.equal(marks.length, 2);
  assert.equal(marks[0].body.readMessages[0].participant, '5511988887777@s.whatsapp.net');
  assert.deepEqual(marks[1].body.readMessages, [{ remoteJid: '120363000000000000@g.us', fromMe: false, id: 'G2' }]);
});

test('marcar lidas sem mensagens recebidas salvas não chama a Evolution', async () => {
  const client = await connect();
  const before = mock.requests.length;
  const r = await call(client, 'whatsapp_marcar_lidas', { conversa: '5511988887777' });
  assert.equal(r.isError, false, r.text);
  assert.equal(r.json.marcadas, 0);
  assert.match(r.json.motivo, /Não achei mensagens recebidas/);
  assert.ok(!mock.requests.slice(before).some((q) => q.path.startsWith('/chat/markMessageAsRead/')));
});

test('marcar lidas: erro da Evolution vira resposta de erro', async () => {
  const client = await connect();
  mock.failNext('/chat/markMessageAsRead/', 400, { status: 400, error: 'Bad Request', response: { message: ['readMessages is required'] } });
  const r = await call(client, 'whatsapp_marcar_lidas', { conversa: '5544999990001' });
  assert.equal(r.isError, true);
  assert.match(r.text, /respondeu 400: readMessages is required/);
});

test('erro da Evolution vira resposta de erro legível, sem derrubar o servidor', async () => {
  const client = await connect();
  mock.failNext('/message/sendText/', 400, { status: 400, error: 'Bad Request', response: { message: [{ exists: false, number: '5544' }] } });
  const r = await call(client, 'whatsapp_enviar_texto', { destino: '5544999990001', texto: 'x' });
  assert.equal(r.isError, true);
  assert.match(r.text, /respondeu 400/);
  const ok = await call(client, 'whatsapp_status');
  assert.equal(ok.isError, false);
});

test('chave errada vira mensagem clara', async () => {
  const evo = new EvolutionClient({ baseUrl: mock.url, apiKey: 'errada' });
  await assert.rejects(evo.connectionState(INSTANCE), (e: unknown) => e instanceof EvolutionError && /recusou a chave/.test(e.message));
});

test('Evolution fora do ar vira mensagem clara', async () => {
  const evo = new EvolutionClient({ baseUrl: 'http://127.0.0.1:9', apiKey: API_KEY, timeoutMs: 2000 });
  await assert.rejects(evo.connectionState(INSTANCE), /Não consegui falar com a Evolution/);
});
