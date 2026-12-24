# evoapi-mcp: o WhatsApp da Evolution API como conector do Claude

Servidor MCP pequeno que fica na frente da sua **Evolution API v2** e deixa o Claude (Duet, claude.ai, Desktop, celular) ler, enviar e marcar como lidas mensagens de WhatsApp. Ele roda no seu VPS, ao lado da Evolution, e entra no Claude como **conector personalizado remoto**, só com a URL.

- Transporte: MCP **Streamable HTTP**, sem sessão, em `https://SEU_DOMINIO/mcp`.
- Proteção: **OAuth 2.1 embutido**, com registro dinâmico de cliente e PKCE, que só libera depois de você digitar a sua senha.
- A chave da Evolution fica só na variável de ambiente do contêiner. Ela não passa pelo Claude nem aparece em resposta nenhuma.

## Ferramentas

| Ferramenta | O que faz | Tipo |
| - | - | - |
| `whatsapp_status` | Mostra se cada instância está conectada (`open`). | leitura |
| `whatsapp_listar_conversas` | Conversas recentes com nome, não lidas e última mensagem. Pode filtrar só as não lidas. | leitura |
| `whatsapp_ler_mensagens` | Mensagens de uma conversa (por número ou JID), com página e período. | leitura |
| `whatsapp_buscar_mensagens` | Procura um trecho de texto, legenda ou nome de arquivo, sem ligar para acento e maiúsculas. | leitura |
| `whatsapp_buscar_contato` | Procura por nome ou número; com número, confere se ele tem WhatsApp. | leitura |
| `whatsapp_enviar_texto` | Envia texto para número ou grupo. Links vão sem o cartão de prévia, a não ser com `previa_link: true`. | **envio** |
| `whatsapp_enviar_midia` | Envia imagem, vídeo, documento ou áudio de voz a partir de uma URL. | **envio** |
| `whatsapp_marcar_lidas` | Marca como lidas as mensagens recebidas mais recentes de uma conversa ou grupo. Não envia mensagem, mas muda o estado de leitura no celular. | muda estado |

As de envio vão marcadas com `readOnlyHint: false` e `destructiveHint: true`, e as instruções do servidor pedem ao Claude para mostrar o texto e o destino antes. Assim o Claude pede a sua confirmação antes de mandar. Com `READ_ONLY=true` elas nem aparecem.

`whatsapp_marcar_lidas` vai com `readOnlyHint: false` e `destructiveHint: false`: não manda nada a ninguém, mas a conversa deixa de aparecer como não lida no celular e, se você usa a confirmação de leitura, quem mandou vê o visto azul. Por padrão ela marca as 200 mensagens recebidas mais recentes, porque o contador de não lidas da Evolution costuma ficar abaixo do que o celular mostra e confirmar leitura de mensagem já lida não faz mal; o campo `quantidade` muda esse número, até 500. Em conversa `@lid`, ela troca o identificador pelo número de telefone que vem na mensagem (`remoteJidAlt` ou `senderPn`), porque a Evolution ignora `@lid`; a resposta mostra o número usado em `numeroNoLugarDoLid`. Em grupo, ela manda o autor de cada mensagem (`participant`), também com o número de telefone quando o autor vem como `@lid`; se a Evolution recusar o campo, manda de novo sem ele. A resposta traz `pedidoAceito` (a Evolution aceitou o pedido, o que não garante que o celular zerou) e `avisos`. Com `READ_ONLY=true` ela também some.

Endpoints da Evolution usados (conferidos no código-fonte da v2.3.8): `GET /instance/connectionState/{inst}`, `POST /message/sendText/{inst}`, `POST /message/sendMedia/{inst}`, `POST /message/sendWhatsAppAudio/{inst}`, `POST /chat/findChats/{inst}`, `POST /chat/findMessages/{inst}`, `POST /chat/findContacts/{inst}`, `POST /chat/whatsappNumbers/{inst}` e `POST /chat/markMessageAsRead/{inst}` (corpo `{ readMessages: [{ remoteJid, fromMe, id }] }`, conforme a documentação da v2), todos com o cabeçalho `apikey`.

## O que precisa estar ligado na Evolution

A leitura usa o que a própria Evolution já guarda no banco dela, sem banco novo. Para isso, estas opções precisam estar `true` no `.env` da Evolution (são o padrão do `.env.example` dela):

```
DATABASE_SAVE_DATA_NEW_MESSAGE=true
DATABASE_SAVE_MESSAGE_UPDATE=true
DATABASE_SAVE_DATA_CONTACTS=true
DATABASE_SAVE_DATA_CHATS=true
```

Com elas desligadas, o envio funciona, mas listar, ler e buscar voltam vazios. Mensagens anteriores à conexão da instância só aparecem se `DATABASE_SAVE_DATA_HISTORIC=true` estava ligado quando você leu o QR code.

## Como a URL fica protegida

O Claude aceita três jeitos de autenticar um conector remoto: sem autenticação, OAuth, ou um cabeçalho fixo (este último ainda é beta e só aparece para algumas organizações). Sem autenticação, qualquer pessoa com a URL leria e mandaria mensagens no seu WhatsApp, então ficou de fora. Este servidor usa OAuth, que o Claude faz sozinho:

1. O Claude chama `/mcp`, recebe `401` com o endereço dos metadados e se registra em `/register` (registro dinâmico, RFC 7591).
2. Abre a tela `/authorize` no seu navegador. **Você digita a `OWNER_PASSWORD`** e clica em Autorizar.
3. O Claude troca o código por tokens em `/token` (PKCE S256 obrigatório) e passa a chamar `/mcp` com `Authorization: Bearer`.

O que isso protege:

- **Sem a senha, ninguém ganha token**, mesmo sabendo a URL e se registrando. São no máximo 5 tentativas por pedido e 10 erros por IP a cada 15 minutos.
- O registro só aceita `redirect_uri` do Claude (`https://claude.ai/api/mcp/auth_callback` e o equivalente em claude.com). Um site falso não consegue receber o código.
- O código vale 5 minutos e serve uma vez. O access token vale 1 hora e o refresh token é trocado a cada uso; o antigo deixa de valer.
- Os tokens ficam em `/data/oauth.json` só como SHA-256, com permissão 0600.

O que não protege, e convém saber:

- **Quem tem o seu Claude conectado tem o seu WhatsApp.** Qualquer conversa no Claude com o conector ligado pode ler e (pedindo confirmação) enviar.
- A senha é a única barreira. Use uma longa e aleatória (`openssl rand -base64 24`) e não a reaproveite.
- Para mais uma camada, `ALLOWED_IPS=160.79.104.0/21` limita o `/mcp` à faixa de saída da Anthropic. Isso bloqueia o Claude Code rodando no seu computador, a menos que você inclua o seu IP.

Para **cortar o acesso** de uma vez: troque a `OWNER_PASSWORD`, apague o volume de dados (`docker compose down -v`) e suba de novo. Todos os tokens deixam de valer.

## Variáveis de ambiente

Obrigatórias:

| Variável | Para quê |
| - | - |
| `PUBLIC_URL` | Endereço público, só o domínio, em HTTPS. A URL do conector é ele + `/mcp`. |
| `EVOLUTION_URL` | Onde achar a Evolution. Na mesma rede Docker: `http://<serviço>:8080`. |
| `EVOLUTION_API_KEY` | Chave da Evolution (a global ou o token da instância). |
| `EVOLUTION_INSTANCE` | Instância padrão. |
| `OWNER_PASSWORD` | Senha da tela de autorização, com 12 caracteres ou mais. |

Opcionais: `EVOLUTION_INSTANCES` (outras instâncias, separadas por vírgula; cada ferramenta ganha o campo `instancia`), `READ_ONLY`, `MCP_STATIC_TOKEN`, `ALLOWED_IPS`, `ALLOWED_REDIRECT_URIS`, `ALLOW_LOOPBACK_REDIRECTS`, `TRUST_PROXY`, `ACCESS_TOKEN_TTL_SECONDS`, `REFRESH_TOKEN_TTL_SECONDS`, `TZ_DISPLAY`, `EVOLUTION_TIMEOUT_MS`, `PORT`, `DATA_DIR`. O [.env.example](.env.example) explica cada uma.

## Como subir no VPS

Pré-requisitos: Docker com Compose, a Evolution rodando em Docker, um subdomínio apontando para o VPS (por exemplo `whatsapp-mcp.seudominio.com.br`) e um proxy reverso com HTTPS.

```bash
git clone <seu-repositório> evoapi-mcp && cd evoapi-mcp
cp .env.example .env
nano .env                       # PUBLIC_URL, EVOLUTION_*, OWNER_PASSWORD
docker network ls               # descubra a rede da Evolution
# no .env: EVOLUTION_NETWORK=<rede da Evolution> e EVOLUTION_URL=http://<serviço da Evolution>:8080
docker compose up -d --build
docker compose logs -f          # deve mostrar "URL do conector: https://.../mcp"
curl -s http://127.0.0.1:3100/healthz   # {"ok":true}
```

O contêiner só escuta em `127.0.0.1:3100` no host. Falta pôr o HTTPS na frente:

**Caddy no host** (pega o certificado sozinho): copie o [Caddyfile.example](Caddyfile.example) para o seu Caddyfile, troque o domínio e rode `sudo systemctl reload caddy`.

**Nginx no host**: um `server` com `proxy_pass http://127.0.0.1:3100;`, `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`, `proxy_set_header X-Forwarded-Proto $scheme;` e o certificado do Certbot.

**Traefik em Docker**: em vez da porta, ponha o serviço na rede do Traefik e adicione os labels:

```yaml
    labels:
      - traefik.enable=true
      - traefik.http.routers.evoapi-mcp.rule=Host(`whatsapp-mcp.seudominio.com.br`)
      - traefik.http.routers.evoapi-mcp.entrypoints=websecure
      - traefik.http.routers.evoapi-mcp.tls.certresolver=letsencrypt
      - traefik.http.services.evoapi-mcp.loadbalancer.server.port=3000
```

O `TRUST_PROXY` padrão confia em proxies de rede privada e de loopback, que é o caso dos três exemplos. Se o seu proxy estiver em outro lugar, ajuste.

Teste de fora: `curl -i -X POST https://whatsapp-mcp.seudominio.com.br/mcp` tem de responder `401` com um cabeçalho `WWW-Authenticate: Bearer resource_metadata="..."`.

## Como ligar no Claude Duet

1. Em **Settings > Plugins** (ou Connections), clique em **Add custom connector**.
2. Nome: `WhatsApp`. URL: `https://whatsapp-mcp.seudominio.com.br/mcp`.
3. Deixe **OAuth Client ID** e **Client Secret** em branco: o Claude se registra sozinho.
4. Clique em Connect. Abre a tela **Autorizar acesso ao WhatsApp**: confira que o retorno é `claude.ai`, digite a `OWNER_PASSWORD` e clique em **Autorizar**.

O conector passa a valer em todos os canais da sua conta. Peça, por exemplo: "quais conversas do WhatsApp estão sem resposta?" ou "manda para o Alysson que a carga da TRW fechou".

Claude Code: `claude mcp add --transport http whatsapp https://whatsapp-mcp.seudominio.com.br/mcp`, com `ALLOW_LOOPBACK_REDIRECTS=true` no `.env` para o login por OAuth. Outra opção é definir `MCP_STATIC_TOKEN` e passar `--header "Authorization: Bearer <token>"`.

## Desenvolvimento e testes

```bash
npm install
npm test          # unitários + ponta a ponta, com a Evolution simulada em HTTP
npm run build     # compila para dist/
```

Os testes não tocam em nenhuma Evolution real. Eles sobem uma Evolution falsa em HTTP e cobrem:

- os caminhos, o cabeçalho `apikey` e os corpos enviados a cada endpoint;
- o resumo das mensagens (texto, legenda, documento, áudio, mensagens temporárias) e os erros da Evolution;
- de ponta a ponta, com o servidor ouvindo numa porta local: `401` com metadados de descoberta, registro recusando `redirect_uri` estranho, senha errada, recusa, PKCE errado, código reutilizado, `initialize`, `tools/list`, `tools/call`, rotação do refresh token e tokens gravados só como hash.

## Limites

- **Busca por texto:** a Evolution não busca por texto, então o servidor lê as mensagens mais novas em páginas de 100 (5 páginas por padrão, até 20) e filtra. Para ir mais longe, restrinja a uma conversa ou a um período. A resposta diz se a busca foi completa.
- **Nome do contato:** é o nome do perfil do WhatsApp (ou do grupo), não o da agenda do celular.
- **Filtro de data:** a Evolution só filtra quando vêm início e fim juntos; o servidor completa a ponta que faltar.
- **Mídia:** o envio é só por URL pública, que a Evolution baixa. Receber arquivos devolve o texto e, se a Evolution guarda mídia em S3, o `midiaUrl`; o arquivo em si não vem.
- **Prévia de link:** desligada por padrão. Com ela, a Evolution 2.4 monta um cartão no formato de anúncio e a mensagem pode não chegar, sem erro nenhum ([issue 2762](https://github.com/evolution-foundation/evolution-api/issues/2762)). O link continua clicável.
- **Grupos:** dá para enviar para o JID do grupo (`...@g.us`). Não há ferramentas de administração de grupo.
- **Marcar como lida:** só marca mensagens que a Evolution salvou no banco. **Em grupos, a Evolution 2.3.x descarta o autor (`participant`) de cada mensagem antes de mandar a confirmação ao WhatsApp, e por isso o grupo pode não zerar no celular, sobretudo os grupos mais novos (`120363…@g.us`).** Corrigir isso pede mudar a própria Evolution: manter o `participant` em `markMessageAsRead`, ou criar uma rota que use `chatModify({ markRead: true, lastMessages })` do Baileys. A Evolution manda a confirmação de leitura só para conversas de número (`@s.whatsapp.net`) e grupos (`@g.us`); conversas com identificador `@lid` podem ser ignoradas por ela, e a resposta avisa. O contador de não lidas que `whatsapp_listar_conversas` mostra vem do banco da Evolution e pode demorar a zerar depois de marcar.
- **Sem sessão:** cada chamada é independente. Não há avisos em tempo real de mensagem nova; o Claude lê quando você pede.
- O estado do OAuth fica num arquivo no volume `/data`. Rode uma réplica só.
