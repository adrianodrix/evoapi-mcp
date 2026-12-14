/**
 * Servidor OAuth 2.1 embutido, só para o dono.
 *
 * O Claude se registra sozinho (Dynamic Client Registration), manda o dono
 * para /authorize, e aqui o dono digita a OWNER_PASSWORD. Só então o Claude
 * recebe o código e troca por tokens. Sem a senha, ninguém recebe token,
 * mesmo sabendo a URL.
 *
 * Proteções:
 * - redirect_uri só da lista permitida (por padrão, o callback do claude.ai);
 * - PKCE S256 obrigatório (validado pelo SDK);
 * - código de uso único, vale 5 minutos;
 * - tokens opacos e aleatórios, gravados só como SHA-256;
 * - refresh token girado a cada uso;
 * - limite de tentativas de senha por IP e por pedido.
 */
import { randomBytes, randomUUID, createHash, timingSafeEqual } from 'node:crypto';
import type { Request, Response } from 'express';

import type { AuthorizationParams, OAuthServerProvider } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { OAuthRegisteredClientsStore } from '@modelcontextprotocol/sdk/server/auth/clients.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import {
  InvalidClientMetadataError,
  InvalidGrantError,
  InvalidRequestError,
  InvalidTargetError,
  InvalidTokenError,
} from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type {
  OAuthClientInformationFull,
  OAuthTokenRevocationRequest,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';

import { AuthStore, type StoredClient, type TokenRecord } from './store.js';
import { renderLoginPage } from './loginPage.js';

export interface OwnerAuthOptions {
  store: AuthStore;
  ownerPassword: string;
  /** URL exata do recurso MCP (ex.: https://host/mcp). */
  resourceUrl: URL;
  allowedRedirectUris: string[];
  allowLoopbackRedirects: boolean;
  accessTokenTtlSeconds: number;
  refreshTokenTtlSeconds: number;
  staticToken?: string;
  /** Caminho do formulário de senha (POST). */
  loginPath: string;
  /** Texto curto exibido na tela, como as instâncias liberadas. */
  scopeDescription: string;
  maxClients?: number;
}

interface PendingAuthorization {
  clientId: string;
  params: AuthorizationParams;
  expiresAt: number;
  attempts: number;
}

interface CodeRecord {
  clientId: string;
  codeChallenge: string;
  redirectUri: string;
  scopes: string[];
  expiresAt: number;
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);
const PENDING_TTL_MS = 10 * 60 * 1000;
const CODE_TTL_MS = 5 * 60 * 1000;
const MAX_ATTEMPTS_PER_REQUEST = 5;
const IP_WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILURES_PER_IP = 10;

function sha256(s: string): Buffer {
  return createHash('sha256').update(s).digest();
}

function safeEqual(a: string, b: string): boolean {
  return timingSafeEqual(sha256(a), sha256(b));
}

function sameResource(a: string | URL | undefined, b: URL): boolean {
  if (!a) return false;
  const norm = (u: string) => u.replace(/#.*$/, '').replace(/\/$/, '');
  return norm(typeof a === 'string' ? a : a.href) === norm(b.href);
}

export class OwnerAuthProvider implements OAuthServerProvider {
  private readonly pending = new Map<string, PendingAuthorization>();
  private readonly codes = new Map<string, CodeRecord>();
  private readonly failuresByIp = new Map<string, number[]>();

  constructor(private readonly opts: OwnerAuthOptions) {}

  // ---- clientes (DCR) ----------------------------------------------------

  get clientsStore(): OAuthRegisteredClientsStore {
    return {
      getClient: (id: string) => this.opts.store.getClient(id),
      registerClient: (client: Omit<OAuthClientInformationFull, 'client_id' | 'client_id_issued_at'>) => {
        const full = client as OAuthClientInformationFull;
        for (const uri of full.redirect_uris ?? []) {
          if (!this.redirectAllowed(String(uri))) {
            throw new InvalidClientMetadataError(`redirect_uri não permitido neste servidor: ${uri}`);
          }
        }
        if (!full.client_id) full.client_id = randomUUID();
        if (!full.client_id_issued_at) full.client_id_issued_at = Math.floor(Date.now() / 1000);
        this.opts.store.addClient(full as StoredClient, this.opts.maxClients ?? 50);
        return full;
      },
    };
  }

  redirectAllowed(uri: string): boolean {
    if (this.opts.allowedRedirectUris.includes(uri)) return true;
    if (!this.opts.allowLoopbackRedirects) return false;
    try {
      const u = new URL(uri);
      return u.protocol === 'http:' && LOOPBACK.has(u.hostname);
    } catch {
      return false;
    }
  }

  // ---- autorização -------------------------------------------------------

  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    if (params.resource && !sameResource(params.resource, this.opts.resourceUrl)) {
      throw new InvalidTargetError(`Este servidor só emite tokens para ${this.opts.resourceUrl.href}`);
    }
    this.gc();
    const id = randomBytes(32).toString('base64url');
    this.pending.set(id, { clientId: client.client_id, params, expiresAt: Date.now() + PENDING_TTL_MS, attempts: 0 });
    this.sendLogin(res, id, client, params);
  }

  private sendLogin(
    res: Response,
    pendingId: string,
    client: OAuthClientInformationFull,
    params: AuthorizationParams,
    error?: string,
    status = 200,
  ): void {
    let redirectHost = params.redirectUri;
    try {
      redirectHost = new URL(params.redirectUri).host;
    } catch {
      // mantém como veio
    }
    res
      .status(status)
      .set({
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Frame-Options': 'DENY',
        'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
      })
      .send(
        renderLoginPage({
          action: this.opts.loginPath,
          pendingId,
          clientName: client.client_name || 'Um aplicativo',
          redirectHost,
          scopeDescription: this.opts.scopeDescription,
          error,
        }),
      );
  }

  private ipBlocked(ip: string): boolean {
    const now = Date.now();
    const list = (this.failuresByIp.get(ip) ?? []).filter((t) => now - t < IP_WINDOW_MS);
    this.failuresByIp.set(ip, list);
    return list.length >= MAX_FAILURES_PER_IP;
  }

  private recordFailure(ip: string): void {
    const list = this.failuresByIp.get(ip) ?? [];
    list.push(Date.now());
    this.failuresByIp.set(ip, list);
  }

  /** Handler do POST do formulário de senha. */
  handleLogin = async (req: Request, res: Response): Promise<void> => {
    this.gc();
    const body = (req.body ?? {}) as Record<string, unknown>;
    const pendingId = typeof body.pedido === 'string' ? body.pedido : '';
    const pending = this.pending.get(pendingId);
    if (!pending || pending.expiresAt < Date.now()) {
      this.pending.delete(pendingId);
      res
        .status(400)
        .type('text/plain; charset=utf-8')
        .send('Pedido de autorização expirado ou inválido. Volte ao Claude e conecte de novo.');
      return;
    }
    const client = this.opts.store.getClient(pending.clientId);
    if (!client) {
      this.pending.delete(pendingId);
      res.status(400).type('text/plain; charset=utf-8').send('Cliente OAuth desconhecido. Conecte de novo pelo Claude.');
      return;
    }
    const { params } = pending;

    if (body.acao === 'recusar') {
      this.pending.delete(pendingId);
      res.redirect(302, this.redirectWith(params.redirectUri, { error: 'access_denied', state: params.state }));
      return;
    }

    const ip = req.ip ?? 'desconhecido';
    if (this.ipBlocked(ip)) {
      this.sendLogin(res, pendingId, client, params, 'Muitas tentativas erradas. Espere 15 minutos e tente de novo.', 429);
      return;
    }

    const password = typeof body.senha === 'string' ? body.senha : '';
    if (!password || !safeEqual(password, this.opts.ownerPassword)) {
      this.recordFailure(ip);
      pending.attempts += 1;
      if (pending.attempts >= MAX_ATTEMPTS_PER_REQUEST) {
        this.pending.delete(pendingId);
        res.redirect(
          302,
          this.redirectWith(params.redirectUri, {
            error: 'access_denied',
            error_description: 'Senha errada vezes demais',
            state: params.state,
          }),
        );
        return;
      }
      this.sendLogin(res, pendingId, client, params, 'Senha incorreta.', 401);
      return;
    }

    this.pending.delete(pendingId);
    const code = randomBytes(32).toString('base64url');
    this.codes.set(code, {
      clientId: client.client_id,
      codeChallenge: params.codeChallenge,
      redirectUri: params.redirectUri,
      scopes: params.scopes ?? [],
      expiresAt: Date.now() + CODE_TTL_MS,
    });
    res.redirect(302, this.redirectWith(params.redirectUri, { code, state: params.state }));
  };

  private redirectWith(uri: string, query: Record<string, string | undefined>): string {
    const u = new URL(uri);
    for (const [k, v] of Object.entries(query)) if (v !== undefined) u.searchParams.set(k, v);
    return u.href;
  }

  // ---- tokens ------------------------------------------------------------

  async challengeForAuthorizationCode(client: OAuthClientInformationFull, authorizationCode: string): Promise<string> {
    const rec = this.codes.get(authorizationCode);
    if (!rec || rec.clientId !== client.client_id || rec.expiresAt < Date.now()) {
      throw new InvalidGrantError('Código de autorização inválido ou expirado');
    }
    return rec.codeChallenge;
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
    _codeVerifier?: string,
    redirectUri?: string,
    resource?: URL,
  ): Promise<OAuthTokens> {
    const rec = this.codes.get(authorizationCode);
    // Uso único: some na primeira tentativa, certa ou errada.
    this.codes.delete(authorizationCode);
    if (!rec || rec.clientId !== client.client_id || rec.expiresAt < Date.now()) {
      throw new InvalidGrantError('Código de autorização inválido ou expirado');
    }
    if (redirectUri !== undefined && redirectUri !== rec.redirectUri) {
      throw new InvalidGrantError('redirect_uri diferente do usado na autorização');
    }
    if (resource && !sameResource(resource, this.opts.resourceUrl)) {
      throw new InvalidTargetError(`Este servidor só emite tokens para ${this.opts.resourceUrl.href}`);
    }
    return this.issue(client.client_id, rec.scopes, randomUUID());
  }

  async exchangeRefreshToken(
    client: OAuthClientInformationFull,
    refreshToken: string,
    scopes?: string[],
    resource?: URL,
  ): Promise<OAuthTokens> {
    const rec = this.opts.store.getRefresh(refreshToken);
    if (!rec || rec.clientId !== client.client_id || rec.expiresAt <= Math.floor(Date.now() / 1000)) {
      throw new InvalidGrantError('Refresh token inválido ou expirado');
    }
    if (resource && !sameResource(resource, this.opts.resourceUrl)) {
      throw new InvalidTargetError(`Este servidor só emite tokens para ${this.opts.resourceUrl.href}`);
    }
    const requested = scopes?.length ? scopes : rec.scopes;
    if (requested.some((s) => !rec.scopes.includes(s)) && rec.scopes.length) {
      throw new InvalidRequestError('Escopo pedido maior que o autorizado');
    }
    // Rotação: o refresh token usado e o access token da mesma família deixam de valer.
    this.opts.store.revokeFamily(rec.familyId);
    return this.issue(client.client_id, requested, rec.familyId);
  }

  private issue(clientId: string, scopes: string[], familyId: string): OAuthTokens {
    const now = Math.floor(Date.now() / 1000);
    const access = randomBytes(32).toString('base64url');
    const refresh = randomBytes(32).toString('base64url');
    const base: Omit<TokenRecord, 'expiresAt'> = {
      clientId,
      scopes,
      resource: this.opts.resourceUrl.href,
      familyId,
    };
    this.opts.store.putTokens(
      access,
      refresh,
      { ...base, expiresAt: now + this.opts.accessTokenTtlSeconds },
      { ...base, expiresAt: now + this.opts.refreshTokenTtlSeconds },
    );
    return {
      access_token: access,
      token_type: 'bearer',
      expires_in: this.opts.accessTokenTtlSeconds,
      refresh_token: refresh,
      ...(scopes.length ? { scope: scopes.join(' ') } : {}),
    };
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    if (this.opts.staticToken && safeEqual(token, this.opts.staticToken)) {
      return {
        token,
        clientId: 'token-fixo',
        scopes: [],
        // O SDK exige expiresAt; o token fixo vale até ser trocado no .env.
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
        resource: this.opts.resourceUrl,
      };
    }
    const rec = this.opts.store.getAccess(token);
    if (!rec || rec.expiresAt <= Math.floor(Date.now() / 1000)) {
      throw new InvalidTokenError('Token inválido ou expirado');
    }
    return {
      token,
      clientId: rec.clientId,
      scopes: rec.scopes,
      expiresAt: rec.expiresAt,
      resource: new URL(rec.resource),
    };
  }

  async revokeToken(client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest): Promise<void> {
    const refresh = this.opts.store.getRefresh(request.token);
    if (refresh && refresh.clientId === client.client_id) {
      this.opts.store.revokeFamily(refresh.familyId);
      return;
    }
    const access = this.opts.store.getAccess(request.token);
    if (access && access.clientId === client.client_id) this.opts.store.deleteAccess(request.token);
  }

  private gc(): void {
    const now = Date.now();
    for (const [k, v] of this.pending) if (v.expiresAt < now) this.pending.delete(k);
    for (const [k, v] of this.codes) if (v.expiresAt < now) this.codes.delete(k);
    if (this.pending.size > 500) this.pending.clear();
  }
}
