# Bbr AI MCP Factory

One Node.js service exposes 60 MCP endpoints. Each endpoint has its own MCP identity and specialty while sharing one OpenRouter API credential.

## Endpoints

- `GET /` — server directory
- `GET /health` — health and configuration status
- `POST /oauth/register` — OAuth dynamic client registration
- `GET /oauth/authorize` and `POST /oauth/authorize/approve` — authorization-code flow
- `POST /oauth/token` — token and refresh-token exchange
- `GET /.well-known/oauth-authorization-server` — OAuth server metadata
- `GET /.well-known/oauth-protected-resource/:serverId` — MCP resource metadata
- `POST/GET/DELETE /mcp/:serverId` — Streamable HTTP MCP

The 60 endpoint paths are listed by `GET /`.

## ChatGPT / MCP authorization

The service advertises OAuth authorization-server and protected-resource metadata, supports dynamic client registration, Authorization Code with PKCE (S256), and refresh-token rotation.

When the authorization page opens, enter the existing `MCP_ACCESS_TOKEN` configured in Render. This is the owner credential for approving a ChatGPT connection. Do not share it in chat or commit it to GitHub.

The previous direct Bearer-token method remains accepted for manual testing.

**Hosting limitation:** authorization codes, access tokens, refresh tokens, and login throttling are held in process memory. A Render restart or instance replacement invalidates active OAuth sessions; users may need to authorize again. For durable long-lived sessions, connect a persistent token store before production use.

## Automatic model routing

The default model is `openrouter/free`. This asks OpenRouter to select an eligible free model. Set `OPENROUTER_MODEL=openrouter/auto` only if you intentionally want OpenRouter's general auto router, which may select paid models depending on account/provider settings.

The `list_free_models` MCP tool queries OpenRouter's model catalog and filters models whose advertised prompt and completion prices are both zero. Availability and rate limits can change.

## Required environment variables

- `OPENROUTER_API_KEY`: private OpenRouter key.
- `MCP_ACCESS_TOKEN`: long random owner credential and legacy bearer token.
- `PORT`: supplied by the hosting provider; defaults to 3000.
- `OPENROUTER_MODEL`: optional; defaults to `openrouter/free`.
- `PUBLIC_BASE_URL`: optional public issuer URL; defaults to the Render service URL.

Never commit API keys or access tokens to Git.

## Local development

```bash
npm install
npm run check
OPENROUTER_API_KEY=your_key MCP_ACCESS_TOKEN=your_long_random_token npm start
```

## Deploy

Deploy this directory as a Node web service. Build command: `npm install`. Start command: `npm start`. Configure the required secrets in the hosting provider's environment settings.

## Important

The first four names (Gemini-MCP, DeepSeek-MCP, Grok-MCP, Mistral-MCP) are specialty endpoint names. With automatic routing enabled, OpenRouter may select a different eligible provider/model for an individual request. To guarantee a particular provider, configure a provider-specific model slug instead of the automatic router.
