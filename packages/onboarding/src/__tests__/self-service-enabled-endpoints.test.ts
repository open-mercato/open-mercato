import { GET as getOnboardingStatus } from '../modules/onboarding/api/get/onboarding/status'
import { GET as verifyOnboardingRequest } from '../modules/onboarding/api/get/onboarding/verify'
import {
  GET as inspectOnboardingVerify,
  POST as completeOnboardingVerify,
} from '../modules/onboarding/api/verify/route'

jest.mock('@open-mercato/onboarding/modules/onboarding/lib/consentClientIp', () => ({
  resolveConsentClientIp: jest.fn(),
}))

const originalSelfServiceOnboardingEnabled = process.env.SELF_SERVICE_ONBOARDING_ENABLED

describe('self-service onboarding route gate', () => {
  beforeEach(() => {
    process.env.SELF_SERVICE_ONBOARDING_ENABLED = 'false'
  })

  afterAll(() => {
    if (originalSelfServiceOnboardingEnabled === undefined) {
      delete process.env.SELF_SERVICE_ONBOARDING_ENABLED
    } else {
      process.env.SELF_SERVICE_ONBOARDING_ENABLED = originalSelfServiceOnboardingEnabled
    }
  })

  it.each([
    ['legacy verify redirect', verifyOnboardingRequest, 'https://app.example.com/api/onboarding/onboarding/verify', 'GET'],
    ['verify lookup', inspectOnboardingVerify, 'https://app.example.com/api/onboarding/verify?token=abc', 'GET'],
    ['verify complete', completeOnboardingVerify, 'https://app.example.com/api/onboarding/verify', 'POST'],
    ['status', getOnboardingStatus, 'https://app.example.com/api/onboarding/onboarding/status', 'GET'],
  ])('returns 404 from the %s route when self-service onboarding is disabled', async (_name, handler, url, method) => {
    const response = await handler(new Request(url, { method }))

    expect(response.status).toBe(404)
    await expect(response.json()).resolves.toEqual({
      ok: false,
      error: 'Self-service onboarding is disabled.',
    })
  })
})
