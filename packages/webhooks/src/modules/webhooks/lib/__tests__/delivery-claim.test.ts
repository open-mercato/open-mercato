import type { EntityManager } from '@mikro-orm/postgresql'
import { WebhookDeliveryEntity, WebhookEntity } from '../../data/entities'
import { processWebhookDeliveryJob, resetWebhookDeliveryForRetry } from '../delivery'

jest.mock('../../events', () => ({
  emitWebhooksEvent: jest.fn(async () => undefined),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
}))

jest.mock('../integration-state', () => ({
  isWebhookIntegrationEnabled: jest.fn(async () => true),
  WEBHOOK_INTEGRATION_DISABLED_MESSAGE: 'disabled',
}))

jest.mock('../queue', () => ({
  enqueueWebhookDelivery: jest.fn(async () => 'job-1'),
  enqueueWebhookDeliveryFromJob: jest.fn(async () => 'job-2'),
}))

jest.mock('../url-safety', () => {
  class UnsafeWebhookUrlError extends Error {}
  return {
    assertSafeWebhookDeliveryUrl: jest.fn(async () => undefined),
    safeWebhookFetch: jest.fn(),
    UnsafeWebhookUrlError,
  }
})

import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { enqueueWebhookDelivery, enqueueWebhookDeliveryFromJob } from '../queue'
import { safeWebhookFetch } from '../url-safety'

const findOneWithDecryptionMock = findOneWithDecryption as jest.MockedFunction<typeof findOneWithDecryption>
const enqueueWebhookDeliveryMock = enqueueWebhookDelivery as jest.MockedFunction<typeof enqueueWebhookDelivery>
const enqueueFromJobMock = enqueueWebhookDeliveryFromJob as jest.MockedFunction<typeof enqueueWebhookDeliveryFromJob>
const safeWebhookFetchMock = safeWebhookFetch as jest.MockedFunction<typeof safeWebhookFetch>

const JOB = { deliveryId: 'delivery-1', tenantId: 'tenant-1', organizationId: 'org-1' }

function buildDelivery(overrides: Record<string, unknown> = {}) {
  return {
    id: 'delivery-1',
    webhookId: 'webhook-1',
    eventType: 'customers.person.created',
    messageId: 'msg-1',
    payload: { type: 'customers.person.created', timestamp: new Date().toISOString(), data: {} },
    status: 'pending',
    attemptNumber: 0,
    maxAttempts: 3,
    targetUrl: 'https://example.com/hook',
    organizationId: 'org-1',
    tenantId: 'tenant-1',
    enqueuedAt: new Date(),
    ...overrides,
  }
}

function buildEm(delivery: Record<string, unknown>, claimedRows: number) {
  return {
    findOne: jest.fn(async () => delivery),
    nativeUpdate: jest.fn(async () => claimedRows),
    flush: jest.fn(async () => undefined),
  }
}

describe('processWebhookDeliveryJob — delivery claim', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    findOneWithDecryptionMock.mockImplementation(async (em, entity) => {
      if (entity === WebhookDeliveryEntity) {
        return (em as unknown as { findOne: () => Promise<unknown> }).findOne() as never
      }
      return {
        id: 'webhook-1',
        url: 'https://example.com/hook',
        secret: 'whsec_dGVzdC1zZWNyZXQ=',
        previousSecret: null,
        httpMethod: 'POST',
        timeoutMs: 5000,
        customHeaders: null,
        isActive: true,
        consecutiveFailures: 0,
        autoDisableThreshold: 0,
        organizationId: 'org-1',
        tenantId: 'tenant-1',
      } as never
    })
    safeWebhookFetchMock.mockResolvedValue(new Response('ok', { status: 200 }))
  })

  it.each(['delivered', 'failed', 'expired'])('ignores a job for a %s delivery', async (status) => {
    const delivery = buildDelivery({ status })
    const em = buildEm(delivery, 1)

    const result = await processWebhookDeliveryJob(em as unknown as EntityManager, JOB, { scheduleRetries: false })

    expect(result).toBeNull()
    expect(findOneWithDecryptionMock).not.toHaveBeenCalledWith(
      expect.anything(),
      WebhookEntity,
      expect.anything(),
      expect.anything(),
      expect.anything(),
    )
    expect(em.nativeUpdate).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
    expect(safeWebhookFetchMock).not.toHaveBeenCalled()
    expect(delivery.status).toBe(status)
  })

  it('does not send when another worker holds the claim and rechecks once the lease ends', async () => {
    const delivery = buildDelivery()
    const em = buildEm(delivery, 0)

    const result = await processWebhookDeliveryJob(em as unknown as EntityManager, JOB)

    expect(result).toBeNull()
    expect(em.nativeUpdate).toHaveBeenCalledTimes(1)
    expect(em.flush).not.toHaveBeenCalled()
    expect(safeWebhookFetchMock).not.toHaveBeenCalled()
    expect(enqueueFromJobMock).toHaveBeenCalledWith(JOB, 5000 + 15_000 + 1000)
    expect(enqueueWebhookDeliveryMock).not.toHaveBeenCalled()
  })

  it('enqueues a retry without starting a consumer from the delivery worker', async () => {
    const delivery = buildDelivery()
    const em = buildEm(delivery, 1)
    safeWebhookFetchMock.mockResolvedValueOnce(new Response('retry later', { status: 503 }))

    await expect(processWebhookDeliveryJob(em as unknown as EntityManager, JOB)).resolves.toEqual({
      deliveryId: JOB.deliveryId,
      status: 'pending',
    })

    expect(delivery.attemptNumber).toBe(1)
    expect(delivery.nextRetryAt).toEqual(expect.any(Date))
    expect(enqueueFromJobMock).toHaveBeenCalledWith(JOB, expect.any(Number))
    expect(enqueueWebhookDeliveryMock).not.toHaveBeenCalled()
  })

  it('rechecks a delivery with a scheduled retry once the retry is due', async () => {
    const em = buildEm(buildDelivery({ nextRetryAt: new Date(Date.now() + 120_000) }), 0)

    await processWebhookDeliveryJob(em as unknown as EntityManager, JOB)

    expect(safeWebhookFetchMock).not.toHaveBeenCalled()
    const [, recheckDelayMs] = enqueueFromJobMock.mock.calls[0]
    expect(recheckDelayMs).toBeGreaterThan(110_000)
    expect(recheckDelayMs).toBeLessThanOrEqual(121_000)
  })

  it('fails the job when the recheck cannot be scheduled so the queue retries it', async () => {
    const em = buildEm(buildDelivery(), 0)
    enqueueFromJobMock.mockRejectedValueOnce(new Error('queue unavailable'))

    await expect(processWebhookDeliveryJob(em as unknown as EntityManager, JOB)).rejects.toThrow('queue unavailable')

    expect(safeWebhookFetchMock).not.toHaveBeenCalled()
    expect(em.nativeUpdate).toHaveBeenCalledTimes(1)
  })

  it('does not schedule a recheck when retries are not scheduled', async () => {
    const em = buildEm(buildDelivery(), 0)

    await processWebhookDeliveryJob(em as unknown as EntityManager, JOB, { scheduleRetries: false })

    expect(enqueueFromJobMock).not.toHaveBeenCalled()
  })

  it('releases its claim when processing throws after claiming', async () => {
    const em = buildEm(buildDelivery(), 1)
    em.flush.mockRejectedValueOnce(new Error('connection reset'))

    await expect(
      processWebhookDeliveryJob(em as unknown as EntityManager, JOB, { scheduleRetries: false }),
    ).rejects.toThrow('connection reset')

    expect(safeWebhookFetchMock).not.toHaveBeenCalled()
    expect(em.nativeUpdate).toHaveBeenCalledTimes(2)
    const [, claimFilter, claimData] = em.nativeUpdate.mock.calls[0] as unknown as [unknown, unknown, { lastAttemptAt: Date }]
    expect(claimFilter).toEqual(expect.objectContaining({ id: 'delivery-1' }))
    const [, releaseFilter, releaseData] = em.nativeUpdate.mock.calls[1] as unknown as [unknown, Record<string, unknown>, Record<string, unknown>]
    expect(releaseFilter).toEqual(expect.objectContaining({
      id: 'delivery-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      status: 'sending',
      lastAttemptAt: claimData.lastAttemptAt,
    }))
    expect(releaseData).toEqual(expect.objectContaining({ status: 'pending' }))
  })

  it('claims a pending delivery before sending it', async () => {
    const delivery = buildDelivery()
    const em = buildEm(delivery, 1)

    const result = await processWebhookDeliveryJob(em as unknown as EntityManager, JOB, { scheduleRetries: false })

    expect(result).toEqual({ status: 'delivered', deliveryId: 'delivery-1' })
    expect(safeWebhookFetchMock).toHaveBeenCalledTimes(1)
    expect(em.nativeUpdate.mock.invocationCallOrder[0]).toBeLessThan(safeWebhookFetchMock.mock.invocationCallOrder[0])
    const [, filter, data] = em.nativeUpdate.mock.calls[0] as unknown as [
      unknown,
      { $or: [{ status: string; nextRetryAt: null }, { status: string; nextRetryAt: { $lte: Date } }, { status: string; lastAttemptAt: { $lt: Date } }] },
      { status: string; lastAttemptAt: Date },
    ]
    expect(filter).toEqual(expect.objectContaining({ id: 'delivery-1', tenantId: 'tenant-1', organizationId: 'org-1' }))
    expect(filter.$or[0]).toEqual({ status: 'pending', nextRetryAt: null })
    expect(filter.$or[1].status).toBe('pending')
    expect(filter.$or[1].nextRetryAt.$lte.getTime() - data.lastAttemptAt.getTime()).toBe(1000)
    expect(filter.$or[2].status).toBe('sending')
    expect(data.lastAttemptAt.getTime() - filter.$or[2].lastAttemptAt.$lt.getTime()).toBe(5000 + 15_000)
    expect(data.status).toBe('sending')
    expect(delivery.attemptNumber).toBe(1)
  })
})

describe('resetWebhookDeliveryForRetry', () => {
  it('resets the delivery with a single conditional update that excludes in-flight sends', async () => {
    const delivery = buildDelivery({ status: 'failed', nextRetryAt: new Date(), errorMessage: 'HTTP 500' })
    const em = buildEm(delivery, 1)

    const reset = await resetWebhookDeliveryForRetry(em as unknown as EntityManager, delivery as never, 5000)

    expect(reset).toBe(true)
    expect(em.flush).not.toHaveBeenCalled()
    expect(em.nativeUpdate).toHaveBeenCalledTimes(1)
    const [, where, data] = em.nativeUpdate.mock.calls[0] as unknown as [unknown, Record<string, unknown>, Record<string, unknown>]
    expect(where).toMatchObject({ id: 'delivery-1', tenantId: 'tenant-1', organizationId: 'org-1' })
    const branches = where.$or as Array<Record<string, unknown>>
    expect(branches).toContainEqual({ status: { $ne: 'sending' } })
    const staleBranch = branches.find((branch) => branch.status === 'sending' && branch.lastAttemptAt !== null) as {
      lastAttemptAt: { $lt: Date }
    }
    expect(Date.now() - staleBranch.lastAttemptAt.$lt.getTime()).toBeGreaterThanOrEqual(5000 + 15_000)
    expect(data).toMatchObject({ status: 'pending', nextRetryAt: null, errorMessage: null })
    expect(delivery).toMatchObject({ status: 'pending', nextRetryAt: null, errorMessage: null })
  })

  it('leaves a delivery that is still being sent untouched', async () => {
    const lastAttemptAt = new Date()
    const delivery = buildDelivery({ status: 'sending', lastAttemptAt })
    const em = buildEm(delivery, 0)

    const reset = await resetWebhookDeliveryForRetry(em as unknown as EntityManager, delivery as never, 5000)

    expect(reset).toBe(false)
    expect(delivery).toMatchObject({ status: 'sending', lastAttemptAt })
  })
})
