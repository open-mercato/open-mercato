import { fetchWithTimeout, FetchTimeoutError } from '@open-mercato/shared/lib/http/fetchWithTimeout'
import {
  BotAuthError,
  getBotAccessToken,
  invalidateBotAccessToken,
  type BotAuthCredentials,
  type BotAuthScope,
} from './bot-auth'
import { normalizeServiceUrl } from './service-url'
import { fakeConnectorSend, isTeamsFakeConnectorEnabled } from './fake-connector'

const SEND_TIMEOUT_MS = 15_000
const MAX_RETRY_AFTER_MS = 60 * 60 * 1000
const MAX_ERROR_BODY_CHARS = 4096
const BLOCKED_CODES = ['MessageWritesBlocked', 'ConversationBlockedByUser', 'BotNotInConversationRoster']

/**
 * - `blocked`: the user blocked/uninstalled the bot or the conversation is gone (403 MessageWritesBlocked,
 *   404). Fail the delivery and mark the link `blocked`.
 * - `retryable`: 412/429/5xx, timeouts, network errors, transient token failures. Retry with backoff,
 *   honoring `retryAfterMs` when set.
 * - `permanent`: every other failure (401, 413, other 4xx, redirects, bad credentials, rejected serviceUrl).
 */
export type ConnectorErrorCategory = 'blocked' | 'retryable' | 'permanent'

export type ConnectorErrorReason =
  | 'message_writes_blocked'
  | 'conversation_not_found'
  | 'throttled'
  | 'server_error'
  | 'network'
  | 'timeout'
  | 'unauthorized'
  | 'forbidden'
  | 'payload_too_large'
  | 'redirect'
  | 'client_error'
  | 'auth_failed'
  | 'invalid_service_url'

export class ConnectorError extends Error {
  readonly status: number
  readonly category: ConnectorErrorCategory
  readonly reason: ConnectorErrorReason
  readonly code: string | null
  readonly retryAfterMs: number | null
  constructor(input: {
    status: number
    category: ConnectorErrorCategory
    reason: ConnectorErrorReason
    code?: string | null
    retryAfterMs?: number | null
  }) {
    super(`[internal] Teams connector ${input.reason} (HTTP ${input.status}${input.code ? ` ${input.code}` : ''})`)
    this.name = 'ConnectorError'
    this.status = input.status
    this.category = input.category
    this.reason = input.reason
    this.code = input.code ?? null
    this.retryAfterMs = input.retryAfterMs ?? null
  }
}

/** `Retry-After` as delta-seconds or HTTP-date, clamped to [0, 1h]. */
export function parseRetryAfterMs(value: string | null | undefined, now: number = Date.now()): number | null {
  if (!value) return null
  const trimmed = value.trim()
  let ms: number
  if (/^\d+$/.test(trimmed)) {
    ms = Number(trimmed) * 1000
  } else {
    if (!/GMT$/i.test(trimmed)) return null
    const date = Date.parse(trimmed)
    if (Number.isNaN(date)) return null
    ms = date - now
  }
  return Math.min(Math.max(ms, 0), MAX_RETRY_AFTER_MS)
}

async function readErrorCode(response: Response): Promise<string | null> {
  let text: string
  try {
    text = (await response.text()).slice(0, MAX_ERROR_BODY_CHARS)
  } catch {
    return null
  }
  const blocked = BLOCKED_CODES.find((code) => text.includes(code))
  if (blocked) return blocked
  try {
    const body = JSON.parse(text) as { error?: { code?: unknown } }
    return typeof body.error?.code === 'string' ? body.error.code.slice(0, 64) : null
  } catch {
    return null
  }
}

export async function mapConnectorResponseError(response: Response): Promise<ConnectorError> {
  const status = response.status
  const code = await readErrorCode(response)
  const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'))
  if (status >= 300 && status < 400) return new ConnectorError({ status, category: 'permanent', reason: 'redirect', code })
  if (status === 403 && code && BLOCKED_CODES.includes(code)) {
    return new ConnectorError({ status, category: 'blocked', reason: 'message_writes_blocked', code })
  }
  if (status === 404) return new ConnectorError({ status, category: 'blocked', reason: 'conversation_not_found', code })
  if (status === 429 || status === 412) {
    return new ConnectorError({ status, category: 'retryable', reason: 'throttled', code, retryAfterMs })
  }
  if (status >= 500) return new ConnectorError({ status, category: 'retryable', reason: 'server_error', code, retryAfterMs })
  if (status === 401) return new ConnectorError({ status, category: 'permanent', reason: 'unauthorized', code })
  if (status === 403) return new ConnectorError({ status, category: 'permanent', reason: 'forbidden', code })
  if (status === 413) return new ConnectorError({ status, category: 'permanent', reason: 'payload_too_large', code })
  return new ConnectorError({ status, category: 'permanent', reason: 'client_error', code })
}

export type SendActivityInput = {
  credentials: BotAuthCredentials
  scope?: BotAuthScope
  serviceUrl: string
  conversationId: string
  activity: Record<string, unknown>
}

export type SendActivityResult = { activityId: string | null }

/**
 * Sends a proactive activity into an existing conversation (`POST {serviceUrl}/v3/conversations/{id}/activities`).
 * The serviceUrl is re-validated against the allowlist on every call and redirects are never followed.
 * Throws {@link ConnectorError} on any failure.
 */
export async function sendActivity(input: SendActivityInput): Promise<SendActivityResult> {
  const serviceUrl = normalizeServiceUrl(input.serviceUrl)
  if (!serviceUrl) throw new ConnectorError({ status: 0, category: 'permanent', reason: 'invalid_service_url' })
  if (!input.conversationId) throw new ConnectorError({ status: 0, category: 'permanent', reason: 'conversation_not_found' })
  const url = `${serviceUrl}/v3/conversations/${encodeURIComponent(input.conversationId)}/activities`
  const scope = input.scope ?? {}

  let response: Response
  if (isTeamsFakeConnectorEnabled()) {
    response = fakeConnectorSend(serviceUrl, input.conversationId, input.activity)
  } else {
    let token: string
    try {
      token = await getBotAccessToken(input.credentials, scope)
    } catch (error) {
      if (error instanceof BotAuthError) {
        const category: ConnectorErrorCategory = error.kind === 'invalid_credentials' ? 'permanent' : 'retryable'
        throw new ConnectorError({ status: error.status, category, reason: 'auth_failed', code: error.code })
      }
      throw new ConnectorError({ status: 0, category: 'retryable', reason: 'auth_failed' })
    }
    try {
      response = await fetchWithTimeout(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(input.activity),
        redirect: 'manual',
        timeoutMs: SEND_TIMEOUT_MS,
      })
    } catch (error) {
      const reason: ConnectorErrorReason = error instanceof FetchTimeoutError ? 'timeout' : 'network'
      throw new ConnectorError({ status: 0, category: 'retryable', reason })
    }
  }

  if (!response.ok) {
    const error = await mapConnectorResponseError(response)
    if (error.status === 401) invalidateBotAccessToken(input.credentials, scope)
    throw error
  }
  try {
    const body = (await response.json()) as { id?: unknown }
    return { activityId: typeof body.id === 'string' ? body.id : null }
  } catch {
    return { activityId: null }
  }
}
