# Bbr AI MCP Factory

One Node.js service exposes 60 independent MCP endpoints. Each endpoint has its own MCP identity and specialty while sharing one OpenRouter API credential.

## Endpoints

The service exposes:
- `GET /health`
- `GET /` (server directory)
- `POST/GET/DELETE /mcp/:serverId` (Streamable HTTP MCP)

The 60 endpoint paths are listed by `GET /`.

## Automatic model routing

The default model is `openrouter/free`. This asks OpenRouter to select an eligible free model. Set `OPENROUTER_MODEL=openrouter/auto` only if you intentionally want OpenRouter's general auto router, which may select paid models depending on account/provider settings.

The `list_free_models` MCP tool queries OpenRouter's model catalog and filters models whose advertised prompt and completion prices are both zero. Availability and rate limits can change.

## Required environment variables

- `OPENROUTER_API_KEY`: private OpenRouter key.
- `MCP_ACCESS_TOKEN`: long random bearer token required to call MCP endpoints.
- `PORT`: supplied by the hosting provider; defaults to 3000.
- `OPENROUTER_MODEL`: optional; defaults to `openrouter/free`.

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
