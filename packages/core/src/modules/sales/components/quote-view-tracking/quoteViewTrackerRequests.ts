import { apiCall, type ApiCallResult } from '@open-mercato/ui/backend/utils/apiCall'
import type { QuoteViewTrackingRefetchResult } from './types'

type StartResponse = { viewId?: unknown; secret?: unknown; pulseSeconds?: unknown }
type PulseResponse = { accepted?: unknown }

export type QuoteViewStartOutcome =
  | { kind: 'started'; viewId: string; secret: string; pulseSeconds: unknown }
  | { kind: 'malformed' }
  | { kind: 'not_tracked' }
  | { kind: 'invalid_link' }
  | { kind: 'retry_later' }
  | { kind: 'failed' }

export type QuoteViewPulseOutcome = 'accepted' | 'rejected' | 'ignored'

export type QuoteViewObjectionOutcome = { status: number; viaObjectionRoute: boolean }

export type QuoteViewObjectionInput = {
  baseUrl: string
  visitId: string | null
  secret: string | null
  objectionUrl: string
  objectionBody: Record<string, unknown>
}

export const QUOTE_VIEW_REQUEST_TIMEOUT_MS = 10_000

const TRACKING_REQUEST_HEADERS = {
  'content-type': 'application/json',
  'x-om-forbidden-redirect': '0',
  'x-om-unauthorized-redirect': '0',
} as const

function createRequestTimeout(keepalive: boolean): { signal?: AbortSignal; clear: () => void } {
  if (keepalive || typeof AbortController === 'undefined') return { clear: () => undefined }
  const controller = new AbortController()
  const timeoutId = setTimeout(() => controller.abort(), QUOTE_VIEW_REQUEST_TIMEOUT_MS)
  return { signal: controller.signal, clear: () => clearTimeout(timeoutId) }
}

async function postTracking<TResult>(
  url: string,
  body: Record<string, unknown>,
  keepalive = false,
): Promise<ApiCallResult<TResult> | null> {
  const timeout = createRequestTimeout(keepalive)
  try {
    return await apiCall<TResult>(url, {
      method: 'POST',
      headers: TRACKING_REQUEST_HEADERS,
      body: JSON.stringify(body),
      credentials: 'same-origin',
      referrerPolicy: 'no-referrer',
      keepalive,
      ...(timeout.signal ? { signal: timeout.signal } : {}),
    })
  } catch {
    return null
  } finally {
    timeout.clear()
  }
}

function visitUrl(baseUrl: string, visitId: string, action: 'pulse' | 'discard'): string {
  return `${baseUrl}/${encodeURIComponent(visitId)}/${action}`
}

export async function requestQuoteViewStart(url: string, body: Record<string, unknown>): Promise<QuoteViewStartOutcome> {
  const response = await postTracking<StartResponse>(url, body)
  const status = response?.status ?? 0
  if (status === 201) {
    const viewId = response?.result?.viewId
    const secret = response?.result?.secret
    if (typeof viewId !== 'string' || typeof secret !== 'string') return { kind: 'malformed' }
    return { kind: 'started', viewId, secret, pulseSeconds: response?.result?.pulseSeconds }
  }
  if (status === 204) return { kind: 'not_tracked' }
  if (status === 404) return { kind: 'invalid_link' }
  if (status === 429 || status === 0) return { kind: 'retry_later' }
  return { kind: 'failed' }
}

export async function requestQuoteViewPulse(
  baseUrl: string,
  visitId: string,
  body: Record<string, unknown>,
  final: boolean,
): Promise<QuoteViewPulseOutcome> {
  const response = await postTracking<PulseResponse>(visitUrl(baseUrl, visitId, 'pulse'), body, final)
  if (!response || response.status !== 200) return 'ignored'
  if (response.result?.accepted === true) return 'accepted'
  if (response.result?.accepted === false) return 'rejected'
  return 'ignored'
}

export async function requestQuoteViewDiscard(baseUrl: string, visitId: string, secret: string): Promise<number> {
  const response = await postTracking<null>(visitUrl(baseUrl, visitId, 'discard'), { secret })
  return response?.status ?? 0
}

export async function requestQuoteViewObjection(url: string, body: Record<string, unknown>): Promise<number> {
  const response = await postTracking<null>(url, body)
  return response?.status ?? 0
}

export async function submitQuoteViewObjection(input: QuoteViewObjectionInput): Promise<QuoteViewObjectionOutcome> {
  if (input.visitId && input.secret) {
    const discardStatus = await requestQuoteViewDiscard(input.baseUrl, input.visitId, input.secret)
    if (discardStatus !== 404) return { status: discardStatus, viaObjectionRoute: false }
  }
  const status = await requestQuoteViewObjection(input.objectionUrl, input.objectionBody)
  return { status, viaObjectionRoute: true }
}

export async function refetchQuoteViewTracking(
  refetchViewTracking: () => Promise<QuoteViewTrackingRefetchResult>,
): Promise<QuoteViewTrackingRefetchResult> {
  try {
    return await refetchViewTracking()
  } catch {
    return { status: 'error' }
  }
}
