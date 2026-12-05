import type { ReadableSpan, SpanProcessor } from '@opentelemetry/sdk-trace-node'
import { redactAttributes, redactSpanName } from '../facade/redact'

const SANITIZED_POSTGRES_ERROR_RE = /^PostgreSQL error of type '[A-Za-z0-9_]{1,64}' occurred \(code: [A-Za-z0-9_]{1,16}\)$/

function sanitizedPostgresErrorMessage(value: unknown): string | undefined {
  return typeof value === 'string' && SANITIZED_POSTGRES_ERROR_RE.test(value) ? value : undefined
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
  if (status.message === undefined) return status
  const classification = events
    .map((event) => event.name === 'exception' ? sanitizedPostgresErrorMessage(event.attributes?.['exception.message']) : undefined)
    .find((message) => message !== undefined)
  return classification ? { code: status.code, message: classification } : { code: status.code }
}

export function createRedactingSpanProcessor(processor: SpanProcessor): SpanProcessor {
  return {
    onStart: (span, parentContext) => processor.onStart(span, parentContext),
    onEnding: (span) => processor.onEnding?.(span),
    onEnd(span) {
      const attributes: ReadableSpan['attributes'] = {}
      for (const [key, value] of Object.entries(span.attributes)) {
        attributes[key] = typeof value === 'string'
          ? redactAttributes({ [key]: value })[key]
          : Array.isArray(value)
            ? value.map((entry) => typeof entry === 'string'
              ? String(redactAttributes({ [key]: entry })[key])
              : entry) as typeof value
            : value
      }
      const isPostgresSpan = span.instrumentationScope?.name === '@opentelemetry/instrumentation-pg'
      const events = isPostgresSpan ? span.events.map(redactPostgresException) : span.events
      processor.onEnd({
        name: redactSpanName(span.name),
        attributes,
        spanContext: () => span.spanContext(),
        kind: span.kind,
        parentSpanContext: span.parentSpanContext,
        startTime: span.startTime,
        endTime: span.endTime,
        status: isPostgresSpan ? redactPostgresStatus(span.status, events) : span.status,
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
