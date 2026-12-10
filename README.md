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

Definir `COUNCIL_ADMIN_TOKEN` no ambiente do Render para proteger operações de escrita do painel e chamadas MCP. Se estiver definido, inserir o mesmo token no campo de administração do painel e configurar a autenticação Bearer no cliente MCP. Nunca colocar tokens no código ou em mensagens públicas.

## Ligar servidores MCP

No painel, registar um endpoint HTTPS público de um servidor MCP confiável e carregar em **Ligar**. O Council inicia a ligação MCP, consulta a lista de ferramentas e permite encaminhar chamadas para essas ferramentas.

A primeira versão não faz login OAuth nem suporta todos os métodos de autenticação proprietários. Servidores que exijam autenticação especial precisam de integração adicional.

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

## Como os números são calculados

- **Ligadas:** servidores MCP ligados e agentes com heartbeat recente.
- **A trabalhar:** chamadas de ferramentas em curso, tarefas marcadas como em execução ou agentes que reportaram estado `working`.
- **Disponíveis:** ligados e sem atividade de trabalho.
- **Desligadas:** desconectadas, com erro ou com heartbeat expirado.

## Limitações conhecidas

Esta versão mantém registos, tarefas e atividade em memória. Reinícios e suspensão do serviço podem apagar esses dados. Ainda não existe execução autónoma de modelos de IA: o Council encaminha ferramentas MCP existentes e monitoriza agentes que enviem heartbeats. Uma IA só participa como agente se disponibilizar ferramentas MCP utilizáveis ou um adaptador compatível.

## Segurança

Adicionar apenas servidores MCP confiáveis. A versão inicial exige HTTPS e bloqueia endereços locais/privados comuns, mas endpoints públicos continuam a exigir avaliação. As ferramentas remotas são executadas no servidor de destino; rever permissões e efeitos antes de as invocar. Configurar o token administrativo antes de expor operações de escrita na Internet.
