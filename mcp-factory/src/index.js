import express from "express";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { servers } from "./servers.js";

const app = express();
app.use(express.json({ limit: "1mb" }));
app.use(express.urlencoded({ extended: false, limit: "32kb" }));
app.use((req, res, next) => {
  if (req.path.startsWith("/mcp/")) {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, Mcp-Session-Id, Last-Event-Id, MCP-Protocol-Version");
    res.setHeader("Access-Control-Expose-Headers", "WWW-Authenticate, Mcp-Session-Id");
    if (req.method === "OPTIONS") return res.status(204).end();
  }
  next();
});

const PORT = Number(process.env.PORT || 3000);
const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY;
const MCP_ACCESS_TOKEN = process.env.MCP_ACCESS_TOKEN;
const OPENROUTER_MODEL = process.env.OPENROUTER_MODEL || "openrouter/free";
const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";
const ISSUER = process.env.PUBLIC_BASE_URL || "https://bbr-ai-mcp-factory.onrender.com";
const OAUTH_SCOPE = "mcp:tools";
const OAUTH_SCOPES = [OAUTH_SCOPE, "offline_access"];
const authCodes = new Map();
const accessTokens = new Map();
const refreshTokens = new Map();
const loginNonces = new Map();
const loginAttempts = new Map();

function base64url(value) {
  return Buffer.from(value).toString("base64url");
}
function safeEqual(a, b) {
  const aa = Buffer.from(String(a || ""));
  const bb = Buffer.from(String(b || ""));
  return aa.length === bb.length && timingSafeEqual(aa, bb);
}
function oauthSecret() {
  if (!MCP_ACCESS_TOKEN) throw new Error("MCP_ACCESS_TOKEN is not configured.");
  return createHmac("sha256", MCP_ACCESS_TOKEN).update("bbr-mcp-oauth-client-registration-v1").digest();
}
function signClient(payload) {
  const encoded = base64url(JSON.stringify(payload));
  const signature = createHmac("sha256", oauthSecret()).update(encoded).digest("base64url");
  return "bbr_" + encoded + "." + signature;
}
function readClient(clientId) {
  if (typeof clientId !== "string" || !clientId.startsWith("bbr_")) return null;
  const parts = clientId.slice(4).split(".");
  if (parts.length !== 2) return null;
  const expected = createHmac("sha256", oauthSecret()).update(parts[0]).digest("base64url");
  if (!safeEqual(parts[1], expected)) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
    if (!Array.isArray(payload.redirect_uris) || !payload.redirect_uris.length) return null;
    return payload;
  } catch {
    return null;
  }
}
function validRedirectUri(value) {
  try {
    const u = new URL(value);
    if (u.hash || u.username || u.password) return false;
    return u.protocol === "https:" ||
      (u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname));
  } catch {
    return false;
  }
}
function resourceMetadata(resourcePath) {
  const resource = ISSUER + resourcePath;
  return {
    resource,
    authorization_servers: [ISSUER],
    scopes_supported: OAUTH_SCOPES,
    bearer_methods_supported: ["header"]
  };
}
function authMetadata() {
  return {
    issuer: ISSUER,
    authorization_endpoint: ISSUER + "/oauth/authorize",
    token_endpoint: ISSUER + "/oauth/token",
    registration_endpoint: ISSUER + "/oauth/register",
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    token_endpoint_auth_methods_supported: ["none"],
    code_challenge_methods_supported: ["S256"],
    scopes_supported: OAUTH_SCOPES,
    authorization_response_iss_parameter_supported: true,
    client_id_metadata_document_supported: false
  };
}
function issueTokenPair(clientId, resource, scope) {
  const accessToken = randomBytes(32).toString("base64url");
  const refreshToken = randomBytes(48).toString("base64url");
  const now = Date.now();
  accessTokens.set(accessToken, { clientId, resource, scope, expiresAt: now + 60 * 60 * 1000 });
  refreshTokens.set(refreshToken, { clientId, resource, scope, expiresAt: now + 30 * 24 * 60 * 60 * 1000 });
  return {
    access_token: accessToken,
    token_type: "Bearer",
    expires_in: 3600,
    refresh_token: refreshToken,
    scope: scope || OAUTH_SCOPE
  };
}
function htmlEscape(value) {
  return String(value ?? "").replace(/[&<>"']/g, ch => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[ch]);
}
function sendOAuthError(res, redirectUri, state, error, description) {
  if (redirectUri) {
    const target = new URL(redirectUri);
    target.searchParams.set("error", error);
    target.searchParams.set("error_description", description);
    if (state) target.searchParams.set("state", state);
    target.searchParams.set("iss", ISSUER);
    return res.redirect(302, target.toString());
  }
  return res.status(400).json({ error, error_description: description });
}

app.get("/", (_req, res) => res.json({
  name: "Bbr AI MCP Factory",
  version: "0.2.0",
  servers: servers.length,
  transport: "Streamable HTTP",
  authorization: "OAuth 2.1 authorization code with PKCE (S256)",
  endpoints: servers.map(s => ({ id: s.id, name: s.name, url: "/mcp/" + s.id }))
}));

app.get("/health", (_req, res) => res.json({
  status: "ok",
  servers: servers.length,
  openrouterConfigured: Boolean(OPENROUTER_API_KEY),
  accessControlConfigured: Boolean(MCP_ACCESS_TOKEN),
  oauthDiscoveryConfigured: true
}));

app.get("/.well-known/oauth-authorization-server", (_req, res) => res.json(authMetadata()));
app.get("/.well-known/openid-configuration", (_req, res) => res.json(authMetadata()));
app.get("/.well-known/oauth-protected-resource", (_req, res) =>
  res.json(resourceMetadata("/mcp"))
);
app.get("/.well-known/oauth-protected-resource/:serverId", (req, res) => {
  if (!servers.some(s => s.id === req.params.serverId)) return res.status(404).json({ error: "Unknown MCP server" });
  res.json(resourceMetadata("/mcp/" + req.params.serverId));
});

app.post("/oauth/register", (req, res) => {
  if (!MCP_ACCESS_TOKEN) return res.status(503).json({ error: "OAuth is not configured." });
  const body = req.body || {};
  const redirectUris = body.redirect_uris;
  if (!Array.isArray(redirectUris) || redirectUris.length < 1 || redirectUris.length > 10 ||
      !redirectUris.every(uri => typeof uri === "string" && validRedirectUri(uri))) {
    return res.status(400).json({ error: "invalid_redirect_uri" });
  }
  const grantTypes = body.grant_types || ["authorization_code", "refresh_token"];
  const responseTypes = body.response_types || ["code"];
  if (!grantTypes.includes("authorization_code") || !responseTypes.includes("code")) {
    return res.status(400).json({ error: "invalid_client_metadata" });
  }
  const clientId = signClient({
    client_name: String(body.client_name || "MCP client").slice(0, 100),
    redirect_uris: redirectUris,
    created_at: Date.now()
  });
  res.status(201).json({
    client_id: clientId,
    client_id_issued_at: Math.floor(Date.now() / 1000),
    client_name: String(body.client_name || "MCP client").slice(0, 100),
    redirect_uris: redirectUris,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none"
  });
});

app.get("/oauth/authorize", (req, res) => {
  const p = req.query;
  const client = readClient(p.client_id);
  const redirectUri = String(p.redirect_uri || "");
  const state = String(p.state || "");
  const resource = String(p.resource || "");
  const serverPath = (() => {
    try { return new URL(resource).pathname; } catch { return ""; }
  })();
  if (!client || !client.redirect_uris.includes(redirectUri) || !validRedirectUri(redirectUri)) {
    return sendOAuthError(res, null, null, "invalid_client", "The OAuth client or redirect URI is invalid.");
  }
  if (p.response_type !== "code" || p.code_challenge_method !== "S256" ||
      typeof p.code_challenge !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(p.code_challenge)) {
    return sendOAuthError(res, redirectUri, state, "invalid_request", "Authorization Code with PKCE S256 is required.");
  }
  if (!servers.some(s => serverPath === "/mcp/" + s.id) || !resource.startsWith(ISSUER + "/mcp/")) {
    return sendOAuthError(res, redirectUri, state, "invalid_target", "The resource must be one of the Bbr MCP endpoints.");
  }
  const scope = String(p.scope || OAUTH_SCOPE);
  if (scope.split(/\s+/).some(s => !OAUTH_SCOPES.includes(s))) {
    return sendOAuthError(res, redirectUri, state, "invalid_scope", "Unsupported scope.");
  }
  const nonce = randomBytes(24).toString("base64url");
  loginNonces.set(nonce, { expiresAt: Date.now() + 10 * 60 * 1000 });
  const fields = {
    client_id: String(p.client_id),
    redirect_uri: redirectUri,
    state,
    resource,
    code_challenge: p.code_challenge,
    code_challenge_method: "S256",
    scope
  };
  const hidden = Object.entries({ ...fields, nonce }).map(([k, v]) =>
    '<input type="hidden" name="' + htmlEscape(k) + '" value="' + htmlEscape(v) + '">'
  ).join("");
  res.setHeader("Cache-Control", "no-store");
  res.type("html").send(
    '<!doctype html><html lang="pt"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>Autorizar Bbr AI MCP</title><body style="font:16px system-ui;max-width:440px;margin:8vh auto;padding:24px;color:#172033">' +
    '<h2>Autorizar ligação ao Bbr AI MCP</h2><p>Introduz o teu MCP_ACCESS_TOKEN do Render para autorizar este cliente.</p>' +
    '<form method="post" action="/oauth/authorize/approve">' + hidden +
    '<label for="secret">MCP_ACCESS_TOKEN</label><input id="secret" name="secret" type="password" autocomplete="current-password" required style="display:block;width:100%;box-sizing:border-box;padding:12px;margin:8px 0 18px">' +
    '<button type="submit" style="padding:12px 18px">Autorizar ligação</button></form>' +
    '<p style="font-size:13px;color:#586174">O token é validado no servidor e não é enviado ao OpenRouter.</p></body></html>'
  );
});

app.post("/oauth/authorize/approve", (req, res) => {
  const p = req.body || {};
  const client = readClient(p.client_id);
  const redirectUri = String(p.redirect_uri || "");
  const state = String(p.state || "");
  const nonce = String(p.nonce || "");
  const nonceRecord = loginNonces.get(nonce);
  loginNonces.delete(nonce);
  if (!client || !client.redirect_uris.includes(redirectUri) || !nonceRecord ||
      nonceRecord.expiresAt < Date.now()) {
    return sendOAuthError(res, null, null, "invalid_request", "Authorization form expired. Start again.");
  }
  const ip = req.ip || req.socket.remoteAddress || "unknown";
  const attempt = loginAttempts.get(ip) || { count: 0, resetAt: Date.now() + 15 * 60 * 1000 };
  if (attempt.resetAt < Date.now()) { attempt.count = 0; attempt.resetAt = Date.now() + 15 * 60 * 1000; }
  attempt.count += 1;
  loginAttempts.set(ip, attempt);
  if (attempt.count > 12) return res.status(429).send("Too many attempts. Try again later.");
  if (!MCP_ACCESS_TOKEN || !safeEqual(p.secret, MCP_ACCESS_TOKEN)) {
    return sendOAuthError(res, redirectUri, state, "access_denied", "The server access credential was not accepted.");
  }
  const resource = String(p.resource || "");
  const challenge = String(p.code_challenge || "");
  const clientId = String(p.client_id || "");
  const code = randomBytes(32).toString("base64url");
  authCodes.set(code, {
    clientId, redirectUri, resource, challenge,
    expiresAt: Date.now() + 5 * 60 * 1000, scope: String(p.scope || OAUTH_SCOPE)
  });
  const target = new URL(redirectUri);
  target.searchParams.set("code", code);
  if (state) target.searchParams.set("state", state);
  target.searchParams.set("iss", ISSUER);
  res.redirect(302, target.toString());
});

app.post("/oauth/token", (req, res) => {
  const p = req.body || {};
  const clientId = String(p.client_id || "");
  const client = readClient(clientId);
  if (!client) return res.status(400).json({ error: "invalid_client" });
  const resource = String(p.resource || "");
  if (p.grant_type === "authorization_code") {
    const code = String(p.code || "");
    const record = authCodes.get(code);
    authCodes.delete(code);
    if (!record || record.expiresAt < Date.now() || record.clientId !== clientId ||
        record.redirectUri !== p.redirect_uri || record.resource !== resource ||
        !client.redirect_uris.includes(String(p.redirect_uri || ""))) {
      return res.status(400).json({ error: "invalid_grant" });
    }
    const verifier = String(p.code_verifier || "");
    if (verifier.length < 43 || verifier.length > 128 ||
        createHash("sha256").update(verifier).digest("base64url") !== record.challenge) {
      return res.status(400).json({ error: "invalid_grant", error_description: "PKCE verification failed." });
    }
    return res.setHeader("Cache-Control", "no-store").json(issueTokenPair(clientId, resource, record.scope));
  }
  if (p.grant_type === "refresh_token") {
    const oldRefresh = String(p.refresh_token || "");
    const record = refreshTokens.get(oldRefresh);
    if (!record || record.expiresAt < Date.now() || record.clientId !== clientId ||
        record.resource !== resource) {
      return res.status(400).json({ error: "invalid_grant" });
    }
    refreshTokens.delete(oldRefresh);
    return res.setHeader("Cache-Control", "no-store").json(issueTokenPair(clientId, resource, record.scope));
  }
  return res.status(400).json({ error: "unsupported_grant_type" });
});

function bearerIsValid(token, resource) {
  if (MCP_ACCESS_TOKEN && safeEqual(token, MCP_ACCESS_TOKEN)) return true;
  const record = accessTokens.get(token);
  if (!record || record.expiresAt < Date.now() || record.resource !== resource) return false;
  return true;
}

async function askOpenRouter({ profile, prompt, systemPrompt, maxTokens, temperature }) {
  if (!OPENROUTER_API_KEY) throw new Error("OPENROUTER_API_KEY is not configured on the server.");
  const messages = [
    { role: "system", content: [profile.specialty, systemPrompt].filter(Boolean).join("\n\n") },
    { role: "user", content: prompt }
  ];
  const response = await fetch(OPENROUTER_BASE_URL + "/chat/completions", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + OPENROUTER_API_KEY,
      "Content-Type": "application/json",
      "X-OpenRouter-App-Visibility": "hidden"
    },
    body: JSON.stringify({ model: OPENROUTER_MODEL, messages, max_tokens: maxTokens, temperature }),
    signal: AbortSignal.timeout(90000)
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data?.error?.message || "OpenRouter returned HTTP " + response.status);
  const text = data?.choices?.[0]?.message?.content;
  if (typeof text !== "string" || !text.trim()) throw new Error("The selected model returned no text response.");
  return { text, model: data.model || OPENROUTER_MODEL, usage: data.usage || null };
}

async function getFreeModels() {
  if (!OPENROUTER_API_KEY) throw new Error("OPENROUTER_API_KEY is not configured on the server.");
  const response = await fetch(OPENROUTER_BASE_URL + "/models", {
    headers: { Authorization: "Bearer " + OPENROUTER_API_KEY },
    signal: AbortSignal.timeout(30000)
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data?.error?.message || "OpenRouter returned HTTP " + response.status);
  return (data.data || []).filter(m =>
    Number(m?.pricing?.prompt) === 0 && Number(m?.pricing?.completion) === 0
  ).map(m => ({ id: m.id, name: m.name, context_length: m.context_length }));
}

function createMcpServer(profile) {
  const server = new McpServer({ name: profile.name, version: "0.2.0" });
  server.tool(
    "ask_model",
    "Ask the automatically selected OpenRouter model. Specialty: " + profile.specialty,
    {
      prompt: z.string().min(1).max(30000).describe("Question or task for the AI model"),
      system_prompt: z.string().max(6000).optional().describe("Optional additional instructions"),
      max_tokens: z.number().int().min(1).max(8192).optional().default(1200),
      temperature: z.number().min(0).max(2).optional().default(0.4)
    },
    async ({ prompt, system_prompt, max_tokens, temperature }) => {
      try {
        const result = await askOpenRouter({ profile, prompt, systemPrompt: system_prompt, maxTokens: max_tokens, temperature });
        return {
          content: [{ type: "text", text: result.text }],
          _meta: { model: result.model, usage: result.usage }
        };
      } catch (error) {
        return { isError: true, content: [{ type: "text", text: error.message }] };
      }
    }
  );
  server.tool(
    "list_free_models",
    "List the currently advertised OpenRouter models with zero input and output price.",
    {},
    async () => {
      try {
        const models = await getFreeModels();
        return { content: [{ type: "text", text: JSON.stringify(models, null, 2) }] };
      } catch (error) {
        return { isError: true, content: [{ type: "text", text: error.message }] };
      }
    }
  );
  server.tool(
    "get_mcp_info",
    "Return this MCP server's identity, specialty, model routing policy, and endpoint path.",
    {},
    async () => ({
      content: [{
        type: "text",
        text: JSON.stringify({
          id: profile.id, name: profile.name, specialty: profile.specialty,
          model: OPENROUTER_MODEL,
          policy: "Automatic OpenRouter routing; free-only when OPENROUTER_MODEL=openrouter/free",
          endpoint: "/mcp/" + profile.id
        }, null, 2)
      }]
    })
  );
  return server;
}

app.all("/mcp/:serverId", async (req, res) => {
  const profile = servers.find(s => s.id === req.params.serverId);
  if (!profile) return res.status(404).json({ error: "Unknown MCP server" });
  const resource = ISSUER + "/mcp/" + profile.id;
  const supplied = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  if (!supplied || !bearerIsValid(supplied, resource)) {
    const metadataUrl = ISSUER + "/.well-known/oauth-protected-resource/" + profile.id;
    res.setHeader("WWW-Authenticate", 'Bearer resource_metadata="' + metadataUrl + '", scope="' + OAUTH_SCOPE + '"');
    return res.status(401).json({ error: "unauthorized", error_description: "OAuth authorization is required." });
  }
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true
  });
  const server = createMcpServer(profile);
  res.on("close", () => { void transport.close(); void server.close(); });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (error) {
    if (!res.headersSent) res.status(500).json({ error: "MCP request failed", detail: error.message });
  }
});

app.listen(PORT, "0.0.0.0", () => {
  console.log("Bbr AI MCP Factory listening on port " + PORT + " with " + servers.length + " MCP endpoints and OAuth discovery");
});
