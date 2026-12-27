/** @jest-environment node */
const mockCreateRequestContainer = jest.fn()
const mockEnqueueOnboardingSignupEmail = jest.fn()

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => mockCreateRequestContainer(...args),
}))

jest.mock('@open-mercato/onboarding/modules/onboarding/lib/signup-email-queue', () => ({
  enqueueOnboardingSignupEmail: (...args: unknown[]) => mockEnqueueOnboardingSignupEmail(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  loadDictionary: jest.fn(async () => ({})),
}))

jest.mock('@open-mercato/onboarding/modules/onboarding/lib/verify-base-url', () => ({
  resolveVerifyRedirectBaseUrl: jest.fn(() => ({ ok: true, baseUrl: 'https://app.example.com' })),
}))

jest.mock('@open-mercato/onboarding/modules/onboarding/lib/verify-provisioning', () => ({
  provisionVerifiedOnboardingRequest: jest.fn(),
  resolveOnboardingVerifyTokenState: jest.fn(),
}))

import { POST as postOnboarding } from '../onboarding'
import { POST as postVerify } from '../../verify/route'

describe('onboarding API routes reject phishing URLs, domains, and control characters (#13976)', () => {
  const originalEnabled = process.env.SELF_SERVICE_ONBOARDING_ENABLED

  beforeEach(() => {
    jest.clearAllMocks()
    process.env.SELF_SERVICE_ONBOARDING_ENABLED = 'true'
  })

  afterAll(() => {
    if (originalEnabled === undefined) delete process.env.SELF_SERVICE_ONBOARDING_ENABLED
    else process.env.SELF_SERVICE_ONBOARDING_ENABLED = originalEnabled
  })

  it('rejects organizationName containing a phishing URL/domain on POST /api/onboarding/onboarding before DB or queue work', async () => {
    const response = await postOnboarding(new Request('https://app.example.com/api/onboarding/onboarding', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email: 'victim@example.test',
        firstName: 'Jane',
        lastName: 'Doe',
        organizationName: 'Your account is locked, visit example.org/unlock',
        termsAccepted: true,
        marketingConsent: false,
      }),
    }))

    expect(response.status).toBe(400)
    const body = await response.json() as { ok: boolean; fieldErrors?: Record<string, string> }
    expect(body.ok).toBe(false)
    expect(body.fieldErrors?.organizationName).toContain('without links, domains')
    expect(mockCreateRequestContainer).not.toHaveBeenCalled()
    expect(mockEnqueueOnboardingSignupEmail).not.toHaveBeenCalled()
  })

  it('distinguishes invalid control/link text from empty required fields on POST /api/onboarding/onboarding', async () => {
    const response = await postOnboarding(new Request('https://app.example.com/api/onboarding/onboarding', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email: 'victim@example.test',
        firstName: 'Click https://evil.example/reset',
        lastName: '   ',
        organizationName: 'Acme\r\nUrgent',
        termsAccepted: true,
        marketingConsent: false,
      }),
    }))

    expect(response.status).toBe(400)
    const body = await response.json() as { ok: boolean; fieldErrors?: Record<string, string> }
    expect(body.ok).toBe(false)
    expect(body.fieldErrors?.firstName).toContain('without links, domains')
    expect(body.fieldErrors?.lastName).toBe('Last name is required.')
    expect(body.fieldErrors?.organizationName).toContain('without links, domains')
    expect(mockCreateRequestContainer).not.toHaveBeenCalled()
  })

  it('rejects unsafe firstName, lastName, and organizationName on POST /api/onboarding/verify', async () => {
    const response = await postVerify(new Request('https://app.example.com/api/onboarding/verify', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: 'a'.repeat(64),
        firstName: 'Click www.evil.example',
        lastName: 'Doe\u202E',
        organizationName: 'Visit example.org/unlock',
        password: 'ValidPassword1!',
        confirmPassword: 'ValidPassword1!',
      }),
    }))

    expect(response.status).toBe(400)
    const body = await response.json() as { ok: boolean; fieldErrors?: Record<string, string> }
    expect(body.ok).toBe(false)
    expect(body.fieldErrors?.firstName).toContain('without links, domains')
    expect(body.fieldErrors?.lastName).toContain('without links, domains')
    expect(body.fieldErrors?.organizationName).toContain('without links, domains')
    expect(mockCreateRequestContainer).not.toHaveBeenCalled()
  })
})
