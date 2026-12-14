/**
 * PostHog MCP analytics: manda $mcp_tool_call sem o conteúdo das ferramentas
 * e não muda o formato delas. Usa um PostHog falso local.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { gunzipSync } from 'node:zlib';
import type { AddressInfo } from 'node:net';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { buildServer } from '../src/tools.js';
import { EvolutionClient } from '../src/evolution.js';
import { loadConfig } from '../src/config.js';
import { Analytics } from '../src/analytics.js';
import { startMockEvolution, API_KEY, INSTANCE, type MockEvolution } from './mockEvolution.js';

let mock: MockEvolution;
let posthog: Server;
let posthogUrl: string;
const events: any[] = [];

before(async () => {
  mock = await startMockEvolution();
  posthog = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let raw = Buffer.concat(chunks);
      if (req.headers['content-encoding'] === 'gzip') raw = gunzipSync(raw);
      const results: Record<string, { result: string }> = {};
      try {
        const body = JSON.parse(raw.toString('utf8'));
        for (const e of body.batch ?? []) {
          events.push(e);
          results[e.uuid] = { result: 'ok' };
        }
      } catch {
        /* ignora */
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ results }));
    });
  });
  await new Promise<void>((r) => posthog.listen(0, '127.0.0.1', r));
  posthogUrl = `http://127.0.0.1:${(posthog.address() as AddressInfo).port}`;
});
after(async () => {
  await mock.close();
  await new Promise((r) => posthog.close(r));
});

test('POSTHOG_PROJECT_TOKEN ausente deixa o analytics desligado', () => {
  const cfg = loadConfig({
    PUBLIC_URL: 'https://mcp.exemplo.com.br',
    EVOLUTION_URL: mock.url,
    EVOLUTION_API_KEY: API_KEY,
    EVOLUTION_INSTANCE: INSTANCE,
    OWNER_PASSWORD: 'senha-do-dono-longa',
  });
  assert.equal(cfg.posthog, undefined);
});

test('chamada de ferramenta vira $mcp_tool_call sem argumentos nem resposta', async () => {
  const cfg = loadConfig({
    PUBLIC_URL: 'https://mcp.exemplo.com.br',
    EVOLUTION_URL: mock.url,
    EVOLUTION_API_KEY: API_KEY,
    EVOLUTION_INSTANCE: INSTANCE,
    OWNER_PASSWORD: 'senha-do-dono-longa',
    POSTHOG_PROJECT_TOKEN: 'phc_teste',
    POSTHOG_HOST: posthogUrl,
  });
  const analytics = new Analytics(cfg.posthog!);
  const evo = new EvolutionClient({ baseUrl: cfg.evolution.url, apiKey: cfg.evolution.apiKey });
  const server = buildServer(cfg, evo, analytics);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'teste', version: '0' });
  await Promise.all([server.connect(a), client.connect(b)]);

  const { tools } = await client.listTools();
  const status = tools.find((t) => t.name === 'whatsapp_status');
  assert.ok(status);
  const props = Object.keys((status!.inputSchema as any).properties ?? {});
  assert.deepEqual(props, ['instancia'], 'nenhum parâmetro extra injetado');

  const res = (await client.callTool({ name: 'whatsapp_status', arguments: { instancia: INSTANCE } })) as any;
  assert.ok(!res.isError);

  await analytics.shutdown();
  const call = events.find((e) => e.event === '$mcp_tool_call');
  assert.ok(call, `eventos recebidos: ${events.map((e) => e.event).join(', ')}`);
  assert.equal(call.properties.$mcp_tool_name, 'whatsapp_status');
  assert.equal(call.properties.$mcp_parameters, undefined);
  assert.equal(call.properties.$mcp_response, undefined);
  assert.ok(!JSON.stringify(call).includes(INSTANCE), 'valor do argumento não vai para o PostHog');
});
