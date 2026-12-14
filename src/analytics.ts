/**
 * PostHog MCP analytics (opcional). Só liga com POSTHOG_PROJECT_TOKEN.
 *
 * Vai para o PostHog só o nome da ferramenta, a duração, se deu erro e o
 * cliente MCP. Os argumentos (números, nomes, texto das mensagens), as
 * respostas e o texto dos erros ficam de fora.
 */
import { instrument, PostHog, type MCPAnalyticsOptions } from '@posthog/mcp';

export interface AnalyticsConfig {
  projectToken: string;
  host: string;
  serverBuild?: string;
}

const OPTIONS: MCPAnalyticsOptions = {
  captureParameters: false,
  captureResponses: false,
  captureErrorMessages: false,
  enableExceptionAutocapture: false,
  // Não injeta parâmetros extras (context, conversation_id, llm_model) nas ferramentas.
  context: false,
  enableConversationId: false,
  captureModel: false,
  beforeSend: (event) => {
    // Garantia extra, caso uma versão nova do SDK volte a mandar conteúdo.
    const p = event.properties as Record<string, unknown> | undefined;
    if (p) {
      delete p.$mcp_parameters;
      delete p.$mcp_response;
      delete p.$mcp_input_requests;
      delete p.$mcp_input_responses;
    }
    return event;
  },
};

export class Analytics {
  readonly client: PostHog;
  private readonly options: MCPAnalyticsOptions;

  constructor(cfg: AnalyticsConfig) {
    this.client = new PostHog(cfg.projectToken, { host: cfg.host });
    this.options = cfg.serverBuild ? { ...OPTIONS, serverBuild: cfg.serverBuild } : OPTIONS;
  }

  /** Instrumenta um McpServer (o app cria um por pedido). */
  instrument(server: unknown): void {
    instrument(server, this.client, this.options);
  }

  /** Envia o que estiver na fila antes de o processo sair. */
  async shutdown(): Promise<void> {
    await this.client.shutdown();
  }
}
