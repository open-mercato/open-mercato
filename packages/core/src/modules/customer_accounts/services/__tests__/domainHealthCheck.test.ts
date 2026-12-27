/** @jest-environment node */
import { createHmac } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { lookup } from 'node:dns/promises'
import type { LookupAddress, LookupAllOptions } from 'node:dns'
import type { ClientRequest, IncomingMessage } from 'node:http'
import { request, type RequestOptions } from 'node:https'
import type { EntityManager } from '@mikro-orm/postgresql'
import { DomainMappingService, __testing__ } from '../domainMappingService'

const mockReportError = jest.fn()
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: mockReportError }),
}))

jest.mock('node:dns/promises', () => ({ lookup: jest.fn() }))
jest.mock('node:https', () => ({ request: jest.fn() }))
jest.mock('node:timers/promises', () => ({ setTimeout: jest.fn(async () => undefined) }))
jest.mock('@open-mercato/core/modules/customer_accounts/events', () => ({
  emitCustomerAccountsEvent: jest.fn(async () => undefined),
}))

const lookupMock = jest.mocked(lookup as (hostname: string, options: LookupAllOptions) => Promise<LookupAddress[]>)
const requestMock = jest.mocked(request as (options: RequestOptions, callback: (response: IncomingMessage) => void) => ClientRequest)
const failed = { ok: false, originHeaderPresent: false, reason: 'TLS health check failed' }
const TEST_SECRET = 'test-domain-check-secret-for-unit-tests'
const originalSecret = process.env.DOMAIN_CHECK_SECRET

function createRequest() {
  return Object.assign(new EventEmitter(), { end: jest.fn(), destroy: jest.fn() })
}

function getHeader(headers: RequestOptions['headers'], name: string): string | undefined {
  if (!headers) return undefined
  const lower = name.toLowerCase()
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower && typeof value === 'string') return value
  }
  return undefined
}

function proofFor(hostname: string, nonce: string, secret = TEST_SECRET): string {
  return createHmac('sha256', secret).update(`om-origin-proof:v1:${hostname}:${nonce}`).digest('hex')
}

function respond(statusCode = 200, extraHeaders?: Record<string, string | string[] | undefined>, callIndex = 0) {
  const options = requestMock.mock.calls[callIndex][0]
  const nonce = getHeader(options.headers, 'x-domain-check-nonce')
  const headers: Record<string, string | string[] | undefined> = {
    'x-open-mercato-origin': '1',
    ...(statusCode === 200 && nonce ? { 'x-open-mercato-origin-proof': proofFor('shop.example.com', nonce) } : {}),
    ...extraHeaders,
  }
  const response = { statusCode, headers, resume: jest.fn() }
  const callback = requestMock.mock.calls[callIndex][1]
  if (typeof callback !== 'function') throw new Error('[internal] Missing response callback')
  callback(response as unknown as IncomingMessage)
  return response
}

async function startProbe(hostname = 'shop.example.com') {
  const result = __testing__.defaultHealthCheck(hostname, 100)
  await Promise.resolve()
  await Promise.resolve()
  return { result }
}

beforeEach(() => {
  jest.useFakeTimers()
  jest.resetAllMocks()
  process.env.DOMAIN_CHECK_SECRET = TEST_SECRET
  lookupMock.mockResolvedValue([{ address: '93.184.216.34', family: 4 }])
  requestMock.mockReturnValue(createRequest() as unknown as ReturnType<typeof request>)
})

afterEach(() => {
  if (originalSecret === undefined) delete process.env.DOMAIN_CHECK_SECRET
  else process.env.DOMAIN_CHECK_SECRET = originalSecret
  jest.useRealTimers()
  jest.restoreAllMocks()
})

describe('default domain health check DNS safety', () => {
  it.each([
    '127.0.0.1', '10.0.0.1', '172.16.0.1', '192.168.1.1', '169.254.169.254',
    '0.0.0.0', '100.64.0.1', '192.0.2.1', '224.0.0.1', '::', '::1', 'fc00::1',
    'fe80::1', 'ff02::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '64:ff9b::7f00:1',
  ])('opens no request for non-public DNS answer %s', async (address) => {
    lookupMock.mockResolvedValue([{ address, family: address.includes(':') ? 6 : 4 }])
    await expect(__testing__.defaultHealthCheck('shop.example.com', 100)).resolves.toEqual(failed)
    expect(requestMock).not.toHaveBeenCalled()
  })

  it('rejects a mixed public/private answer before opening a request', async () => {
    lookupMock.mockResolvedValue([
      { address: '93.184.216.34', family: 4 }, { address: '::ffff:10.0.0.1', family: 6 },
    ])
    await expect(__testing__.defaultHealthCheck('shop.example.com', 100)).resolves.toEqual(failed)
    expect(requestMock).not.toHaveBeenCalled()
  })

  it.each(['93.184.216.34', '2606:4700:4700::1111'])(
    'pins %s while preserving original TLS identity and routing', async (address) => {
      lookupMock.mockResolvedValueOnce([{ address, family: address.includes(':') ? 6 : 4 }])
        .mockResolvedValue([{ address: '127.0.0.1', family: 4 }])
      const { result } = await startProbe()
      expect(lookupMock).toHaveBeenCalledTimes(1)
      expect(lookupMock).toHaveBeenCalledWith('shop.example.com', { all: true, verbatim: true })
      expect(requestMock).toHaveBeenCalledWith(expect.objectContaining({
        host: address, servername: 'shop.example.com', rejectUnauthorized: true, agent: false,
        port: 443, method: 'GET', path: '/api/customer_accounts/domain-check',
        headers: expect.objectContaining({ Host: 'shop.example.com' }),
      }), expect.any(Function))
      const response = respond()
      await expect(result).resolves.toMatchObject({ ok: true, originHeaderPresent: true })
      expect(response.resume).toHaveBeenCalled()
      expect(lookupMock).toHaveBeenCalledTimes(1)
      expect(jest.getTimerCount()).toBe(0)
    },
  )

  it.each(['ENOTFOUND private.resolver', 'CERT_HAS_EXPIRED secret.internal'])('hides network error %s', async (message) => {
    const { result } = await startProbe()
    const req = requestMock.mock.results[0].value as ReturnType<typeof createRequest>
    req.emit('error', new Error(message))
    await expect(result).resolves.toEqual(failed)
  })

  it('handles DNS failure without opening a request or exposing raw details', async () => {
    lookupMock.mockRejectedValue(new Error('ENOTFOUND sensitive.internal'))
    await expect(__testing__.defaultHealthCheck('shop.example.com', 100)).resolves.toEqual(failed)
    expect(requestMock).not.toHaveBeenCalled()
    expect(mockReportError).toHaveBeenCalledWith(
      expect.objectContaining({ message: '[internal] Domain TLS health check failed' }),
      { module: 'customer_accounts', code: 'customer_accounts.domain_health_check_failed' },
    )
  })

  it('rejects empty DNS answers', async () => {
    lookupMock.mockResolvedValue([])
    await expect(__testing__.defaultHealthCheck('shop.example.com', 100)).resolves.toEqual(failed)
    expect(requestMock).not.toHaveBeenCalled()
  })

  it('bounds DNS time and never opens a socket for a late DNS answer', async () => {
    let finishLookup: (records: Array<{ address: string; family: number }>) => void = () => undefined
    lookupMock.mockImplementation(() => new Promise<LookupAddress[]>((resolve) => { finishLookup = resolve }))
    const { result } = await startProbe()
    await jest.advanceTimersByTimeAsync(100)
    await expect(result).resolves.toEqual(failed)
    finishLookup([{ address: '93.184.216.34', family: 4 }])
    await Promise.resolve()
    await Promise.resolve()
    expect(requestMock).not.toHaveBeenCalled()
  })

  it('destroys a stalled HTTPS request at the total deadline', async () => {
    const { result } = await startProbe()
    const req = requestMock.mock.results[0].value as ReturnType<typeof createRequest>
    await jest.advanceTimersByTimeAsync(100)
    await expect(result).resolves.toEqual(failed)
    expect(req.destroy).toHaveBeenCalledTimes(1)
  })

  it('destroys a request on the socket timeout event', async () => {
    const { result } = await startProbe()
    const req = requestMock.mock.results[0].value as ReturnType<typeof createRequest>
    req.emit('timeout')
    await expect(result).resolves.toEqual(failed)
    expect(req.destroy).toHaveBeenCalledTimes(1)
    expect(jest.getTimerCount()).toBe(0)
  })

  it('handles synchronous request setup failure', async () => {
    requestMock.mockImplementation(() => { throw new Error('[internal] Request setup failure') })
    await expect(__testing__.defaultHealthCheck('shop.example.com', 100)).resolves.toEqual(failed)
    expect(jest.getTimerCount()).toBe(0)
  })

  it('revalidates changed DNS answers on every retry', async () => {
    const req = createRequest()
    req.end.mockImplementation(() => { req.emit('error', new Error('certificate mismatch')) })
    requestMock.mockReturnValue(req as unknown as ReturnType<typeof request>)
    lookupMock.mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }])
      .mockResolvedValue([{ address: '127.0.0.1', family: 4 }])
    const entity = { id: 'domain-id', hostname: 'shop.example.com', status: 'tls_failed', tlsRetryCount: 1 }
    const em = { findOne: jest.fn(async () => entity), transactional: async (work: (tx: EntityManager) => unknown) => work(em as unknown as EntityManager) }
    const service = new DomainMappingService(em as unknown as EntityManager)
    await expect(service.healthCheck(entity.id)).resolves.toMatchObject({ status: 'tls_failed', tlsRetryCount: 2 })
    expect(lookupMock).toHaveBeenCalledTimes(3)
    expect(requestMock).toHaveBeenCalledTimes(1)
  })

  it('does not resolve or probe an already active mapping', async () => {
    const entity = { id: 'domain-id', hostname: 'shop.example.com', status: 'active' }
    const em = { findOne: jest.fn(async () => entity) }
    const service = new DomainMappingService(em as unknown as EntityManager)
    await expect(service.healthCheck(entity.id)).resolves.toBe(entity)
    expect(lookupMock).not.toHaveBeenCalled()
    expect(requestMock).not.toHaveBeenCalled()
  })

  it('keeps HTTP failure diagnostics bounded', async () => {
    const { result } = await startProbe()
    respond(503)
    await expect(result).resolves.toEqual({ ...failed, originHeaderPresent: false, reason: 'HTTP 503' })
  })

  it('moves a verified mapping with blocked DNS to tls_failed after retries', async () => {
    lookupMock.mockResolvedValue([{ address: '127.0.0.1', family: 4 }])
    const entity = { id: 'domain-id', hostname: 'shop.example.com', status: 'verified', tlsRetryCount: 0 }
    const em = { findOne: jest.fn(async () => entity), transactional: async (work: (tx: EntityManager) => unknown) => work(em as unknown as EntityManager) }
    const service = new DomainMappingService(em as unknown as EntityManager)
    const result = await service.healthCheck(entity.id)
    expect(result).toMatchObject({ status: 'tls_failed', tlsRetryCount: 1, tlsFailureReason: failed.reason })
    expect(lookupMock).toHaveBeenCalledTimes(3)
    expect(requestMock).not.toHaveBeenCalled()
  })

  it('does not send X-Domain-Check-Secret and sends a fresh hex nonce instead', async () => {
    const { result } = await startProbe()
    const options = requestMock.mock.calls[0][0]
    expect(getHeader(options.headers, 'x-domain-check-secret')).toBeUndefined()
    expect(getHeader(options.headers, 'x-domain-check-nonce')).toMatch(/^[0-9a-f]{64}$/)
    respond(200)
    await expect(result).resolves.toEqual({ ok: true, originHeaderPresent: true, reason: undefined })
  })

  it.each([
    ['no origin headers', {}],
    ['static origin marker without proof', { 'x-open-mercato-origin': '1' }],
    ['wrong proof for nonce', { 'x-open-mercato-origin': '1', 'x-open-mercato-origin-proof': 'deadbeef' }],
    ['proof signed for another hostname', { 'x-open-mercato-origin': '1', 'x-open-mercato-origin-proof': proofFor('other.example.com', '0'.repeat(64)) }],
    ['duplicate proof header array', { 'x-open-mercato-origin': '1', 'x-open-mercato-origin-proof': ['a', 'b'] }],
    ['valid proof without origin marker', { 'x-open-mercato-origin': undefined }],
  ])('returns originHeaderPresent=false on HTTP 200 with %s', async (label, extraHeaders) => {
    const { result } = await startProbe()
    const options = requestMock.mock.calls[0][0]
    const nonce = getHeader(options.headers, 'x-domain-check-nonce') ?? ''
    const resolvedHeaders: Record<string, string | string[] | undefined> =
      label === 'valid proof without origin marker'
        ? { ...extraHeaders, 'x-open-mercato-origin-proof': proofFor('shop.example.com', nonce) }
        : extraHeaders
    const response = { statusCode: 200, headers: resolvedHeaders, resume: jest.fn() }
    const callback = requestMock.mock.calls[0][1]
    if (typeof callback !== 'function') throw new Error('[internal] Missing response callback')
    callback(response as unknown as IncomingMessage)
    await expect(result).resolves.toEqual({
      ok: true,
      originHeaderPresent: false,
      reason: 'Missing valid origin-proof header',
    })
  })

  it.each([200, 302])('refuses to activate on HTTP %i without valid origin proof', async (statusCode) => {
    const entity = { id: 'domain-id', hostname: 'shop.example.com', status: 'verified', tlsRetryCount: 0, tlsFailureReason: null as string | null }
    const em = { findOne: jest.fn(async () => entity), transactional: async (work: (tx: EntityManager) => unknown) => work(em as unknown as EntityManager) }
    const service = new DomainMappingService(em as unknown as EntityManager)
    const nonces = new Set<string>()
    const secrets: Array<string | undefined> = []
    requestMock.mockImplementation((options, callback) => {
      secrets.push(getHeader(options.headers, 'x-domain-check-secret'))
      const nonce = getHeader(options.headers, 'x-domain-check-nonce')
      if (nonce) nonces.add(nonce)
      const req = createRequest()
      req.end.mockImplementation(() => {
        const res = { statusCode, headers: { 'x-open-mercato-origin': '1' }, resume: jest.fn() }
        callback(res as unknown as IncomingMessage)
      })
      return req as unknown as ReturnType<typeof request>
    })
    const result = await service.healthCheck(entity.id)
    expect(result).toMatchObject({
      status: 'tls_failed',
      tlsRetryCount: 1,
      tlsFailureReason: 'Missing valid origin-proof header',
    })
    expect(requestMock).toHaveBeenCalledTimes(3)
    expect(secrets).toEqual([undefined, undefined, undefined])
    expect(nonces.size).toBe(3)
  })

  it('fails closed without DNS lookup or request when DOMAIN_CHECK_SECRET is missing', async () => {
    delete process.env.DOMAIN_CHECK_SECRET
    await expect(__testing__.defaultHealthCheck('shop.example.com', 100)).resolves.toEqual(failed)
    expect(lookupMock).not.toHaveBeenCalled()
    expect(requestMock).not.toHaveBeenCalled()
    expect(mockReportError).toHaveBeenCalledWith(
      expect.objectContaining({ message: '[internal] DOMAIN_CHECK_SECRET is not configured' }),
      { module: 'customer_accounts', code: 'customer_accounts.domain_health_check_secret_missing' },
    )
  })
})
