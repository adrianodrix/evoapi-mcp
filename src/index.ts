import { loadConfig } from './config.js';
import { createApp, MCP_PATH } from './app.js';

let config;
try {
  config = loadConfig();
} catch (err) {
  console.error(`[config] ${err instanceof Error ? err.message : err}`);
  process.exit(1);
}

const app = createApp(config);
const server = app.listen(config.port, config.host, () => {
  console.log(
    `[evoapi-mcp] ouvindo em ${config.host}:${config.port}; URL do conector: ${new URL(MCP_PATH, config.publicUrl).href}; ` +
      `instâncias: ${config.evolution.instances.join(', ')}${config.readOnly ? ' (somente leitura)' : ''}`,
  );
});

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  });
}
