/**
 * Cliente HTTP mínimo da Evolution API v2.
 *
 * Caminhos e corpos conferidos no código-fonte da Evolution API v2.3.8
 * (src/api/routes/*.router.ts, src/api/dto/*.dto.ts e
 * src/api/services/channel.service.ts). Toda chamada leva o cabeçalho `apikey`.
 */

export class EvolutionError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly body?: unknown,
  ) {
    super(message);
    this.name = 'EvolutionError';
  }
}

export interface EvolutionClientOptions {
  baseUrl: string;
  apiKey: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export type MediaType = 'image' | 'video' | 'document';

export interface MessageKey {
  id?: string;
  remoteJid?: string;
  remoteJidAlt?: string;
  fromMe?: boolean;
  participant?: string;
  participantAlt?: string;
  participantPn?: string;
  senderPn?: string;
}

export interface MessageRecord {
  id?: string;
  key?: MessageKey;
  pushName?: string | null;
  messageType?: string;
  message?: Record<string, any> | null;
  messageTimestamp?: number | string;
  source?: string;
  contextInfo?: Record<string, any> | null;
  MessageUpdate?: Array<{ status?: string }>;
}

export interface FindMessagesResponse {
  messages: { total: number; pages: number; currentPage: number; records: MessageRecord[] };
}

export interface ChatRecord {
  id?: string | null;
  remoteJid: string;
  pushName?: string | null;
  profilePicUrl?: string | null;
  updatedAt?: string | null;
  unreadCount?: number | null;
  isSaved?: boolean;
  lastMessage?: MessageRecord;
}

export interface ContactRecord {
  id?: string;
  remoteJid: string;
  pushName?: string | null;
  profilePicUrl?: string | null;
  isGroup?: boolean;
  isSaved?: boolean;
  type?: string;
  updatedAt?: string;
}

export interface WhatsAppNumberResult {
  exists: boolean;
  jid: string;
  number: string;
  name?: string;
  lid?: string;
}

export interface ReadMessageKey {
  remoteJid: string;
  fromMe: boolean;
  id: string;
  /**
   * Autor da mensagem em grupo. A Evolution 2.3.x descarta este campo ao
   * montar as chaves para o Baileys; vai junto para quando ela passar a usar.
   */
  participant?: string;
}

export interface FindMessagesQuery {
  remoteJid?: string;
  fromMe?: boolean;
  /** ISO 8601. A Evolution só filtra por data quando `gte` e `lte` vêm juntos. */
  gte?: string;
  lte?: string;
  page?: number;
  offset?: number;
}

export class EvolutionClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: EvolutionClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, '');
    this.apiKey = opts.apiKey;
    this.timeoutMs = opts.timeoutMs ?? 20_000;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  private async request<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    const url = `${this.baseUrl}${path}`;
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method,
        headers: {
          apikey: this.apiKey,
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          Accept: 'application/json',
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new EvolutionError(`Não consegui falar com a Evolution API (${reason}).`);
    }

    const text = await res.text();
    let data: unknown = text;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        // resposta não-JSON: fica como texto
      }
    }

    if (!res.ok) {
      throw new EvolutionError(describeError(res.status, data), res.status, data);
    }
    return data as T;
  }

  private inst(instance: string): string {
    return encodeURIComponent(instance);
  }

  // ---- instância ---------------------------------------------------------

  connectionState(instance: string) {
    return this.request<{ instance: { instanceName: string; state: string } }>(
      'GET',
      `/instance/connectionState/${this.inst(instance)}`,
    );
  }

  fetchInstances(instanceName?: string) {
    const q = instanceName ? `?instanceName=${encodeURIComponent(instanceName)}` : '';
    return this.request<any[]>('GET', `/instance/fetchInstances${q}`);
  }

  // ---- envio -------------------------------------------------------------

  sendText(instance: string, body: { number: string; text: string; delay?: number; linkPreview?: boolean }) {
    return this.request<any>('POST', `/message/sendText/${this.inst(instance)}`, body);
  }

  sendMedia(
    instance: string,
    body: {
      number: string;
      mediatype: MediaType;
      media: string;
      mimetype?: string;
      caption?: string;
      fileName?: string;
      delay?: number;
    },
  ) {
    return this.request<any>('POST', `/message/sendMedia/${this.inst(instance)}`, body);
  }

  sendWhatsAppAudio(instance: string, body: { number: string; audio: string; delay?: number }) {
    return this.request<any>('POST', `/message/sendWhatsAppAudio/${this.inst(instance)}`, body);
  }

  // ---- leitura -----------------------------------------------------------

  whatsappNumbers(instance: string, numbers: string[]) {
    return this.request<WhatsAppNumberResult[]>('POST', `/chat/whatsappNumbers/${this.inst(instance)}`, { numbers });
  }

  findChats(instance: string, opts: { remoteJid?: string; take?: number; skip?: number } = {}) {
    const body: Record<string, unknown> = {};
    if (opts.remoteJid) body.where = { remoteJid: opts.remoteJid };
    if (opts.take) body.take = opts.take;
    if (opts.skip) body.skip = opts.skip;
    return this.request<ChatRecord[]>('POST', `/chat/findChats/${this.inst(instance)}`, body);
  }

  findMessages(instance: string, q: FindMessagesQuery) {
    const where: Record<string, unknown> = {};
    const key: Record<string, unknown> = {};
    if (q.remoteJid) key.remoteJid = q.remoteJid;
    if (q.fromMe !== undefined) key.fromMe = q.fromMe;
    if (Object.keys(key).length) where.key = key;
    if (q.gte && q.lte) where.messageTimestamp = { gte: q.gte, lte: q.lte };
    const body: Record<string, unknown> = {};
    if (Object.keys(where).length) body.where = where;
    if (q.page) body.page = q.page;
    if (q.offset) body.offset = q.offset;
    return this.request<FindMessagesResponse>('POST', `/chat/findMessages/${this.inst(instance)}`, body);
  }

  // ---- estado de leitura ------------------------------------------------

  /** POST /chat/markMessageAsRead/{inst}: envia a confirmação de leitura das mensagens. */
  markMessageAsRead(instance: string, readMessages: ReadMessageKey[]) {
    return this.request<{ message?: string; read?: string }>('POST', `/chat/markMessageAsRead/${this.inst(instance)}`, {
      readMessages,
    });
  }

  findContacts(instance: string, opts: { remoteJid?: string; offset?: number; page?: number } = {}) {
    const body: Record<string, unknown> = {};
    if (opts.remoteJid) body.where = { remoteJid: opts.remoteJid };
    if (opts.offset) body.offset = opts.offset;
    if (opts.page) body.page = opts.page;
    return this.request<ContactRecord[]>('POST', `/chat/findContacts/${this.inst(instance)}`, body);
  }
}

function describeError(status: number, data: unknown): string {
  const detail = extractMessage(data);
  if (status === 401 || status === 403) return 'A Evolution recusou a chave (EVOLUTION_API_KEY inválida ou sem acesso a esta instância).';
  if (status === 404) return `A Evolution não encontrou o recurso${detail ? `: ${detail}` : ''}. Confira o nome da instância.`;
  return `A Evolution respondeu ${status}${detail ? `: ${detail}` : ''}.`;
}

function extractMessage(data: unknown): string {
  if (!data) return '';
  if (typeof data === 'string') return data.slice(0, 300);
  const d = data as any;
  const m = d?.response?.message ?? d?.message ?? d?.error;
  if (Array.isArray(m)) return m.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join('; ').slice(0, 300);
  if (typeof m === 'string') return m.slice(0, 300);
  if (m) return JSON.stringify(m).slice(0, 300);
  return '';
}
