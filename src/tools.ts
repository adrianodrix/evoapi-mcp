/**
 * As ferramentas MCP do WhatsApp. Cada uma chama um endpoint da Evolution API
 * v2 e devolve um JSON curto em português.
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import * as z from 'zod';

import type { Config } from './config.js';
import { EvolutionClient, EvolutionError, type MessageRecord, type ReadMessageKey } from './evolution.js';
import {
  cleanNumber,
  compact,
  fold,
  isJid,
  messageText,
  normalizeDestination,
  summarizeChat,
  summarizeContact,
  summarizeMessage,
  type ContactSummary,
} from './format.js';

export const SERVER_INFO = { name: 'evoapi-whatsapp', version: '0.1.0' };

const SEND_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
} as const;

const READ_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
} as const;

/** Muda o estado de leitura no celular do dono, mas não envia mensagem a ninguém. */
const MARK_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
} as const;

/**
 * Quantas recebidas mais recentes marcar por padrão. Não usamos a contagem de
 * não lidas da Evolution como alvo porque ela costuma ficar abaixo da do
 * celular (a Evolution só conta o que viu desde que a instância conectou).
 * Confirmar leitura de mensagem já lida não muda nada.
 */
const DEFAULT_MARK = 200;
const MAX_MARK = 500;

function ok(data: unknown): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(compact(data), null, 2) }] };
}

function fail(message: string): CallToolResult {
  return { isError: true, content: [{ type: 'text', text: message }] };
}

async function guard(fn: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof EvolutionError) return fail(err.message);
    if (err instanceof Error) return fail(err.message);
    return fail(String(err));
  }
}

const isoDate = z
  .string()
  .refine((s) => !Number.isNaN(Date.parse(s)), 'Use uma data ISO 8601, como 2026-12-14 ou 2026-12-14T09:00:00-03:00');

export function buildServer(config: Config, evo: EvolutionClient): McpServer {
  const server = new McpServer(SERVER_INFO, {
    instructions:
      'Ferramentas do WhatsApp do dono deste servidor, via Evolution API. ' +
      'Antes de enviar qualquer mensagem, mostre ao usuário o texto e o destino e espere o ok dele. ' +
      'Números vão com DDI e DDD (5544999998888). Para ler uma conversa, use o campo "conversa" que whatsapp_listar_conversas ou whatsapp_buscar_contato devolvem.',
  });

  const instanceNames = config.evolution.instances;
  const instanceField = z
    .string()
    .optional()
    .describe(
      instanceNames.length > 1
        ? `Instância da Evolution a usar. Opções: ${instanceNames.join(', ')}. Padrão: ${config.evolution.defaultInstance}.`
        : `Instância da Evolution. Padrão: ${config.evolution.defaultInstance}.`,
    );

  function pickInstance(name?: string): string {
    if (!name) return config.evolution.defaultInstance;
    if (!instanceNames.includes(name)) {
      throw new Error(`Instância "${name}" não está liberada neste servidor. Opções: ${instanceNames.join(', ')}.`);
    }
    return name;
  }

  /** Resolve número ou JID para o JID que a Evolution guarda nas mensagens. */
  const jidCache = new Map<string, string>();
  function firstPhoneJid(...cands: Array<string | undefined | null>): string | undefined {
    return cands.find((c): c is string => typeof c === 'string' && c.endsWith('@s.whatsapp.net'));
  }

  async function resolveJid(instance: string, input: string): Promise<string> {
    const t = input.trim();
    if (isJid(t)) return t;
    const digits = normalizeDestination(t);
    const cacheKey = `${instance}:${digits}`;
    const cached = jidCache.get(cacheKey);
    if (cached) return cached;
    const res = await evo.whatsappNumbers(instance, [digits]);
    const hit = Array.isArray(res) ? res.find((r) => r.exists) : undefined;
    if (!hit) throw new Error(`O número ${digits} não tem WhatsApp, segundo a Evolution.`);
    jidCache.set(cacheKey, hit.jid);
    return hit.jid;
  }

  // ---- status ------------------------------------------------------------

  server.registerTool(
    'whatsapp_status',
    {
      title: 'Status da conexão do WhatsApp',
      description:
        'Mostra se cada instância da Evolution está conectada ao WhatsApp (estado "open" = conectada). ' +
        'Use quando um envio ou leitura falhar, ou para conferir a conexão.',
      inputSchema: { instancia: instanceField },
      annotations: READ_ANNOTATIONS,
    },
    async ({ instancia }) =>
      guard(async () => {
        const names = instancia ? [pickInstance(instancia)] : instanceNames;
        const result = [];
        for (const name of names) {
          try {
            const s = await evo.connectionState(name);
            const state = s?.instance?.state ?? 'desconhecido';
            result.push({ instancia: name, estado: state, conectada: state === 'open' });
          } catch (err) {
            result.push({ instancia: name, erro: err instanceof Error ? err.message : String(err) });
          }
        }
        return ok({ instanciaPadrao: config.evolution.defaultInstance, somenteLeitura: config.readOnly, instancias: result });
      }),
  );

  // ---- envio -------------------------------------------------------------

  if (!config.readOnly) {
    server.registerTool(
      'whatsapp_enviar_texto',
      {
        title: 'Enviar mensagem de texto no WhatsApp',
        description:
          'Envia uma mensagem de texto pelo WhatsApp do dono, em nome dele. Não dá para desfazer. ' +
          'Confirme o texto e o destino com o usuário antes de chamar. ' +
          'O destino é um número com DDI e DDD (5544999998888) ou o JID de uma conversa ou grupo (…@s.whatsapp.net, …@g.us).',
        inputSchema: {
          destino: z.string().min(3).describe('Número com DDI e DDD, ou JID da conversa ou do grupo.'),
          texto: z.string().min(1).max(4096).describe('Texto da mensagem. Aceita *negrito*, _itálico_ e quebras de linha.'),
          previa_link: z
            .boolean()
            .optional()
            .describe(
              'Mostrar o cartão de prévia do primeiro link do texto. Padrão: não, porque com a prévia a mensagem pode não chegar. Sem ela o link continua clicável.',
            ),
          atraso_ms: z
            .number()
            .int()
            .min(0)
            .max(20_000)
            .optional()
            .describe('Espera em milissegundos, com "digitando…", antes de enviar.'),
          instancia: instanceField,
        },
        annotations: SEND_ANNOTATIONS,
      },
      async ({ destino, texto, previa_link, atraso_ms, instancia }) =>
        guard(async () => {
          const instance = pickInstance(instancia);
          const number = normalizeDestination(destino);
          const res = await evo.sendText(instance, {
            number,
            text: texto,
            // Sempre explícito: sem o campo, a Evolution 2.4 monta uma prévia no
            // formato de anúncio (externalAdReply) e a mensagem pode não chegar.
            // https://github.com/evolution-foundation/evolution-api/issues/2762
            linkPreview: previa_link ?? false,
            ...(atraso_ms ? { delay: atraso_ms } : {}),
          });
          return ok({
            enviado: true,
            instancia: instance,
            conversa: res?.key?.remoteJid ?? number,
            idMensagem: res?.key?.id,
            status: res?.status,
          });
        }),
    );

    server.registerTool(
      'whatsapp_enviar_midia',
      {
        title: 'Enviar imagem, vídeo, documento ou áudio no WhatsApp',
        description:
          'Envia um arquivo pelo WhatsApp do dono, em nome dele, a partir de uma URL pública (a Evolution baixa o arquivo). ' +
          'Não dá para desfazer: confirme o arquivo e o destino com o usuário antes. ' +
          'tipo "audio" chega como mensagem de voz; para mandar um áudio como arquivo, use "documento".',
        inputSchema: {
          destino: z.string().min(3).describe('Número com DDI e DDD, ou JID da conversa ou do grupo.'),
          tipo: z.enum(['imagem', 'video', 'documento', 'audio']).describe('Tipo do arquivo.'),
          url: z.string().url().describe('URL http(s) do arquivo, acessível pela Evolution.'),
          legenda: z.string().max(1024).optional().describe('Legenda (imagem, vídeo e documento).'),
          nome_arquivo: z.string().max(200).optional().describe('Nome do arquivo para documento, como "orcamento.pdf".'),
          mimetype: z.string().max(100).optional().describe('Tipo MIME, como "application/pdf". Opcional.'),
          instancia: instanceField,
        },
        annotations: SEND_ANNOTATIONS,
      },
      async ({ destino, tipo, url, legenda, nome_arquivo, mimetype, instancia }) =>
        guard(async () => {
          const instance = pickInstance(instancia);
          const number = normalizeDestination(destino);
          const parsed = new URL(url);
          if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('A URL do arquivo precisa ser http ou https.');

          let res: any;
          if (tipo === 'audio') {
            res = await evo.sendWhatsAppAudio(instance, { number, audio: url });
          } else {
            const mediatype = tipo === 'imagem' ? 'image' : tipo === 'video' ? 'video' : 'document';
            const fileName =
              nome_arquivo ?? (mediatype === 'document' ? decodeURIComponent(parsed.pathname.split('/').pop() || 'arquivo') : undefined);
            res = await evo.sendMedia(instance, {
              number,
              mediatype,
              media: url,
              ...(mimetype ? { mimetype } : {}),
              ...(legenda ? { caption: legenda } : {}),
              ...(fileName ? { fileName } : {}),
            });
          }
          return ok({
            enviado: true,
            instancia: instance,
            tipo,
            conversa: res?.key?.remoteJid ?? number,
            idMensagem: res?.key?.id,
            status: res?.status,
          });
        }),
    );

    server.registerTool(
      'whatsapp_marcar_lidas',
      {
        title: 'Marcar conversa do WhatsApp como lida',
        description:
          'Marca como lidas as mensagens recebidas de uma conversa ou grupo, para zerar as não lidas. ' +
          'Não envia mensagem a ninguém, mas muda o estado de leitura no celular do dono ' +
          'e, se ele usa a confirmação de leitura, quem mandou pode ver o visto azul. ' +
          `Por padrão confirma a leitura das ${DEFAULT_MARK} mensagens recebidas mais recentes que a Evolution salvou; ` +
          '"quantidade" muda esse número. ' +
          'A Evolution só confirma o envio do pedido, não a leitura no celular: em grupos o WhatsApp pode ignorar. Em conversas @lid, usa o número de telefone que vem na mensagem, quando há. ' +
          'A conversa pode ser um número com DDI e DDD ou o JID que whatsapp_listar_conversas devolve.',
        inputSchema: {
          conversa: z.string().min(3).describe('Número com DDI e DDD, ou JID da conversa ou do grupo.'),
          quantidade: z
            .number()
            .int()
            .min(1)
            .max(MAX_MARK)
            .optional()
            .describe(`Quantas mensagens recebidas mais recentes marcar. Padrão: ${DEFAULT_MARK}. Máximo: ${MAX_MARK}.`),
          instancia: instanceField,
        },
        annotations: MARK_ANNOTATIONS,
      },
      async ({ conversa, quantidade, instancia }) =>
        guard(async () => {
          const instance = pickInstance(instancia);
          const remoteJid = await resolveJid(instance, conversa);
          const chats = await evo.findChats(instance, { remoteJid });
          const chat = Array.isArray(chats) ? (chats.find((c) => c.remoteJid === remoteJid) ?? chats[0]) : undefined;
          const unread = typeof chat?.unreadCount === 'number' ? chat.unreadCount : undefined;
          const base = {
            instancia: instance,
            conversa: remoteJid,
            nome: chat?.pushName ?? undefined,
            grupo: remoteJid.endsWith('@g.us'),
            naoLidasAntes: unread,
          };

          const target = Math.min(quantidade ?? DEFAULT_MARK, MAX_MARK);

          // As páginas vêm da mais nova para a mais antiga; pegamos as recebidas.
          const keys: ReadMessageKey[] = [];
          const seen = new Set<string>();
          let trocouLid = false;
          const maxPages = Math.ceil(MAX_MARK / 100) + 1;
          for (let page = 1; page <= maxPages && keys.length < target; page++) {
            const res = await evo.findMessages(instance, { remoteJid, page, offset: 100 });
            const records = res?.messages?.records ?? [];
            for (const r of records) {
              const id = r.key?.id;
              if (!id || r.key?.fromMe || seen.has(id)) continue;
              seen.add(id);
              const k = r.key ?? {};
              const isGroup = remoteJid.endsWith('@g.us');
              // A Evolution 2.3.x ignora conversas @lid ao marcar como lidas:
              // usamos o JID de telefone que vem na própria mensagem, quando houver.
              let jid = k.remoteJid || remoteJid;
              if (!isGroup && jid.endsWith('@lid')) {
                const phone = firstPhoneJid(k.remoteJidAlt, k.senderPn);
                if (phone) {
                  jid = phone;
                  trocouLid = true;
                }
              }
              const key: ReadMessageKey = { remoteJid: jid, fromMe: false, id };
              if (isGroup) {
                const author = firstPhoneJid(k.participantAlt, k.participantPn, k.senderPn) ?? k.participant;
                if (author) key.participant = firstPhoneJid(k.participant) ?? author;
              }
              keys.push(key);
              if (keys.length >= target) break;
            }
            if (records.length === 0 || page >= (res?.messages?.pages ?? 1)) break;
          }
          if (!keys.length) {
            return ok({ ...base, marcadas: 0, motivo: 'Não achei mensagens recebidas salvas nesta conversa.' });
          }

          // Se a Evolution recusar o campo participant, manda de novo sem ele.
          let res: { message?: string; read?: string };
          let semAutor = false;
          try {
            res = await evo.markMessageAsRead(instance, keys);
          } catch (err) {
            if (!(err instanceof EvolutionError) || err.status !== 400 || !keys.some((k) => k.participant)) throw err;
            semAutor = true;
            res = await evo.markMessageAsRead(
              instance,
              keys.map(({ participant: _p, ...k }) => k),
            );
          }

          const avisos: string[] = [];
          if (base.grupo) {
            avisos.push(
              'Em grupos, a Evolution 2.3.x não repassa ao WhatsApp quem mandou cada mensagem, e o WhatsApp pode ignorar a leitura (mais comum em grupos novos, de JID 120363…). Confira no celular.',
            );
          }
          const aindaLid = keys.some((k) => k.remoteJid.endsWith('@lid'));
          if (aindaLid) {
            avisos.push(
              'Algumas mensagens só têm o identificador @lid, sem o número de telefone, e a Evolution 2.3.x ignora essas ao marcar como lidas. Confira no celular.',
            );
          }
          return ok({
            ...base,
            marcadas: keys.length,
            pedidoAceito: res?.read === 'success' || /read/i.test(res?.message ?? ''),
            comAutor: keys.some((k) => k.participant) && !semAutor ? true : undefined,
            numeroNoLugarDoLid: trocouLid ? [...new Set(keys.map((k) => k.remoteJid).filter((j) => !j.endsWith('@lid')))] : undefined,
            avisos: avisos.length ? avisos : undefined,
          });
        }),
    );
  }

  // ---- leitura -----------------------------------------------------------

  server.registerTool(
    'whatsapp_listar_conversas',
    {
      title: 'Listar conversas do WhatsApp',
      description:
        'Lista as conversas mais recentes, com o nome, as não lidas e a última mensagem de cada uma. ' +
        'Depende de a Evolution estar salvando mensagens e conversas no banco dela.',
      inputSchema: {
        limite: z.number().int().min(1).max(100).optional().describe('Quantas conversas trazer. Padrão: 20.'),
        pular: z.number().int().min(0).optional().describe('Quantas conversas pular, para paginar. Padrão: 0.'),
        so_nao_lidas: z.boolean().optional().describe('Trazer só conversas com mensagens não lidas.'),
        instancia: instanceField,
      },
      annotations: READ_ANNOTATIONS,
    },
    async ({ limite, pular, so_nao_lidas, instancia }) =>
      guard(async () => {
        const instance = pickInstance(instancia);
        const take = limite ?? 20;
        // Para filtrar não lidas, pede mais e corta depois.
        const chats = await evo.findChats(instance, { take: so_nao_lidas ? Math.max(take * 5, 100) : take, skip: pular });
        let list = (Array.isArray(chats) ? chats : []).map((c) => summarizeChat(c, config.timeZone));
        if (so_nao_lidas) list = list.filter((c) => (c.naoLidas ?? 0) > 0);
        list = list.slice(0, take);
        return ok({ instancia: instance, quantidade: list.length, conversas: list });
      }),
  );

  server.registerTool(
    'whatsapp_ler_mensagens',
    {
      title: 'Ler mensagens de uma conversa do WhatsApp',
      description:
        'Lê as mensagens de uma conversa, da mais antiga para a mais nova dentro da página. A página 1 traz as mais recentes. ' +
        'A conversa pode ser um número com DDI e DDD ou o JID que whatsapp_listar_conversas devolve. ' +
        'Só aparecem mensagens que a Evolution salvou no banco dela.',
      inputSchema: {
        conversa: z.string().min(3).describe('Número com DDI e DDD, ou JID da conversa ou do grupo.'),
        quantidade: z.number().int().min(1).max(100).optional().describe('Mensagens por página. Padrão: 20.'),
        pagina: z.number().int().min(1).optional().describe('Página, a partir de 1 (as mais recentes). Padrão: 1.'),
        desde: isoDate.optional().describe('Só mensagens a partir desta data (ISO 8601). Use junto com "ate".'),
        ate: isoDate.optional().describe('Só mensagens até esta data (ISO 8601). Se faltar, vale agora.'),
        so_recebidas: z.boolean().optional().describe('Trazer só as mensagens recebidas (não as enviadas pelo dono).'),
        instancia: instanceField,
      },
      annotations: READ_ANNOTATIONS,
    },
    async ({ conversa, quantidade, pagina, desde, ate, so_recebidas, instancia }) =>
      guard(async () => {
        const instance = pickInstance(instancia);
        const remoteJid = await resolveJid(instance, conversa);
        const range = dateRange(desde, ate);
        const res = await evo.findMessages(instance, {
          remoteJid,
          page: pagina ?? 1,
          offset: quantidade ?? 20,
          ...range,
        });
        let records = res?.messages?.records ?? [];
        // A Evolution ignora fromMe=false no filtro; filtramos aqui.
        if (so_recebidas) records = records.filter((r) => !r.key?.fromMe);
        const mensagens = records
          .map((r) => summarizeMessage(r, config.timeZone))
          .map(({ conversa: _c, ...rest }) => rest)
          .reverse();
        return ok({
          instancia: instance,
          conversa: remoteJid,
          total: res?.messages?.total,
          paginas: res?.messages?.pages,
          pagina: res?.messages?.currentPage ?? pagina ?? 1,
          mensagens,
        });
      }),
  );

  server.registerTool(
    'whatsapp_buscar_mensagens',
    {
      title: 'Buscar mensagens por texto no WhatsApp',
      description:
        'Procura um trecho de texto nas mensagens salvas (texto, legendas e nomes de arquivo), sem diferenciar acentos e maiúsculas. ' +
        'A Evolution não busca por texto, então o servidor lê as mensagens mais recentes página a página e filtra; ' +
        'para ir mais longe, restrinja a uma conversa ou a um período.',
      inputSchema: {
        termo: z.string().min(2).describe('Trecho a procurar.'),
        conversa: z.string().min(3).optional().describe('Restringe a uma conversa: número com DDI e DDD, ou JID.'),
        desde: isoDate.optional().describe('Só a partir desta data (ISO 8601).'),
        ate: isoDate.optional().describe('Só até esta data (ISO 8601).'),
        max_resultados: z.number().int().min(1).max(100).optional().describe('Máximo de mensagens encontradas. Padrão: 20.'),
        max_paginas: z
          .number()
          .int()
          .min(1)
          .max(20)
          .optional()
          .describe('Quantas páginas de 100 mensagens ler, das mais novas para as mais antigas. Padrão: 5.'),
        instancia: instanceField,
      },
      annotations: READ_ANNOTATIONS,
    },
    async ({ termo, conversa, desde, ate, max_resultados, max_paginas, instancia }) =>
      guard(async () => {
        const instance = pickInstance(instancia);
        const remoteJid = conversa ? await resolveJid(instance, conversa) : undefined;
        const range = dateRange(desde, ate);
        const needle = fold(termo);
        const maxResults = max_resultados ?? 20;
        const maxPages = max_paginas ?? 5;
        const found: MessageRecord[] = [];
        let scanned = 0;
        let totalPages = 1;
        let page = 1;
        for (; page <= maxPages; page++) {
          const res = await evo.findMessages(instance, { remoteJid, page, offset: 100, ...range });
          const records = res?.messages?.records ?? [];
          totalPages = res?.messages?.pages ?? 1;
          scanned += records.length;
          for (const r of records) {
            if (fold(messageText(r)).includes(needle)) found.push(r);
            if (found.length >= maxResults) break;
          }
          if (found.length >= maxResults || page >= totalPages || records.length === 0) break;
        }
        const pagesRead = Math.min(page, maxPages);
        return ok({
          instancia: instance,
          termo,
          conversa: remoteJid,
          encontradas: found.length,
          mensagensLidas: scanned,
          buscaCompleta: pagesRead >= totalPages,
          mensagens: found.map((r) => summarizeMessage(r, config.timeZone)),
        });
      }),
  );

  server.registerTool(
    'whatsapp_buscar_contato',
    {
      title: 'Buscar contato no WhatsApp',
      description:
        'Procura contatos e conversas por nome ou número. Com um número, também confere se ele tem WhatsApp. ' +
        'O nome é o que a pessoa usa no perfil do WhatsApp (ou o nome do grupo), não o da agenda do celular.',
      inputSchema: {
        termo: z.string().min(2).describe('Parte do nome, ou número com DDI e DDD.'),
        limite: z.number().int().min(1).max(50).optional().describe('Máximo de resultados. Padrão: 10.'),
        instancia: instanceField,
      },
      annotations: READ_ANNOTATIONS,
    },
    async ({ termo, limite, instancia }) =>
      guard(async () => {
        const instance = pickInstance(instancia);
        const max = limite ?? 10;
        const digits = cleanNumber(termo);
        const looksLikeNumber = !isJid(termo) && digits.length >= 8 && digits.length >= termo.replace(/\s/g, '').length - 4;

        if (isJid(termo) || (looksLikeNumber && digits.length >= 10)) {
          const target = isJid(termo) ? termo.trim() : digits;
          let whatsapp: { existe: boolean; conversa?: string; numero?: string } | undefined;
          let jid = isJid(termo) ? termo.trim() : undefined;
          if (!jid) {
            const res = await evo.whatsappNumbers(instance, [target]);
            const hit = Array.isArray(res) ? res[0] : undefined;
            whatsapp = { existe: !!hit?.exists, conversa: hit?.exists ? hit.jid : undefined, numero: hit?.number ?? target };
            jid = hit?.exists ? hit.jid : undefined;
          }
          const contatos: ContactSummary[] = [];
          if (jid) {
            const cs = await evo.findContacts(instance, { remoteJid: jid });
            for (const c of Array.isArray(cs) ? cs : []) contatos.push(summarizeContact(c));
            if (!contatos.length) contatos.push({ conversa: jid, numero: jid.split('@')[0], grupo: jid.endsWith('@g.us') });
          }
          return ok({ instancia: instance, termo, whatsapp, contatos: contatos.slice(0, max) });
        }

        // Busca por nome (ou parte de número): a Evolution só compara nome exato,
        // então lemos contatos e conversas e filtramos aqui.
        const needle = fold(termo);
        const byJid = new Map<string, ContactSummary>();
        const consider = (c: ContactSummary) => {
          const name = c.nome ? fold(c.nome) : '';
          const hay = `${name} ${c.numero ?? ''}`;
          if (!(hay.includes(needle) || (digits.length >= 4 && (c.numero ?? '').includes(digits)))) return;
          const prev = byJid.get(c.conversa);
          byJid.set(c.conversa, { ...prev, ...c, nome: c.nome ?? prev?.nome });
        };

        const pageSize = 500;
        for (let page = 1; page <= 8; page++) {
          const cs = await evo.findContacts(instance, { offset: pageSize, page });
          const arr = Array.isArray(cs) ? cs : [];
          arr.forEach((c) => consider(summarizeContact(c)));
          if (arr.length < pageSize) break;
        }
        const chats = await evo.findChats(instance, { take: 300 });
        (Array.isArray(chats) ? chats : []).forEach((c) => {
          const s = summarizeChat(c, config.timeZone);
          consider({ conversa: s.conversa, numero: s.numero, nome: s.nome, grupo: s.grupo });
        });

        const contatos = [...byJid.values()]
          .sort((a, b) => rank(a, needle) - rank(b, needle) || (a.nome ?? '').localeCompare(b.nome ?? ''))
          .slice(0, max);
        return ok({ instancia: instance, termo, encontrados: contatos.length, contatos });
      }),
  );

  return server;
}

function rank(c: ContactSummary, needle: string): number {
  const n = c.nome ? fold(c.nome) : '';
  if (n === needle) return 0;
  if (n.startsWith(needle)) return 1;
  return 2;
}

/** A Evolution só aplica o filtro de data quando vêm as duas pontas. */
function dateRange(desde?: string, ate?: string): { gte?: string; lte?: string } {
  if (!desde && !ate) return {};
  const gte = desde ? new Date(desde).toISOString() : new Date(0).toISOString();
  const lte = ate ? endOfDayIfDateOnly(ate) : new Date().toISOString();
  return { gte, lte };
}

function endOfDayIfDateOnly(s: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(s.trim())) return new Date(`${s.trim()}T23:59:59.999Z`).toISOString();
  return new Date(s).toISOString();
}
