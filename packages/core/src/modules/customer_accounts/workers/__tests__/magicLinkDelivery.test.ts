/** @jest-environment node */

const mockFindByEmail = jest.fn()
const mockCreateToken = jest.fn()
const mockSendEmail = jest.fn()
const mockEmit = jest.fn()
const mockLoggerError = jest.fn()
const mockLoggerWarn = jest.fn()
const mockReportError = jest.fn()
const mockConsumeEmailBudget = jest.fn()

const mockContainer = {
  resolve: jest.fn((token: string) => {
    if (token === 'customerUserService') return { findByEmail: mockFindByEmail }
    if (token === 'customerTokenService') return { createMagicLink: mockCreateToken }
    return null
  }),
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => mockContainer),
}))

jest.mock('@open-mercato/core/modules/customer_accounts/lib/authLinkEmails', () => ({
  sendCustomerMagicLinkEmail: (...args: unknown[]) => mockSendEmail(...args),
}))

jest.mock('@open-mercato/core/modules/customer_accounts/lib/authLinkEmailBudget', () => ({
  consumeCustomerAuthLinkEmailBudget: (...args: unknown[]) => mockConsumeEmailBudget(...args),
}))

jest.mock('@open-mercato/core/modules/customer_accounts/events', () => ({
  emitCustomerAccountsEvent: (...args: unknown[]) => mockEmit(...args),
}))

jest.mock('@open-mercato/shared/lib/logger', () => ({
  createLogger: () => ({
    child: () => ({
      error: (...args: unknown[]) => mockLoggerError(...args),
      warn: (...args: unknown[]) => mockLoggerWarn(...args),
    }),
  }),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: (...args: unknown[]) => mockReportError(...args) }),
}))

import handle from '@open-mercato/core/modules/customer_accounts/workers/magicLinkDelivery'

const tenantId = '11111111-1111-4111-8111-111111111111'
const orgId = '33333333-3333-4333-8333-333333333333'
const userId = '22222222-2222-4222-8222-222222222222'

function makeJob(email: string, locale = 'en') {
  return { id: 'job-1', payload: { email, tenantId, locale }, createdAt: new Date().toISOString() }
}

const ctx = { jobId: 'job-1', attemptNumber: 1, queueName: 'customer-accounts-magic-link-delivery', resolve: jest.fn() }

describe('customer_accounts:magic-link-delivery worker (#8889)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockFindByEmail.mockResolvedValue({ id: userId, tenantId, organizationId: orgId, email: 'buyer@example.com' })
    mockConsumeEmailBudget.mockResolvedValue(true)
    mockCreateToken.mockResolvedValue('raw-one-time-token')
    mockSendEmail.mockResolvedValue(undefined)
    mockEmit.mockResolvedValue(undefined)
  })

  it('mints the token and delivers the email for a known account', async () => {
    await handle(makeJob('buyer@example.com'), ctx)

    expect(mockCreateToken).toHaveBeenCalledWith(userId, tenantId)
    expect(mockSendEmail).toHaveBeenCalledWith({
      container: mockContainer,
      tenantId,
      organizationId: orgId,
      email: 'buyer@example.com',
      rawToken: 'raw-one-time-token',
      locale: 'en',
    })
  })

  it('renders the delivery email in the locale captured on the request', async () => {
    await handle(makeJob('buyer@example.com', 'de'), ctx)

    expect(mockSendEmail).toHaveBeenCalledWith(expect.objectContaining({ locale: 'de' }))
  })

  it('never puts the raw token on the event bus', async () => {
    await handle(makeJob('buyer@example.com'), ctx)

    expect(mockEmit).toHaveBeenCalledTimes(1)
    for (const call of mockEmit.mock.calls) {
      expect(JSON.stringify(call)).not.toContain('raw-one-time-token')
    }
  })

  it('keeps the worker invocation active until the lifecycle event finishes', async () => {
    let finishEvent!: () => void
    mockEmit.mockReturnValue(new Promise<void>((resolve) => { finishEvent = resolve }))
    const onComplete = jest.fn()
    const job = handle(makeJob('buyer@example.com'), ctx).then(onComplete)
    await new Promise<void>((resolve) => setImmediate(resolve))
    try {
      expect(mockEmit).toHaveBeenCalledTimes(1)
      expect(onComplete).not.toHaveBeenCalled()
    } finally {
      finishEvent()
      await job
    }
  })

  it('no-ops silently for an unknown account', async () => {
    mockFindByEmail.mockResolvedValue(null)

    await expect(handle(makeJob('nobody@example.com'), ctx)).resolves.toBeUndefined()

    expect(mockCreateToken).not.toHaveBeenCalled()
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  it('reports lifecycle-event failure without retrying a delivered email', async () => {
    const failure = new Error('event bus unavailable')
    mockEmit.mockRejectedValue(failure)

    await expect(handle(makeJob('buyer@example.com'), ctx)).resolves.toBeUndefined()
    await new Promise((resolve) => setImmediate(resolve))

    expect(mockReportError).toHaveBeenCalledWith(failure, {
      module: 'customer_accounts',
      code: 'customer_accounts.magic_link_event_failed',
    })
    expect(mockLoggerError).toHaveBeenCalledTimes(1)
    expect(mockCreateToken).toHaveBeenCalledTimes(1)
    expect(mockSendEmail).toHaveBeenCalledTimes(1)
  })

  it('rethrows on delivery failure so the queue retries, after reporting it', async () => {
    mockSendEmail.mockRejectedValue(new Error('smtp down'))

    await expect(handle(makeJob('buyer@example.com'), ctx)).rejects.toThrow('smtp down')

    expect(mockLoggerError).toHaveBeenCalledTimes(1)
    expect(mockReportError).toHaveBeenCalledWith(expect.any(Error), {
      module: 'customer_accounts',
      code: 'customer_accounts.magic_link_email_failed',
    })
  })

  it('skips token minting and email delivery when the per-recipient email budget is exhausted', async () => {
    mockConsumeEmailBudget.mockResolvedValueOnce(false)

    await expect(handle(makeJob('buyer@example.com'), ctx)).resolves.toBeUndefined()

    expect(mockConsumeEmailBudget).toHaveBeenCalledWith(mockContainer, 'magic-link', {
      email: 'buyer@example.com',
      tenantId,
    })
    expect(mockCreateToken).not.toHaveBeenCalled()
    expect(mockSendEmail).not.toHaveBeenCalled()
    expect(mockEmit).not.toHaveBeenCalled()
    expect(mockLoggerWarn).toHaveBeenCalledTimes(1)
  })
})
