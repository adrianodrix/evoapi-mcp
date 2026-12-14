/**
 * Funções puras para normalizar números e resumir mensagens da Evolution
 * num formato curto que o Claude lê bem.
 */
import type { ChatRecord, ContactRecord, MessageRecord } from './evolution.js';

/** Tira espaços, parênteses, traços e o "+" de um número digitado por gente. */
export function cleanNumber(input: string): string {
  return input.replace(/[^\d]/g, '');
}

export function isJid(input: string): boolean {
  return /@(s\.whatsapp\.net|g\.us|lid|broadcast)$/.test(input.trim());
}

/**
 * Valida o destino de um envio: um JID (contato ou grupo) ou um número com
 * DDI. Devolve o valor que a Evolution espera no campo `number`.
 */
export function normalizeDestination(input: string): string {
  const t = input.trim();
  if (isJid(t)) return t;
  const digits = cleanNumber(t);
  if (digits.length < 10 || digits.length > 15) {
    throw new Error(
      `"${input}" não parece um número de WhatsApp. Use o número com DDI e DDD, como 5544999998888, ou o JID da conversa.`,
    );
  }
  return digits;
}

export function jidToNumber(jid: string): string {
  return jid.split('@')[0].split(':')[0];
}

/** Tira acentos e caixa para comparar nomes. */
export function fold(s: string): string {
  return s
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .trim();
}

function unwrap(message: Record<string, any> | null | undefined): Record<string, any> | null | undefined {
  let m = message;
  for (let i = 0; i < 5 && m; i++) {
    const inner =
      m.ephemeralMessage?.message ??
      m.viewOnceMessage?.message ??
      m.viewOnceMessageV2?.message ??
      m.viewOnceMessageV2Extension?.message ??
      m.documentWithCaptionMessage?.message ??
      m.editedMessage?.message;
    if (!inner) break;
    m = inner;
  }
  return m;
}

/** Texto legível de uma mensagem (texto, legenda ou um marcador do tipo). */
export function messageText(rec: Pick<MessageRecord, 'message' | 'messageType'>): string {
  const m = unwrap(rec.message);
  if (!m) return rec.messageType ? `[${rec.messageType}]` : '';
  if (typeof m.conversation === 'string' && m.conversation) return m.conversation;
  if (m.extendedTextMessage?.text) return m.extendedTextMessage.text;
  if (m.protocolMessage?.editedMessage) return messageText({ message: m.protocolMessage.editedMessage });
  if (m.imageMessage) return withCaption('[imagem]', m.imageMessage.caption);
  if (m.videoMessage) return withCaption('[vídeo]', m.videoMessage.caption);
  if (m.ptvMessage) return '[vídeo redondo]';
  if (m.documentMessage) {
    const name = m.documentMessage.fileName ?? m.documentMessage.name ?? m.documentMessage.title;
    return withCaption(`[documento${name ? `: ${name}` : ''}]`, m.documentMessage.caption);
  }
  if (m.audioMessage) {
    const s = m.audioMessage.seconds;
    return `[áudio${s ? ` de ${s}s` : ''}]`;
  }
  if (m.stickerMessage) return '[figurinha]';
  if (m.reactionMessage) return `[reação: ${m.reactionMessage.text || 'removida'}]`;
  if (m.locationMessage) {
    const l = m.locationMessage;
    return `[localização${l.name ? `: ${l.name}` : ''}${l.degreesLatitude !== undefined ? ` (${l.degreesLatitude}, ${l.degreesLongitude})` : ''}]`;
  }
  if (m.liveLocationMessage) return '[localização em tempo real]';
  if (m.contactMessage) return `[contato: ${m.contactMessage.displayName ?? ''}]`;
  if (m.contactsArrayMessage) return '[contatos]';
  if (m.pollCreationMessage || m.pollCreationMessageV3) {
    const p = m.pollCreationMessage ?? m.pollCreationMessageV3;
    return `[enquete: ${p.name ?? ''}]`;
  }
  if (m.buttonsResponseMessage?.selectedDisplayText) return m.buttonsResponseMessage.selectedDisplayText;
  if (m.listResponseMessage?.title) return m.listResponseMessage.title;
  if (m.templateButtonReplyMessage?.selectedDisplayText) return m.templateButtonReplyMessage.selectedDisplayText;
  return rec.messageType ? `[${rec.messageType}]` : '[mensagem]';
}

function withCaption(label: string, caption?: string): string {
  return caption ? `${label} ${caption}` : label;
}

export function toEpochSeconds(ts: number | string | undefined | null): number | undefined {
  if (ts === undefined || ts === null || ts === '') return undefined;
  const n = typeof ts === 'number' ? ts : Number(ts);
  if (Number.isFinite(n)) return n > 1e12 ? Math.floor(n / 1000) : n;
  const d = Date.parse(String(ts));
  return Number.isNaN(d) ? undefined : Math.floor(d / 1000);
}

/** Data e hora no fuso de exibição, como "14/12/2026 14:52". */
export function formatLocal(epochSeconds: number | undefined, timeZone: string): string | undefined {
  if (epochSeconds === undefined) return undefined;
  return new Intl.DateTimeFormat('pt-BR', {
    timeZone,
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })
    .format(new Date(epochSeconds * 1000))
    .replace(',', '');
}

export interface MessageSummary {
  id?: string;
  conversa?: string;
  deMim: boolean;
  autor?: string;
  quando?: string;
  quandoIso?: string;
  tipo?: string;
  texto: string;
  midiaUrl?: string;
  status?: string;
}

export function summarizeMessage(rec: MessageRecord, timeZone: string): MessageSummary {
  const ts = toEpochSeconds(rec.messageTimestamp);
  const fromMe = !!rec.key?.fromMe;
  const author = fromMe ? 'eu' : (rec.pushName ?? (rec.key?.participant ? jidToNumber(rec.key.participant) : undefined)) || undefined;
  const statuses = rec.MessageUpdate ?? [];
  const status = statuses.length ? statuses[statuses.length - 1]?.status : undefined;
  const out: MessageSummary = {
    id: rec.key?.id ?? rec.id,
    conversa: rec.key?.remoteJid,
    deMim: fromMe,
    autor: author,
    quando: formatLocal(ts, timeZone),
    quandoIso: ts !== undefined ? new Date(ts * 1000).toISOString() : undefined,
    tipo: rec.messageType,
    texto: messageText(rec),
  };
  const mediaUrl = (rec.message as any)?.mediaUrl;
  if (typeof mediaUrl === 'string' && mediaUrl) out.midiaUrl = mediaUrl;
  if (status && fromMe) out.status = status;
  return out;
}

export interface ChatSummary {
  conversa: string;
  numero?: string;
  nome?: string;
  grupo: boolean;
  naoLidas?: number;
  ultimaMensagem?: MessageSummary;
}

export function summarizeChat(c: ChatRecord, timeZone: string): ChatSummary {
  const group = c.remoteJid.endsWith('@g.us');
  return {
    conversa: c.remoteJid,
    numero: group ? undefined : jidToNumber(c.remoteJid),
    nome: c.pushName ?? undefined,
    grupo: group,
    naoLidas: c.unreadCount ?? undefined,
    ultimaMensagem: c.lastMessage ? summarizeMessage(c.lastMessage, timeZone) : undefined,
  };
}

export interface ContactSummary {
  conversa: string;
  numero?: string;
  nome?: string;
  grupo: boolean;
  salvo?: boolean;
}

export function summarizeContact(c: ContactRecord): ContactSummary {
  const group = c.isGroup ?? c.remoteJid.endsWith('@g.us');
  return {
    conversa: c.remoteJid,
    numero: group ? undefined : jidToNumber(c.remoteJid),
    nome: c.pushName ?? undefined,
    grupo: group,
    salvo: c.isSaved,
  };
}

/** Remove chaves `undefined` para o JSON sair curto. */
export function compact<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}
