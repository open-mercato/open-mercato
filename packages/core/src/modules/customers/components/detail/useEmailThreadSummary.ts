'use client'

import * as React from 'react'
import { apiCallOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import type { GuardedMutationRunner } from './hooks/useInteractionMutations'

const logger = createLogger('customers')

const SENTIMENTS = ['positive', 'neutral', 'negative'] as const
const REFUSAL_REASONS = ['unavailable', 'forbidden', 'empty', 'busy', 'failed'] as const

export type EmailThreadSentiment = (typeof SENTIMENTS)[number]

type EmailThreadSummaryServerRefusal = (typeof REFUSAL_REASONS)[number]

export type EmailThreadSummaryRefusal = EmailThreadSummaryServerRefusal | 'rateLimited'

export type EmailThreadSummary = {
  summary: string
  sentiment: EmailThreadSentiment
  messageCount: number
  generatedAt: string | null
  cached: boolean
}

export type UseEmailThreadSummaryOptions = {
  runMutation?: GuardedMutationRunner
}

export type UseEmailThreadSummaryResult = {
  showSummary: boolean
  loading: boolean
  summary: EmailThreadSummary | null
  refusal: EmailThreadSummaryRefusal | null
  toggle: () => void
}

type EmailThreadSummaryOutcome =
  | { ok: true; summary: EmailThreadSummary }
  | { ok: false; reason: EmailThreadSummaryRefusal }

const FAILED_OUTCOME: EmailThreadSummaryOutcome = { ok: false, reason: 'failed' }
const RATE_LIMITED_OUTCOME: EmailThreadSummaryOutcome = { ok: false, reason: 'rateLimited' }
const RATE_LIMITED_STATUS = 429
const EXPECTED_REJECTION_STATUSES: ReadonlySet<number> = new Set([401, 403, 404, 409, 422, 423, RATE_LIMITED_STATUS])
const MAX_REPORTED_KEYS = 10
const MAX_REPORTED_KEY_LENGTH = 32

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isSentiment(value: unknown): value is EmailThreadSentiment {
  return typeof value === 'string' && SENTIMENTS.some((sentiment) => sentiment === value)
}

function isRefusalReason(value: unknown): value is EmailThreadSummaryServerRefusal {
  return typeof value === 'string' && REFUSAL_REASONS.some((reason) => reason === value)
}

export function buildEmailThreadSummaryPath(interactionId: string): string {
  return `/api/customers/interactions/${encodeURIComponent(interactionId)}/thread-summary`
}

export type EmailThreadSummaryParseResult =
  | EmailThreadSummaryOutcome
  | { ok: false; reason: 'failed'; malformed: true }

const MALFORMED_RESULT: EmailThreadSummaryParseResult = { ok: false, reason: 'failed', malformed: true }

export function parseEmailThreadSummaryResponse(payload: unknown): EmailThreadSummaryParseResult {
  if (!isRecord(payload)) return MALFORMED_RESULT
  if (payload.ok === false) {
    return isRefusalReason(payload.reason) ? { ok: false, reason: payload.reason } : MALFORMED_RESULT
  }
  if (payload.ok !== true) return MALFORMED_RESULT
  const { summary, sentiment, messageCount, generatedAt, cached } = payload
  if (typeof summary !== 'string' || summary.trim().length === 0) return MALFORMED_RESULT
  if (!isSentiment(sentiment)) return MALFORMED_RESULT
  if (typeof messageCount !== 'number' || !Number.isFinite(messageCount)) return MALFORMED_RESULT
  return {
    ok: true,
    summary: {
      summary,
      sentiment,
      messageCount,
      generatedAt: typeof generatedAt === 'string' ? generatedAt : null,
      cached: cached === true,
    },
  }
}

type PayloadShape = { payloadType: string; keyCount: number; keys: string[]; okType: string }

function describePayloadShape(payload: unknown): PayloadShape {
  if (!isRecord(payload)) {
    return {
      payloadType: payload === null ? 'null' : Array.isArray(payload) ? 'array' : typeof payload,
      keyCount: 0,
      keys: [],
      okType: 'undefined',
    }
  }
  const allKeys = Object.keys(payload).sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
  return {
    payloadType: 'object',
    keyCount: allKeys.length,
    keys: allKeys
      .slice(0, MAX_REPORTED_KEYS)
      .map((key) => Array.from(key).slice(0, MAX_REPORTED_KEY_LENGTH).join('')),
    okType: typeof payload.ok,
  }
}

function reportMalformedResponse(interactionId: string, payload: unknown): void {
  const shape = describePayloadShape(payload)
  logger.warn('Email thread summary response was malformed', {
    component: 'useEmailThreadSummary',
    interactionId,
    ...shape,
  })
  reportTelemetryError(new Error('[internal] email_thread_summary_malformed_response'), {
    module: 'customers',
    code: 'customers.email_thread_summary_malformed_response',
    attributes: {
      interactionId,
      payloadType: shape.payloadType,
      keyCount: shape.keyCount,
      keys: shape.keys.join(','),
      okType: shape.okType,
    },
  })
}

function readErrorStatus(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null || !('status' in error)) return undefined
  return typeof error.status === 'number' ? error.status : undefined
}

function readErrorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined
  return typeof error.code === 'string' ? error.code : undefined
}

function isExpectedRejection(status: number | undefined): boolean {
  return status !== undefined && EXPECTED_REJECTION_STATUSES.has(status)
}

function isSummaryRateLimit(error: unknown, status: number | undefined): boolean {
  return status === RATE_LIMITED_STATUS && readErrorCode(error) === undefined
}

export function useEmailThreadSummary(
  interactionId: string,
  options: UseEmailThreadSummaryOptions = {},
): UseEmailThreadSummaryResult {
  const { runMutation } = options
  const [showSummary, setShowSummary] = React.useState(false)
  const [loading, setLoading] = React.useState(false)
  const [summary, setSummary] = React.useState<EmailThreadSummary | null>(null)
  const [refusal, setRefusal] = React.useState<EmailThreadSummaryRefusal | null>(null)
  const requestTokenRef = React.useRef(0)
  const loadingRef = React.useRef(false)

  React.useEffect(() => {
    return () => {
      requestTokenRef.current += 1
      loadingRef.current = false
      setShowSummary(false)
      setLoading(false)
      setSummary(null)
      setRefusal(null)
    }
  }, [interactionId])

  const requestSummary = React.useCallback(async () => {
    if (loadingRef.current) return
    const requestToken = requestTokenRef.current + 1
    requestTokenRef.current = requestToken
    loadingRef.current = true
    setLoading(true)
    setRefusal(null)

    let outcome: EmailThreadSummaryOutcome
    const request = { sent: false }
    try {
      const operation = () => {
        request.sent = true
        return apiCallOrThrow<unknown>(buildEmailThreadSummaryPath(interactionId), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({}),
        })
      }
      const call = runMutation
        ? await runMutation(operation, { id: interactionId, operation: 'summarizeEmailThread' })
        : await operation()
      const parsed = parseEmailThreadSummaryResponse(call.result)
      if ('malformed' in parsed) {
        reportMalformedResponse(interactionId, call.result)
        outcome = FAILED_OUTCOME
      } else {
        outcome = parsed
      }
    } catch (error) {
      const status = readErrorStatus(error)
      logger.warn('Email thread summary request failed', {
        component: 'useEmailThreadSummary',
        interactionId,
        status,
        requestSent: request.sent,
      })
      if (request.sent && !isExpectedRejection(status)) {
        reportTelemetryError(error, {
          module: 'customers',
          code: 'customers.email_thread_summary_request_failed',
          attributes: { interactionId, status },
        })
      }
      outcome = isSummaryRateLimit(error, status) ? RATE_LIMITED_OUTCOME : FAILED_OUTCOME
    }

    if (requestTokenRef.current !== requestToken) return
    loadingRef.current = false
    setLoading(false)
    if (outcome.ok) {
      setSummary(outcome.summary)
      setShowSummary(true)
      return
    }
    setSummary(null)
    setRefusal(outcome.reason)
  }, [interactionId, runMutation])

  const toggle = React.useCallback(() => {
    if (loadingRef.current) return
    if (showSummary) {
      setShowSummary(false)
      return
    }
    void requestSummary()
  }, [requestSummary, showSummary])

  return { showSummary, loading, summary, refusal, toggle }
}
