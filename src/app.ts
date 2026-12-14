/**
 * Monta o app Express: OAuth (descoberta, registro, autorização, token),
 * a tela de senha e o endpoint MCP /mcp em Streamable HTTP sem sessão.
 */
import express, { type Express, type Request, type Response } from 'express';
import { rateLimit } from 'express-rate-limit';

import { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';

import type { Config } from './config.js';
import { EvolutionClient } from './evolution.js';
import { buildServer, SERVER_INFO } from './tools.js';
import { AuthStore } from './auth/store.js';
import { OwnerAuthProvider } from './auth/provider.js';
import { ipAllowMiddleware } from './ipAllow.js';
import type { Analytics } from './analytics.js';

export const MCP_PATH = '/mcp';
export const LOGIN_PATH = '/oauth/login';

export interface AppDeps {
  evolution?: EvolutionClient;
  /** Diretório do arquivo de tokens; `null` guarda só na memória. */
  dataDir?: string | null;
  /** PostHog MCP analytics; ausente = desligado. */
  analytics?: Analytics;
}

export function createApp(config: Config, deps: AppDeps = {}): Express {
  const evo =
    deps.evolution ??
    new EvolutionClient({ baseUrl: config.evolution.url, apiKey: config.evolution.apiKey, timeoutMs: config.evolution.timeoutMs });

  const resourceUrl = new URL(MCP_PATH, config.publicUrl);
  const store = new AuthStore(deps.dataDir === undefined ? config.dataDir : deps.dataDir);
  const provider = new OwnerAuthProvider({
    store,
    ownerPassword: config.auth.ownerPassword,
    resourceUrl,
    allowedRedirectUris: config.auth.allowedRedirectUris,
    allowLoopbackRedirects: config.auth.allowLoopbackRedirects,
    accessTokenTtlSeconds: config.auth.accessTokenTtlSeconds,
    refreshTokenTtlSeconds: config.auth.refreshTokenTtlSeconds,
    staticToken: config.auth.staticToken,
    loginPath: LOGIN_PATH,
    scopeDescription:
      config.evolution.instances.length > 1
        ? `instâncias ${config.evolution.instances.join(', ')}`
        : `instância ${config.evolution.defaultInstance}`,
  });

  const app = express();
  app.set('trust proxy', config.trustProxy);
  app.disable('x-powered-by');

  app.get('/healthz', (_req, res) => {
    res.json({ ok: true });
  });

  // OAuth: /.well-known/*, /authorize, /token, /register, /revoke
  app.use(
    mcpAuthRouter({
      provider,
      issuerUrl: config.publicUrl,
      resourceServerUrl: resourceUrl,
      scopesSupported: ['whatsapp'],
      resourceName: 'WhatsApp (Evolution API)',
      clientRegistrationOptions: {
        // O Claude não registra de novo quando o segredo vence; deixamos sem validade.
        clientSecretExpirySeconds: 0,
        rateLimit: { windowMs: 60 * 60 * 1000, limit: 20 },
      },
    }),
  );

  app.post(
    LOGIN_PATH,
    rateLimit({ windowMs: 15 * 60 * 1000, limit: 30, standardHeaders: true, legacyHeaders: false }),
    express.urlencoded({ extended: false, limit: '10kb' }),
    provider.handleLogin,
  );

  const bearer = requireBearerAuth({
    verifier: provider,
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(resourceUrl),
    expectedResource: resourceUrl,
  });

  const mcpRouter = express.Router();
  mcpRouter.use(ipAllowMiddleware(config.auth.allowedIps));
  mcpRouter.use(bearer);
  mcpRouter.use(express.json({ limit: '1mb' }));

  mcpRouter.post('/', async (req: Request, res: Response) => {
    const server = buildServer(config, evo, deps.analytics);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      console.error('[mcp] erro ao tratar pedido:', err instanceof Error ? err.message : err);
      if (!res.headersSent) {
        res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Erro interno' }, id: null });
      }
    }
  });

  // Sem sessão: não há stream GET nem DELETE de sessão.
  mcpRouter.all('/', (_req, res) => {
    res
      .status(405)
      .set('Allow', 'POST')
      .json({ jsonrpc: '2.0', error: { code: -32000, message: 'Método não permitido' }, id: null });
  });

  app.use(MCP_PATH, mcpRouter);

  app.get('/', (_req, res) => {
    res.type('text/plain; charset=utf-8').send(`${SERVER_INFO.name} ${SERVER_INFO.version}: servidor MCP em ${resourceUrl.href}\n`);
  });

  return app;
}
