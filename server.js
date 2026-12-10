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
app.set("trust proxy", 1);
app.use(express.json({ limit: "1mb" }));
app.use(express.urlencoded({ extended: false, limit: "16kb" }));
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

function createMcpServer() {
const mcp = new McpServer({ name: "bbr-ai-council", version: "0.1.0" });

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

return mcp;
}

app.get("/health", (_req, res) => res.json({ ok: true, service: "bbr-ai-council", version: "0.1.0" }));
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
  const supplied = req.headers.authorization?.replace(/^Bearer\s+/i, "");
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


const oauthCodes = new Map();
const oauthRevokedTokens = new Set();
const OAUTH_CODE_TTL_MS = 5 * 60 * 1000;
const OAUTH_ACCESS_TTL_MS = 60 * 60 * 1000;
const OAUTH_SCOPE = "mcp";

function publicOrigin(req) {
  return req.protocol + "://" + req.get("host");
}
function htmlEscape(value) {
  return String(value ?? "").replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]);
}
function constantTimeEqual(a, b) {
  const left = Buffer.from(String(a || ""));
  const right = Buffer.from(String(b || ""));
  return left.length === right.length && left.length > 0 && crypto.timingSafeEqual(left, right);
}
function bearerToken(req) {
  return req.headers.authorization?.match(/^Bearer\s+(.+)$/i)?.[1] || "";
}
function oauthMetadata(origin) {
  return {
    issuer: origin,
    authorization_endpoint: origin + "/authorize",
    token_endpoint: origin + "/token",
    registration_endpoint: origin + "/register",
    revocation_endpoint: origin + "/revoke",
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    scopes_supported: [OAUTH_SCOPE]
  };
}
function signOAuthPayload(payload) {
  if (!ADMIN_TOKEN) throw new Error("COUNCIL_ADMIN_TOKEN não está configurado.");
  return crypto.createHmac("sha256", ADMIN_TOKEN).update(payload).digest("base64url");
}
function makeOAuthClientId(name, redirectUris) {
  const payload = Buffer.from(JSON.stringify({ name, redirectUris })).toString("base64url");
  return payload + "." + signOAuthPayload(payload);
}
function readOAuthClientId(clientId) {
  const [payload, signature, extra] = String(clientId || "").split(".");
  if (!payload || !signature || extra || !constantTimeEqual(signature, signOAuthPayload(payload))) return null;
  try {
    const client = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (typeof client.name !== "string" || !Array.isArray(client.redirectUris)) return null;
    return { clientId, name: client.name, redirectUris: client.redirectUris };
  } catch { return null; }
}
function issueOAuthAccessToken(clientId, scope) {
  const payload = Buffer.from(JSON.stringify({ clientId, scope, exp: Date.now() + OAUTH_ACCESS_TTL_MS })).toString("base64url");
  return payload + "." + signOAuthPayload(payload);
}
function validateOAuthAccessToken(token) {
  if (!token || oauthRevokedTokens.has(token)) return null;
  const [payload, signature, extra] = String(token).split(".");
  if (!payload || !signature || extra || !constantTimeEqual(signature, signOAuthPayload(payload))) return null;
  try {
    const record = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    return record.exp > Date.now() && String(record.scope || "").split(" ").includes(OAUTH_SCOPE) ? record : null;
  } catch { return null; }
}

function isRegisteredRedirect(client, redirectUri) {
  return Boolean(client && client.redirectUris.includes(redirectUri));
}
function validateOAuthRedirect(uri) {
  const parsed = new URL(uri);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname);
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && loopback)) {
    throw new Error("redirect_uri deve usar HTTPS (HTTP só é permitido para loopback).");
  }
  if (parsed.username || parsed.password || parsed.hash) throw new Error("redirect_uri inválido.");
  return parsed.toString();
}

app.get("/.well-known/oauth-authorization-server", (req, res) => {
  res.json(oauthMetadata(publicOrigin(req)));
});
app.get("/.well-known/oauth-protected-resource", (req, res) => {
  const origin = publicOrigin(req);
  res.json({ resource: origin + "/mcp", authorization_servers: [origin], bearer_methods_supported: ["header"], scopes_supported: [OAUTH_SCOPE] });
});
app.get("/.well-known/oauth-protected-resource/mcp", (req, res) => {
  const origin = publicOrigin(req);
  res.json({ resource: origin + "/mcp", authorization_servers: [origin], bearer_methods_supported: ["header"], scopes_supported: [OAUTH_SCOPE] });
});

app.post("/register", (req, res) => {
  try {
    const name = String(req.body?.client_name || "MCP client").trim().slice(0, 100);
    const supplied = req.body?.redirect_uris;
    if (!Array.isArray(supplied) || supplied.length < 1 || supplied.length > 10) {
      return res.status(400).json({ error: "invalid_client_metadata", error_description: "Envia entre 1 e 10 redirect_uris." });
    }
    const redirectUris = [...new Set(supplied.map(validateOAuthRedirect))];
    if (!ADMIN_TOKEN) return res.status(503).json({ error: "server_error", error_description: "COUNCIL_ADMIN_TOKEN não está configurado no Render." });
    const clientId = makeOAuthClientId(name, redirectUris);
    res.status(201).json({
      client_id: clientId,
      client_name: name,
      redirect_uris: redirectUris,
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code"],
      response_types: ["code"]
    });
  } catch (error) {
    res.status(400).json({ error: "invalid_client_metadata", error_description: error.message });
  }
});

app.get("/authorize", (req, res) => {
  const q = req.query;
  const client = readOAuthClientId(String(q.client_id || ""));
  const redirectUri = String(q.redirect_uri || "");
  if (q.response_type !== "code" || !isRegisteredRedirect(client, redirectUri) ||
      q.code_challenge_method !== "S256" || !/^[A-Za-z0-9_-]{43,128}$/.test(String(q.code_challenge || "")) ||
      !String(q.state || "")) {
    return res.status(400).send("Pedido OAuth inválido. Regista o cliente novamente e exige PKCE S256 e state.");
  }
  const fields = {
    client_id: q.client_id, redirect_uri: redirectUri, response_type: "code",
    state: q.state, code_challenge: q.code_challenge, code_challenge_method: "S256",
    scope: OAUTH_SCOPE, resource: String(q.resource || "")
  };
  const hidden = Object.entries(fields).map(([key, value]) =>
    '<input type="hidden" name="' + htmlEscape(key) + '" value="' + htmlEscape(value) + '">').join("");
  res.type("html").send('<!doctype html><html lang="pt"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Autorizar Bbr AI Council</title><body style="font:16px system-ui;max-width:440px;margin:10vh auto;padding:24px;color:#17202a"><h1>Autorizar Bbr AI Council</h1><p>Cliente: ' + htmlEscape(client.name) + '</p><p>Introduz o token administrativo configurado no Render. O token é validado neste servidor e não é entregue ao cliente MCP.</p><form method="post" action="/authorize">' + hidden + '<label for="admin_token">Token administrativo</label><input id="admin_token" name="admin_token" type="password" autocomplete="current-password" required style="display:block;width:100%;box-sizing:border-box;padding:12px;margin:8px 0 16px"><button style="padding:12px 18px">Autorizar ligação</button></form></body></html>');
});

app.post("/authorize", (req, res) => {
  const body = req.body || {};
  const client = readOAuthClientId(String(body.client_id || ""));
  const redirectUri = String(body.redirect_uri || "");
  if (body.response_type !== "code" || !isRegisteredRedirect(client, redirectUri) ||
      body.code_challenge_method !== "S256" || !/^[A-Za-z0-9_-]{43,128}$/.test(String(body.code_challenge || "")) ||
      !String(body.state || "")) {
    return res.status(400).send("Pedido OAuth inválido.");
  }
  if (!ADMIN_TOKEN || !constantTimeEqual(body.admin_token, ADMIN_TOKEN)) {
    return res.status(401).type("html").send("<h1>Token inválido</h1><p>Confirma o COUNCIL_ADMIN_TOKEN no Render.</p><a href=\"javascript:history.back()\">Voltar</a>");
  }
  const code = crypto.randomBytes(32).toString("base64url");
  oauthCodes.set(code, {
    clientId: client.clientId, redirectUri, codeChallenge: body.code_challenge,
    scope: OAUTH_SCOPE, resource: String(body.resource || ""), expiresAt: Date.now() + OAUTH_CODE_TTL_MS
  });
  const target = new URL(redirectUri);
  target.searchParams.set("code", code);
  target.searchParams.set("state", String(body.state));
  res.redirect(302, target.toString());
});

app.post("/token", (req, res) => {
  const body = req.body || {};
  if (body.grant_type !== "authorization_code") return res.status(400).json({ error: "unsupported_grant_type" });
  const code = String(body.code || "");
  const record = oauthCodes.get(code);
  if (!record || record.expiresAt < Date.now()) {
    oauthCodes.delete(code);
    return res.status(400).json({ error: "invalid_grant", error_description: "Código inexistente, expirado ou já utilizado." });
  }
  if (String(body.client_id || "") !== record.clientId || String(body.redirect_uri || "") !== record.redirectUri) {
    return res.status(400).json({ error: "invalid_grant", error_description: "Cliente ou redirect_uri não corresponde." });
  }
  const verifier = String(body.code_verifier || "");
  if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return res.status(400).json({ error: "invalid_request", error_description: "code_verifier inválido." });
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  if (!constantTimeEqual(challenge, record.codeChallenge)) return res.status(400).json({ error: "invalid_grant", error_description: "Falha na validação PKCE." });
  if (record.resource && body.resource && String(body.resource) !== record.resource) {
    return res.status(400).json({ error: "invalid_target" });
  }
  oauthCodes.delete(code);
  const accessToken = issueOAuthAccessToken(record.clientId, record.scope);
  res.set("Cache-Control", "no-store");
  res.set("Pragma", "no-cache");
  res.json({ access_token: accessToken, token_type: "Bearer", expires_in: Math.floor(OAUTH_ACCESS_TTL_MS / 1000), scope: record.scope });
});

app.post("/revoke", (req, res) => {
  const token = String(req.body?.token || "");
  if (token) oauthRevokedTokens.add(token);
  res.status(200).json({});
});

function requireMcpAuthorization(req, res) {
  const origin = publicOrigin(req);
  const token = bearerToken(req);
  if (ADMIN_TOKEN && constantTimeEqual(token, ADMIN_TOKEN)) return true;
  const record = validateOAuthAccessToken(token);
  if (record) return true;
  res.set("WWW-Authenticate", 'Bearer resource_metadata="' + origin + '/.well-known/oauth-protected-resource/mcp", error="invalid_token"');
  res.status(401).json({ error: "Autenticação OAuth necessária.", resource_metadata: origin + "/.well-known/oauth-protected-resource/mcp" });
  return false;
}

app.post("/mcp", async (req, res) => {
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  try {
    if (!requireMcpAuthorization(req, res)) return;
    const mcp = createMcpServer();
    await mcp.connect(transport);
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

app.get("/{*splat}", (req, res, next) => {
  if (req.path.startsWith("/api/") || req.path === "/mcp") return next();
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`Bbr AI Council listening on ${PORT}`);
});
