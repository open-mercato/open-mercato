# AI Assistant Module

AI-powered chat and tool execution for Open Mercato, using MCP (Model Context Protocol) for tool discovery and execution.

## What This Module Does

- **Typed Agent Framework**: `AiAgentDefinition` + `defineAiTool()`, generated `ai-agents.generated.ts` discovery, dispatcher routes `POST /api/ai_assistant/ai/chat?agent=<module>.<agent>` and `POST /api/ai_assistant/ai/run-object`, AI SDK helpers (`createAiAgentTransport`, `runAiAgentText`, `runAiAgentObject`), attachment bridge, global AI launcher (`Cmd/Ctrl+L` via `@open-mercato/ui/ai`), and module tool packs
- **Mutation Approval Gate (D16)**: additive `ai_pending_actions` table, `prepareMutation` runtime wrapper, pending-action routes (`GET` / `confirm` / `cancel`), UI approval cards (`mutation-preview-card`, `field-diff-card`, `confirmation-card`, `mutation-result-card`), typed `ai.action.{confirmed,cancelled,expired}` events, and a cleanup worker for expired approvals — see the **Upgrading / Operator rollout notes** section in [`AGENTS.md`](./AGENTS.md)
- **Playground + Settings**: `/backend/config/ai-assistant/playground` (agent picker + debug + object-mode) and `/backend/config/ai-assistant/agents` (versioned prompt overrides + feature-gated `mutationPolicy`)
- **MCP Server & Code Mode**: Exposes platform tools and Code Mode (`search` + `execute`) to external MCP clients (Claude Code, Cursor, custom integrations) via Model Context Protocol

## Quick Start

### Prerequisites

- Node.js 24+
- An LLM API key (Anthropic, OpenAI, Google, or any registered OpenAI-compatible provider)
- An Open Mercato API key (created via Backend > Settings > API Keys) — needed for external MCP clients

### Step 1: Configure LLM Provider

Add your LLM provider configuration to `.env`. You need both the provider selection and its API key:

```bash
# Choose ONE provider and set BOTH values

# Option A: Anthropic
OM_AI_PROVIDER=anthropic
ANTHROPIC_API_KEY=sk-ant-api03-...

# Option B: OpenAI
# OM_AI_PROVIDER=openai
# OPENAI_API_KEY=sk-...

# Option C: Google
# OM_AI_PROVIDER=google
# GOOGLE_GENERATIVE_AI_API_KEY=AIza...
```

### Step 2: Configure MCP Server

The MCP server authenticates requests using an Open Mercato API key:

1. Log into Open Mercato backend
2. Go to **Settings > API Keys**
3. Create a new API key with appropriate permissions
4. Copy the key (starts with `omk_`) and add it to `.env`:

```bash
# .env
MCP_SERVER_API_KEY=omk_your_api_key_here
```

### Step 3: Create .mcp.json for Claude Code Integration (Optional)

If you want to use Claude Code with your MCP server, create `.mcp.json` in the project root:

```json
{
  "mcpServers": {
    "open-mercato": {
      "type": "http",
      "url": "http://localhost:3001/mcp",
      "headers": {
        "x-api-key": "omk_your_api_key_here"
      }
    }
  }
}
```

The `x-api-key` should be an Open Mercato API key created in the backend admin (Settings > API Keys).

### Step 4: Start Services

The default hybrid dev mode needs just two commands — `yarn infra:up` starts the infrastructure containers (PostgreSQL, Redis, Meilisearch), and `yarn dev` runs the app **and** the MCP server on the host (provisioning the MCP API key into `.mercato/mcp-shared/mcp-api-key` automatically):

```bash
yarn infra:up
yarn dev
```

On POSIX hosts, startup creates a private directory (`0700`) and key file (`0600`). It replaces previously exposed keys and checks the configured owner's current roles before reuse.

If startup rejects the path, stop the development services, inspect ownership and links, and move unsafe entries aside. Create a private directory owned by the development user, then restart to provision a fresh key. For custom paths, set directory permissions yourself. Never copy a key into logs or issue reports.

The MCP endpoint (`MCP_PORT`, default 3001) is owned by `yarn dev` from the start, but the server process itself only starts on the first MCP request, so an idle session does not pay for it. Set `OM_DEV_MCP_LAZY=0` to start it together with `yarn dev`.

Cold starts accept the provisioned key (or `MCP_SERVER_API_KEY`) from any peer. Other user-created keys can start MCP only from loopback or an explicitly trusted socket peer: set `OM_DEV_MCP_TRUSTED_PEERS=172.18.0.2` on the `yarn dev` process for a trusted container's exact source IP (comma-separated IPv4/IPv6 addresses, not CIDRs or hostnames). Unknown keys from other peers receive `401` before startup or queue admission, even with spoofed forwarded headers. Trust authorizes startup work only; the upstream still authenticates every key. Do not trust a reverse proxy that forwards untrusted callers without its own access control.

To run the MCP development server individually instead:

```bash
# Terminal 1: Start MCP development server
yarn mcp:dev

# Terminal 2: Start Next.js app
yarn dev
```

### Step 5: Verify Setup

```bash
# Check MCP server health
curl http://localhost:3001/health
```

### Step 6: Use the AI Assistant

- **Keyboard**: Press `Cmd+L` (Mac) or `Ctrl+L` (Windows/Linux) to open the AI launcher
- **Header**: Click the sparkles icon
- **Playground**: Visit `/backend/config/ai-assistant/playground`

---

## Configuration Reference

### Environment Variables

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `ANTHROPIC_API_KEY` | If using Anthropic | - | Anthropic API key |
| `OPENAI_API_KEY` | If using OpenAI | - | OpenAI API key |
| `GOOGLE_GENERATIVE_AI_API_KEY` | If using Google | - | Google Generative AI API key |
| `DEEPINFRA_API_KEY` | If using DeepInfra | - | DeepInfra API key (OpenAI-compatible preset) |
| `ATLASCLOUD_API_KEY` | If using Atlas Cloud | - | Atlas Cloud API key (OpenAI-compatible preset) |
| `GROQ_API_KEY` | If using Groq | - | Groq API key (OpenAI-compatible preset) |
| `TOGETHER_API_KEY` | If using Together | - | Together AI API key |
| `FIREWORKS_API_KEY` | If using Fireworks | - | Fireworks AI API key |
| `AZURE_OPENAI_API_KEY` | If using Azure | - | Azure OpenAI API key |
| `AZURE_OPENAI_BASE_URL` | If using Azure | - | Azure deployment URL |
| `LITELLM_API_KEY` | If using LiteLLM | - | LiteLLM proxy API key |
| `LITELLM_BASE_URL` | If using LiteLLM | `http://localhost:4000/v1` | LiteLLM proxy URL |
| `OLLAMA_API_KEY` | If using Ollama | `ollama` | Ollama API key (usually `ollama`) |
| `OLLAMA_BASE_URL` | If using Ollama | `http://localhost:11434/v1` | Ollama local URL |
| `CHEAPER_INFERENCE_API_KEY` | If using Cheaper Inference | - | Cheaper Inference API key (OpenAI-compatible preset) |
| `AIAPI_NETWORK_API_KEY` | If using AI API (aiapi.network) | - | AI API key from https://aiapi.network/keys (OpenAI-compatible preset) |
| `OM_AI_PROVIDER` | No | `openai` (when `OPENAI_API_KEY` set) | LLM provider id (any registered provider, see below) |
| `OM_AI_MODEL` | No | See table below | Override the model for selected provider |
| `MCP_SERVER_API_KEY` | For `mcp:serve-http` | - | Open Mercato API key (`omk_...`) for MCP server auth |
| `MCP_DEV_PORT` | No | `3001` | Port for development MCP server |
| `MCP_DEBUG` | No | `false` | Enable debug logging |

### Built-in Providers

The registry ships 16 built-in providers via the ports & adapters
architecture (see [`.ai/specs/implemented/2026-04-14-llm-provider-ports-and-adapters.md`](../../.ai/specs/implemented/2026-04-14-llm-provider-ports-and-adapters.md)).

Native protocol adapters:

| Provider id | SDK | Default model | Context |
|-------------|-----|---------------|---------|
| `anthropic` | `@ai-sdk/anthropic` | `claude-haiku-4-5-20251001` | 200K |
| `google` | `@ai-sdk/google` | `gemini-3-flash-preview` | 1M |

OpenAI-compatible presets (all share one protocol adapter with different
`baseURL` and env keys):

| Provider id | Base URL | Default model | Context |
|-------------|----------|---------------|---------|
| `openai` | `api.openai.com` | `gpt-5.4-mini` | 400K |
| `deepinfra` | `api.deepinfra.com/v1/openai` | `zai-org/GLM-5.1` | 202K |
| `atlas-cloud` | `api.atlascloud.ai/v1` | `qwen/qwen3.7-plus` | 1M |
| `groq` | `api.groq.com/openai/v1` | `llama-3.3-70b-versatile` | 131K |
| `together` | `api.together.xyz/v1` | `meta-llama/Llama-3.3-70B-Instruct-Turbo` | 131K |
| `fireworks` | `api.fireworks.ai/inference/v1` | `llama-v3p3-70b-instruct` | 131K |
| `azure` | `$AZURE_OPENAI_BASE_URL` | `gpt-5-mini` | 128K |
| `litellm` | `$LITELLM_BASE_URL` | `gpt-4o-mini` | 128K |
| `ollama` | `$OLLAMA_BASE_URL` | `llama3.3` | 131K |
| `openrouter` | `openrouter.ai/api/v1` | `meta-llama/llama-3.3-70b-instruct` | 131K |
| `requesty` | `router.requesty.ai/v1` | `openai/gpt-4o-mini` | 128K |
| `lm-studio` | `$LM_STUDIO_BASE_URL` | (auto-detected) | - |
| `cheaperinference` | `api.cheaperinference.com/v1` | `gpt-5.4-mini` | 400K |
| `aiapi-network` | `api.aiapi.network/v1` | `glm-5.3-flash` | 1M |

DeepInfra preset ships a curated model catalog including `GLM-5.1`,
`GLM-4.7-Flash`, `Qwen3-235B-A22B-Instruct-2507`,
`Llama-4-Scout-17B-16E-Instruct`, `DeepSeek-V3.2-Exp`, and
`Qwen3-Coder-30B-A3B-Instruct`.

### Extending with Custom Providers

Downstream applications can register their own providers at bootstrap
time without forking this package. Example adding a custom LiteLLM
proxy that routes to multiple upstream backends:

```ts
// src/bootstrap.ts (downstream app)
import { llmProviderRegistry } from '@open-mercato/shared/lib/ai/llm-provider-registry'
import { createOpenAICompatibleProvider } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/llm-adapters/openai'

llmProviderRegistry.register(
  createOpenAICompatibleProvider({
    id: 'internal-litellm',
    name: 'Internal LiteLLM',
    baseURL: process.env.INTERNAL_LITELLM_URL!,
    envKeys: ['INTERNAL_LITELLM_KEY'],
    defaultModel: 'internal/gpt-5',
    defaultModels: [
      { id: 'internal/gpt-5', name: 'GPT-5 (internal)', contextWindow: 128000 },
    ],
  }),
)
```

The custom provider is immediately available under its id in
`OM_AI_PROVIDER`, the backend settings dropdown, and the model factory —
no changes needed in core.

Presets speak the Chat Completions protocol (`POST {baseURL}/chat/completions`)
by default, which every OpenAI-compatible backend implements. Set
`apiMode: 'responses'` only when the backend implements OpenAI's Responses API
(`POST {baseURL}/responses`) — the built-in `openai` preset does so.

### .mcp.json Configuration

For Claude Code integration, create `.mcp.json` in the project root:

```json
{
  "mcpServers": {
    "open-mercato": {
      "type": "http",
      "url": "http://localhost:3001/mcp",
      "headers": {
        "x-api-key": "omk_your_api_key_here"
      }
    }
  }
}
```

The `x-api-key` value must be a valid Open Mercato API key:
1. Log into Open Mercato backend
2. Go to Settings > API Keys
3. Create a new API key with appropriate permissions
4. Copy the key (starts with `omk_`)

---

## Architecture

### High-Level Flow

```
Browser (<AiAssistantLauncher> Cmd/Ctrl+L, or embedded <AiChat>)
    |
    v
POST /api/ai_assistant/ai/chat?agent=<module>.<agent>
    |
    v
Unified Agent Runtime (model-factory + policy + mutation approval gate)
    |
    v
Typed Tool Packs (defineAiTool from modules)
```

External MCP clients (Claude Code, Cursor, custom integrations) connect separately to the standalone MCP server (`yarn mcp:dev` / `yarn mcp:serve-http`) on port 3001.

### Components

1. **Chat UI (`@open-mercato/ui/ai`)** - `<AiAssistantLauncher>` (`Cmd/Ctrl+L`) and embedded `<AiChat>`
2. **Unified Agent API** (`/api/ai_assistant/ai/chat`, `/api/ai_assistant/ai/run-object`) - Streaming chat & structured object execution
3. **Mutation Approval Gate** (`/api/ai/actions/:id/*`) - `ai_pending_actions` preview/confirm/cancel flow
4. **MCP Server** - HTTP/stdio server exposing tools and Code Mode to external MCP clients
5. **Tool Registry** - Registered tools from all modules

### MCP Server Modes

#### Development Server (`yarn mcp:dev`)

For local development and Claude Code integration:

- Authenticates **once at startup** using API key from `.mcp.json`
- No session tokens required per request
- Tools filtered by API key permissions at startup
- **Default port: 3001** (configurable via `MCP_DEV_PORT` env var)
- No port argument needed

```bash
# Start on default port 3001
yarn mcp:dev

# Or override port via environment variable
MCP_DEV_PORT=3002 yarn mcp:dev
```

#### Production Server (`yarn mcp:serve`)

For web-based AI chat interface:

- **Requires `--port` argument** (no default port)
- Clients authenticate via `x-api-key` header on each request
- API keys validated against database
- Per-request permission checks
- Supports session tokens for user-level auth

```bash
# Start on specified port (required)
yarn mcp:serve -- --port 3001

# With debug logging
yarn mcp:serve -- --port 3001 --debug
```

### Comparison

| Feature | Dev (`mcp:dev`) | Production (`mcp:serve`) |
|---------|-----------------|-------------------------|
| Port | Default 3001 (`MCP_DEV_PORT`) | **Required** (`--port`) |
| Auth source | `.mcp.json` file | `x-api-key` header per request |
| Permission check | Once at startup | Per request |
| Session tokens | Not required | Optional (for user-level auth) |
| Use case | Claude Code, local dev | Web AI chat, production |

---

## API Discovery Tools

Instead of exposing hundreds of individual API endpoints as tools, the module provides three meta-tools for dynamic API discovery and execution:

| Tool | Description |
|------|-------------|
| `api_discover` | Search for APIs by keyword, module, or HTTP method |
| `api_schema` | Get detailed schema for a specific endpoint |
| `api_execute` | Execute an API call with parameters |

### Example Workflow

1. User asks: "Find all customers in New York"
2. AI calls `api_discover("customers search")`
3. AI calls `api_schema("/api/v1/customers")` to see parameters
4. AI calls `api_execute({ method: "GET", path: "/api/v1/customers", query: { city: "New York" } })`

---

## Frontend Components

In-app AI components live in `@open-mercato/ui/ai` (`<AiAssistantLauncher>`, `<AiChat>`, `<AiChatProvider>`, mutation approval cards).

### Keyboard Shortcuts

| Shortcut | Action |
|----------|--------|
| `Cmd+L` / `Ctrl+L` | Open AI assistant launcher |
| `Cmd+K` / `Ctrl+K` | Open global search |
| `Escape` | Close dialog or cancel streaming |
| `Cmd+Enter` / `Ctrl+Enter` | Submit message |

---

## Module AI Tools

Modules can expose AI tools by creating an `ai-tools.ts` file. These tools are **automatically discovered** by the generator and loaded at MCP server startup - no manual registration required.

### File Location

Create the file at: `src/modules/<module>/ai-tools.ts`

For packages: `packages/<package>/src/modules/<module>/ai-tools.ts`

### Structure

```typescript
import { z } from 'zod'
import type { McpToolContext } from '@open-mercato/ai-assistant'

type AiToolDefinition = {
  name: string                    // Tool name (module_action format, no dots)
  description: string             // Human-readable description
  inputSchema: z.ZodType<any>     // Zod schema for input validation
  requiredFeatures?: string[]     // ACL features required
  handler: (input: any, ctx: McpToolContext) => Promise<unknown>
}

export const aiTools: AiToolDefinition[] = [
  {
    name: 'my_module_action',
    description: 'Description of what this tool does',
    inputSchema: z.object({
      param1: z.string().describe('Description of param1'),
      param2: z.number().optional(),
    }),
    requiredFeatures: ['my_module.action'],
    handler: async (input, ctx) => {
      const service = ctx.container.resolve('myService')
      return { success: true }
    },
  },
]
```

### Auto-Discovery

Tools are automatically discovered when you run the module generator:

```bash
yarn generate
```

This scans all modules for `ai-tools.ts` files and generates `ai-tools.generated.ts` in `.mercato/generated/`.

### Registration Flow

1. Create `ai-tools.ts` in your module
2. Run `yarn generate` (or it runs automatically during `predev`/`prebuild`)
3. Tools are available in the MCP server

**Example**: See `packages/search/src/modules/search/ai-tools.ts` for a complete implementation with search-related tools.

---

## CLI Commands

```bash
# Start development MCP server (for Claude Code)
# Uses API key from .mcp.json, default port 3001
yarn mcp:dev

# Start production MCP server (for web chat)
# Requires --port argument
yarn mcp:serve -- --port 3001

# List all available MCP tools
yarn mercato ai_assistant mcp:list-tools

# List tools with descriptions
yarn mercato ai_assistant mcp:list-tools --verbose

# Extract entity relationship graph
yarn mercato ai_assistant entity-graph
yarn mercato ai_assistant entity-graph --format json
yarn mercato ai_assistant entity-graph --module sales
yarn mercato ai_assistant entity-graph --entity SalesOrder
```

---

## Permissions (ACL)

| Feature ID | Description |
|------------|-------------|
| `ai_assistant.view` | View AI Assistant |
| `ai_assistant.settings.manage` | Manage AI settings |
| `ai_assistant.mcp.serve` | Start MCP Server |
| `ai_assistant.tools.list` | List MCP Tools |
| `ai_assistant.mcp_servers.view` | View MCP server configs |
| `ai_assistant.mcp_servers.manage` | Manage MCP server configs |

---

## Troubleshooting

### Verify Connectivity

```bash
# MCP server health
curl http://localhost:3001/health
# Expected: {"status":"ok","mode":"development","tools":10}
```

### Debug Mode

Enable debug logging:

```bash
MCP_DEBUG=true yarn mcp:dev
```

In the chat UI, click "Debug" in the footer to see tool calls and results.

---

## Directory Structure

```
packages/ai-assistant/
├── src/
│   ├── index.ts                    # Package exports
│   ├── di.ts                       # Dependency injection
│   ├── types.ts                    # Shared types
│   │
│   ├── modules/ai_assistant/
│   │   ├── acl.ts                  # Permission definitions
│   │   ├── cli.ts                  # CLI commands
│   │   │
│   │   ├── lib/
│   │   │   ├── agent-runtime.ts        # Unified agent runtime
│   │   │   ├── model-factory.ts        # Multi-provider model factory
│   │   │   ├── codemode-tools.ts       # Code Mode meta-tools (search + execute)
│   │   │   ├── api-endpoint-index.ts   # OpenAPI parsing + raw spec cache
│   │   │   ├── http-server.ts          # MCP HTTP server
│   │   │   ├── mcp-dev-server.ts       # Development MCP server
│   │   │   ├── mcp-health.ts           # MCP health check helper
│   │   │   └── tool-registry.ts        # Tool registration
│   │   │
│   │   └── api/
│   │       ├── ai/chat/route.ts        # POST /api/ai_assistant/ai/chat handler
│   │       ├── ai/run-object/route.ts  # POST /api/ai_assistant/ai/run-object handler
│   │       └── health/route.ts         # GET /api/ai_assistant/health handler
│   │
└── README.md                       # This file
```

---

## API Routes

| Route | Method | Description |
|-------|--------|-------------|
| `/api/ai_assistant/ai/chat` | POST | Streaming chat with typed AI agents |
| `/api/ai_assistant/ai/run-object` | POST | Structured-output agent execution |
| `/api/ai_assistant/health` | GET | AI assistant + MCP server health status |
| `/api/ai_assistant/tools` | GET | List available MCP tools |
| `/api/ai_assistant/tools/execute` | POST | Execute a specific MCP tool |
| `/api/ai_assistant/settings` | GET/PUT | AI provider & runtime configuration |
| `/api/ai_assistant/mcp-servers` | GET/POST | External MCP server management |

---

## MCP Session Tokens

External MCP HTTP clients acting on behalf of a user authenticate with `x-api-key` plus a short-lived session token (2-hour TTL) issued via `/api/ai_assistant/session-key`:

1. Client mints a session token (`sess_...`) for the authenticated user
2. Each MCP tool call passes `_sessionToken` (and optionally `x-om-session-token` for filtered `tools/list`)
3. The MCP server resolves user permissions from the session token
4. After 2 hours of inactivity, the token expires; if tenant encryption is unavailable, calls return `ENCRYPTION_UNAVAILABLE`
