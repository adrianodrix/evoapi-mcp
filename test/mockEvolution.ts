/**
 * Evolution API falsa, em HTTP de verdade, para os testes. Responde aos
 * caminhos que o servidor usa e guarda cada pedido para conferência.
 */
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

export const API_KEY = 'chave-de-teste-123';
export const INSTANCE = 'pistano';

export interface RecordedRequest {
  method: string;
  path: string;
  apikey?: string;
  body: any;
}

const NOW = 1_765_720_000; // 14/12/2025, só para os dados de teste

export const CHATS = [
  {
    id: 'c1',
    remoteJid: '5544999990001@s.whatsapp.net',
    pushName: 'Alysson',
    unreadCount: 2,
    lastMessage: {
      key: { id: 'M3', remoteJid: '5544999990001@s.whatsapp.net', fromMe: false },
      pushName: 'Alysson',
      messageType: 'conversation',
      message: { conversation: 'Fechou a carga da TRW?' },
      messageTimestamp: NOW,
    },
  },
  {
    id: null,
    remoteJid: '120363000000000000@g.us',
    pushName: 'Pistano Sócios',
    unreadCount: 0,
    lastMessage: {
      key: { id: 'G1', remoteJid: '120363000000000000@g.us', fromMe: true },
      messageType: 'imageMessage',
      message: { imageMessage: { caption: 'catálogo novo' } },
      messageTimestamp: NOW - 100,
    },
  },
];

export const MESSAGES = [
  {
    id: 'r3',
    key: { id: 'M3', remoteJid: '5544999990001@s.whatsapp.net', fromMe: false },
    pushName: 'Alysson',
    messageType: 'conversation',
    message: { conversation: 'Fechou a carga da TRW?' },
    messageTimestamp: NOW,
  },
  {
    id: 'r2',
    key: { id: 'M2', remoteJid: '5544999990001@s.whatsapp.net', fromMe: true },
    pushName: null,
    messageType: 'extendedTextMessage',
    message: { extendedTextMessage: { text: 'Mandei o orçamento da pastilha de freio' } },
    messageTimestamp: NOW - 60,
    MessageUpdate: [{ status: 'DELIVERY_ACK' }, { status: 'READ' }],
  },
  {
    id: 'r1',
    key: { id: 'M1', remoteJid: '5544999990001@s.whatsapp.net', fromMe: false },
    pushName: 'Alysson',
    messageType: 'documentMessage',
    message: { documentMessage: { fileName: 'tabela-FREIOS.pdf', caption: '' } },
    messageTimestamp: NOW - 120,
  },
  {
    id: 'g2',
    key: {
      id: 'G2',
      remoteJid: '120363000000000000@g.us',
      fromMe: false,
      participant: '5511988887777@s.whatsapp.net',
    },
    pushName: 'João Peças',
    messageType: 'conversation',
    message: { conversation: 'Reunião dos sócios amanhã às 9h' },
    messageTimestamp: NOW - 200,
  },
  {
    id: 'l1',
    key: {
      id: 'L1',
      remoteJid: '67000000000001@lid',
      remoteJidAlt: '5511977776666@s.whatsapp.net',
      fromMe: false,
    },
    pushName: 'Caio',
    messageType: 'conversation',
    message: { conversation: 'Ofertas liberadas' },
    messageTimestamp: NOW - 300,
  },
  {
    id: 'l2',
    key: { id: 'L2', remoteJid: '67000000000002@lid', fromMe: false },
    pushName: 'Sem número',
    messageType: 'conversation',
    message: { conversation: 'Oi' },
    messageTimestamp: NOW - 310,
  },
  {
    id: 'g3',
    key: {
      id: 'G3',
      remoteJid: '120363111111111111@g.us',
      fromMe: false,
      participant: '67000000000003@lid',
      participantAlt: '5511966665555@s.whatsapp.net',
    },
    pushName: 'Bia',
    messageType: 'conversation',
    message: { conversation: 'Bom dia' },
    messageTimestamp: NOW - 320,
  },
];

export const CONTACTS = [
  { id: 'k1', remoteJid: '5544999990001@s.whatsapp.net', pushName: 'Alysson', isGroup: false, isSaved: true },
  { id: 'k2', remoteJid: '5511988887777@s.whatsapp.net', pushName: 'João Peças', isGroup: false, isSaved: true },
  { id: 'k3', remoteJid: '120363000000000000@g.us', pushName: 'Pistano Sócios', isGroup: true, isSaved: true },
];

function readBody(req: IncomingMessage): Promise<any> {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : undefined);
      } catch {
        resolve(raw);
      }
    });
  });
}

export interface MockEvolution {
  url: string;
  requests: RecordedRequest[];
  close(): Promise<void>;
  /** Força a próxima resposta de um caminho (status e corpo). */
  failNext(pathPrefix: string, status: number, body: unknown): void;
}

export async function startMockEvolution(): Promise<MockEvolution> {
  const requests: RecordedRequest[] = [];
  const failures = new Map<string, { status: number; body: unknown }>();

  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const body = await readBody(req);
    const apikey = req.headers['apikey'] as string | undefined;
    requests.push({ method: req.method ?? '', path: url.pathname + url.search, apikey, body });

    const send = (status: number, data: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    };

    for (const [prefix, f] of failures) {
      if (url.pathname.startsWith(prefix)) {
        failures.delete(prefix);
        return send(f.status, f.body);
      }
    }

    if (apikey !== API_KEY) return send(401, { status: 401, error: 'Unauthorized', response: { message: 'Unauthorized' } });

    const p = url.pathname;
    const inst = decodeURIComponent(p.split('/').pop() ?? '');
    if (p.startsWith('/instance/connectionState/')) {
      if (inst !== INSTANCE && inst !== 'loja') {
        return send(404, { status: 404, error: 'Not Found', response: { message: [`The "${inst}" instance does not exist`] } });
      }
      return send(200, { instance: { instanceName: inst, state: inst === INSTANCE ? 'open' : 'close' } });
    }
    if (p.startsWith('/message/sendText/') || p.startsWith('/message/sendMedia/') || p.startsWith('/message/sendWhatsAppAudio/')) {
      const number = String(body?.number ?? '');
      const jid = number.includes('@') ? number : `${number}@s.whatsapp.net`;
      return send(201, { key: { remoteJid: jid, fromMe: true, id: 'ENVIADA1' }, status: 'PENDING', messageTimestamp: NOW });
    }
    if (p.startsWith('/chat/whatsappNumbers/')) {
      const nums: string[] = body?.numbers ?? [];
      return send(
        200,
        nums.map((n) =>
          n.startsWith('5500')
            ? { exists: false, jid: `${n}@s.whatsapp.net`, number: n }
            : n === '5531988887777'
              ? // como no WhatsApp real: em DDD 31+ o JID guardado pode vir sem o nono dígito
                { exists: true, jid: '553188887777@s.whatsapp.net', number: n }
              : { exists: true, jid: `${n}@s.whatsapp.net`, number: n },
        ),
      );
    }
    if (p.startsWith('/chat/findChats/')) {
      const take = body?.take ?? CHATS.length;
      const skip = body?.skip ?? 0;
      let list = CHATS;
      if (body?.where?.remoteJid) list = list.filter((c) => c.remoteJid === body.where.remoteJid);
      return send(200, list.slice(skip, skip + take));
    }
    if (p.startsWith('/chat/findMessages/')) {
      let list = MESSAGES as any[];
      const jid = body?.where?.key?.remoteJid;
      if (jid) list = list.filter((m) => m.key.remoteJid === jid);
      const offset = body?.offset ?? 50;
      const page = body?.page ?? 1;
      const records = list.slice((page - 1) * offset, page * offset);
      return send(200, {
        messages: { total: list.length, pages: Math.ceil(list.length / offset), currentPage: page, records },
      });
    }
    if (p.startsWith('/chat/findContacts/')) {
      let list = CONTACTS;
      if (body?.where?.remoteJid) list = list.filter((c) => c.remoteJid === body.where.remoteJid);
      const offset = body?.offset;
      const page = body?.page ?? 1;
      if (offset) list = list.slice((page - 1) * offset, page * offset);
      return send(200, list);
    }
    if (p.startsWith('/chat/markMessageAsRead/')) {
      if (!Array.isArray(body?.readMessages) || body.readMessages.length === 0) {
        return send(400, { status: 400, error: 'Bad Request', response: { message: ['readMessages is required'] } });
      }
      return send(201, { message: 'Read messages', read: 'success' });
    }
    return send(404, { status: 404, error: 'Not Found', response: { message: `rota ${p}` } });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise((resolve) => server.close(() => resolve())),
    failNext: (prefix, status, body) => failures.set(prefix, { status, body }),
  };
}
