import type { QueuedJob } from '@open-mercato/queue'
import handler, { metadata } from '../system-email-delivery'
import type { SystemEmailDeliveryJob } from '../../lib/system-email-queue'

const findOneWithDecryptionMock = jest.fn()
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryptionMock(...args),
}))

const deliverSystemEmailMock = jest.fn()
jest.mock('../../lib/system-email', () => ({
  deliverSystemEmail: (...args: unknown[]) => deliverSystemEmailMock(...args),
}))

const enqueueMock = jest.fn(async () => 'next-job-id')
jest.mock('../../lib/queue', () => ({
  COMMUNICATION_CHANNELS_QUEUES: { systemEmail: 'communication-channels-system-email' },
  getCommunicationChannelsQueue: jest.fn(() => ({ enqueue: enqueueMock })),
}))

const emitMock = jest.fn(async () => undefined)
jest.mock('../../events', () => ({
  emitCommunicationChannelsEvent: (...args: unknown[]) => emitMock(...args),
}))

const reportErrorMock = jest.fn()
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: reportErrorMock }),
}))

const warnMock = jest.fn()
const errorLogMock = jest.fn()
jest.mock('@open-mercato/shared/lib/logger', () => ({
  createLogger: () => ({ child: () => ({ warn: (...args: unknown[]) => warnMock(...args), error: (...args: unknown[]) => errorLogMock(...args) }) }),
}))

const TENANT_ID = '22222222-2222-2222-2222-222222222222'
const ORGANIZATION_ID = '33333333-3333-3333-3333-333333333333'
const DELIVERY_ID = '11111111-1111-1111-1111-111111111111'

type DeliveryRow = Record<string, unknown> & { status: string; attempts: number }

function makeRow(overrides: Partial<DeliveryRow> = {}): DeliveryRow {
  return {
    id: DELIVERY_ID,
    tenantId: TENANT_ID,
    organizationId: ORGANIZATION_ID,
    status: 'pending',
    attempts: 0,
    recipient: 'user@example.com',
    subject: 'Reset your password',
    htmlBody: '<p>secret link</p>',
    textBody: 'secret link',
    attachments: JSON.stringify([{ filename: 'a.pdf', content: 'YQ==' }]),
    fromAddress: 'from@example.com',
    fromIsInstanceDefault: true,
    replyTo: null,
    providerKey: null,
    lastError: null,
    sentAt: null,
    ...overrides,
  }
}

function makeJob(attempt = 1): QueuedJob<SystemEmailDeliveryJob> {
  return {
    id: 'job-1',
    createdAt: new Date().toISOString(),
    payload: {
      deliveryId: DELIVERY_ID,
      scope: { tenantId: TENANT_ID, organizationId: ORGANIZATION_ID },
      attempt,
    },
  }
}

function makeCtx(
  flush: jest.Mock = jest.fn(async () => undefined),
  claim = jest.fn(async () => 1),
  settled = 1,
) {
  const nativeUpdate = async (_entity: unknown, _where: unknown, changes: { status?: string }) => {
    if (!changes.status) return claim()
    await flush()
    return settled
  }
  return {
    jobId: 'job-1',
    attemptNumber: 1,
    queueName: 'communication-channels-system-email',
    resolve: ((name: string) => {
      if (name === 'em') return { fork: () => ({ nativeUpdate, fork: () => ({ nativeUpdate }) }) }
      return null
    }) as <T>(name: string) => T,
  }
}

function expectContentPurged(row: DeliveryRow) {
  expect(row.recipient).toBeNull()
  expect(row.subject).toBeNull()
  expect(row.htmlBody).toBeNull()
  expect(row.textBody).toBeNull()
  expect(row.attachments).toBeNull()
  expect(row.replyTo).toBeNull()
  expect(row.lastError).toBeNull()
}

describe('system-email-delivery worker', () => {
  const originalEnv = process.env

  beforeEach(() => {
    process.env = { ...originalEnv, SYSTEM_EMAIL_PROVIDER: 'resend' }
    delete process.env.OM_SYSTEM_EMAIL_MAX_ATTEMPTS
    findOneWithDecryptionMock.mockReset()
    deliverSystemEmailMock.mockReset()
    enqueueMock.mockClear()
    emitMock.mockClear()
    reportErrorMock.mockClear()
    warnMock.mockClear()
    errorLogMock.mockClear()
  })

  afterEach(() => {
    process.env = originalEnv
  })

  it('targets the system email queue', () => {
    expect(metadata.queue).toBe('communication-channels-system-email')
    expect(metadata.id).toBe('communication_channels:system-email-delivery')
    expect(metadata.concurrency).toBe(5)
  })

  it('loads the row inside the job tenant scope', async () => {
    findOneWithDecryptionMock.mockResolvedValue(null)
    await handler(makeJob(), makeCtx())
    expect(findOneWithDecryptionMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      { id: DELIVERY_ID, tenantId: TENANT_ID, organizationId: ORGANIZATION_ID },
      undefined,
      { tenantId: TENANT_ID, organizationId: ORGANIZATION_ID },
    )
    expect(deliverSystemEmailMock).not.toHaveBeenCalled()
  })

  it.each(['sent', 'failed'])('skips a row that is already %s', async (status) => {
    findOneWithDecryptionMock.mockResolvedValue(makeRow({ status }))
    await handler(makeJob(), makeCtx())
    expect(deliverSystemEmailMock).not.toHaveBeenCalled()
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it('delivers the stored email, marks it sent and purges content', async () => {
    const row = makeRow()
    findOneWithDecryptionMock.mockResolvedValue(row)
    deliverSystemEmailMock.mockResolvedValue({ providerKey: 'resend' })
    const flush = jest.fn(async () => undefined)

    await handler(makeJob(), makeCtx(flush))

    const [, payload, body] = deliverSystemEmailMock.mock.calls[0]
    expect(payload).toEqual(expect.objectContaining({
      to: 'user@example.com',
      subject: 'Reset your password',
      from: 'from@example.com',
      fromIsInstanceDefault: true,
      tenantId: TENANT_ID,
      organizationId: ORGANIZATION_ID,
      attachments: [{ filename: 'a.pdf', content: 'YQ==' }],
    }))
    expect(body).toEqual({ html: '<p>secret link</p>', text: 'secret link', body: '<p>secret link</p>', bodyFormat: 'html' })
    expect(row.status).toBe('sent')
    expect(row.attempts).toBe(1)
    expect(row.providerKey).toBe('resend')
    expect(row.sentAt).toBeInstanceOf(Date)
    expectContentPurged(row)
    expect(flush).toHaveBeenCalledTimes(1)
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it('emits the sent event with the provider message id so the caller can link delivery statuses', async () => {
    findOneWithDecryptionMock.mockResolvedValue(makeRow())
    deliverSystemEmailMock.mockResolvedValue({ providerKey: 'resend', externalMessageId: 'em_1' })

    await handler(makeJob(), makeCtx())

    expect(emitMock).toHaveBeenCalledWith(
      'communication_channels.system_email.sent',
      {
        deliveryId: DELIVERY_ID,
        tenantId: TENANT_ID,
        organizationId: ORGANIZATION_ID,
        providerKey: 'resend',
        externalMessageId: 'em_1',
        attempts: 1,
      },
      { persistent: true, tenantId: TENANT_ID, organizationId: ORGANIZATION_ID },
    )
  })

  it('keeps the row sent and reports it when the sent event cannot be emitted', async () => {
    const row = makeRow()
    findOneWithDecryptionMock.mockResolvedValue(row)
    deliverSystemEmailMock.mockResolvedValue({ providerKey: 'resend' })
    emitMock.mockRejectedValueOnce(new Error('bus down'))

    await expect(handler(makeJob(), makeCtx())).resolves.toBeUndefined()

    expect(row.status).toBe('sent')
    expect(reportErrorMock).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({
      code: 'communication_channels.system_email_sent_event_failed',
    }))
  })

  it('does not emit the sent event when settlement fails because the lease was lost', async () => {
    findOneWithDecryptionMock.mockResolvedValue(makeRow())
    deliverSystemEmailMock.mockResolvedValue({ providerKey: 'resend', externalMessageId: 'em_1' })

    await handler(makeJob(), makeCtx(jest.fn(async () => undefined), jest.fn(async () => 1), 0))

    expect(emitMock).not.toHaveBeenCalled()
  })

  it('renews ownership during a slow send and stops after settlement', async () => {
    jest.useFakeTimers()
    try {
      const row = makeRow()
      const claim = jest.fn(async () => 1)
      const flush = jest.fn(async () => undefined)
      findOneWithDecryptionMock.mockResolvedValue(row)
      deliverSystemEmailMock.mockImplementationOnce(() =>
        new Promise((resolve) => setTimeout(() => resolve({ providerKey: 'smtp' }), 365_000)),
      )

      const send = handler(makeJob(), makeCtx(flush, claim))
      await jest.advanceTimersByTimeAsync(365_000)
      await send
      expect(claim).toHaveBeenCalledTimes(7)
      expect(flush).toHaveBeenCalledTimes(1)
      expect(row.status).toBe('sent')
      await jest.advanceTimersByTimeAsync(60_000)
      expect(claim).toHaveBeenCalledTimes(7)
    } finally {
      jest.useRealTimers()
    }
  })

  it('re-enqueues a transient failure with backoff and keeps the content', async () => {
    const row = makeRow()
    findOneWithDecryptionMock.mockResolvedValue(row)
    deliverSystemEmailMock.mockRejectedValue(new Error('503 Service Unavailable'))

    await handler(makeJob(), makeCtx())

    expect(row.status).toBe('pending')
    expect(row.attempts).toBe(1)
    expect(row.lastError).toBe('[internal] transient system email delivery failure')
    expect(row.htmlBody).toBe('<p>secret link</p>')
    expect(enqueueMock).toHaveBeenCalledTimes(1)
    const [job, options] = enqueueMock.mock.calls[0] as unknown as [Record<string, unknown>, { delayMs: number }]
    expect(job).toEqual({
      deliveryId: DELIVERY_ID,
      scope: { tenantId: TENANT_ID, organizationId: ORGANIZATION_ID },
      attempt: 2,
    })
    expect(options.delayMs).toBeGreaterThanOrEqual(30_000)
    expect(emitMock).not.toHaveBeenCalled()
  })

  it('fails a permanent error without retrying, emits the event and reports it', async () => {
    const row = makeRow()
    findOneWithDecryptionMock.mockResolvedValue(row)
    const error = new Error('Recipient address rejected')
    deliverSystemEmailMock.mockRejectedValue(error)

    await handler(makeJob(), makeCtx())

    expect(row.status).toBe('failed')
    expect(row.attempts).toBe(1)
    expectContentPurged(row)
    expect(enqueueMock).not.toHaveBeenCalled()
    expect(reportErrorMock).toHaveBeenCalledWith(new Error('[internal] permanent system email delivery failure'), expect.objectContaining({ module: 'communication_channels' }))
    expect(emitMock).toHaveBeenCalledWith(
      'communication_channels.system_email.delivery_failed',
      {
        deliveryId: DELIVERY_ID,
        tenantId: TENANT_ID,
        organizationId: ORGANIZATION_ID,
        providerKey: 'resend',
        attempts: 1,
        error: '[internal] permanent system email delivery failure',
      },
      { persistent: true, tenantId: TENANT_ID, organizationId: ORGANIZATION_ID },
    )
    const [, eventPayload] = emitMock.mock.calls[0] as unknown as [string, Record<string, unknown>]
    expect(JSON.stringify(eventPayload)).not.toContain('user@example.com')
  })

  it('gives up on a transient failure once the attempt budget is spent', async () => {
    process.env.OM_SYSTEM_EMAIL_MAX_ATTEMPTS = '3'
    const row = makeRow({ attempts: 2 })
    findOneWithDecryptionMock.mockResolvedValue(row)
    deliverSystemEmailMock.mockRejectedValue(new Error('ETIMEDOUT'))

    await handler(makeJob(3), makeCtx())

    expect(row.status).toBe('failed')
    expect(row.attempts).toBe(3)
    expectContentPurged(row)
    expect(enqueueMock).not.toHaveBeenCalled()
    expect(emitMock).toHaveBeenCalledTimes(1)
  })

  it.each([
    { transient: true, attempts: 0, terminal: false },
    { transient: false, attempts: 0, terminal: true },
    { transient: true, attempts: 7, terminal: true },
  ])('protects provider diagnostics (transient=$transient, terminal=$terminal)', async ({ transient, attempts, terminal }) => {
    const row = makeRow({ attempts })
    findOneWithDecryptionMock.mockResolvedValue(row)
    const error = Object.assign(new Error('Rejected private name <user@example.com>: secret link'), {
      transient,
      cause: new Error('secret link for user@example.com'),
      response: { recipient: 'user@example.com' },
    })
    deliverSystemEmailMock.mockRejectedValue(error)
    const persisted: DeliveryRow[] = []
    const flush = jest.fn(async () => { persisted.push({ ...row }) })

    await handler(makeJob(attempts + 1), makeCtx(flush))

    const diagnostics = [persisted.map((entry) => entry.lastError),
      warnMock.mock.calls, errorLogMock.mock.calls, emitMock.mock.calls,
      reportErrorMock.mock.calls.map(([reported, context]) => ({
        message: reported.message, stack: reported.stack, cause: reported.cause,
        response: reported.response, context,
      })), enqueueMock.mock.calls]
    const serialized = JSON.stringify(diagnostics)
    for (const secret of ['user@example.com', 'private name', 'secret link']) {
      expect(serialized).not.toContain(secret)
    }
    expect(flush).toHaveBeenCalledTimes(1)
    expect(row.status).toBe(terminal ? 'failed' : 'pending')
    if (terminal) {
      expectContentPurged(row)
      expect(reportErrorMock).toHaveBeenCalledTimes(1)
      expect(emitMock).toHaveBeenCalledTimes(1)
    } else {
      expect(row.recipient).toBe('user@example.com')
      expect(row.lastError).toBe('[internal] transient system email delivery failure')
      expect(enqueueMock).toHaveBeenCalledTimes(1)
    }
  })

  it('requires an exclusive attempt claim when two jobs read the same pending row', async () => {
    findOneWithDecryptionMock.mockImplementation(async () => makeRow())
    deliverSystemEmailMock.mockResolvedValue({ providerKey: 'resend' })
    const claim = jest.fn().mockResolvedValueOnce(1).mockResolvedValueOnce(0)
    const context = makeCtx(undefined, claim)
    await Promise.all([handler(makeJob(), context), handler(makeJob(), context)])
    expect(claim).toHaveBeenCalledTimes(2)
    expect(deliverSystemEmailMock).toHaveBeenCalledTimes(1)
  })

  it('does not send an obsolete attempt or run the next attempt before its deadline', async () => {
    const nextAttemptAt = new Date(Date.now() + 60_000)
    findOneWithDecryptionMock.mockResolvedValue(makeRow({ attempts: 1, nextAttemptAt }))
    await handler(makeJob(1), makeCtx())
    await handler(makeJob(2), makeCtx())
    expect(deliverSystemEmailMock).not.toHaveBeenCalled()
    expect(enqueueMock).toHaveBeenCalledWith(expect.objectContaining({ attempt: 2 }), expect.objectContaining({ delayMs: expect.any(Number) }))
  })

  it('rethrows when the outcome cannot be recorded', async () => {
    findOneWithDecryptionMock.mockResolvedValue(makeRow())
    deliverSystemEmailMock.mockResolvedValue({ providerKey: 'resend' })
    const flush = jest.fn(async () => {
      throw new Error('connection terminated')
    })

    await expect(handler(makeJob(), makeCtx(flush))).rejects.toThrow('connection terminated')
  })
})
