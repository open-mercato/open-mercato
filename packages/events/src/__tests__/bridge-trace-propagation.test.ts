import { EventEmitter } from 'node:events'
import {
  registerTelemetryRuntime,
  resetTelemetryRuntime,
  type TelemetryRuntime,
  type TelemetryTraceCarrier,
} from '@open-mercato/shared/lib/telemetry/runtime'

const query = jest.fn(async () => undefined)
const client = Object.assign(new EventEmitter(), {
  connect: jest.fn(async () => undefined),
  query,
  end: jest.fn(async () => undefined),
})

jest.mock('pg', () => ({
  Client: jest.fn(() => client),
  Pool: jest.fn(() => ({ query, end: async () => undefined })),
}))

jest.mock('@open-mercato/shared/lib/db/ssl', () => ({
  getSslConfig: jest.fn(() => null),
}))

jest.mock('@open-mercato/shared/lib/logger', () => {
  const createMockLogger = (): Record<string, unknown> => {
    const mockLogger: Record<string, unknown> = {
      error: jest.fn(),
      warn: jest.fn(),
      info: jest.fn(),
      debug: jest.fn(),
    }
    mockLogger.child = () => mockLogger
    return mockLogger
  }
  return { createLogger: jest.fn(() => createMockLogger()) }
})

import { publishCrossProcessEvent, registerCrossProcessEventListener } from '../bridge'

function createMockRuntime(overrides?: Partial<TelemetryRuntime>): TelemetryRuntime {
  return {
    canUseGlobalTracePropagation: jest.fn(() => true),
    captureTraceContext: jest.fn(() => ({})),
    continueTrace: jest.fn((_carrier, _name, fn) => fn()),
    recordHttpDuration: jest.fn(),
    reportError: jest.fn(),
    shutdown: jest.fn(async () => undefined),
    ...overrides,
  }
}

function lastPublishedEnvelope(): Record<string, unknown> {
  const serialized = query.mock.calls.at(-1)?.[1]?.[1]
  expect(typeof serialized).toBe('string')
  return JSON.parse(serialized as string) as Record<string, unknown>
}

describe('cross-process event bridge W3C trace propagation', () => {
  const originalDatabaseUrl = process.env.DATABASE_URL

  beforeAll(() => {
    process.env.DATABASE_URL = 'postgres://postgres:postgres@localhost:5432/mercato'
  })

  afterAll(() => {
    if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL
    else process.env.DATABASE_URL = originalDatabaseUrl
  })

  beforeEach(() => {
    query.mockClear()
    client.connect.mockClear()
    client.end.mockClear()
    resetTelemetryRuntime()
  })

  afterEach(() => {
    resetTelemetryRuntime()
  })

  it('captures active W3C trace context into envelope._trace on publish', async () => {
    const carrier: TelemetryTraceCarrier = {
      traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
      tracestate: 'vendor=value',
    }
    const runtime = createMockRuntime({
      captureTraceContext: jest.fn(() => carrier),
    })
    registerTelemetryRuntime(runtime)

    await publishCrossProcessEvent('example.todo.updated', { id: 'todo-1' }, { tenantId: 'tenant-1' })

    expect(runtime.captureTraceContext).toHaveBeenCalledTimes(1)
    expect(lastPublishedEnvelope()._trace).toEqual(carrier)
  })

  it('omits _trace from serialized envelope when telemetry is disabled', async () => {
    await publishCrossProcessEvent('example.todo.updated', { id: 'todo-1' }, { tenantId: 'tenant-1' })

    const envelope = lastPublishedEnvelope()
    expect(Object.prototype.hasOwnProperty.call(envelope, '_trace')).toBe(false)
  })

  it('omits trace metadata before truncating a notification that fits without it', async () => {
    const event = 'example.todo.updated'
    await publishCrossProcessEvent(event, { detail: '' })
    const availableBytes = 7_000 - Buffer.byteLength(JSON.stringify(lastPublishedEnvelope()), 'utf8')
    const payload = { detail: 'x'.repeat(availableBytes) }
    registerTelemetryRuntime(createMockRuntime({
      captureTraceContext: jest.fn(() => ({
        traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
      })),
    }))

    await publishCrossProcessEvent(event, payload)

    expect(query).toHaveBeenCalledTimes(2)
    expect(lastPublishedEnvelope().payload).toEqual(payload)
    expect(lastPublishedEnvelope()).not.toHaveProperty('_trace')
  })

  it('omits _trace from serialized envelope when active trace carrier is empty', async () => {
    const runtime = createMockRuntime({
      captureTraceContext: jest.fn(() => ({})),
    })
    registerTelemetryRuntime(runtime)

    await publishCrossProcessEvent('example.todo.updated', { id: 'todo-1' }, { tenantId: 'tenant-1' })

    const envelope = lastPublishedEnvelope()
    expect(Object.prototype.hasOwnProperty.call(envelope, '_trace')).toBe(false)
  })

  it('restores W3C trace context in a consumer span when receiving an envelope with _trace', async () => {
    const carrier: TelemetryTraceCarrier = {
      traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
    }
    const callOrder: string[] = []
    const continueTrace = jest.fn((receivedCarrier, name, fn, options) => {
      callOrder.push('continueTrace:enter')
      const result = fn()
      return Promise.resolve(result).then((value) => {
        callOrder.push('continueTrace:exit')
        return value
      })
    })
    registerTelemetryRuntime(createMockRuntime({ continueTrace }))

    const listener = jest.fn(async () => {
      callOrder.push('listener')
    })
    const unsubscribe = registerCrossProcessEventListener(listener)
    await new Promise((resolve) => setImmediate(resolve))

    try {
      client.emit('notification', {
        channel: 'om_event_bridge',
        payload: JSON.stringify({
          event: 'sales.order.created',
          payload: { id: 'order-1' },
          options: { tenantId: 'tenant-1' },
          originPid: 999999,
          _trace: carrier,
        }),
      })
      await new Promise((resolve) => setImmediate(resolve))

      expect(continueTrace).toHaveBeenCalledWith(
        carrier,
        'events.bridge.sales.order.created',
        expect.any(Function),
        { kind: 'consumer' },
      )
      expect(listener).toHaveBeenCalledTimes(1)
      expect(callOrder).toEqual(['continueTrace:enter', 'listener', 'continueTrace:exit'])
    } finally {
      unsubscribe()
      await new Promise((resolve) => setImmediate(resolve))
    }
  })

  it('handles envelopes without _trace for backward compatibility with older publishers', async () => {
    const continueTrace = jest.fn((_carrier, _name, fn) => fn())
    registerTelemetryRuntime(createMockRuntime({ continueTrace }))

    const listener = jest.fn()
    const unsubscribe = registerCrossProcessEventListener(listener)
    await new Promise((resolve) => setImmediate(resolve))

    try {
      client.emit('notification', {
        channel: 'om_event_bridge',
        payload: JSON.stringify({
          event: 'sales.order.updated',
          payload: { id: 'order-1' },
          originPid: 999999,
        }),
      })
      await new Promise((resolve) => setImmediate(resolve))

      expect(continueTrace).toHaveBeenCalledWith(
        undefined,
        'events.bridge.sales.order.updated',
        expect.any(Function),
        { kind: 'consumer' },
      )
      expect(listener).toHaveBeenCalledTimes(1)
    } finally {
      unsubscribe()
      await new Promise((resolve) => setImmediate(resolve))
    }
  })

  it.each([
    ['string', 'invalid-trace'],
    ['array', ['00-abc-def-01']],
    ['null', null],
    ['non-string values', { traceparent: 123, tracestate: null, empty: '' }],
  ])('ignores malformed _trace (%s) without throwing', async (_label, malformedTrace) => {
    const continueTrace = jest.fn((_carrier, _name, fn) => fn())
    registerTelemetryRuntime(createMockRuntime({ continueTrace }))

    const listener = jest.fn()
    const unsubscribe = registerCrossProcessEventListener(listener)
    await new Promise((resolve) => setImmediate(resolve))

    try {
      client.emit('notification', {
        channel: 'om_event_bridge',
        payload: JSON.stringify({
          event: 'sales.order.updated',
          payload: { id: 'order-1' },
          originPid: 999999,
          _trace: malformedTrace,
        }),
      })
      await new Promise((resolve) => setImmediate(resolve))

      expect(continueTrace).toHaveBeenCalledWith(
        undefined,
        'events.bridge.sales.order.updated',
        expect.any(Function),
        { kind: 'consumer' },
      )
      expect(listener).toHaveBeenCalledTimes(1)
    } finally {
      unsubscribe()
      await new Promise((resolve) => setImmediate(resolve))
    }
  })

  it('delivers envelopes with zero telemetry calls when telemetry is disabled', async () => {
    const listener = jest.fn()
    const unsubscribe = registerCrossProcessEventListener(listener)
    await new Promise((resolve) => setImmediate(resolve))

    try {
      client.emit('notification', {
        channel: 'om_event_bridge',
        payload: JSON.stringify({
          event: 'sales.order.created',
          payload: { id: 'order-1' },
          originPid: 999999,
          _trace: { traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01' },
        }),
      })
      await new Promise((resolve) => setImmediate(resolve))

      expect(listener).toHaveBeenCalledTimes(1)
    } finally {
      unsubscribe()
      await new Promise((resolve) => setImmediate(resolve))
    }
  })
})
