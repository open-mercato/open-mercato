/** @jest-environment node */

const mockEnqueue = jest.fn(async () => 'job-42')
const mockCreateRoutedQueueProducer = jest.fn(() => ({
  name: 'customer-accounts-signup-email-delivery',
  enqueue: mockEnqueue,
}))

jest.mock('@open-mercato/queue', () => ({
  createRoutedQueueProducer: (...args: unknown[]) => mockCreateRoutedQueueProducer(...args),
}))

import {
  CUSTOMER_SIGNUP_EMAIL_CONCURRENCY,
  CUSTOMER_SIGNUP_EMAIL_QUEUE,
  enqueueCustomerSignupEmail,
  getCustomerSignupEmailQueue,
  isCustomerSignupEmailJobPayload,
  resetCustomerSignupEmailQueueForTests,
} from '../signupEmailQueue'

describe('signupEmailQueue', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    resetCustomerSignupEmailQueueForTests()
  })

  it('caches the routed queue producer until reset', async () => {
    const first = await getCustomerSignupEmailQueue()
    const second = await getCustomerSignupEmailQueue()

    expect(first).toBe(second)
    expect(mockCreateRoutedQueueProducer).toHaveBeenCalledTimes(1)
    expect(mockCreateRoutedQueueProducer).toHaveBeenCalledWith(CUSTOMER_SIGNUP_EMAIL_QUEUE, {
      concurrency: CUSTOMER_SIGNUP_EMAIL_CONCURRENCY,
    })

    resetCustomerSignupEmailQueueForTests()
    await getCustomerSignupEmailQueue()
    expect(mockCreateRoutedQueueProducer).toHaveBeenCalledTimes(2)
  })

  it('enqueues validated payloads through the cached producer', async () => {
    const payload = {
      kind: 'verification' as const,
      userId: 'user-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      locale: 'en' as const,
    }

    const jobId = await enqueueCustomerSignupEmail(payload)

    expect(jobId).toBe('job-42')
    expect(mockEnqueue).toHaveBeenCalledWith(payload)
  })

  it('rejects missing or non-string fields in payload guard', () => {
    expect(isCustomerSignupEmailJobPayload({
      kind: 'existing-account',
      userId: 'user-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      locale: 'en',
    })).toBe(true)
    expect(isCustomerSignupEmailJobPayload({
      kind: 'verification',
      userId: '   ',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      locale: 'en',
    })).toBe(false)
    expect(isCustomerSignupEmailJobPayload({
      kind: 'other',
      userId: 'user-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      locale: 'en',
    })).toBe(false)
    expect(isCustomerSignupEmailJobPayload(undefined)).toBe(false)
  })
})
