/** @jest-environment node */
const createRoutedQueueProducer = jest.fn()

jest.mock('@open-mercato/queue', () => ({
  createRoutedQueueProducer: (...args: unknown[]) => createRoutedQueueProducer(...args),
}), { virtual: true })

import {
  enqueueOnboardingSignupEmail,
  getOnboardingSignupEmailQueue,
  isOnboardingSignupEmailJobPayload,
  ONBOARDING_SIGNUP_EMAIL_CONCURRENCY,
  ONBOARDING_SIGNUP_EMAIL_QUEUE,
  resetOnboardingSignupEmailQueueForTests,
} from '../signup-email-queue'

describe('onboarding signup-email queue helper', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    resetOnboardingSignupEmailQueueForTests()
  })

  it('creates a cached routed queue producer and enqueues typed jobs', async () => {
    const enqueue = jest.fn().mockResolvedValue('job-42')
    createRoutedQueueProducer.mockReturnValue({ name: ONBOARDING_SIGNUP_EMAIL_QUEUE, enqueue })

    const payload = {
      kind: 'verification' as const,
      requestId: 'req-1',
      locale: 'en' as const,
      requestedAt: '2026-12-21T11:00:00.000Z',
    }

    await expect(enqueueOnboardingSignupEmail(payload)).resolves.toBe('job-42')
    await getOnboardingSignupEmailQueue()

    expect(createRoutedQueueProducer).toHaveBeenCalledTimes(1)
    expect(createRoutedQueueProducer).toHaveBeenCalledWith(
      ONBOARDING_SIGNUP_EMAIL_QUEUE,
      { concurrency: ONBOARDING_SIGNUP_EMAIL_CONCURRENCY },
    )
    expect(enqueue).toHaveBeenCalledWith(payload)
  })

  it('validates all three signup email payload shapes and rejects malformed jobs', () => {
    expect(isOnboardingSignupEmailJobPayload({
      kind: 'existing-account-notice',
      userId: 'user-1',
      tenantId: 'tenant-1',
      organizationId: null,
      requestedAt: '2026-12-21T11:00:00.000Z',
    })).toBe(true)

    expect(isOnboardingSignupEmailJobPayload({
      kind: 'existing-account-notice',
      userId: 'user-1',
      tenantId: null,
      organizationId: null,
      requestedAt: '2026-12-21T11:00:00.000Z',
    })).toBe(true)

    expect(isOnboardingSignupEmailJobPayload({
      kind: 'verification',
      requestId: 'req-1',
      locale: 'pl',
      requestedAt: '2026-12-21T11:00:00.000Z',
    })).toBe(true)

    expect(isOnboardingSignupEmailJobPayload({
      kind: 'admin-notification',
      requestId: 'req-1',
      locale: 'en',
      requestedAt: '2026-12-21T11:00:00.000Z',
    })).toBe(true)

    for (const invalid of [
      null,
      undefined,
      {},
      { kind: 'unknown', requestId: 'req-1', locale: 'en', requestedAt: '2026-12-21T11:00:00.000Z' },
      { kind: 'existing-account-notice', userId: '', tenantId: 't1', organizationId: null, requestedAt: '2026-12-21T11:00:00.000Z' },
      { kind: 'existing-account-notice', userId: 'u1', organizationId: null, requestedAt: '2026-12-21T11:00:00.000Z' },
      { kind: 'existing-account-notice', userId: 'u1', tenantId: 123, organizationId: null, requestedAt: '2026-12-21T11:00:00.000Z' },
      { kind: 'verification', requestId: 'req-1', locale: '', requestedAt: '2026-12-21T11:00:00.000Z' },
      { kind: 'verification', requestId: 'req-1', locale: 'en', requestedAt: 'not-a-date' },
      { kind: 'admin-notification', requestId: '', locale: 'en', requestedAt: '2026-12-21T11:00:00.000Z' },
    ]) {
      expect(isOnboardingSignupEmailJobPayload(invalid)).toBe(false)
    }
  })
})
