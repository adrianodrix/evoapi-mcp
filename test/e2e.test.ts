/**
 * Ponta a ponta: o servidor de verdade (Express + OAuth + Streamable HTTP)
 * ouvindo numa porta local, a Evolution simulada atrás, e o cliente MCP do SDK
 * fazendo o mesmo caminho que o Claude faz: descoberta, registro, senha do
 * dono, troca do código com PKCE, initialize, tools/list e tools/call.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { startMockEvolution, API_KEY, INSTANCE, type MockEvolution } from './mockEvolution.js';

const PASSWORD = 'senha-do-dono-bem-longa';
const STATIC = 'f'.repeat(64);
const REDIRECT = 'https://claude.ai/api/mcp/auth_callback';

let mock: MockEvolution;
let http: Server;
let base: string;
let dataDir: string;

before(async () => {
  mock = await startMockEvolution();
  http = createServer();
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  dataDir = mkdtempSync(join(tmpdir(), 'evoapi-mcp-'));
  const cfg = loadConfig({
    PUBLIC_URL: base,
    EVOLUTION_URL: mock.url,
    EVOLUTION_API_KEY: API_KEY,
    EVOLUTION_INSTANCE: INSTANCE,
    OWNER_PASSWORD: PASSWORD,
    MCP_STATIC_TOKEN: STATIC,
    DATA_DIR: dataDir,
    TRUST_PROXY: 'false',
  });
  http.on('request', createApp(cfg));
});

after(async () => {
  http.closeAllConnections();
  await new Promise<void>((r) => http.close(() => r()));
  await mock.close();
});

function pkce() {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

async function register(redirect = REDIRECT) {
  return fetch(`${base}/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_name: 'Claude', redirect_uris: [redirect], token_endpoint_auth_method: 'client_secret_post', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] }),
  });
}

/** Faz o fluxo OAuth inteiro e devolve os tokens. */
async function oauthFlow(password = PASSWORD) {
  const reg = await register();
  assert.equal(reg.status, 201);
  const client = (await reg.json()) as { client_id: string; client_secret: string };
  const { verifier, challenge } = pkce();
  const state = 'estado-123';
  const authUrl = new URL(`${base}/authorize`);
  authUrl.search = new URLSearchParams({
    response_type: 'code',
    client_id: client.client_id,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state,
    scope: 'whatsapp',
    resource: `${base}/mcp`,
  }).toString();
  const page = await fetch(authUrl);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /Autorizar acesso ao WhatsApp/);
  assert.match(html, /claude\.ai/, 'mostra o host de retorno');
  assert.equal(page.headers.get('x-frame-options'), 'DENY');
  const pedido = html.match(/name="pedido" value="([^"]+)"/)![1];

  const login = await fetch(`${base}/oauth/login`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ pedido, senha: password, acao: 'autorizar' }),
  });
  return { client, verifier, state, login, pedido };
}

async function exchange(client: { client_id: string; client_secret: string }, code: string, verifier: string) {
  return fetch(`${base}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
      redirect_uri: REDIRECT,
      client_id: client.client_id,
      client_secret: client.client_secret,
      resource: `${base}/mcp`,
    }),
  });
}

test('sem token: 401 com resource_metadata e metadados de descoberta corretos', async () => {
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
  });
  assert.equal(res.status, 401);
  const www = res.headers.get('www-authenticate') ?? '';
  assert.match(www, /^Bearer /);
  assert.match(www, new RegExp(`resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`));

  const prm = (await (await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)).json()) as any;
  assert.equal(prm.resource, `${base}/mcp`);
  assert.deepEqual(prm.authorization_servers, [`${base}/`]);

  const as = (await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json()) as any;
  assert.equal(as.registration_endpoint, `${base}/register`);
  assert.deepEqual(as.code_challenge_methods_supported, ['S256']);

  const bad = await fetch(`${base}/mcp`, { method: 'POST', headers: { Authorization: 'Bearer inventado' } });
  assert.equal(bad.status, 401);
});

test('registro recusa redirect_uri fora da lista', async () => {
  const res = await register('https://atacante.exemplo/callback');
  assert.equal(res.status, 400);
  const body = (await res.json()) as any;
  assert.equal(body.error, 'invalid_client_metadata');
});

test('senha errada não emite código; recusar devolve access_denied', async () => {
  const { login, pedido, client } = await oauthFlow('senha-errada-xxxxx');
  assert.equal(login.status, 401);
  assert.match(await login.text(), /Senha incorreta/);

  const deny = await fetch(`${base}/oauth/login`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ pedido, acao: 'recusar' }),
  });
  assert.equal(deny.status, 302);
  const loc = new URL(deny.headers.get('location')!);
  assert.equal(loc.origin + loc.pathname, REDIRECT);
  assert.equal(loc.searchParams.get('error'), 'access_denied');
  assert.equal(loc.searchParams.get('code'), null);
  assert.ok(client.client_id);

  const reused = await fetch(`${base}/oauth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ pedido, senha: PASSWORD, acao: 'autorizar' }),
  });
  assert.equal(reused.status, 400, 'pedido recusado não serve mais');
});

test('fluxo OAuth completo + MCP initialize, tools/list e tools/call', async () => {
  const { client, verifier, state, login } = await oauthFlow();
  assert.equal(login.status, 302);
  const loc = new URL(login.headers.get('location')!);
  assert.equal(loc.origin + loc.pathname, REDIRECT);
  assert.equal(loc.searchParams.get('state'), state);
  const code = loc.searchParams.get('code')!;
  assert.ok(code);

  const wrongVerifier = await exchange(client, code, 'x'.repeat(43));
  assert.equal(wrongVerifier.status, 400, 'PKCE errado é recusado');

  // O código é de uso único: a tentativa errada já o queimou. Refaz o fluxo.
  const second = await oauthFlow();
  const code2 = new URL(second.login.headers.get('location')!).searchParams.get('code')!;
  const tokRes = await exchange(second.client, code2, second.verifier);
  assert.equal(tokRes.status, 200);
  const tokens = (await tokRes.json()) as any;
  assert.ok(tokens.access_token && tokens.refresh_token);
  assert.equal(tokens.token_type.toLowerCase(), 'bearer');

  const replay = await exchange(second.client, code2, second.verifier);
  assert.equal(replay.status, 400, 'código não pode ser reutilizado');

  // Cliente MCP de verdade, por HTTP.
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${tokens.access_token}` } },
  });
  const mcp = new Client({ name: 'teste-e2e', version: '0' });
  await mcp.connect(transport);
  assert.equal(mcp.getServerVersion()?.name, 'evoapi-whatsapp');
  assert.match(mcp.getInstructions() ?? '', /espere o ok/);

  const { tools } = await mcp.listTools();
  assert.equal(tools.length, 8);

  const res = (await mcp.callTool({ name: 'whatsapp_listar_conversas', arguments: { limite: 5 } })) as any;
  const data = JSON.parse(res.content[0].text);
  assert.equal(data.conversas[0].nome, 'Alysson');

  const sent = (await mcp.callTool({
    name: 'whatsapp_enviar_texto',
    arguments: { destino: '5544999990001', texto: 'teste ponta a ponta' },
  })) as any;
  assert.equal(sent.isError, undefined);
  assert.equal(JSON.parse(sent.content[0].text).enviado, true);
  await mcp.close();

  // Refresh gira o token: o antigo deixa de valer.
  const ref = await fetch(`${base}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: tokens.refresh_token,
      client_id: second.client.client_id,
      client_secret: second.client.client_secret,
    }),
  });
  assert.equal(ref.status, 200);
  const newTokens = (await ref.json()) as any;
  assert.notEqual(newTokens.refresh_token, tokens.refresh_token);

  const oldAccess = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${tokens.access_token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  assert.equal(oldAccess.status, 401, 'access token antigo foi revogado na rotação');

  const oldRefresh = await fetch(`${base}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: tokens.refresh_token,
      client_id: second.client.client_id,
      client_secret: second.client.client_secret,
    }),
  });
  assert.equal(oldRefresh.status, 400);

  // Os tokens ficam em disco só como hash, com permissão 0600.
  const file = join(dataDir, 'oauth.json');
  const raw = readFileSync(file, 'utf8');
  assert.ok(!raw.includes(newTokens.access_token) && !raw.includes(newTokens.refresh_token));
  assert.equal(statSync(file).mode & 0o777, 0o600);
});

test('token fixo opcional também abre o /mcp', async () => {
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${STATIC}` } },
  });
  const mcp = new Client({ name: 'teste-token-fixo', version: '0' });
  await mcp.connect(transport);
  const res = (await mcp.callTool({ name: 'whatsapp_status', arguments: {} })) as any;
  assert.equal(JSON.parse(res.content[0].text).instancias[0].conectada, true);
  await mcp.close();
});

test('GET /mcp autenticado responde 405 (servidor sem sessão)', async () => {
  const res = await fetch(`${base}/mcp`, { headers: { Authorization: `Bearer ${STATIC}`, Accept: 'text/event-stream' } });
  assert.equal(res.status, 405);
});

test('a chave da Evolution nunca sai nas respostas', async () => {
  const pages = await Promise.all(
    ['/', '/healthz', '/.well-known/oauth-authorization-server', '/.well-known/oauth-protected-resource/mcp'].map((p) =>
      fetch(`${base}${p}`).then((r) => r.text()),
    ),
  );
  for (const p of pages) assert.ok(!p.includes(API_KEY));
});
