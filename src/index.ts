import { loadConfig } from './config.js';
import { createApp, MCP_PATH } from './app.js';
import { Analytics } from './analytics.js';

let config;
try {
  config = loadConfig();
} catch (err) {
  console.error(`[config] ${err instanceof Error ? err.message : err}`);
  process.exit(1);
}

const analytics = config.posthog ? new Analytics(config.posthog) : undefined;
const app = createApp(config, { analytics });
const server = app.listen(config.port, config.host, () => {
  console.log(
    `[evoapi-mcp] ouvindo em ${config.host}:${config.port}; URL do conector: ${new URL(MCP_PATH, config.publicUrl).href}; ` +
      `instâncias: ${config.evolution.instances.join(', ')}${config.readOnly ? ' (somente leitura)' : ''}` +
      (analytics ? `; PostHog ligado (${config.posthog!.host})` : ''),
  );
});

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    // Fecha o HTTP e manda ao PostHog os eventos que estão na fila.
    void Promise.allSettled([new Promise((done) => server.close(done)), analytics?.shutdown()]).then(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  });
}
