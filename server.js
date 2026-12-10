import express from "express";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";
import { addDebateModel, listDebateModels, removeDebateModel, runDebate, listDebates } from "./debate.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
app.use(express.json({ limit: "1mb" }));
app.use(express.static(path.join(__dirname, "public")));

const PORT = Number(process.env.PORT || 3000);
const ADMIN_TOKEN = process.env.COUNCIL_ADMIN_TOKEN || "";
const HEARTBEAT_TTL_MS = Number(process.env.HEARTBEAT_TTL_MS || 90000);

const servers = new Map();
const tasks = new Map();
const activity = [];
const MAX_ACTIVITY = 200;

function log(type, message, details = {}) {
  activity.unshift({ id: crypto.randomUUID(), type, message, details, at: new Date().toISOString() });
  if (activity.length > MAX_ACTIVITY) activity.length = MAX_ACTIVITY;
}
function safeServer(server) {
  return {
    id: server.id, name: server.name, url: server.url,
    status: (server.agentStatus && server.lastSeenAt && Date.now() - Date.parse(server.lastSeenAt) > HEARTBEAT_TTL_MS) ? "disconnected" : server.status, agentStatus: server.agentStatus || null, currentTask: server.currentTask || null, connectedAt: server.connectedAt,
    lastSeenAt: server.lastSeenAt, lastError: server.lastError || null,
    tools: server.tools || [], activeCalls: server.activeCalls || 0
  };
}
function isPrivateHost(hostname) {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h === "0.0.0.0" || h === "::1") return true;
  if (/^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h) || /^169\.254\./.test(h)) return true;
  const m = h.match(/^172\.(\d+)\./);
  if (m && Number(m[1]) >= 16 && Number(m[1]) <= 31) return true;
  return false;
}
function validateRemoteUrl(value) {
  const url = new URL(value);
  if (url.protocol !== "https:") throw new Error("Por segurança, servidores MCP remotos precisam usar HTTPS.");
  if (url.username || url.password || url.search || url.hash) throw new Error("A URL não pode conter credenciais, parâmetros ou fragmentos.");
  if (isPrivateHost(url.hostname)) throw new Error("Endereços locais ou privados não são permitidos.");
  return url.toString();
}
function requireAdmin(req, res, next) {
  if (!ADMIN_TOKEN) return next();
  const supplied = req.headers.authorization?.replace(/^Bearer\s+/i, "");
  if (supplied !== ADMIN_TOKEN) return res.status(401).json({ error: "Autenticação necessária." });
  next();
}
function counts() {
  const all = [...servers.values()];
  const isFresh = s => !s.agentStatus || (s.lastSeenAt && Date.now() - Date.parse(s.lastSeenAt) <= HEARTBEAT_TTL_MS);
  const connected = all.filter(s => s.status === "connected" && isFresh(s));
  const working = connected.filter(s => s.agentStatus === "working" || s.activeCalls > 0 || [...tasks.values()].some(t => t.serverId === s.id && t.status === "running"));
  const available = connected.filter(s => !working.includes(s));
  const disconnected = all.filter(s => s.status !== "connected" || !isFresh(s));
  const runningTasks = [...tasks.values()].filter(t => t.status === "running").length;
  return { total: all.length, connected: connected.length, working: working.length, available: available.length, disconnected: disconnected.length, runningTasks };
}
function snapshot() {
  return { ok: true, name: "Bbr AI Council", version: "0.1.0", at: new Date().toISOString(), counts: counts(),
    servers: [...servers.values()].map(safeServer),
    tasks: [...tasks.values()].slice(0, 50),
    activity: activity.slice(0, 30) };
}

async function connectRemote(server) {
  if (server.client) return server;
  const client = new Client({ name: "bbr-ai-council", version: "0.1.0" });
  const transport = new StreamableHTTPClientTransport(new URL(server.url));
  server.status = "connecting";
  server.lastError = null;
  try {
    await client.connect(transport);
    const result = await client.listTools();
    server.client = client;
    server.transport = transport;
    server.tools = (result.tools || []).map(t => ({ name: t.name, description: t.description || "" }));
    server.status = "connected";
    server.connectedAt = new Date().toISOString();
    server.lastSeenAt = server.connectedAt;
    log("connected", `Servidor MCP ligado: ${server.name}`, { serverId: server.id, toolCount: server.tools.length });
    return server;
  } catch (error) {
    server.status = "error";
    server.lastError = error.message;
    try { await transport.close(); } catch {}
    log("connection_error", `Falha ao ligar ${server.name}`, { error: error.message });
    throw error;
  }
}
async function disconnectRemote(server) {
  try { await server.client?.close(); } catch {}
  try { await server.transport?.close(); } catch {}
  server.client = null;
  server.transport = null;
  server.status = "disconnected";
  server.activeCalls = 0;
  log("disconnected", `Servidor desligado: ${server.name}`, { serverId: server.id });
}

function createMcpServer() {\nconst mcp = new McpServer({ name: "bbr-ai-council", version: "0.1.0" });

mcp.registerTool("council_get_status", {
  description: "Mostra quantas IAs/servidores MCP estão ligados, a trabalhar, disponíveis ou desligados.",
  inputSchema: {}
}, async () => ({ content: [{ type: "text", text: JSON.stringify(snapshot(), null, 2) }] }));

mcp.registerTool("council_register_server", {
  description: "Regista um servidor MCP remoto HTTPS confiável. Registar não significa que já esteja ligado.",
  inputSchema: { name: z.string().min(2).max(80), url: z.string().url() }
}, async ({ name, url }) => {
  try {
    const safeUrl = validateRemoteUrl(url);
    const id = crypto.randomUUID();
    const item = { id, name, url: safeUrl, status: "disconnected", tools: [], activeCalls: 0, createdAt: new Date().toISOString() };
    servers.set(id, item);
    log("registered", `Servidor registado: ${name}`, { serverId: id });
    return { content: [{ type: "text", text: JSON.stringify(safeServer(item)) }] };
  } catch (error) { return { isError: true, content: [{ type: "text", text: error.message }] }; }
});

mcp.registerTool("council_connect_server", {
  description: "Liga um servidor MCP remoto já registado e descobre as ferramentas que ele disponibiliza.",
  inputSchema: { serverId: z.string().uuid() }
}, async ({ serverId }) => {
  const item = servers.get(serverId);
  if (!item) return { isError: true, content: [{ type: "text", text: "Servidor não encontrado." }] };
  try { await connectRemote(item); return { content: [{ type: "text", text: JSON.stringify(safeServer(item), null, 2) }] }; }
  catch (error) { return { isError: true, content: [{ type: "text", text: error.message }] }; }
});

mcp.registerTool("council_disconnect_server", {
  description: "Desliga um servidor MCP remoto.",
  inputSchema: { serverId: z.string().uuid() }
}, async ({ serverId }) => {
  const item = servers.get(serverId);
  if (!item) return { isError: true, content: [{ type: "text", text: "Servidor não encontrado." }] };
  await disconnectRemote(item);
  return { content: [{ type: "text", text: "Servidor desligado." }] };
});

mcp.registerTool("council_list_servers", {
  description: "Lista os servidores MCP registados e o respetivo estado de ligação.",
  inputSchema: {}
}, async () => ({ content: [{ type: "text", text: JSON.stringify([...servers.values()].map(safeServer), null, 2) }] }));

mcp.registerTool("council_list_tools", {
  description: "Lista as ferramentas descobertas num servidor MCP ligado.",
  inputSchema: { serverId: z.string().uuid() }
}, async ({ serverId }) => {
  const item = servers.get(serverId);
  if (!item || item.status !== "connected") return { isError: true, content: [{ type: "text", text: "Servidor não está ligado." }] };
  try {
    const result = await item.client.listTools();
    item.tools = (result.tools || []).map(t => ({ name: t.name, description: t.description || "" }));
    item.lastSeenAt = new Date().toISOString();
    return { content: [{ type: "text", text: JSON.stringify(item.tools, null, 2) }] };
  } catch (error) { item.status = "error"; item.lastError = error.message; return { isError: true, content: [{ type: "text", text: error.message }] }; }
});

mcp.registerTool("council_call_tool", {
  description: "Executa uma ferramenta existente num servidor MCP ligado. Verifica sempre o nome da ferramenta antes de chamar.",
  inputSchema: { serverId: z.string().uuid(), toolName: z.string().min(1), arguments: z.record(z.unknown()).default({}) }
}, async ({ serverId, toolName, arguments: args }) => {
  const item = servers.get(serverId);
  if (!item || item.status !== "connected" || !item.client) return { isError: true, content: [{ type: "text", text: "Servidor MCP não está ligado." }] };
  if (!item.tools.some(t => t.name === toolName)) return { isError: true, content: [{ type: "text", text: "Ferramenta não encontrada na lista descoberta." }] };
  item.activeCalls = (item.activeCalls || 0) + 1;
  item.lastSeenAt = new Date().toISOString();
  log("tool_started", `A executar ${toolName} em ${item.name}`, { serverId, toolName });
  try {
    const result = await item.client.callTool({ name: toolName, arguments: args });
    item.lastSeenAt = new Date().toISOString();
    log("tool_completed", `Execução concluída: ${toolName}`, { serverId, toolName });
    return { content: [{ type: "text", text: JSON.stringify(result) }] };
  } catch (error) {
    log("tool_failed", `Falha na ferramenta: ${toolName}`, { serverId, error: error.message });
    return { isError: true, content: [{ type: "text", text: error.message }] };
  } finally { item.activeCalls = Math.max(0, item.activeCalls - 1); }
});

mcp.registerTool("council_report_agent_activity", {
  description: "Atualiza o estado de atividade de um agente externo para o painel. Usa heartbeat para manter a monitorização atualizada.",
  inputSchema: { agentId: z.string().min(1), name: z.string().min(1), status: z.enum(["idle", "working", "error"]), task: z.string().optional() }
}, async ({ agentId, name, status, task }) => {
  const existing = servers.get(agentId);
  const item = existing || { id: agentId, name, url: "external-agent", status: "connected", tools: [], activeCalls: 0 };
  item.name = name; item.status = status === "error" ? "error" : "connected";
  item.agentStatus = status; item.currentTask = task || null; item.lastSeenAt = new Date().toISOString();
  if (!existing) servers.set(agentId, item);
  log("heartbeat", `Atividade recebida de ${name}: ${status}`, { agentId, task });
  return { content: [{ type: "text", text: JSON.stringify({ accepted: true, agent: safeServer(item), agentStatus: status }) }] };
});

mcp.registerTool("council_create_task", {
  description: "Cria uma tarefa no quadro do conselho para atribuição a um agente.",
  inputSchema: { title: z.string().min(2).max(200), description: z.string().max(5000).default(""), serverId: z.string().optional() }
}, async ({ title, description, serverId }) => {
  const task = { id: crypto.randomUUID(), title, description, serverId: serverId || null, status: "pending", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  tasks.set(task.id, task); log("task_created", `Tarefa criada: ${title}`, { taskId: task.id });
  return { content: [{ type: "text", text: JSON.stringify(task, null, 2) }] };
});

mcp.registerTool("council_update_task", {
  description: "Atualiza estado ou atribuição de uma tarefa.",
  inputSchema: { taskId: z.string().uuid(), status: z.enum(["pending", "running", "completed", "failed"]), serverId: z.string().optional() }
}, async ({ taskId, status, serverId }) => {
  const task = tasks.get(taskId);
  if (!task) return { isError: true, content: [{ type: "text", text: "Tarefa não encontrada." }] };
  task.status = status; if (serverId !== undefined) task.serverId = serverId;
  task.updatedAt = new Date().toISOString();
  log("task_updated", `Tarefa atualizada: ${task.title} → ${status}`, { taskId });
  return { content: [{ type: "text", text: JSON.stringify(task, null, 2) }] };
});

mcp.registerTool("council_list_tasks", {
  description: "Lista tarefas e os seus estados.",
  inputSchema: {}
}, async () => ({ content: [{ type: "text", text: JSON.stringify([...tasks.values()], null, 2) }] }));


mcp.registerTool("council_run_debate", {
  description: "Executa um debate real entre os modelos configurados: propostas paralelas, rondas de crítica/revisão e síntese do presidente.",
  inputSchema: { prompt: z.string().min(8).max(12000), rounds: z.number().int().min(1).max(3).default(2) }
}, async ({ prompt, rounds }) => {
  try {
    const result = await runDebate({ prompt, rounds });
    log("debate_completed", "Debate concluído pelo MCP", { debateId: result.id, participants: result.participantCount });
    return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
  } catch (error) {
    return { isError: true, content: [{ type: "text", text: error.message }] };
  }
});
\nreturn mcp;\n}\n\napp.get("/health", (_req, res) => res.json({ ok: true, service: "bbr-ai-council", version: "0.1.0" }));
app.get("/api/status", (_req, res) => res.json(snapshot()));
app.get("/api/servers", (_req, res) => res.json([...servers.values()].map(safeServer)));
app.get("/api/tasks", (_req, res) => res.json([...tasks.values()]));
app.get("/api/activity", (_req, res) => res.json(activity.slice(0, 100)));

app.post("/api/servers", requireAdmin, async (req, res) => {
  try {
    const name = String(req.body?.name || "").trim();
    if (name.length < 2 || name.length > 80) return res.status(400).json({ error: "Nome inválido." });
    const url = validateRemoteUrl(String(req.body?.url || ""));
    const id = crypto.randomUUID();
    const item = { id, name, url, status: "disconnected", tools: [], activeCalls: 0, createdAt: new Date().toISOString() };
    servers.set(id, item); log("registered", `Servidor registado: ${name}`, { serverId: id });
    res.status(201).json(safeServer(item));
  } catch (error) { res.status(400).json({ error: error.message }); }
});
app.post("/api/servers/:id/connect", requireAdmin, async (req, res) => {
  const item = servers.get(req.params.id);
  if (!item) return res.status(404).json({ error: "Servidor não encontrado." });
  try { await connectRemote(item); res.json(safeServer(item)); }
  catch (error) { res.status(502).json({ error: error.message, server: safeServer(item) }); }
});
app.post("/api/servers/:id/disconnect", requireAdmin, async (req, res) => {
  const item = servers.get(req.params.id);
  if (!item) return res.status(404).json({ error: "Servidor não encontrado." });
  await disconnectRemote(item); res.json(safeServer(item));
});
app.delete("/api/servers/:id", requireAdmin, async (req, res) => {
  const item = servers.get(req.params.id);
  if (!item) return res.status(404).json({ error: "Servidor não encontrado." });
  await disconnectRemote(item); servers.delete(item.id); res.json({ ok: true });
});


app.get("/api/models", (_req, res) => res.json(listDebateModels()));
function requireCouncilAdmin(req, res, next) {
  if (!ADMIN_TOKEN) return res.status(503).json({ error: "O administrador ainda não configurou COUNCIL_ADMIN_TOKEN no Render." });
  const supplied = req.headers.authorization?.replace(/^Bearer\\s+/i, "");
  if (supplied !== ADMIN_TOKEN) return res.status(401).json({ error: "Autenticação necessária." });
  next();
}
app.post("/api/models", requireCouncilAdmin, (req, res) => {
  try { res.status(201).json(addDebateModel(req.body || {})); }
  catch (error) { res.status(400).json({ error: error.message }); }
});
app.delete("/api/models/:id", requireCouncilAdmin, (req, res) => {
  if (!removeDebateModel(req.params.id)) return res.status(404).json({ error: "Modelo não encontrado." });
  res.json({ ok: true });
});
app.get("/api/debates", (_req, res) => res.json(listDebates()));
app.post("/api/debates", requireCouncilAdmin, async (req, res) => {
  const title = String(req.body?.prompt || "").trim().slice(0, 100);
  const task = { id: crypto.randomUUID(), title: "Debate: " + title, description: "Conselho multi-IA", serverId: null, status: "running", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  tasks.set(task.id, task);
  log("debate_started", "O conselho iniciou um debate", { taskId: task.id });
  try {
    const result = await runDebate(req.body || {});
    task.status = "completed"; task.updatedAt = new Date().toISOString();
    log("debate_completed", "Debate concluído", { debateId: result.id, participants: result.participantCount });
    res.json(result);
  } catch (error) {
    task.status = "failed"; task.description = error.message; task.updatedAt = new Date().toISOString();
    log("debate_failed", "O debate não foi concluído", { error: error.message });
    res.status(400).json({ error: error.message });
  }
});
\napp.post("/mcp", async (req, res) => {
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  try {
    if (ADMIN_TOKEN && req.headers.authorization?.replace(/^Bearer\\s+/i, "") !== ADMIN_TOKEN) return res.status(401).json({ error: "Autenticação MCP necessária." });\n    const mcp = createMcpServer();\n    await mcp.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (error) {
    console.error("MCP request failed:", error);
    if (!res.headersSent) res.status(500).json({ error: "MCP request failed" });
  } finally {
    setTimeout(() => { transport.close().catch(() => {}); }, 1000).unref?.();
  }
});
app.get("/mcp", (_req, res) => res.status(405).json({ error: "Use Streamable HTTP POST for MCP requests." }));
app.delete("/mcp", (_req, res) => res.status(405).json({ error: "Stateless MCP session." }));

app.get("*", (req, res, next) => {
  if (req.path.startsWith("/api/") || req.path === "/mcp") return next();
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`Bbr AI Council listening on ${PORT}`);
});
