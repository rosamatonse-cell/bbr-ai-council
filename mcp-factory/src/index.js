import express from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { servers } from "./servers.js";

const app = express();
app.use(express.json({ limit: "1mb" }));
app.use((req, res, next) => {
  if (req.path.startsWith("/mcp/")) {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, Mcp-Session-Id, Last-Event-Id");
    if (req.method === "OPTIONS") return res.status(204).end();
  }
  next();
});

const PORT = Number(process.env.PORT || 3000);
const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY;
const MCP_ACCESS_TOKEN = process.env.MCP_ACCESS_TOKEN;
const OPENROUTER_MODEL = process.env.OPENROUTER_MODEL || "openrouter/free";
const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";

app.get("/", (_req, res) => res.json({
  name: "Bbr AI MCP Factory",
  version: "0.1.0",
  servers: servers.length,
  transport: "Streamable HTTP",
  endpoints: servers.map(s => ({ id: s.id, name: s.name, url: `/mcp/${s.id}` }))
}));

app.get("/health", (_req, res) => res.json({
  status: "ok",
  servers: servers.length,
  openrouterConfigured: Boolean(OPENROUTER_API_KEY),
  accessControlConfigured: Boolean(MCP_ACCESS_TOKEN)
}));

function authenticate(req, res, next) {
  if (!MCP_ACCESS_TOKEN) return res.status(503).json({ error: "MCP_ACCESS_TOKEN is not configured." });
  const supplied = req.headers.authorization || "";
  if (supplied !== `Bearer ${MCP_ACCESS_TOKEN}`) return res.status(401).json({ error: "Unauthorized" });
  next();
}

async function askOpenRouter({ profile, prompt, systemPrompt, maxTokens, temperature }) {
  if (!OPENROUTER_API_KEY) throw new Error("OPENROUTER_API_KEY is not configured on the server.");
  const messages = [
    { role: "system", content: [profile.specialty, systemPrompt].filter(Boolean).join("\n\n") },
    { role: "user", content: prompt }
  ];
  const response = await fetch(`${OPENROUTER_BASE_URL}/chat/completions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${OPENROUTER_API_KEY}`,
      "Content-Type": "application/json",
      "X-OpenRouter-App-Visibility": "hidden"
    },
    body: JSON.stringify({
      model: OPENROUTER_MODEL,
      messages,
      max_tokens: maxTokens,
      temperature
    }),
    signal: AbortSignal.timeout(90000)
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const detail = data?.error?.message || `OpenRouter returned HTTP ${response.status}`;
    throw new Error(detail);
  }
  const text = data?.choices?.[0]?.message?.content;
  if (typeof text !== "string" || !text.trim()) throw new Error("The selected model returned no text response.");
  return { text, model: data.model || OPENROUTER_MODEL, usage: data.usage || null };
}

async function getFreeModels() {
  if (!OPENROUTER_API_KEY) throw new Error("OPENROUTER_API_KEY is not configured on the server.");
  const response = await fetch(`${OPENROUTER_BASE_URL}/models`, {
    headers: { Authorization: `Bearer ${OPENROUTER_API_KEY}` },
    signal: AbortSignal.timeout(30000)
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data?.error?.message || `OpenRouter returned HTTP ${response.status}`);
  return (data.data || []).filter(m =>
    Number(m?.pricing?.prompt) === 0 && Number(m?.pricing?.completion) === 0
  ).map(m => ({ id: m.id, name: m.name, context_length: m.context_length }));
}

function createMcpServer(profile) {
  const server = new McpServer({ name: profile.name, version: "0.1.0" });

  server.tool(
    "ask_model",
    `Ask the automatically selected OpenRouter model. Specialty: ${profile.specialty}`,
    {
      prompt: z.string().min(1).max(30000).describe("Question or task for the AI model"),
      system_prompt: z.string().max(6000).optional().describe("Optional additional instructions"),
      max_tokens: z.number().int().min(1).max(8192).optional().default(1200),
      temperature: z.number().min(0).max(2).optional().default(0.4)
    },
    async ({ prompt, system_prompt, max_tokens, temperature }) => {
      try {
        const result = await askOpenRouter({
          profile, prompt, systemPrompt: system_prompt, maxTokens: max_tokens, temperature
        });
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
          id: profile.id,
          name: profile.name,
          specialty: profile.specialty,
          model: OPENROUTER_MODEL,
          policy: "Automatic OpenRouter routing; free-only when OPENROUTER_MODEL=openrouter/free",
          endpoint: `/mcp/${profile.id}`
        }, null, 2)
      }]
    })
  );

  return server;
}

app.all("/mcp/:serverId", authenticate, async (req, res) => {
  const profile = servers.find(s => s.id === req.params.serverId);
  if (!profile) return res.status(404).json({ error: "Unknown MCP server" });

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
  console.log(`Bbr AI MCP Factory listening on port ${PORT} with ${servers.length} MCP endpoints`);
});
