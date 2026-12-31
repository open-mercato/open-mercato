import { NextResponse } from 'next/server'
import { bootstrapTest } from '@open-mercato/shared/lib/testing/bootstrap'
import { RateLimiterService } from '@open-mercato/shared/lib/ratelimit/service'
import { POST as verifyChallenge } from '../verify/route'
import { resolveSudoContext } from '../_shared'

let mockRateLimiterService: RateLimiterService | null = null

jest.mock('@open-mercato/core/bootstrap', () => ({
  getCachedRateLimiterService: () => mockRateLimiterService,
}))

jest.mock('../_shared', () => ({
  mapSudoError: jest.fn((error: unknown) => {
    if (error instanceof Error && 'statusCode' in error) {
      return NextResponse.json({ error: error.message }, { status: (error as Error & { statusCode: number }).statusCode })
    }
    return NextResponse.json({ error: 'mapped-error' }, { status: 500 })
  }),
  resolveSudoContext: jest.fn(),
}))

const mockedResolveSudoContext = resolveSudoContext as jest.MockedFunction<typeof resolveSudoContext>

const SESSION_ID = '11111111-1111-4111-8111-111111111111'
const ATTEMPTS = 50

function buildContext(userId: string) {
  return {
    auth: { sub: userId, tenantId: 'tenant-1', orgId: 'org-1' },
    organizationId: 'org-1',
    sudoChallengeService: {
      verify: jest.fn(async () => {
        throw Object.assign(new Error('Sudo verification failed'), { statusCode: 401 })
      }),
    },
  } as never as { auth: { sub: string }; organizationId: string | null; sudoChallengeService: { verify: jest.Mock } }
}

function buildVerifyRequest(password: string) {
  return new Request('https://example.test/api/security/sudo/verify', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: SESSION_ID, targetIdentifier: 'security.sudo.manage', methodType: 'password', payload: { password } }),
  })
}

async function guessRepeatedly(context: ReturnType<typeof buildContext>, attempts: number) {
  mockedResolveSudoContext.mockResolvedValue(context as never)
  const statuses: number[] = []
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const response = await verifyChallenge(buildVerifyRequest(`guess-${attempt}`))
    statuses.push(response.status)
  }
  return statuses
}

describe('security sudo verify route attempt limiting', () => {
  beforeEach(async () => {
    jest.clearAllMocks()
    await bootstrapTest({ modules: [] })
    mockRateLimiterService = new RateLimiterService({
      enabled: true,
      strategy: 'memory',
      keyPrefix: `sudo-verify-test-${Date.now()}-${Math.random()}`,
      trustProxyDepth: 0,
    })
    await mockRateLimiterService.initialize()
  })

  afterEach(async () => {
    await mockRateLimiterService?.destroy?.()
    mockRateLimiterService = null
  })

  test('AC-1: repeated sudo password guesses by one principal are rejected with 429 before reaching the verifier', async () => {
    const context = buildContext('user-attacker')

    const statuses = await guessRepeatedly(context, ATTEMPTS)

    expect(statuses).toContain(429)
    expect(statuses[statuses.length - 1]).toBe(429)
    expect(context.sudoChallengeService.verify.mock.calls.length).toBeLessThan(ATTEMPTS)
  })

  test('AC-2: one principal exhausting its sudo attempts does not block another principal', async () => {
    await guessRepeatedly(buildContext('user-attacker'), ATTEMPTS)
    const otherContext = buildContext('user-bystander')

    const [status] = await guessRepeatedly(otherContext, 1)

    expect(status).toBe(401)
    expect(otherContext.sudoChallengeService.verify).toHaveBeenCalledTimes(1)
  })
})
