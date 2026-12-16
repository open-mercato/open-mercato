import type { ReadableSpan, SpanProcessor } from '@opentelemetry/sdk-trace-node'
import { redactAttributes, redactPii, redactSpanName } from '../facade/redact'
import type { Attributes } from '../types'

const SANITIZED_POSTGRES_ERROR_RE = /^PostgreSQL error of type '[A-Za-z0-9_]{1,64}' occurred \(code: [A-Za-z0-9_]{1,16}\)$/

function sanitizedPostgresErrorMessage(value: unknown): string | undefined {
  return typeof value === 'string' && SANITIZED_POSTGRES_ERROR_RE.test(value) ? value : undefined
}

function redactSpanAttributes(raw: ReadableSpan['attributes']): ReadableSpan['attributes'] {
  let hasArray = false
  for (const key in raw) {
    if (Array.isArray(raw[key])) {
      hasArray = true
      break
    }
  }
  if (!hasArray) {
    return redactAttributes(raw as Attributes)
  }
  const attributes: ReadableSpan['attributes'] = {}
  for (const [key, value] of Object.entries(raw)) {
    if (Array.isArray(value)) {
      if (redactAttributes({ [key]: undefined })[key] === '[redacted]') {
        attributes[key] = '[redacted]'
      } else {
        attributes[key] = value.map((entry) => typeof entry === 'string'
          ? String(redactAttributes({ [key]: entry })[key])
          : entry) as typeof value
      }
    } else {
      attributes[key] = redactAttributes({ [key]: value })[key]
    }
  }
  return attributes
}

function redactEvent(event: ReadableSpan['events'][number]): ReadableSpan['events'][number] {
  if (!event.attributes) return event
  return { ...event, attributes: redactSpanAttributes(event.attributes) }
}

function redactStatus(status: ReadableSpan['status']): ReadableSpan['status'] {
  if (!status || status.message === undefined) return status
  const message = redactPii(status.message)
  return message === status.message ? status : { ...status, message }
}

function redactPostgresException(event: ReadableSpan['events'][number]): ReadableSpan['events'][number] {
  if (event.name !== 'exception' || !event.attributes) return event
  const attributes = { ...event.attributes }
  if (!sanitizedPostgresErrorMessage(attributes['exception.message'])) delete attributes['exception.message']
  delete attributes['exception.stacktrace']
  return { ...event, attributes }
}

function redactPostgresStatus(
  status: ReadableSpan['status'],
  events: ReadableSpan['events'],
): ReadableSpan['status'] {
  if (!status || status.message === undefined) return status
  const classification = (events ?? [])
    .map((event) => event.name === 'exception' ? sanitizedPostgresErrorMessage(event.attributes?.['exception.message']) : undefined)
    .find((message) => message !== undefined)
  return classification ? { code: status.code, message: classification } : { code: status.code }
}

export function createRedactingSpanProcessor(processor: SpanProcessor): SpanProcessor {
  return {
    onStart: (span, parentContext) => processor.onStart(span, parentContext),
    onEnding: (span) => processor.onEnding?.(span),
    onEnd(span) {
      const attributes = redactSpanAttributes(span.attributes)
      const isPostgresSpan = span.instrumentationScope?.name === '@opentelemetry/instrumentation-pg'
      const events = !span.events || span.events.length === 0
        ? span.events
        : span.events.map((event) => {
          const redacted = redactEvent(event)
          return isPostgresSpan ? redactPostgresException(redacted) : redacted
        })
      const status = isPostgresSpan
        ? redactPostgresStatus(span.status, events)
        : redactStatus(span.status)
      processor.onEnd({
        name: redactSpanName(span.name),
        attributes,
        spanContext: () => span.spanContext(),
        kind: span.kind,
        parentSpanContext: span.parentSpanContext,
        startTime: span.startTime,
        endTime: span.endTime,
        status,
        links: span.links,
        events,
        resource: span.resource,
        instrumentationScope: span.instrumentationScope,
        duration: span.duration,
        ended: span.ended,
        droppedAttributesCount: span.droppedAttributesCount,
        droppedEventsCount: span.droppedEventsCount,
        droppedLinksCount: span.droppedLinksCount,
      })
    },
    forceFlush: () => processor.forceFlush(),
    shutdown: () => processor.shutdown(),
  }
}
