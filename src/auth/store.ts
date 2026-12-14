/**
 * Guarda os clientes OAuth registrados e os tokens num arquivo JSON, para que
 * o conector continue ligado depois de reiniciar o contêiner.
 *
 * Os tokens nunca são gravados como estão: só o SHA-256 deles. O arquivo é
 * criado com permissão 0600.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';

import type { OAuthClientInformationFull } from '@modelcontextprotocol/sdk/shared/auth.js';

export interface TokenRecord {
  clientId: string;
  scopes: string[];
  /** segundos desde 1970 */
  expiresAt: number;
  resource: string;
  /** Liga o access token ao refresh token que o gerou, para revogar juntos. */
  familyId: string;
}

export interface StoredClient extends OAuthClientInformationFull {
  lastUsedAt?: number;
}

interface FileShape {
  version: 1;
  clients: Record<string, StoredClient>;
  accessTokens: Record<string, TokenRecord>;
  refreshTokens: Record<string, TokenRecord>;
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export class AuthStore {
  private data: FileShape;
  private readonly file: string | null;

  /** Com `dir` nulo, tudo fica só na memória (usado nos testes). */
  constructor(dir: string | null) {
    this.file = dir ? join(dir, 'oauth.json') : null;
    this.data = { version: 1, clients: {}, accessTokens: {}, refreshTokens: {} };
    if (this.file && existsSync(this.file)) {
      const parsed = JSON.parse(readFileSync(this.file, 'utf8')) as FileShape;
      if (parsed?.version === 1) this.data = parsed;
    }
    this.prune();
  }

  private save(): void {
    if (!this.file) return;
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.data), { mode: 0o600 });
    renameSync(tmp, this.file);
  }

  private prune(): void {
    const now = Math.floor(Date.now() / 1000);
    for (const bag of [this.data.accessTokens, this.data.refreshTokens]) {
      for (const [k, v] of Object.entries(bag)) if (v.expiresAt <= now) delete bag[k];
    }
  }

  // ---- clientes ----------------------------------------------------------

  getClient(id: string): StoredClient | undefined {
    return this.data.clients[id];
  }

  addClient(client: StoredClient, maxClients: number): void {
    this.data.clients[client.client_id] = client;
    const ids = Object.keys(this.data.clients);
    if (ids.length > maxClients) {
      // Descarta os clientes mais antigos que não têm token válido.
      const withTokens = new Set(
        [...Object.values(this.data.accessTokens), ...Object.values(this.data.refreshTokens)].map((t) => t.clientId),
      );
      const removable = ids
        .filter((id) => id !== client.client_id && !withTokens.has(id))
        .sort(
          (a, b) =>
            (this.data.clients[a].lastUsedAt ?? this.data.clients[a].client_id_issued_at ?? 0) -
            (this.data.clients[b].lastUsedAt ?? this.data.clients[b].client_id_issued_at ?? 0),
        );
      while (Object.keys(this.data.clients).length > maxClients && removable.length) {
        delete this.data.clients[removable.shift()!];
      }
    }
    this.save();
  }

  touchClient(id: string): void {
    const c = this.data.clients[id];
    if (c) c.lastUsedAt = Math.floor(Date.now() / 1000);
  }

  clientCount(): number {
    return Object.keys(this.data.clients).length;
  }

  // ---- tokens ------------------------------------------------------------

  putTokens(access: string, refresh: string, accessRec: TokenRecord, refreshRec: TokenRecord): void {
    this.prune();
    this.data.accessTokens[hashToken(access)] = accessRec;
    this.data.refreshTokens[hashToken(refresh)] = refreshRec;
    this.touchClient(accessRec.clientId);
    this.save();
  }

  getAccess(token: string): TokenRecord | undefined {
    return this.data.accessTokens[hashToken(token)];
  }

  getRefresh(token: string): TokenRecord | undefined {
    return this.data.refreshTokens[hashToken(token)];
  }

  /** Apaga o refresh token e todos os tokens da mesma família. */
  revokeFamily(familyId: string): void {
    for (const bag of [this.data.accessTokens, this.data.refreshTokens]) {
      for (const [k, v] of Object.entries(bag)) if (v.familyId === familyId) delete bag[k];
    }
    this.save();
  }

  deleteAccess(token: string): void {
    delete this.data.accessTokens[hashToken(token)];
    this.save();
  }
}
