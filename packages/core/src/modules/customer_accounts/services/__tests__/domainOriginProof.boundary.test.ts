/** @jest-environment node */
import { EventEmitter } from 'node:events'
import { lookup } from 'node:dns/promises'
import type { LookupAddress, LookupAllOptions } from 'node:dns'
import type { ClientRequest, IncomingMessage } from 'node:http'
import { request, type RequestOptions } from 'node:https'
import type { EntityManager } from '@mikro-orm/postgresql'
import { GET } from '../../api/domain-check'
import { DomainMappingService } from '../domainMappingService'

jest.mock('node:dns/promises', () => ({ lookup: jest.fn() }))
jest.mock('node:https', () => ({ request: jest.fn() }))
jest.mock('node:timers/promises', () => ({ setTimeout: jest.fn(async () => undefined) }))
jest.mock('@open-mercato/core/modules/customer_accounts/events', () => ({
  emitCustomerAccountsEvent: jest.fn(async () => undefined),
}))

const mockIsAllowedForTls = jest.fn()
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: (key: string) => {
      if (key === 'domainMappingService') return { isAllowedForTls: mockIsAllowedForTls }
      throw new Error(`[internal] Unexpected DI key: ${key}`)
    },
  })),
}))

const lookupMock = jest.mocked(lookup as (hostname: string, options: LookupAllOptions) => Promise<LookupAddress[]>)
const requestMock = jest.mocked(request as (options: RequestOptions, callback: (response: IncomingMessage) => void) => ClientRequest)
const TEST_SECRET = 'test-boundary-domain-check-secret'
const originalSecret = process.env.DOMAIN_CHECK_SECRET

function outgoingHeadersToRecord(headers: RequestOptions['headers']): Record<string, string> {
  const out: Record<string, string> = {}
  if (!headers) return out
  for (const [k, v] of Object.entries(headers)) {
    if (typeof v === 'string') out[k.toLowerCase()] = v
  }
  return out
}

function makeEntity(status: 'verified' | 'tls_failed' = 'verified') {
  return {
    id: 'domain-mapping-1',
    hostname: 'shop.example.com',
    tenantId: '11111111-1111-4111-8111-111111111111',
    organizationId: '22222222-2222-4222-8222-222222222222',
    status,
    tlsRetryCount: 0,
    tlsFailureReason: null as string | null,
    replacesDomain: null,
  }
}

function makeEm(entity: ReturnType<typeof makeEntity>) {
  const em = {
    findOne: jest.fn(async () => entity),
    transactional: async (work: (tx: EntityManager) => unknown) => work(em as unknown as EntityManager),
  }
  return em as unknown as EntityManager
}

beforeEach(() => {
  jest.clearAllMocks()
  process.env.DOMAIN_CHECK_SECRET = TEST_SECRET
  lookupMock.mockResolvedValue([{ address: '93.184.216.34', family: 4 }])
  mockIsAllowedForTls.mockResolvedValue({ organizationId: '22222222-2222-4222-8222-222222222222', status: 'verified' })
})

afterEach(() => {
  if (originalSecret === undefined) delete process.env.DOMAIN_CHECK_SECRET
  else process.env.DOMAIN_CHECK_SECRET = originalSecret
})

describe('domain origin-proof boundary (DomainMappingService <-> domain-check route)', () => {
  it('activates when Traefik injects X-Domain-Check-Secret and route signs nonce proof without outbound secret', async () => {
    const entity = makeEntity()
    const service = new DomainMappingService(makeEm(entity))
    const seenOutboundSecrets: Array<string | undefined> = []

    requestMock.mockImplementation((options, callback) => {
      const outbound = outgoingHeadersToRecord(options.headers)
      seenOutboundSecrets.push(outbound['x-domain-check-secret'])
      const req = Object.assign(new EventEmitter(), { end: jest.fn(), destroy: jest.fn() })
      req.end.mockImplementation(() => {
        void (async () => {
          // Simulate Traefik's inject-domain-check-secret + ForwardAuth proxy behavior.
          const routeRes = await GET(new Request(`https://app:3000${options.path}`, {
            headers: {
              ...outbound,
              'x-domain-check-secret': TEST_SECRET,
              'x-forwarded-host': outbound.host ?? '',
            },
          }))
          const resHeaders: Record<string, string> = {}
          routeRes.headers.forEach((value, key) => {
            resHeaders[key.toLowerCase()] = value
          })
          callback({ statusCode: routeRes.status, headers: resHeaders, resume: jest.fn() } as unknown as IncomingMessage)
        })()
      })
      return req as unknown as ReturnType<typeof request>
    })

    const result = await service.healthCheck(entity.id)
    expect(result.status).toBe('active')
    expect(seenOutboundSecrets).toEqual([undefined])
    expect(requestMock).toHaveBeenCalledTimes(1)
  })

  it('refuses activation when a spoofed upstream echoes HTTP 200 and X-Open-Mercato-Origin without valid HMAC proof', async () => {
    const entity = makeEntity()
    const service = new DomainMappingService(makeEm(entity))
    const seenOutboundSecrets: Array<string | undefined> = []

    requestMock.mockImplementation((options, callback) => {
      const outbound = outgoingHeadersToRecord(options.headers)
      seenOutboundSecrets.push(outbound['x-domain-check-secret'])
      const req = Object.assign(new EventEmitter(), { end: jest.fn(), destroy: jest.fn() })
      req.end.mockImplementation(() => {
        callback({
          statusCode: 200,
          headers: { 'x-open-mercato-origin': '1' },
          resume: jest.fn(),
        } as unknown as IncomingMessage)
      })
      return req as unknown as ReturnType<typeof request>
    })

    const result = await service.healthCheck(entity.id)
    expect(result.status).toBe('tls_failed')
    expect(result.tlsFailureReason).toBe('Missing valid origin-proof header')
    expect(result.tlsRetryCount).toBe(1)
    expect(seenOutboundSecrets).toEqual([undefined, undefined, undefined])
  })

  it('refuses activation when proof is relayed from another active domain via mismatched X-Forwarded-Host', async () => {
    const entity = makeEntity()
    const service = new DomainMappingService(makeEm(entity))

    requestMock.mockImplementation((options, callback) => {
      const outbound = outgoingHeadersToRecord(options.headers)
      const req = Object.assign(new EventEmitter(), { end: jest.fn(), destroy: jest.fn() })
      req.end.mockImplementation(() => {
        void (async () => {
          const routeRes = await GET(new Request(`https://other.example.com${options.path}?host=${encodeURIComponent(outbound.host ?? '')}`, {
            headers: {
              ...outbound,
              'x-domain-check-secret': TEST_SECRET,
              'x-forwarded-host': 'other.example.com',
            },
          }))
          const resHeaders: Record<string, string> = {}
          routeRes.headers.forEach((value, key) => {
            resHeaders[key.toLowerCase()] = value
          })
          callback({ statusCode: routeRes.status, headers: resHeaders, resume: jest.fn() } as unknown as IncomingMessage)
        })()
      })
      return req as unknown as ReturnType<typeof request>
    })

    const result = await service.healthCheck(entity.id)
    expect(result.status).toBe('tls_failed')
    expect(result.tlsFailureReason).toBe('Missing valid origin-proof header')
    expect(result.tlsRetryCount).toBe(1)
  })
})
