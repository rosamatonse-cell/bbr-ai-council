# Bbr AI Council

Servidor central MCP para registar, ligar e monitorizar servidores MCP remotos e agentes externos.

## Funcionalidades desta primeira versão

- Endpoint MCP remoto por Streamable HTTP em `/mcp`.
- Registo e ligação de servidores MCP HTTPS.
- Descoberta de ferramentas e encaminhamento de chamadas para servidores ligados.
- Painel móvel com contadores de IAs ligadas, a trabalhar, disponíveis e desligadas.
- Heartbeats de agentes externos e deteção de atividade expirada.
- Quadro simples de tarefas e histórico recente.
- Endpoint de saúde em `/health`.

## Executar localmente

Requer Node.js 20 ou superior.

```bash
npm install
npm start
```

Abrir `http://localhost:3000`. Endpoint MCP: `http://localhost:3000/mcp`.

## Publicar no Render

Criar um Web Service ligado a este repositório:

- Build: `npm install`
- Start: `npm start`
- Health check: `/health`
- Runtime: Node 20+

O ficheiro `render.yaml` contém a configuração proposta. O plano inicial está definido como gratuito.

Definir `COUNCIL_ADMIN_TOKEN` no ambiente do Render. Este segredo protege as operações administrativas e serve como credencial de autenticação na página OAuth do Council. Para ativar o Meta Muse Ember 1.1, definir também `OPENROUTER_API_KEY`. Nunca colocar tokens no código ou em mensagens públicas.

## Ligar servidores MCP

No painel, registar um endpoint HTTPS público de um servidor MCP confiável e carregar em **Ligar**. O Council inicia a ligação MCP, consulta a lista de ferramentas e permite encaminhar chamadas para essas ferramentas.

O endpoint MCP implementa OAuth 2.1 Authorization Code com PKCE S256, Dynamic Client Registration e metadados de recurso/autorização. O utilizador autoriza o cliente na página `/authorize`, introduzindo o `COUNCIL_ADMIN_TOKEN`; o segredo é validado no servidor e não é entregue ao cliente MCP. Os IDs de cliente e access tokens são assinados pelo segredo administrativo. Os access tokens expiram após 1 hora. Não há refresh tokens nesta versão; o cliente pode repetir o fluxo OAuth quando o token expirar.

## OAuth 2.1 e descoberta de metadados

- Recurso protegido: `/.well-known/oauth-protected-resource/mcp` (também é servido o caminho sem `/mcp`).
- Metadados do servidor de autorização: `/.well-known/oauth-authorization-server`.
- Registo dinâmico de clientes: `POST /register`.
- Autorização: `GET/POST /authorize`.
- Troca de código PKCE: `POST /token`.
- Revogação: `POST /revoke`.
- Método de cliente suportado: `none` (clientes públicos), com PKCE obrigatório em `S256` e validação exata de `redirect_uri`.
- O endpoint `/mcp` aceita access tokens OAuth assinados e mantém compatibilidade com o Bearer administrativo legado.

O fluxo OAuth é para clientes MCP compatíveis com OAuth 2.1. Isto não transforma automaticamente qualquer modelo de IA em agente MCP: modelos como Claude devem ser adicionados ao motor de debate via API do fornecedor ou OpenRouter, enquanto servidores MCP externos são registados como ferramentas/servidores.

## Ferramentas MCP expostas

- `council_get_status`
- `council_register_server`
- `council_connect_server`
- `council_disconnect_server`
- `council_list_servers`
- `council_list_tools`
- `council_call_tool`
- `council_report_agent_activity`
- `council_create_task`
- `council_update_task`
- `council_list_tasks`
- `council_run_debate`

## Como os números são calculados

- **Ligadas:** servidores MCP ligados e agentes com heartbeat recente.
- **A trabalhar:** chamadas de ferramentas em curso, tarefas marcadas como em execução ou agentes que reportaram estado `working`.
- **Disponíveis:** ligados e sem atividade de trabalho.
- **Desligadas:** desconectadas, com erro ou com heartbeat expirado.

## Debate entre IAs

O painel inclui uma sala de debate multi-modelo:

1. Adiciona pelo menos dois modelos através de endpoints compatíveis com OpenAI Chat Completions.
2. Cada modelo apresenta uma proposta inicial em paralelo.
3. Em 1 a 3 rondas, cada modelo lê as respostas dos outros, critica e revê a sua posição.
4. O primeiro modelo configurado atua como presidente e produz a síntese final, incluindo consenso, divergências, riscos e próximos passos.
5. O resultado preserva as respostas individuais e os erros de cada participante.

O Council também expõe a ferramenta MCP `council_run_debate` e a API `POST /api/debates`.

### Configuração dos modelos

O Meta Muse Ember 1.1 é adicionado automaticamente ao conselho quando `OPENROUTER_API_KEY` está configurada no servidor. Usa o identificador `meta/muse-ember-1.1:free`, o endpoint `https://openrouter.ai/api/v1` e o papel Engenheiro. A chave nunca é enviada ao navegador. No OpenRouter, a rota gratuita pode ter limites de utilização e disponibilidade variável.

Para outros modelos, no painel preencher nome, URL base HTTPS do provedor, identificador exato do modelo, chave API e papel. O adaptador usa o formato `/chat/completions` compatível com OpenAI. Para endpoints que já terminem em `/chat/completions`, usar o URL completo.

**Custos:** o software Bbr AI Council e o motor de debate não cobram. As chamadas aos provedores externos podem ter limites gratuitos, exigir faturação ou gerar custos. O Muse Ember 1.1 usa a rota gratuita `:free` enquanto ela estiver disponibilizada pelo OpenRouter. O Council não garante que uma API seja gratuita; confirma os termos do provedor antes de a utilizar.

**Segredos e persistência:** as chaves API são mantidas apenas na memória do processo, não são devolvidas ao navegador e não são guardadas em ficheiros. Os modelos e debates também ficam em memória e desaparecem quando o processo reinicia ou o serviço é suspenso/recriado. Para produção, ligar armazenamento persistente e gestão de segredos.

**Acesso:** configurar `COUNCIL_ADMIN_TOKEN` no Render antes de adicionar chaves ou iniciar debates. As rotas de configuração e execução de debates recusam operações administrativas quando esse token não está configurado.

## Limitações conhecidas

Esta versão mantém registos, tarefas e atividade em memória. Reinícios e suspensão do serviço podem apagar esses dados. Ainda não existe execução autónoma de modelos de IA: o Council encaminha ferramentas MCP existentes e monitoriza agentes que enviem heartbeats. Uma IA só participa como agente se disponibilizar ferramentas MCP utilizáveis ou um adaptador compatível.

## Segurança

Adicionar apenas servidores MCP confiáveis. A versão inicial exige HTTPS e bloqueia endereços locais/privados comuns, mas endpoints públicos continuam a exigir avaliação. As ferramentas remotas são executadas no servidor de destino; rever permissões e efeitos antes de as invocar. Configurar o token administrativo antes de expor operações de escrita na Internet.
