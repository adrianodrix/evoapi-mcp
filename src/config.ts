/**
 * Configuração lida das variáveis de ambiente.
 *
 * Nada aqui é escrito em log: a chave da Evolution e a senha do dono só
 * existem na memória do processo.
 */

export interface Config {
  /** URL pública deste servidor, sem barra no fim (ex.: https://whatsapp-mcp.seudominio.com.br). */
  publicUrl: URL;
  port: number;
  host: string;
  evolution: {
    url: string;
    apiKey: string;
    /** Instância usada quando a ferramenta não diz qual. */
    defaultInstance: string;
    /** Instâncias que as ferramentas podem usar (inclui a padrão). */
    instances: string[];
    timeoutMs: number;
  };
  /** Quando verdadeiro, as ferramentas de envio não são registradas. */
  readOnly: boolean;
  auth: {
    /** Senha que o dono digita na tela de autorização do OAuth. */
    ownerPassword: string;
    /** redirect_uri aceitos no registro dinâmico de clientes. */
    allowedRedirectUris: string[];
    /** Aceita redirect para localhost/127.0.0.1 em qualquer porta (Claude Code). */
    allowLoopbackRedirects: boolean;
    accessTokenTtlSeconds: number;
    refreshTokenTtlSeconds: number;
    /** Token fixo opcional, aceito no cabeçalho Authorization: Bearer. */
    staticToken?: string;
    /** Faixas de IP (CIDR, IPv4) que podem chamar /mcp. Vazio = qualquer IP. */
    allowedIps: string[];
  };
  dataDir: string;
  /** Valor do "trust proxy" do Express (quantos proxies na frente). */
  trustProxy: string | number | boolean;
  timeZone: string;
  /** PostHog MCP analytics; ausente = desligado. */
  posthog?: { projectToken: string; host: string; serverBuild?: string };
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const v = env[name]?.trim();
  if (!v) throw new Error(`Variável de ambiente obrigatória ausente: ${name}`);
  return v;
}

function bool(v: string | undefined, fallback: boolean): boolean {
  if (v === undefined || v.trim() === '') return fallback;
  return ['1', 'true', 'sim', 'yes', 'on'].includes(v.trim().toLowerCase());
}

function int(v: string | undefined, fallback: number): number {
  if (v === undefined || v.trim() === '') return fallback;
  const n = Number.parseInt(v, 10);
  if (!Number.isFinite(n)) throw new Error(`Número inválido: ${v}`);
  return n;
}

function list(v: string | undefined): string[] {
  return (v ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseTrustProxy(v: string | undefined): string | number | boolean {
  if (v === undefined || v.trim() === '') return 'loopback, linklocal, uniquelocal';
  const t = v.trim();
  if (t === 'true') return true;
  if (t === 'false') return false;
  if (/^\d+$/.test(t)) return Number(t);
  return t;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const publicUrlRaw = required(env, 'PUBLIC_URL').replace(/\/+$/, '');
  const publicUrl = new URL(publicUrlRaw);
  if (publicUrl.search || publicUrl.hash) throw new Error('PUBLIC_URL não pode ter query nem fragmento');
  if (publicUrl.pathname !== '/') {
    throw new Error('PUBLIC_URL tem de ser só o domínio (ex.: https://whatsapp-mcp.seudominio.com.br), sem caminho');
  }
  const isLocal = ['localhost', '127.0.0.1'].includes(publicUrl.hostname);
  if (publicUrl.protocol !== 'https:' && !isLocal) {
    throw new Error('PUBLIC_URL precisa ser https:// (o Claude só conecta em HTTPS)');
  }

  const defaultInstance = required(env, 'EVOLUTION_INSTANCE');
  const instances = Array.from(new Set([defaultInstance, ...list(env.EVOLUTION_INSTANCES)]));

  const ownerPassword = required(env, 'OWNER_PASSWORD');
  if (ownerPassword.length < 12) throw new Error('OWNER_PASSWORD precisa ter pelo menos 12 caracteres');

  const staticToken = env.MCP_STATIC_TOKEN?.trim() || undefined;
  if (staticToken && staticToken.length < 32) {
    throw new Error('MCP_STATIC_TOKEN precisa ter pelo menos 32 caracteres (gere com: openssl rand -hex 32)');
  }

  const allowedRedirectUris = list(env.ALLOWED_REDIRECT_URIS);

  return {
    publicUrl,
    port: int(env.PORT, 3000),
    host: env.HOST?.trim() || '0.0.0.0',
    evolution: {
      url: required(env, 'EVOLUTION_URL').replace(/\/+$/, ''),
      apiKey: required(env, 'EVOLUTION_API_KEY'),
      defaultInstance,
      instances,
      timeoutMs: int(env.EVOLUTION_TIMEOUT_MS, 20_000),
    },
    readOnly: bool(env.READ_ONLY, false),
    auth: {
      ownerPassword,
      allowedRedirectUris: allowedRedirectUris.length
        ? allowedRedirectUris
        : ['https://claude.ai/api/mcp/auth_callback', 'https://claude.com/api/mcp/auth_callback'],
      allowLoopbackRedirects: bool(env.ALLOW_LOOPBACK_REDIRECTS, false),
      accessTokenTtlSeconds: int(env.ACCESS_TOKEN_TTL_SECONDS, 3600),
      refreshTokenTtlSeconds: int(env.REFRESH_TOKEN_TTL_SECONDS, 60 * 24 * 3600),
      staticToken,
      allowedIps: list(env.ALLOWED_IPS),
    },
    dataDir: env.DATA_DIR?.trim() || './data',
    trustProxy: parseTrustProxy(env.TRUST_PROXY),
    timeZone: env.TZ_DISPLAY?.trim() || 'America/Sao_Paulo',
    posthog: env.POSTHOG_PROJECT_TOKEN?.trim()
      ? {
          projectToken: env.POSTHOG_PROJECT_TOKEN.trim(),
          host: (env.POSTHOG_HOST?.trim() || 'https://us.i.posthog.com').replace(/\/+$/, ''),
          serverBuild: env.POSTHOG_SERVER_BUILD?.trim() || undefined,
        }
      : undefined,
  };
}
