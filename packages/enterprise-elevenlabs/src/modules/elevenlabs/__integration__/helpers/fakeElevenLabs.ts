import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { APIRequestContext } from '@playwright/test'
import { apiRequest } from '@open-mercato/core/helpers/integration/api'

export type FakeRequest = { method: string; path: string; query: Record<string, string>; body: unknown; apiKey: string | null }

type FakeAgent = Record<string, unknown> & { agent_id: string }

/**
 * In-process stand-in for the ElevenLabs API. The app reaches it through the `testApiBaseUrl`
 * credential, which the module honours only under the integration runner and only for loopback
 * hosts. No request ever leaves the machine.
 */
export type FakeElevenLabs = {
  baseUrl: string
  requests: FakeRequest[]
  agents: Map<string, FakeAgent>
  tools: Map<string, Record<string, unknown>>
  webhooks: Map<string, Record<string, unknown>>
  /** Bodies served by `GET /v1/convai/conversations/{id}` (post-call worker re-fetch and fallback). */
  conversations: Map<string, Record<string, unknown>>
  expectedApiKey: string
  close: () => Promise<void>
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(body === undefined ? '' : JSON.stringify(body))
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk as Buffer)
  const text = Buffer.concat(chunks).toString('utf8')
  if (!text) return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function deepMerge(target: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = { ...target }
  for (const [key, value] of Object.entries(patch)) {
    result[key] = isRecord(value) && isRecord(result[key]) ? deepMerge(result[key] as Record<string, unknown>, value) : value
  }
  return result
}

export function buildFakeAgent(agentId: string, name: string, versionId = 'v1'): FakeAgent {
  return {
    agent_id: agentId,
    name,
    version_id: versionId,
    conversation_config: {
      agent: { first_message: 'Hello', language: 'en', prompt: { prompt: 'You help customers.', llm: 'gemini-2.0-flash', tool_ids: [] } },
      tts: { voice_id: 'voice_qa' },
      conversation: { max_duration_seconds: 900 },
    },
    platform_settings: {
      auth: { enable_auth: false },
      overrides: { conversation_config_override: { agent: { first_message: true } } },
    },
    metadata: { created_at_unix_secs: 1_765_000_000, updated_at_unix_secs: 1_765_000_000 },
  }
}

export async function startFakeElevenLabs(options: { expectedApiKey: string; agents: FakeAgent[] }): Promise<FakeElevenLabs> {
  const requests: FakeRequest[] = []
  const agents = new Map(options.agents.map((agent) => [agent.agent_id, agent]))
  const tools = new Map<string, Record<string, unknown>>()
  const webhooks = new Map<string, Record<string, unknown>>()
  const conversations = new Map<string, Record<string, unknown>>()
  let counter = 0

  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const body = await readBody(req)
    const apiKey = typeof req.headers['xi-api-key'] === 'string' ? req.headers['xi-api-key'] : null
    requests.push({ method: req.method ?? 'GET', path: url.pathname, query: Object.fromEntries(url.searchParams), body, apiKey })
    if (apiKey !== options.expectedApiKey) return sendJson(res, 401, { detail: { status: 'invalid_api_key' } })

    const segments = url.pathname.split('/').filter(Boolean)
    if (url.pathname === '/v1/convai/agents' && req.method === 'GET') {
      const search = (url.searchParams.get('search') ?? '').toLowerCase()
      const list = [...agents.values()]
        .filter((agent) => !search || String(agent.name ?? '').toLowerCase().includes(search))
        .map((agent) => ({ agent_id: agent.agent_id, name: agent.name, tags: [], created_at_unix_secs: 1_765_000_000 }))
      return sendJson(res, 200, { agents: list, has_more: false, next_cursor: null })
    }
    if (segments[0] === 'v1' && segments[1] === 'convai' && segments[2] === 'agents' && segments[3]) {
      const agent = agents.get(decodeURIComponent(segments[3]))
      if (!agent) return sendJson(res, 404, { detail: { status: 'agent_not_found' } })
      if (req.method === 'GET') return sendJson(res, 200, agent)
      if (req.method === 'PATCH' && isRecord(body)) {
        counter += 1
        const next: FakeAgent = { ...deepMerge(agent, body), agent_id: agent.agent_id, version_id: `v_patched_${counter}` }
        agents.set(agent.agent_id, next)
        return sendJson(res, 200, next)
      }
    }
    if (url.pathname === '/v1/convai/tools' && req.method === 'POST' && isRecord(body)) {
      counter += 1
      const id = `tool_qa_${counter}`
      tools.set(id, { id, tool_config: body.tool_config })
      return sendJson(res, 200, tools.get(id))
    }
    if (segments[2] === 'tools' && segments[3]) {
      const id = decodeURIComponent(segments[3])
      if (!tools.has(id)) return sendJson(res, 404, {})
      if (req.method === 'DELETE') {
        tools.delete(id)
        return sendJson(res, 200, {})
      }
      if (req.method === 'PATCH' && isRecord(body)) {
        tools.set(id, { id, tool_config: body.tool_config })
        return sendJson(res, 200, tools.get(id))
      }
    }
    if (url.pathname === '/v1/convai/conversation/token' && req.method === 'GET') {
      const agentId = url.searchParams.get('agent_id') ?? ''
      if (!agents.has(agentId)) return sendJson(res, 404, { detail: { status: 'agent_not_found' } })
      counter += 1
      return sendJson(res, 200, { token: `conv_token_qa_${counter}`, conversation_id: `conv_qa_${Date.now()}_${counter}` })
    }
    if (segments[2] === 'conversations' && segments[3] && req.method === 'GET') {
      const conversation = conversations.get(decodeURIComponent(segments[3]))
      if (!conversation) return sendJson(res, 404, { detail: { status: 'conversation_not_found' } })
      return sendJson(res, 200, conversation)
    }
    if (url.pathname === '/v1/workspace/webhooks' && req.method === 'POST') {
      counter += 1
      const id = `wh_qa_${counter}`
      webhooks.set(id, { id, settings: isRecord(body) ? body.settings : null })
      return sendJson(res, 200, { webhook_id: id, webhook_secret: `whsec_qa_${counter}` })
    }
    return sendJson(res, 404, { detail: { status: 'not_found' } })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    agents,
    tools,
    webhooks,
    conversations,
    expectedApiKey: options.expectedApiKey,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

export async function configureElevenLabs(
  request: APIRequestContext,
  token: string,
  credentials: Record<string, string | null>,
): Promise<void> {
  const saved = await apiRequest(request, 'PUT', '/api/integrations/elevenlabs/credentials', { token, data: { credentials } })
  if (!saved.ok()) throw new Error(`[internal] saving ElevenLabs credentials failed: ${saved.status()}`)
  const enabled = await apiRequest(request, 'PUT', '/api/integrations/elevenlabs/state', { token, data: { isEnabled: true } })
  if (!enabled.ok()) throw new Error(`[internal] enabling ElevenLabs failed: ${enabled.status()}`)
}

export async function resetElevenLabs(request: APIRequestContext, token: string): Promise<void> {
  await apiRequest(request, 'PUT', '/api/integrations/elevenlabs/credentials', {
    token,
    data: { credentials: { apiKey: null, region: 'default', postCallWebhookSecret: null, toolSecret: null, testApiBaseUrl: null } },
  }).catch(() => undefined)
  await apiRequest(request, 'PUT', '/api/integrations/elevenlabs/state', { token, data: { isEnabled: false } }).catch(() => undefined)
}
