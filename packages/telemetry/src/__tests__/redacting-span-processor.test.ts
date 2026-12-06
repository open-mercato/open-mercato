import { ROOT_CONTEXT, SpanStatusCode } from '@opentelemetry/api'
import { BasicTracerProvider, type ReadableSpan, type SpanProcessor } from '@opentelemetry/sdk-trace-base'
import { createRedactingSpanProcessor } from '../provider/redacting-span-processor'

function recordingProcessor() {
  return {
    onStart: jest.fn(),
    onEnding: jest.fn(),
    onEnd: jest.fn<void, [ReadableSpan]>(),
    forceFlush: jest.fn(async () => {}),
    shutdown: jest.fn(async () => {}),
  } satisfies SpanProcessor
}

describe('redacting span processor', () => {
  it('preserves the lifecycle, readable metadata, and original span across multiple processors', async () => {
    const first = recordingProcessor()
    const second = recordingProcessor()
    const provider = new BasicTracerProvider({
      spanProcessors: [first, second].map(createRedactingSpanProcessor),
    })
    try {
      const span = provider.getTracer('url-regression').startSpan('GET /portal?token=private', {}, ROOT_CONTEXT)
      span.setAttributes({ 'http.target': '/portal?token=private', 'http.response.status_code': 200 })
      span.addEvent('request.finished')
      span.end()

      for (const processor of [first, second]) {
        expect(processor.onStart).toHaveBeenCalledWith(span, ROOT_CONTEXT)
        expect(processor.onEnding).toHaveBeenCalledWith(span)
        const cleaned = processor.onEnd.mock.calls[0][0]
        expect(cleaned.name).toBe('GET /portal?token=[redacted]')
        expect(cleaned.attributes).toEqual({
          'http.target': '/portal?token=[redacted]',
          'http.response.status_code': 200,
        })
        expect(cleaned.spanContext()).toEqual(span.spanContext())
        expect(cleaned).toMatchObject({
          ended: true,
          droppedAttributesCount: 0,
          droppedEventsCount: 0,
          droppedLinksCount: 0,
          instrumentationScope: { name: 'url-regression' },
          events: [expect.objectContaining({ name: 'request.finished' })],
        })
        expect(cleaned.duration).toHaveLength(2)
        expect(cleaned.resource).toBeDefined()
        const original = processor.onStart.mock.calls[0][0] as ReadableSpan
        expect(original.name).toBe('GET /portal?token=private')
        expect(original.attributes['http.target']).toBe('/portal?token=private')
      }
      await provider.forceFlush()
      expect(first.forceFlush).toHaveBeenCalledTimes(1)
      expect(second.forceFlush).toHaveBeenCalledTimes(1)
    } finally {
      await provider.shutdown()
    }
    expect(first.shutdown).toHaveBeenCalledTimes(1)
    expect(second.shutdown).toHaveBeenCalledTimes(1)
  })

  it('cleans string URL attribute arrays and supports processors without onEnding', async () => {
    const processor = recordingProcessor()
    const wrapper = createRedactingSpanProcessor({ ...processor, onEnding: undefined })
    const provider = new BasicTracerProvider({ spanProcessors: [wrapper] })
    try {
      const span = provider.getTracer('array-regression').startSpan('request')
      span.setAttributes({ 'url.full': ['https://example.com?code=private', null], 'retry.delays': [1, 2] })
      span.end()
      expect(processor.onEnd.mock.calls[0][0].attributes).toEqual({
        'url.full': ['https://example.com?code=[redacted]', null],
        'retry.delays': [1, 2],
      })
    } finally {
      await provider.shutdown()
    }
  })

  it('drops value-echoing PostgreSQL error text but keeps the sanitized SQLSTATE classification', async () => {
    const processor = recordingProcessor()
    const provider = new BasicTracerProvider({ spanProcessors: [createRedactingSpanProcessor(processor)] })
    try {
      const driverMessage = 'invalid input syntax for type uuid: "pii-sentinel-value"'
      const sanitizedMessage = "PostgreSQL error of type 'error' occurred (code: 22P02)"
      const postgresSpan = provider.getTracer('@opentelemetry/instrumentation-pg').startSpan('pg.query:SELECT')
      postgresSpan.recordException(sanitizedMessage)
      postgresSpan.setStatus({ code: SpanStatusCode.ERROR, message: driverMessage })
      postgresSpan.addEvent('query.finished')
      postgresSpan.end()

      const applicationSpan = provider.getTracer('application').startSpan('application.operation')
      applicationSpan.setStatus({ code: SpanStatusCode.ERROR, message: driverMessage })
      applicationSpan.recordException(new Error(driverMessage))
      applicationSpan.end()

      const [[cleanedPostgresSpan], [cleanedApplicationSpan]] = processor.onEnd.mock.calls
      expect(JSON.stringify({ status: cleanedPostgresSpan.status, events: cleanedPostgresSpan.events })).not.toContain('pii-sentinel-value')
      expect(cleanedPostgresSpan.status).toEqual({ code: SpanStatusCode.ERROR, message: sanitizedMessage })
      expect(cleanedPostgresSpan.events).toEqual([
        expect.objectContaining({ name: 'exception', attributes: { 'exception.message': sanitizedMessage } }),
        expect.objectContaining({ name: 'query.finished' }),
      ])
      expect(cleanedApplicationSpan.status).toEqual({ code: SpanStatusCode.ERROR, message: driverMessage })
      expect(cleanedApplicationSpan.events[0].attributes?.['exception.message']).toBe(driverMessage)
      const originalPostgresSpan = processor.onStart.mock.calls[0][0] as ReadableSpan
      expect(originalPostgresSpan.status.message).toBe(driverMessage)
    } finally {
      await provider.shutdown()
    }
  })

  it('fails closed when a PostgreSQL exception message is not the sanitized classification', async () => {
    const processor = recordingProcessor()
    const provider = new BasicTracerProvider({ spanProcessors: [createRedactingSpanProcessor(processor)] })
    try {
      const driverMessage = 'duplicate key value violates unique constraint, Key (email)=(pii-sentinel-value) already exists.'
      const postgresSpan = provider.getTracer('@opentelemetry/instrumentation-pg').startSpan('pg.query:INSERT')
      postgresSpan.recordException(new Error(driverMessage))
      postgresSpan.recordException(`PostgreSQL error of type 'error' occurred (code: 23505) ${driverMessage}`)
      postgresSpan.setStatus({ code: SpanStatusCode.ERROR, message: driverMessage })
      postgresSpan.end()

      const [[cleanedPostgresSpan]] = processor.onEnd.mock.calls
      expect(JSON.stringify({ status: cleanedPostgresSpan.status, events: cleanedPostgresSpan.events })).not.toContain('pii-sentinel-value')
      expect(cleanedPostgresSpan.status).toEqual({ code: SpanStatusCode.ERROR })
      expect(cleanedPostgresSpan.events.map((event) => event.attributes)).toEqual([
        { 'exception.type': 'Error' },
        {},
      ])
    } finally {
      await provider.shutdown()
    }
  })

  it('exports quote paths and span names with credentials redacted', async () => {
    const processor = recordingProcessor()
    const provider = new BasicTracerProvider({ spanProcessors: [createRedactingSpanProcessor(processor)] })
    const quoteCredential = '00000000-0000-4000-8000-000000000001'
    const quoteId = '00000000-0000-4000-8000-000000000002'
    try {
      const span = provider.getTracer('quote-redaction').startSpan(`GET /quote/${quoteCredential}`)
      span.setAttributes({
        'url.path': `/quote/${quoteCredential}`,
        'http.target': `/api/sales/quotes/public/${quoteCredential}`,
        'url.full': `https://example.com/api/sales/quotes/public/${quoteCredential}`,
        'next.span_name': `GET /api/sales/quotes/public/${quoteCredential}`,
        'quote.id': quoteId,
      })
      span.end()

      expect(processor.onEnd.mock.calls[0][0]).toMatchObject({
        name: 'GET /quote/[redacted]',
        attributes: {
          'url.path': '/quote/[redacted]',
          'http.target': '/api/sales/quotes/public/[redacted]',
          'url.full': 'https://example.com/api/sales/quotes/public/[redacted]',
          'next.span_name': 'GET /api/sales/quotes/public/[redacted]',
          'quote.id': quoteId,
        },
      })
    } finally {
      await provider.shutdown()
    }
  })
})
