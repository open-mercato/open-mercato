import { getTelemetryRuntime } from '../../telemetry/runtime'
import { buildTransientDbErrorResponse, resolveRequestId, toRouteErrorResponse } from '../route-error-response'

jest.mock('../../telemetry/runtime', () => ({
  ...jest.requireActual('../../telemetry/runtime'),
  getTelemetryRuntime: jest.fn(),
}))

jest.mock('../../i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (key: string, fallback?: string) => fallback ?? key,
  })),
}))

describe('route-error-response', () => {
  beforeEach(() => {
    jest.mocked(getTelemetryRuntime).mockReset()
  })

  it('reuses a valid inbound x-request-id and replaces malformed values', () => {
    const valid = new Request('http://localhost/api/test', {
      headers: { 'x-request-id': 'req_123.abc-9' },
    })
    expect(resolveRequestId(valid)).toBe('req_123.abc-9')

    const forged = new Request('http://localhost/api/test', {
      headers: { 'x-request-id': 'bad id=forged' },
    })
    const generated = resolveRequestId(forged)
    expect(generated).not.toBe('bad id=forged')
    expect(generated).toMatch(/^[0-9a-f-]{36}$/)

    const empty = new Request('http://localhost/api/test', {
      headers: { 'x-request-id': '   ' },
    })
    expect(resolveRequestId(empty)).toMatch(/^[0-9a-f-]{36}$/)
  })

  it('returns a sanitized 500 with requestId and reports telemetry', async () => {
    const reportError = jest.fn()
    jest.mocked(getTelemetryRuntime).mockReturnValueOnce({ reportError } as ReturnType<typeof getTelemetryRuntime>)
    const err = new Error('relation "secret_table" does not exist')
    const req = new Request('http://localhost/api/test', { headers: { 'x-request-id': 'req-500' } })

    const res = await toRouteErrorResponse(err, {
      request: req,
      module: 'example',
      code: 'example.failed',
    })

    expect(res.status).toBe(500)
    expect(res.headers.get('x-request-id')).toBe('req-500')
    expect(await res.json()).toEqual({ error: 'Internal server error', requestId: 'req-500' })
    expect(reportError).toHaveBeenCalledWith(err, {
      module: 'example',
      code: 'example.failed',
      attributes: { requestId: 'req-500' },
    })
  })

  it('maps transient DB errors to 503 with Retry-After: 2 and DATABASE_UNAVAILABLE', async () => {
    const reportError = jest.fn()
    jest.mocked(getTelemetryRuntime).mockReturnValueOnce({ reportError } as ReturnType<typeof getTelemetryRuntime>)
    const err = Object.assign(new Error('sorry, too many clients already'), { code: '53300' })
    const req = new Request('http://localhost/api/test', { headers: { 'x-request-id': 'req-503' } })
    const translate = jest.fn((key: string, fallback?: string) => (
      key === 'api.errors.databaseUnavailable' ? 'Usługa tymczasowo niedostępna' : (fallback ?? key)
    ))

    const res = await toRouteErrorResponse(err, {
      request: req,
      module: 'example',
      code: 'example.failed',
      status: 502,
      translate,
      body: () => ({ error: 'Custom error', details: null }),
    })

    expect(res.status).toBe(503)
    expect(res.headers.get('Retry-After')).toBe('2')
    expect(res.headers.get('x-request-id')).toBe('req-503')
    expect(await res.json()).toEqual({
      error: 'Usługa tymczasowo niedostępna',
      code: 'DATABASE_UNAVAILABLE',
      requestId: 'req-503',
    })
    expect(reportError).toHaveBeenCalledWith(err, {
      module: 'example',
      code: 'example.failed',
      attributes: { requestId: 'req-503', errorCode: 'DATABASE_UNAVAILABLE' },
    })
  })

  it('supports custom status and body shape for non-transient failures', async () => {
    const reportError = jest.fn()
    jest.mocked(getTelemetryRuntime).mockReturnValueOnce({ reportError } as ReturnType<typeof getTelemetryRuntime>)
    const req = new Request('http://localhost/api/test', { headers: { 'x-request-id': 'req-502' } })

    const res = await toRouteErrorResponse(new Error('upstream timeout'), {
      request: req,
      module: 'payment_gateways',
      code: 'payment_gateways.cancel_failed',
      status: 502,
      body: (message) => ({ error: message, details: null }),
    })

    expect(res.status).toBe(502)
    expect(res.headers.get('x-request-id')).toBe('req-502')
    expect(await res.json()).toEqual({
      error: 'Internal server error',
      details: null,
      requestId: 'req-502',
    })
  })

  it('builds the shared transient DB 503 response with Retry-After and requestId', async () => {
    const res = buildTransientDbErrorResponse('req-direct', (_k, fallback) => fallback ?? '')
    expect(res.status).toBe(503)
    expect(res.headers.get('Retry-After')).toBe('2')
    expect(res.headers.get('x-request-id')).toBe('req-direct')
    expect(await res.json()).toEqual({
      error: 'Service temporarily unavailable',
      code: 'DATABASE_UNAVAILABLE',
      requestId: 'req-direct',
    })
  })
})
