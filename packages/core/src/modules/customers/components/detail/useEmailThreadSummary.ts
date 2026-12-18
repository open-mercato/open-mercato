'use client'

import * as React from 'react'
import { apiCallOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import type { GuardedMutationRunner } from './hooks/useInteractionMutations'

const logger = createLogger('customers')

const SENTIMENTS = ['positive', 'neutral', 'negative'] as const
const REFUSAL_REASONS = ['unavailable', 'forbidden', 'empty', 'failed'] as const

export type EmailThreadSentiment = (typeof SENTIMENTS)[number]

export type EmailThreadSummaryRefusal = (typeof REFUSAL_REASONS)[number]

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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isSentiment(value: unknown): value is EmailThreadSentiment {
  return typeof value === 'string' && SENTIMENTS.some((sentiment) => sentiment === value)
}

function isRefusalReason(value: unknown): value is EmailThreadSummaryRefusal {
  return typeof value === 'string' && REFUSAL_REASONS.some((reason) => reason === value)
}

export function buildEmailThreadSummaryPath(interactionId: string): string {
  return `/api/customers/interactions/${encodeURIComponent(interactionId)}/thread-summary`
}

export function parseEmailThreadSummaryResponse(payload: unknown): EmailThreadSummaryOutcome {
  if (!isRecord(payload)) return FAILED_OUTCOME
  if (payload.ok === false) {
    return isRefusalReason(payload.reason) ? { ok: false, reason: payload.reason } : FAILED_OUTCOME
  }
  if (payload.ok !== true) return FAILED_OUTCOME
  const { summary, sentiment, messageCount, generatedAt, cached } = payload
  if (typeof summary !== 'string' || summary.trim().length === 0) return FAILED_OUTCOME
  if (!isSentiment(sentiment)) return FAILED_OUTCOME
  if (typeof messageCount !== 'number' || !Number.isFinite(messageCount)) return FAILED_OUTCOME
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

function readErrorStatus(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null || !('status' in error)) return undefined
  return typeof error.status === 'number' ? error.status : undefined
}

const EXPECTED_REJECTION_STATUSES: ReadonlySet<number> = new Set([403, 404, 422, 429])

function isExpectedRejection(status: number | undefined): boolean {
  return status !== undefined && EXPECTED_REJECTION_STATUSES.has(status)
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
    try {
      const operation = () =>
        apiCallOrThrow<unknown>(buildEmailThreadSummaryPath(interactionId), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({}),
        })
      const call = runMutation
        ? await runMutation(operation, { id: interactionId, operation: 'summarizeEmailThread' })
        : await operation()
      outcome = parseEmailThreadSummaryResponse(call.result)
    } catch (error) {
      const status = readErrorStatus(error)
      logger.warn('Email thread summary request failed', {
        component: 'useEmailThreadSummary',
        interactionId,
        status,
      })
      if (!isExpectedRejection(status)) {
        reportTelemetryError(error, {
          module: 'customers',
          code: 'customers.email_thread_summary_request_failed',
          attributes: { interactionId, status },
        })
      }
      outcome = FAILED_OUTCOME
    }

    if (requestTokenRef.current !== requestToken) return
    loadingRef.current = false
    setLoading(false)
    if (outcome.ok) {
      setSummary(outcome.summary)
      setShowSummary(true)
      return
    }
    setRefusal(outcome.reason)
  }, [interactionId, runMutation])

  const toggle = React.useCallback(() => {
    if (loadingRef.current) return
    if (showSummary) {
      setShowSummary(false)
      return
    }
    if (summary) {
      setShowSummary(true)
      return
    }
    void requestSummary()
  }, [requestSummary, showSummary, summary])

  return { showSummary, loading, summary, refusal, toggle }
}
