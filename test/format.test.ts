import { test } from 'node:test';
import assert from 'node:assert/strict';

import { messageText, normalizeDestination, summarizeMessage, fold, toEpochSeconds, isJid } from '../src/format.js';
import { parseCidr, ipAllowed } from '../src/ipAllow.js';
import { loadConfig } from '../src/config.js';

test('normalizeDestination limpa número e aceita JID', () => {
  assert.equal(normalizeDestination('+55 (44) 99999-0001'), '5544999990001');
  assert.equal(normalizeDestination('120363000000000000@g.us'), '120363000000000000@g.us');
  assert.equal(normalizeDestination('5544999990001@s.whatsapp.net'), '5544999990001@s.whatsapp.net');
  assert.throws(() => normalizeDestination('12345'), /não parece um número/);
  assert.equal(isJid('abc@lid'), true);
});

test('messageText cobre texto, legenda, documento, áudio e mensagens embrulhadas', () => {
  assert.equal(messageText({ message: { conversation: 'oi' } }), 'oi');
  assert.equal(messageText({ message: { extendedTextMessage: { text: 'link aqui' } } }), 'link aqui');
  assert.equal(messageText({ message: { imageMessage: { caption: 'foto da peça' } } }), '[imagem] foto da peça');
  assert.equal(messageText({ message: { documentMessage: { fileName: 'a.pdf' } } }), '[documento: a.pdf]');
  assert.equal(messageText({ message: { audioMessage: { seconds: 12 } } }), '[áudio de 12s]');
  assert.equal(
    messageText({ message: { ephemeralMessage: { message: { conversation: 'temporária' } } } }),
    'temporária',
  );
  assert.equal(
    messageText({ message: { viewOnceMessageV2: { message: { imageMessage: {} } } } }),
    '[imagem]',
  );
  assert.equal(messageText({ message: null, messageType: 'protocolMessage' }), '[protocolMessage]');
});

test('summarizeMessage formata autor, hora local e status', () => {
  const s = summarizeMessage(
    {
      key: { id: 'X', remoteJid: '5544@s.whatsapp.net', fromMe: true },
      message: { conversation: 'ok' },
      messageTimestamp: 1765720000,
      MessageUpdate: [{ status: 'DELIVERY_ACK' }, { status: 'READ' }],
    },
    'America/Sao_Paulo',
  );
  assert.equal(s.autor, 'eu');
  assert.equal(s.deMim, true);
  assert.equal(s.status, 'READ');
  assert.equal(s.quandoIso, '2025-12-14T13:46:40.000Z');
  assert.equal(s.quando, '14/12/2025 10:46');
});

test('fold ignora acento e caixa; toEpochSeconds aceita ms e texto', () => {
  assert.equal(fold('  Orçamento FREIO '), 'orcamento freio');
  assert.equal(toEpochSeconds(1765720000000), 1765720000);
  assert.equal(toEpochSeconds('1765720000'), 1765720000);
  assert.equal(toEpochSeconds(undefined), undefined);
});

test('faixas de IP', () => {
  const r = [parseCidr('160.79.104.0/21')];
  assert.equal(ipAllowed('160.79.104.10', r), true);
  assert.equal(ipAllowed('160.79.111.255', r), true);
  assert.equal(ipAllowed('::ffff:160.79.105.1', r), true);
  assert.equal(ipAllowed('160.79.112.0', r), false);
  assert.equal(ipAllowed('10.0.0.1', r), false);
  assert.throws(() => parseCidr('abc/99'), /inválida/);
});

test('loadConfig valida o essencial', () => {
  const base = {
    PUBLIC_URL: 'https://mcp.exemplo.com.br/',
    EVOLUTION_URL: 'http://evolution:8080/',
    EVOLUTION_API_KEY: 'k',
    EVOLUTION_INSTANCE: 'pistano',
    OWNER_PASSWORD: 'uma-senha-bem-longa',
  };
  const c = loadConfig(base);
  assert.equal(c.publicUrl.href, 'https://mcp.exemplo.com.br/');
  assert.equal(c.evolution.url, 'http://evolution:8080');
  assert.deepEqual(c.evolution.instances, ['pistano']);
  assert.deepEqual(c.auth.allowedRedirectUris, [
    'https://claude.ai/api/mcp/auth_callback',
    'https://claude.com/api/mcp/auth_callback',
  ]);
  assert.deepEqual(loadConfig({ ...base, EVOLUTION_INSTANCES: 'loja, pistano' }).evolution.instances, ['pistano', 'loja']);
  assert.throws(() => loadConfig({ ...base, PUBLIC_URL: 'http://mcp.exemplo.com.br' }), /https/);
  assert.throws(() => loadConfig({ ...base, PUBLIC_URL: 'https://mcp.exemplo.com.br/x' }), /sem caminho/);
  assert.throws(() => loadConfig({ ...base, OWNER_PASSWORD: 'curta' }), /12 caracteres/);
  assert.throws(() => loadConfig({ ...base, MCP_STATIC_TOKEN: 'curto' }), /32 caracteres/);
  assert.throws(() => loadConfig({ ...base, EVOLUTION_API_KEY: '' }), /EVOLUTION_API_KEY/);
});
