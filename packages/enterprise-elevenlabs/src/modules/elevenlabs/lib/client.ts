import { z } from 'zod'

/**
 * The single module that talks to the ElevenLabs HTTP API. Server-side only: the API key comes from
 * the integration credentials service on every call and is never logged or returned. Responses are
 * parsed tolerantly — known fields are validated, unknown fields pass through untouched — so an
 * additive ElevenLabs API change never breaks a binding.
 */

export const ELEVENLABS_API_KEY_HEADER = 'xi-api-key'
const DEFAULT_TIMEOUT_MS = 15_000

export type ElevenLabsApiErrorCode =
  | 'unauthorized'
  | 'forbidden'
  | 'not_found'
  | 'conflict'
  | 'rate_limited'
  | 'invalid_request'
  | 'upstream_error'
  | 'network_error'
  | 'timeout'
  | 'invalid_response'

const ELEVENLABS_API_ERROR_BRAND = Symbol.for('open-mercato.elevenlabs.api-error')

export class ElevenLabsApiError extends Error {
  readonly [ELEVENLABS_API_ERROR_BRAND] = true
  readonly code: ElevenLabsApiErrorCode
  readonly status: number | null
  readonly retryAfterSeconds: number | null
  /** ElevenLabs' own machine code from the error body (e.g. `webhook_in_use`), when present. */
  readonly detailCode: string | null

  constructor(params: {
    code: ElevenLabsApiErrorCode
    status: number | null
    message: string
    retryAfterSeconds?: number | null
    detailCode?: string | null
  }) {
    super(params.message)
    this.name = 'ElevenLabsApiError'
    this.code = params.code
    this.status = params.status
    this.retryAfterSeconds = params.retryAfterSeconds ?? null
    this.detailCode = params.detailCode ?? null
  }
}

export function isElevenLabsApiError(error: unknown): error is ElevenLabsApiError {
  if (error instanceof ElevenLabsApiError) return true
  return typeof error === 'object' && error !== null
    && (error as Record<PropertyKey, unknown>)[ELEVENLABS_API_ERROR_BRAND] === true
}

const nullableString = z.string().nullable().optional()
const nullableNumber = z.number().nullable().optional()

export const remoteAgentSummarySchema = z
  .object({
    agent_id: z.string().min(1),
    name: z.string().nullable().optional(),
    voice_id: nullableString,
    tags: z.array(z.string()).nullable().optional(),
    created_at_unix_secs: nullableNumber,
    last_call_time_unix_secs: nullableNumber,
    archived: z.boolean().nullable().optional(),
  })
  .loose()
export type RemoteAgentSummary = z.infer<typeof remoteAgentSummarySchema>

export const remoteAgentListSchema = z
  .object({
    agents: z.array(remoteAgentSummarySchema),
    next_cursor: nullableString,
    has_more: z.boolean().nullable().optional(),
  })
  .loose()

const promptSchema = z
  .object({
    prompt: nullableString,
    llm: nullableString,
    tool_ids: z.array(z.string()).nullable().optional(),
    knowledge_base: z.array(z.unknown()).nullable().optional(),
  })
  .loose()

export const remoteAgentSchema = z
  .object({
    agent_id: z.string().min(1),
    name: z.string().nullable().optional(),
    conversation_config: z
      .object({
        agent: z
          .object({
            first_message: nullableString,
            language: nullableString,
            prompt: promptSchema.nullable().optional(),
          })
          .loose()
          .nullable()
          .optional(),
        tts: z.object({ voice_id: nullableString }).loose().nullable().optional(),
        conversation: z.object({ max_duration_seconds: nullableNumber }).loose().nullable().optional(),
      })
      .loose()
      .nullable()
      .optional(),
    platform_settings: z.record(z.string(), z.unknown()).nullable().optional(),
    metadata: z
      .object({
        created_at_unix_secs: nullableNumber,
        updated_at_unix_secs: nullableNumber,
      })
      .loose()
      .nullable()
      .optional(),
    version_id: nullableString,
    branch_id: nullableString,
    tags: z.array(z.string()).nullable().optional(),
  })
  .loose()
export type RemoteAgent = z.infer<typeof remoteAgentSchema>

export const remoteToolSchema = z
  .object({
    id: z.string().min(1),
    tool_config: z
      .object({
        type: nullableString,
        name: nullableString,
        description: nullableString,
      })
      .loose(),
  })
  .loose()
export type RemoteTool = z.infer<typeof remoteToolSchema>

const remoteToolListSchema = z.object({ tools: z.array(remoteToolSchema) }).loose()

const workspaceWebhookCreatedSchema = z
  .object({
    webhook_id: z.string().min(1),
    webhook_secret: z.string().min(1),
  })
  .loose()

const conversationTokenSchema = z
  .object({
    token: z.string().min(1),
    conversation_id: nullableString,
  })
  .loose()

export const remoteConversationSchema = z
  .object({
    conversation_id: z.string().min(1),
    agent_id: nullableString,
    status: nullableString,
    transcript: z.array(z.unknown()).nullable().optional(),
    metadata: z.record(z.string(), z.unknown()).nullable().optional(),
    analysis: z.record(z.string(), z.unknown()).nullable().optional(),
  })
  .loose()
export type RemoteConversation = z.infer<typeof remoteConversationSchema>

/** Webhook tool definition as provisioned by OM. Unknown keys are forwarded as-is. */
export type RemoteWebhookToolConfig = {
  type: 'webhook'
  name: string
  description: string
  response_timeout_secs: number
  tool_error_handling_mode?: 'auto' | 'summarized' | 'passthrough' | 'hide'
  api_schema: {
    url: string
    method: 'POST'
    request_headers: Record<string, string>
    request_body_schema: Record<string, unknown>
  }
}

export type ElevenLabsFetch = (input: string, init: RequestInit) => Promise<Response>

export type ElevenLabsClientConfig = {
  apiKey: string
  baseUrl: string
  fetchImpl?: ElevenLabsFetch
  timeoutMs?: number
}

export type ListAgentsInput = {
  search?: string | null
  cursor?: string | null
  pageSize?: number
}

export type ListAgentsResult = {
  agents: RemoteAgentSummary[]
  nextCursor: string | null
  hasMore: boolean
}

export type BranchOptions = { branchId?: string | null }

export type ElevenLabsClient = {
  listAgents(input?: ListAgentsInput): Promise<ListAgentsResult>
  getAgent(agentId: string, options?: BranchOptions): Promise<RemoteAgent>
  patchAgent(agentId: string, patch: Record<string, unknown>, options?: BranchOptions): Promise<RemoteAgent>
  listTools(): Promise<RemoteTool[]>
  createTool(toolConfig: RemoteWebhookToolConfig): Promise<RemoteTool>
  updateTool(toolId: string, toolConfig: RemoteWebhookToolConfig): Promise<RemoteTool>
  deleteTool(toolId: string): Promise<void>
  createWorkspaceWebhook(input: { name: string; webhookUrl: string }): Promise<{ webhookId: string; webhookSecret: string }>
  deleteWorkspaceWebhook(webhookId: string): Promise<void>
  getConversationToken(agentId: string, options?: BranchOptions): Promise<{ token: string; conversationId: string | null }>
  getConversation(conversationId: string): Promise<RemoteConversation>
}

function statusToCode(status: number): ElevenLabsApiErrorCode {
  if (status === 401) return 'unauthorized'
  if (status === 403) return 'forbidden'
  if (status === 404) return 'not_found'
  if (status === 409) return 'conflict'
  if (status === 429) return 'rate_limited'
  if (status >= 400 && status < 500) return 'invalid_request'
  return 'upstream_error'
}

function parseRetryAfter(value: string | null): number | null {
  if (!value) return null
  const seconds = Number(value)
  if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds)
  const date = Date.parse(value)
  if (Number.isNaN(date)) return null
  return Math.max(0, Math.ceil((date - Date.now()) / 1000))
}

function readDetailCode(body: unknown): string | null {
  if (!body || typeof body !== 'object') return null
  const detail = (body as Record<string, unknown>).detail
  if (detail && typeof detail === 'object' && !Array.isArray(detail)) {
    const status = (detail as Record<string, unknown>).status
    if (typeof status === 'string' && status.trim()) return status.trim()
    const code = (detail as Record<string, unknown>).code
    if (typeof code === 'string' && code.trim()) return code.trim()
  }
  return null
}

async function readJsonBody(response: Response): Promise<unknown> {
  const text = await response.text()
  if (!text) return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

function encodeSegment(value: string): string {
  const trimmed = value.trim()
  if (!trimmed) {
    throw new ElevenLabsApiError({ code: 'invalid_request', status: null, message: '[internal] Empty ElevenLabs path segment' })
  }
  return encodeURIComponent(trimmed)
}

export function createElevenLabsClient(config: ElevenLabsClientConfig): ElevenLabsClient {
  const apiKey = config.apiKey?.trim()
  if (!apiKey) {
    throw new ElevenLabsApiError({ code: 'unauthorized', status: null, message: '[internal] ElevenLabs API key is not configured' })
  }
  const baseUrl = config.baseUrl.replace(/\/+$/, '')
  const fetchImpl: ElevenLabsFetch = config.fetchImpl ?? ((input, init) => fetch(input, init))
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS

  async function request<T>(
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    path: string,
    options: { query?: Record<string, string | number | null | undefined>; body?: unknown; schema?: z.ZodType<T> } = {},
  ): Promise<T> {
    const url = new URL(`${baseUrl}${path}`)
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value === null || value === undefined || value === '') continue
      url.searchParams.set(key, String(value))
    }
    const headers: Record<string, string> = { [ELEVENLABS_API_KEY_HEADER]: apiKey, accept: 'application/json' }
    if (options.body !== undefined) headers['content-type'] = 'application/json'

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    let response: Response
    try {
      response = await fetchImpl(url.toString(), {
        method,
        headers,
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        signal: controller.signal,
      })
    } catch (error) {
      const aborted = error instanceof Error && error.name === 'AbortError'
      throw new ElevenLabsApiError({
        code: aborted ? 'timeout' : 'network_error',
        status: null,
        message: aborted ? `ElevenLabs request timed out (${method} ${path})` : `ElevenLabs request failed (${method} ${path})`,
      })
    } finally {
      clearTimeout(timer)
    }

    const body = await readJsonBody(response)
    if (!response.ok) {
      throw new ElevenLabsApiError({
        code: statusToCode(response.status),
        status: response.status,
        message: `ElevenLabs responded ${response.status} (${method} ${path})`,
        retryAfterSeconds: response.status === 429 ? parseRetryAfter(response.headers.get('retry-after')) : null,
        detailCode: readDetailCode(body),
      })
    }
    if (!options.schema) return undefined as T
    const parsed = options.schema.safeParse(body)
    if (!parsed.success) {
      throw new ElevenLabsApiError({
        code: 'invalid_response',
        status: response.status,
        message: `ElevenLabs returned an unexpected payload (${method} ${path})`,
      })
    }
    return parsed.data
  }

  return {
    async listAgents(input = {}) {
      const pageSize = Math.min(100, Math.max(1, Math.trunc(input.pageSize ?? 30)))
      const result = await request('GET', '/v1/convai/agents', {
        query: { page_size: pageSize, search: input.search?.trim() || null, cursor: input.cursor ?? null },
        schema: remoteAgentListSchema,
      })
      return {
        agents: result.agents,
        nextCursor: result.next_cursor ?? null,
        hasMore: result.has_more === true,
      }
    },
    getAgent(agentId, options = {}) {
      return request('GET', `/v1/convai/agents/${encodeSegment(agentId)}`, {
        query: { branch_id: options.branchId ?? null },
        schema: remoteAgentSchema,
      })
    },
    patchAgent(agentId, patch, options = {}) {
      return request('PATCH', `/v1/convai/agents/${encodeSegment(agentId)}`, {
        query: { branch_id: options.branchId ?? null },
        body: patch,
        schema: remoteAgentSchema,
      })
    },
    async listTools() {
      const result = await request('GET', '/v1/convai/tools', { schema: remoteToolListSchema })
      return result.tools
    },
    createTool(toolConfig) {
      return request('POST', '/v1/convai/tools', { body: { tool_config: toolConfig }, schema: remoteToolSchema })
    },
    updateTool(toolId, toolConfig) {
      return request('PATCH', `/v1/convai/tools/${encodeSegment(toolId)}`, {
        body: { tool_config: toolConfig },
        schema: remoteToolSchema,
      })
    },
    async deleteTool(toolId) {
      await request('DELETE', `/v1/convai/tools/${encodeSegment(toolId)}`)
    },
    async createWorkspaceWebhook(input) {
      const result = await request('POST', '/v1/workspace/webhooks', {
        body: { settings: { auth_type: 'hmac', name: input.name, webhook_url: input.webhookUrl } },
        schema: workspaceWebhookCreatedSchema,
      })
      return { webhookId: result.webhook_id, webhookSecret: result.webhook_secret }
    },
    async deleteWorkspaceWebhook(webhookId) {
      await request('DELETE', `/v1/workspace/webhooks/${encodeSegment(webhookId)}`)
    },
    async getConversationToken(agentId, options = {}) {
      const result = await request('GET', '/v1/convai/conversation/token', {
        query: { agent_id: agentId.trim(), branch_id: options.branchId ?? null },
        schema: conversationTokenSchema,
      })
      return { token: result.token, conversationId: result.conversation_id ?? null }
    },
    getConversation(conversationId) {
      return request('GET', `/v1/convai/conversations/${encodeSegment(conversationId)}`, {
        schema: remoteConversationSchema,
      })
    },
  }
}
