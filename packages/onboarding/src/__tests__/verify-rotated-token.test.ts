import { GET } from '../modules/onboarding/api/get/onboarding/verify'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { OnboardingService } from '../modules/onboarding/lib/service'
import { setupInitialTenant } from '@open-mercato/core/modules/auth/lib/setup-app'

jest.mock('next/server', () => ({ ...jest.requireActual<typeof import('next/server')>('next/server'), after: jest.fn() }))
jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: jest.fn() }))
jest.mock('@open-mercato/onboarding/modules/onboarding/lib/service')
jest.mock('@open-mercato/core/modules/auth/lib/setup-app', () => ({ setupInitialTenant: jest.fn() }))
jest.mock('@open-mercato/onboarding/modules/onboarding/lib/consentClientIp', () => ({ resolveConsentClientIp: jest.fn() }))
jest.mock('../modules/onboarding/lib/verify-base-url', () => ({
  resolveVerifyRedirectBaseUrl: () => ({ ok: true, baseUrl: 'https://app.example.test' }),
}))

it.each(['rotated', 'expired'])('rejects a %s token after losing the verification claim before tenant setup', async (scenario) => {
  const env = jest.replaceProperty(process, 'env', { ...process.env, SELF_SERVICE_ONBOARDING_ENABLED: 'true' })
  const pending = { id: 'request-id', status: 'pending', tokenHash: 'original-hash', expiresAt: new Date(Date.now() + 60_000) }
  const current = {
    ...pending,
    tokenHash: scenario === 'rotated' ? 'new-hash' : pending.tokenHash,
    expiresAt: new Date(Date.now() + (scenario === 'expired' ? -60_000 : 60_000)),
  }
  const markCompleted = jest.fn()
  const manager = { fork: jest.fn() }
  manager.fork.mockReturnValue(manager)
  jest.mocked(createRequestContainer).mockResolvedValue({ resolve: () => manager } as never)
  jest.mocked(OnboardingService).mockImplementation(() => ({
    findByToken: jest.fn().mockResolvedValue(pending),
    startProcessing: jest.fn().mockResolvedValue(false),
    findById: jest.fn().mockResolvedValue(current),
    markCompleted,
  } as never))
  jest.mocked(setupInitialTenant).mockClear()
  try {
    const response = await GET(new Request(`https://app.example.test/api/onboarding/onboarding/verify?token=${'a'.repeat(64)}`))
    expect(response.headers.get('location')).toBe('https://app.example.test/onboarding?status=invalid')
    expect(setupInitialTenant).not.toHaveBeenCalled()
    expect(markCompleted).not.toHaveBeenCalled()
  } finally {
    env.restore()
    jest.clearAllMocks()
  }
})
