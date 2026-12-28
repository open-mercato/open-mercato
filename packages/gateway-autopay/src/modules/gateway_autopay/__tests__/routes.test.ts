import { EncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  registerTelemetryRuntime,
  resetTelemetryRuntime,
  type TelemetryRuntime,
} from '@open-mercato/shared/lib/telemetry/runtime'
import { CredentialsEncryptionUnavailableError } from '@open-mercato/core/modules/integrations/lib/credentials-service'
import { computeAutopayHash } from '../lib/hash'
import { createLaunchGrant } from '../lib/launch'
import { GET as launchGet } from '../api/launch/route'
import { GET as returnGet } from '../api/return/route'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(),
  findOneWithDecryption: jest.fn(),
}))
jest.mock('@open-mercato/core/modules/payment_gateways/data/entities', () => ({
  GatewayTransaction: class GatewayTransaction {},
}))

const mockContainer = { resolve: jest.fn() }
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => mockContainer),
}))

const findMock = findWithDecryption as jest.MockedFunction<typeof findWithDecryption>

const ORDER_ID = '3fa85f6457174562b3fc2c963f66afa6'
const GATEWAY_URL = 'https://testpay.autopay.eu/sciezka'
const SUCCESS_URL = 'https://shop.example.com/pay/s/success/txn-1'
const CANCEL_URL = 'https://shop.example.com/pay/s/cancel/txn-1'

type FakeTransaction = {
  id: string
  tenantId: string
  organizationId: string
  providerKey: string
  providerSessionId: string
  unifiedStatus: string
  gatewayMetadata: Record<string, unknown>
}

function makeTransaction(overrides: Partial<FakeTransaction> = {}, grant = createLaunchGrant()): FakeTransaction & { grant: typeof grant } {
  return {
    id: 'txn-1',
    tenantId: 'tenant-a',
    organizationId: 'org-a',
    providerKey: 'autopay',
    providerSessionId: ORDER_ID,
    unifiedStatus: 'pending',
    gatewayMetadata: {
      launch: grant,
      formPost: {
        url: GATEWAY_URL,
        method: 'POST',
        fields: { ServiceID: '2', OrderID: ORDER_ID, Amount: '1.50', CustomerEmail: 'buyer@example.com', Hash: 'signed' },
      },
      returnTargets: { successUrl: SUCCESS_URL, cancelUrl: CANCEL_URL },
    },
    ...overrides,
    grant,
  }
}

const credentialsByTenant: Record<string, Record<string, unknown>> = {
  'tenant-a': { serviceId: '2', sharedKey: 'key-a', gatewayUrl: GATEWAY_URL },
  'tenant-b': { serviceId: '2', sharedKey: 'key-b', gatewayUrl: GATEWAY_URL },
}

const credentialsService = {
  resolve: jest.fn(async (_integrationId: string, scope: { tenantId: string }) => credentialsByTenant[scope.tenantId] ?? null),
}
const paymentGatewayService = { getPaymentStatus: jest.fn() }
let rateLimiterService: {
  consume: jest.Mock
  get?: jest.Mock
  reward?: jest.Mock
  trustProxyDepth: number
} | null = null

function installStatefulPublicLimiter(trustProxyDepth = 0) {
  const counts = new Map<string, number>()
  rateLimiterService = {
    trustProxyDepth,
    consume: jest.fn(async (key: string, config: { points: number; duration: number; keyPrefix?: string }) => {
      const bucketKey = `${config.keyPrefix ?? ''}:${key}`
      const nextCount = (counts.get(bucketKey) ?? 0) + 1
      counts.set(bucketKey, nextCount)
      const allowed = nextCount <= config.points
      return {
        allowed,
        remainingPoints: Math.max(0, config.points - nextCount),
        msBeforeNext: allowed ? 0 : config.duration * 1000,
        consumedPoints: nextCount,
      }
    }),
    get: jest.fn(async (key: string, config: { points: number; duration: number; keyPrefix?: string }) => {
      const bucketKey = `${config.keyPrefix ?? ''}:${key}`
      const consumed = counts.get(bucketKey)
      if (!consumed) return null
      const remainingPoints = Math.max(0, config.points - consumed)
      return {
        allowed: remainingPoints > 0,
        remainingPoints,
        msBeforeNext: remainingPoints > 0 ? 0 : config.duration * 1000,
        consumedPoints: consumed,
      }
    }),
    reward: jest.fn(async (key: string, points: number, config: { points: number; duration: number; keyPrefix?: string }) => {
      const bucketKey = `${config.keyPrefix ?? ''}:${key}`
      const nextCount = Math.max(0, (counts.get(bucketKey) ?? 0) - points)
      counts.set(bucketKey, nextCount)
      return {
        allowed: true,
        remainingPoints: Math.max(0, config.points - nextCount),
        msBeforeNext: 0,
        consumedPoints: nextCount,
      }
    }),
  }
  return counts
}

beforeEach(() => {
  jest.clearAllMocks()
  rateLimiterService = null
  mockContainer.resolve.mockImplementation((name: string) => {
    if (name === 'em') return {}
    if (name === 'integrationCredentialsService') return credentialsService
    if (name === 'paymentGatewayService') return paymentGatewayService
    if (name === 'rateLimiterService') {
      if (!rateLimiterService) throw new Error('not registered')
      return rateLimiterService
    }
    throw new Error(`unexpected dependency ${name}`)
  })
})

afterEach(() => resetTelemetryRuntime())

const launchUrl = (orderId: string, token: string) => `https://shop.example.com/api/gateway_autopay/launch?o=${orderId}&t=${token}`
const returnUrl = (query: Record<string, string>) =>
  `https://shop.example.com/api/gateway_autopay/return?${new URLSearchParams(query)}`
const signedReturn = (sharedKey: string, orderId = ORDER_ID) => ({
  ServiceID: '2',
  OrderID: orderId,
  Hash: computeAutopayHash(['2', orderId], sharedKey),
})

describe('GET /api/gateway_autopay/launch', () => {
  it('renders the signed POST form for a valid token and keeps it out of caches', async () => {
    const transaction = makeTransaction()
    findMock.mockResolvedValue([transaction] as never)

    const response = await launchGet(new Request(launchUrl(ORDER_ID, transaction.grant.token)))
    const html = await response.text()

    expect(response.status).toBe(200)
    expect(html).toContain(`method="POST" action="${GATEWAY_URL}"`)
    expect(html).toContain('name="CustomerEmail" value="buyer@example.com"')
    expect(html).toContain('name="Hash" value="signed"')
    expect(response.headers.get('Cache-Control')).toBe('no-store')
    expect(response.headers.get('Referrer-Policy')).toBe('no-referrer')
    expect(response.headers.get('Content-Security-Policy')).toContain('form-action https:')
  })

  it('looks the candidate up by provider and order id only', async () => {
    const transaction = makeTransaction()
    findMock.mockResolvedValue([transaction] as never)

    await launchGet(new Request(launchUrl(ORDER_ID, transaction.grant.token)))

    expect(findMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      { providerKey: 'autopay', providerSessionId: ORDER_ID, deletedAt: null },
      expect.objectContaining({ limit: 10 }),
    )
  })

  it.each([
    ['a missing token', `https://shop.example.com/api/gateway_autopay/launch?o=${ORDER_ID}`],
    ['a malformed token', launchUrl(ORDER_ID, 'short')],
    ['a malformed order id', launchUrl('bad id!', createLaunchGrant().token)],
    ['no parameters', 'https://shop.example.com/api/gateway_autopay/launch'],
  ])('answers 404 without touching the database for %s', async (_label, url) => {
    const response = await launchGet(new Request(url))

    expect(response.status).toBe(404)
    expect(findMock).not.toHaveBeenCalled()
    expect(await response.text()).not.toContain('<form')
  })

  it('refuses a token that does not belong to the order', async () => {
    findMock.mockResolvedValue([makeTransaction()] as never)

    const response = await launchGet(new Request(launchUrl(ORDER_ID, createLaunchGrant().token)))

    expect(response.status).toBe(404)
    expect(await response.text()).not.toContain('buyer@example.com')
  })

  it('refuses an expired token', async () => {
    const expired = makeTransaction({}, createLaunchGrant(Date.now() - 31 * 60 * 1000))
    findMock.mockResolvedValue([expired] as never)

    const response = await launchGet(new Request(launchUrl(ORDER_ID, expired.grant.token)))

    expect(response.status).toBe(404)
  })

  it.each(['captured', 'failed', 'cancelled', 'authorized'])('refuses to restart a payment that is already %s', async (status) => {
    const transaction = makeTransaction({ unifiedStatus: status })
    findMock.mockResolvedValue([transaction] as never)

    const response = await launchGet(new Request(launchUrl(ORDER_ID, transaction.grant.token)))

    expect(response.status).toBe(404)
    expect(await response.text()).not.toContain('<form')
  })

  it('refuses a stored gateway host that is not a documented Autopay host, and reports it', async () => {
    const reportError = jest.fn()
    registerTelemetryRuntime({ reportError } as unknown as TelemetryRuntime)
    const transaction = makeTransaction()
    transaction.gatewayMetadata.formPost = { url: 'https://evil.example.com/pay', method: 'POST', fields: { A: '1' } }
    findMock.mockResolvedValue([transaction] as never)

    const response = await launchGet(new Request(launchUrl(ORDER_ID, transaction.grant.token)))

    expect(response.status).toBe(500)
    expect(await response.text()).not.toContain('evil.example.com')
    expect(reportError).toHaveBeenCalledWith(expect.any(Error), {
      module: 'gateway_autopay',
      code: 'gateway_autopay.launch_failed',
    })
  })

  it('answers with the rate limiter response before touching the database when a trusted IP is throttled', async () => {
    rateLimiterService = {
      trustProxyDepth: 1,
      consume: jest.fn(async () => ({ allowed: false, msBeforeNext: 2000, remainingPoints: 0, degraded: false })),
    }

    const response = await launchGet(
      new Request(launchUrl(ORDER_ID, createLaunchGrant().token), {
        headers: { 'x-forwarded-for': '203.0.113.9' },
      }),
    )

    expect(response.status).toBe(429)
    expect(findMock).not.toHaveBeenCalled()
    expect(rateLimiterService.consume).toHaveBeenCalledWith('launch:203.0.113.9', {
      points: 60,
      duration: 60,
      keyPrefix: 'gateway_autopay:public',
    })
  })

  it('keeps valid launch links working at trustProxyDepth=0 after 60+ invalid requests and isolates verified transactions', async () => {
    const counts = installStatefulPublicLimiter(0)
    const transactionA = makeTransaction({ id: 'txn-a', tenantId: 'tenant-a', organizationId: 'org-a' })
    const transactionB = makeTransaction({ id: 'txn-b', tenantId: 'tenant-b', organizationId: 'org-b' })
    findMock.mockResolvedValue([transactionA, transactionB] as never)

    const repeatedBadToken = createLaunchGrant().token
    for (let attempt = 0; attempt < 60; attempt += 1) {
      const invalidRes = await launchGet(new Request(launchUrl(ORDER_ID, repeatedBadToken)))
      expect(invalidRes.status).toBe(404)
    }

    findMock.mockClear()
    const throttledInvalid = await launchGet(new Request(launchUrl(ORDER_ID, repeatedBadToken)))
    expect(throttledInvalid.status).toBe(429)
    expect(findMock).not.toHaveBeenCalled()

    // Valid launch request MUST still succeed after invalid flood at depth 0.
    const validRes = await launchGet(new Request(launchUrl(ORDER_ID, transactionA.grant.token)))
    expect(validRes.status).toBe(200)
    expect(counts.has('gateway_autopay:public:launch:unknown')).toBe(false)

    // Exhausting transaction A's verified bucket does not affect transaction B.
    for (let attempt = 1; attempt < 60; attempt += 1) {
      const res = await launchGet(new Request(launchUrl(ORDER_ID, transactionA.grant.token)))
      expect(res.status).toBe(200)
    }
    const throttledA = await launchGet(new Request(launchUrl(ORDER_ID, transactionA.grant.token)))
    expect(throttledA.status).toBe(429)

    const validB = await launchGet(new Request(launchUrl(ORDER_ID, transactionB.grant.token)))
    expect(validB.status).toBe(200)
  })

  it('bounds novel invalid launch floods and concurrent spikes before DB lookup at trustProxyDepth=0', async () => {
    installStatefulPublicLimiter(0)
    const transactionA = makeTransaction({ id: 'txn-a', tenantId: 'tenant-a', organizationId: 'org-a' })
    findMock.mockResolvedValue([transactionA] as never)

    for (let i = 0; i < 60; i += 1) {
      const res = await launchGet(new Request(launchUrl(ORDER_ID, createLaunchGrant().token)))
      expect(res.status).toBe(404)
    }
    for (let i = 0; i < 10; i += 1) {
      const res = await launchGet(new Request(launchUrl(ORDER_ID, createLaunchGrant().token)))
      expect(res.status).toBe(429)
    }

    findMock.mockClear()
    for (let i = 0; i < 5; i += 1) {
      const blocked = await launchGet(new Request(launchUrl(ORDER_ID, createLaunchGrant().token)))
      expect(blocked.status).toBe(429)
    }
    expect(findMock).not.toHaveBeenCalled()
  })
})

describe('GET /api/gateway_autopay/return', () => {
  it('verifies the signature, reads the canonical status and sends a paid payer to the success page', async () => {
    findMock.mockResolvedValue([makeTransaction()] as never)
    paymentGatewayService.getPaymentStatus.mockResolvedValue({ status: 'captured' })

    const response = await returnGet(new Request(returnUrl(signedReturn('key-a'))))

    expect(response.status).toBe(302)
    expect(response.headers.get('Location')).toBe(SUCCESS_URL)
    expect(paymentGatewayService.getPaymentStatus).toHaveBeenCalledWith('txn-1', {
      organizationId: 'org-a',
      tenantId: 'tenant-a',
    })
  })

  it.each(['failed', 'cancelled', 'expired'])('sends a %s payment to the cancel page', async (status) => {
    findMock.mockResolvedValue([makeTransaction()] as never)
    paymentGatewayService.getPaymentStatus.mockResolvedValue({ status })

    const response = await returnGet(new Request(returnUrl(signedReturn('key-a'))))

    expect(response.headers.get('Location')).toBe(CANCEL_URL)
  })

  it('sends a still-pending payer to the success page, which reads the final status itself', async () => {
    findMock.mockResolvedValue([makeTransaction()] as never)
    paymentGatewayService.getPaymentStatus.mockResolvedValue({ status: 'pending' })

    const response = await returnGet(new Request(returnUrl(signedReturn('key-a'))))

    expect(response.status).toBe(302)
    expect(response.headers.get('Location')).toBe(SUCCESS_URL)
  })

  it('never redirects an unrecognized status: shows a not-confirmed page with a link back to the shop', async () => {
    findMock.mockResolvedValue([makeTransaction()] as never)
    paymentGatewayService.getPaymentStatus.mockResolvedValue({ status: 'unknown' })

    const response = await returnGet(new Request(returnUrl(signedReturn('key-a'))))
    const html = await response.text()

    expect(response.status).toBe(200)
    expect(response.headers.get('Location')).toBeNull()
    expect(response.headers.get('Cache-Control')).toBe('no-store')
    expect(html).toContain('Payment not confirmed yet')
    expect(html).toContain(`<a href="${SUCCESS_URL}">Back to the shop</a>`)
  })

  it('tells a pending payer the payment is still in progress when no shop address was stored', async () => {
    const transaction = makeTransaction()
    transaction.gatewayMetadata.returnTargets = {}
    findMock.mockResolvedValue([transaction] as never)
    paymentGatewayService.getPaymentStatus.mockResolvedValue({ status: 'pending' })

    const response = await returnGet(new Request(returnUrl(signedReturn('key-a'))))
    const html = await response.text()

    expect(response.status).toBe(200)
    expect(html).toContain('Payment in progress')
    expect(html).not.toContain('Payment status updated')
    expect(html).not.toContain('<a ')
  })

  it('tells a failed payer the payment was not completed when no cancel address was stored', async () => {
    const transaction = makeTransaction()
    transaction.gatewayMetadata.returnTargets = { successUrl: SUCCESS_URL }
    findMock.mockResolvedValue([transaction] as never)
    paymentGatewayService.getPaymentStatus.mockResolvedValue({ status: 'failed' })

    const response = await returnGet(new Request(returnUrl(signedReturn('key-a'))))
    const html = await response.text()

    expect(response.status).toBe(200)
    expect(response.headers.get('Location')).toBeNull()
    expect(html).toContain('Payment not completed')
    expect(html).toContain(`<a href="${SUCCESS_URL}">Back to the shop</a>`)
  })

  it('keeps the settled page for a paid payer when no shop address was stored', async () => {
    const transaction = makeTransaction()
    transaction.gatewayMetadata.returnTargets = {}
    findMock.mockResolvedValue([transaction] as never)
    paymentGatewayService.getPaymentStatus.mockResolvedValue({ status: 'captured' })

    const response = await returnGet(new Request(returnUrl(signedReturn('key-a'))))
    const html = await response.text()

    expect(response.status).toBe(200)
    expect(html).toContain('Payment status updated')
  })

  it('rejects a return that is not signed with the tenant shared key, without any status call', async () => {
    findMock.mockResolvedValue([makeTransaction()] as never)

    const response = await returnGet(new Request(returnUrl(signedReturn('not-the-key'))))

    expect(response.status).toBe(400)
    expect(response.headers.get('Location')).toBeNull()
    expect(paymentGatewayService.getPaymentStatus).not.toHaveBeenCalled()
  })

  it.each([
    ['no parameters', {}],
    ['a missing hash', { ServiceID: '2', OrderID: ORDER_ID }],
    ['a malformed order id', { ServiceID: '2', OrderID: 'bad id!', Hash: 'x' }],
  ])('answers 400 for %s without touching the database', async (_label, query) => {
    const response = await returnGet(new Request(returnUrl(query as Record<string, string>)))

    expect(response.status).toBe(400)
    expect(findMock).not.toHaveBeenCalled()
  })

  it('isolates tenants: only the candidate whose own credentials verify the signature is used', async () => {
    const tenantA = makeTransaction({ id: 'txn-a', tenantId: 'tenant-a', organizationId: 'org-a' })
    const tenantB = makeTransaction({ id: 'txn-b', tenantId: 'tenant-b', organizationId: 'org-b' })
    tenantB.gatewayMetadata.returnTargets = { successUrl: 'https://other.example.com/s', cancelUrl: 'https://other.example.com/c' }
    findMock.mockResolvedValue([tenantA, tenantB] as never)
    paymentGatewayService.getPaymentStatus.mockResolvedValue({ status: 'captured' })

    const response = await returnGet(new Request(returnUrl(signedReturn('key-b'))))

    expect(credentialsService.resolve).toHaveBeenCalledWith('gateway_autopay', { organizationId: 'org-a', tenantId: 'tenant-a' })
    expect(credentialsService.resolve).toHaveBeenCalledWith('gateway_autopay', { organizationId: 'org-b', tenantId: 'tenant-b' })
    expect(response.headers.get('Location')).toBe('https://other.example.com/s')
    expect(paymentGatewayService.getPaymentStatus).toHaveBeenCalledTimes(1)
    expect(paymentGatewayService.getPaymentStatus).toHaveBeenCalledWith('txn-b', { organizationId: 'org-b', tenantId: 'tenant-b' })
  })

  it.each(['undecryptable', 'no-dek'] as const)(
    'still completes the return for the verifying tenant when another candidate has %s credentials',
    async (reason) => {
      const unreadableTenantId = `tenant-${reason}`
      const reportError = jest.fn()
      registerTelemetryRuntime({ reportError } as unknown as TelemetryRuntime)
      const tenantA = makeTransaction({ id: 'txn-a', tenantId: unreadableTenantId, organizationId: 'org-a' })
      const tenantB = makeTransaction({ id: 'txn-b', tenantId: 'tenant-b', organizationId: 'org-b' })
      findMock.mockResolvedValue([tenantA, tenantB] as never)
      credentialsService.resolve.mockImplementationOnce(async () => {
        throw new CredentialsEncryptionUnavailableError(unreadableTenantId, reason)
      })
      paymentGatewayService.getPaymentStatus.mockResolvedValue({ status: 'captured' })

      const response = await returnGet(new Request(returnUrl(signedReturn('key-b'))))

      expect(response.status).toBe(302)
      expect(response.headers.get('Location')).toBe(SUCCESS_URL)
      expect(paymentGatewayService.getPaymentStatus).toHaveBeenCalledWith('txn-b', { organizationId: 'org-b', tenantId: 'tenant-b' })
      expect(reportError).toHaveBeenCalledWith(expect.any(CredentialsEncryptionUnavailableError), {
        module: 'gateway_autopay',
        code: 'gateway_autopay.return_credentials_unavailable',
        attributes: { tenantId: unreadableTenantId, reason },
      })
    },
  )

  it('reports unreadable credentials once per tenant and reason, not on every return', async () => {
    const reportError = jest.fn()
    registerTelemetryRuntime({ reportError } as unknown as TelemetryRuntime)
    const unreadable = (reason: 'no-dek' | 'undecryptable') =>
      async (_integrationId: string, scope: { tenantId: string }): Promise<Record<string, unknown>> => {
        throw new CredentialsEncryptionUnavailableError(scope.tenantId, reason)
      }
    const request = () => returnGet(new Request(returnUrl(signedReturn('key-a'))))

    for (const tenantId of ['tenant-once-1', 'tenant-once-1', 'tenant-once-2']) {
      findMock.mockResolvedValue([makeTransaction({ tenantId })] as never)
      credentialsService.resolve.mockImplementationOnce(unreadable('no-dek'))
      const response = await request()
      expect(response.status).toBe(503)
      await expect(response.text()).resolves.toContain('Payment status temporarily unavailable')
    }
    findMock.mockResolvedValue([makeTransaction({ tenantId: 'tenant-once-1' })] as never)
    credentialsService.resolve.mockImplementationOnce(unreadable('undecryptable'))
    await request()

    expect(reportError).toHaveBeenCalledTimes(3)
  })

  it('answers 503 with Retry-After when nothing verifies and a candidate was skipped for a key outage', async () => {
    findMock.mockResolvedValue([makeTransaction()] as never)
    credentialsService.resolve.mockImplementationOnce(async () => {
      throw new CredentialsEncryptionUnavailableError('tenant-a', 'no-dek')
    })

    const response = await returnGet(new Request(returnUrl(signedReturn('key-a'))))

    expect(response.status).toBe(503)
    expect(response.headers.get('Retry-After')).toBe('30')
    expect(paymentGatewayService.getPaymentStatus).not.toHaveBeenCalled()
  })

  it('answers 400 when the only candidate has credentials no key opens', async () => {
    findMock.mockResolvedValue([makeTransaction()] as never)
    credentialsService.resolve.mockImplementationOnce(async () => {
      throw new CredentialsEncryptionUnavailableError('tenant-a', 'undecryptable')
    })

    const response = await returnGet(new Request(returnUrl(signedReturn('key-a'))))

    expect(response.status).toBe(400)
    expect(response.headers.get('Retry-After')).toBeNull()
  })

  it('answers the temporary page when the payment rows themselves cannot be read during a key outage', async () => {
    findMock.mockRejectedValue(new EncryptionUnavailableError())

    const response = await returnGet(new Request(returnUrl(signedReturn('key-a'))))

    expect(response.status).toBe(503)
    expect(response.headers.get('Retry-After')).toBe('30')
    await expect(response.text()).resolves.toContain('Payment status temporarily unavailable')
    expect(paymentGatewayService.getPaymentStatus).not.toHaveBeenCalled()
  })

  it('still answers 500 when a candidate credential read fails for an unrelated reason', async () => {
    findMock.mockResolvedValue([makeTransaction()] as never)
    credentialsService.resolve.mockImplementationOnce(async () => {
      throw new Error('database down')
    })

    const response = await returnGet(new Request(returnUrl(signedReturn('key-a'))))

    expect(response.status).toBe(500)
  })

  it('fails closed when more than one candidate verifies the signature', async () => {
    const first = makeTransaction({ id: 'txn-1' })
    const second = makeTransaction({ id: 'txn-2' })
    findMock.mockResolvedValue([first, second] as never)

    const response = await returnGet(new Request(returnUrl(signedReturn('key-a'))))

    expect(response.status).toBe(400)
    expect(paymentGatewayService.getPaymentStatus).not.toHaveBeenCalled()
  })

  it('falls back to the stored status and reports when the canonical status read fails', async () => {
    const reportError = jest.fn()
    registerTelemetryRuntime({ reportError } as unknown as TelemetryRuntime)
    findMock.mockResolvedValue([makeTransaction()] as never)
    paymentGatewayService.getPaymentStatus.mockRejectedValue(new Error('Autopay unreachable'))

    const response = await returnGet(new Request(returnUrl(signedReturn('key-a'))))

    expect(response.headers.get('Location')).toBe(SUCCESS_URL)
    expect(reportError).toHaveBeenCalledWith(expect.any(Error), {
      module: 'gateway_autopay',
      code: 'gateway_autopay.return_failed',
    })
  })

  it('never redirects to an address taken from the request', async () => {
    findMock.mockResolvedValue([makeTransaction()] as never)
    paymentGatewayService.getPaymentStatus.mockResolvedValue({ status: 'captured' })

    const response = await returnGet(new Request(returnUrl({
      ...signedReturn('key-a'),
      redirect: 'https://evil.example.com',
      returnUrl: 'https://evil.example.com',
      successUrl: 'https://evil.example.com',
    })))

    expect(response.headers.get('Location')).toBe(SUCCESS_URL)
  })

  it('shows a neutral page instead of redirecting to an unsafe stored address', async () => {
    const transaction = makeTransaction()
    transaction.gatewayMetadata.returnTargets = { successUrl: 'javascript:alert(1)', cancelUrl: null }
    findMock.mockResolvedValue([transaction] as never)
    paymentGatewayService.getPaymentStatus.mockResolvedValue({ status: 'captured' })

    const response = await returnGet(new Request(returnUrl(signedReturn('key-a'))))

    expect(response.status).toBe(200)
    expect(response.headers.get('Location')).toBeNull()
  })

  it('answers 429 before touching the database when a trusted IP is throttled', async () => {
    rateLimiterService = {
      trustProxyDepth: 1,
      consume: jest.fn(async () => ({ allowed: false, msBeforeNext: 1000, remainingPoints: 0, degraded: false })),
    }

    const response = await returnGet(
      new Request(returnUrl(signedReturn('key-a')), {
        headers: { 'x-forwarded-for': '203.0.113.9' },
      }),
    )

    expect(response.status).toBe(429)
    expect(findMock).not.toHaveBeenCalled()
    expect(rateLimiterService.consume).toHaveBeenCalledWith('return:203.0.113.9', {
      points: 60,
      duration: 60,
      keyPrefix: 'gateway_autopay:public',
    })
  })

  it('keeps valid signed returns working at trustProxyDepth=0 after 60+ invalid requests and isolates verified transactions', async () => {
    const counts = installStatefulPublicLimiter(0)
    const tenantA = makeTransaction({ id: 'txn-a', tenantId: 'tenant-a', organizationId: 'org-a' })
    const tenantB = makeTransaction({ id: 'txn-b', tenantId: 'tenant-b', organizationId: 'org-b' })
    findMock.mockResolvedValue([tenantA, tenantB] as never)
    paymentGatewayService.getPaymentStatus.mockResolvedValue({ status: 'captured' })

    for (let attempt = 0; attempt < 60; attempt += 1) {
      const invalidRes = await returnGet(new Request(returnUrl(signedReturn('wrong-key'))))
      expect(invalidRes.status).toBe(400)
    }

    findMock.mockClear()
    credentialsService.resolve.mockClear()
    const throttledInvalid = await returnGet(new Request(returnUrl(signedReturn('wrong-key'))))
    expect(throttledInvalid.status).toBe(429)
    expect(findMock).not.toHaveBeenCalled()
    expect(credentialsService.resolve).not.toHaveBeenCalled()

    // Control: launch route unverified bucket is isolated from return route.
    const launchRes = await launchGet(new Request(launchUrl(ORDER_ID, createLaunchGrant().token)))
    expect(launchRes.status).toBe(404)

    // Valid signed return MUST still succeed after invalid flood at depth 0.
    const validA = await returnGet(new Request(returnUrl(signedReturn('key-a'))))
    expect(validA.status).toBe(302)
    expect(counts.has('gateway_autopay:public:return:unknown')).toBe(false)

    // Exhausting tenant A's verified bucket throttles before getPaymentStatus without affecting tenant B.
    for (let attempt = 1; attempt < 60; attempt += 1) {
      const res = await returnGet(new Request(returnUrl(signedReturn('key-a'))))
      expect(res.status).toBe(302)
    }
    paymentGatewayService.getPaymentStatus.mockClear()
    const throttledA = await returnGet(new Request(returnUrl(signedReturn('key-a'))))
    expect(throttledA.status).toBe(429)
    expect(paymentGatewayService.getPaymentStatus).not.toHaveBeenCalled()

    const validB = await returnGet(new Request(returnUrl(signedReturn('key-b'))))
    expect(validB.status).toBe(302)
    expect(paymentGatewayService.getPaymentStatus).toHaveBeenCalledTimes(1)
  })

  it('bounds novel invalid return floods before DB and credential resolution at trustProxyDepth=0', async () => {
    installStatefulPublicLimiter(0)
    findMock.mockResolvedValue([makeTransaction()] as never)

    for (let i = 0; i < 60; i += 1) {
      const res = await returnGet(new Request(returnUrl(signedReturn(`wrong-key-${i}`))))
      expect(res.status).toBe(400)
    }
    for (let i = 0; i < 10; i += 1) {
      const res = await returnGet(new Request(returnUrl(signedReturn(`novel-wrong-${i}`))))
      expect(res.status).toBe(429)
    }

    findMock.mockClear()
    credentialsService.resolve.mockClear()
    for (let i = 0; i < 5; i += 1) {
      const blocked = await returnGet(new Request(returnUrl(signedReturn(`blocked-wrong-${i}`))))
      expect(blocked.status).toBe(429)
    }
    expect(findMock).not.toHaveBeenCalled()
    expect(credentialsService.resolve).not.toHaveBeenCalled()
  })

  it('caps concurrent in-flight return verifications at trustProxyDepth=0 and releases capacity for valid returns', async () => {
    installStatefulPublicLimiter(0)
    const resolvers: Array<() => void> = []
    findMock.mockImplementation(async () => new Promise((resolve) => {
      resolvers.push(() => resolve([] as never))
    }))
    paymentGatewayService.getPaymentStatus.mockResolvedValue({ status: 'captured' })

    const inflight = Array.from({ length: 8 }, (_, idx) =>
      returnGet(new Request(returnUrl(signedReturn(`wrong-concurrent-${idx}`)))),
    )
    await new Promise((resolve) => setImmediate(resolve))
    expect(findMock).toHaveBeenCalledTimes(8)

    const overflow = await returnGet(new Request(returnUrl(signedReturn('wrong-overflow'))))
    expect(overflow.status).toBe(429)
    expect(overflow.headers.get('retry-after')).toBe('1')
    expect(findMock).toHaveBeenCalledTimes(8)

    while (resolvers.length > 0) resolvers.shift()?.()
    const responses = await Promise.all(inflight)
    expect(responses.every((res) => res.status === 400)).toBe(true)

    findMock.mockResolvedValueOnce([makeTransaction()] as never)
    const validAfterBurst = await returnGet(new Request(returnUrl(signedReturn('key-a'))))
    expect(validAfterBurst.status).toBe(302)
  })

  it('fails open and reports telemetry when the rate limiter throws', async () => {
    const reportError = jest.fn()
    registerTelemetryRuntime({ reportError } as unknown as TelemetryRuntime)
    rateLimiterService = {
      trustProxyDepth: 1,
      consume: jest.fn(async () => {
        throw new Error('redis down')
      }),
    }
    findMock.mockResolvedValue([makeTransaction()] as never)
    paymentGatewayService.getPaymentStatus.mockResolvedValue({ status: 'captured' })

    const response = await returnGet(
      new Request(returnUrl(signedReturn('key-a')), {
        headers: { 'x-forwarded-for': '203.0.113.9' },
      }),
    )

    expect(response.status).toBe(302)
    expect(reportError).toHaveBeenCalledWith(expect.any(Error), {
      module: 'gateway_autopay',
      code: 'gateway_autopay.public_rate_limit_failed',
    })
  })
})
