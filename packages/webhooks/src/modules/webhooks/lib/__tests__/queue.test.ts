jest.mock('@open-mercato/queue', () => ({
  createQueue: jest.fn(),
  createModuleQueue: jest.fn(),
}))

import { getCurrentCacheTenant, runWithCacheTenant } from '@open-mercato/cache'

describe('webhooks queue', () => {
  const originalQueueStrategy = process.env.QUEUE_STRATEGY

  afterEach(() => {
    process.env.QUEUE_STRATEGY = originalQueueStrategy
    jest.clearAllMocks()
    jest.resetModules()
    delete (globalThis as typeof globalThis & {
      __openMercatoWebhookLocalWorkerPromise__?: Promise<void>
    }).__openMercatoWebhookLocalWorkerPromise__
    delete (globalThis as typeof globalThis & {
      __openMercatoWebhookLocalInboundWorkerPromise__?: Promise<void>
    }).__openMercatoWebhookLocalInboundWorkerPromise__
  })

  function mockInboundQueue() {
    const enqueue = jest.fn(async () => 'inbound-job-1')
    const processQueue = jest.fn(async () => ({ processed: -1, failed: -1, lastJobId: undefined }))
    const createModuleQueue = jest.requireMock('@open-mercato/queue').createModuleQueue as jest.Mock
    createModuleQueue.mockReturnValue({
      enqueue,
      process: processQueue,
      clear: jest.fn(),
      close: jest.fn(),
      getJobCounts: jest.fn(),
    })
    return { enqueue, processQueue, createModuleQueue }
  }

  const inboundJob = {
    ingestionId: 'ingestion-1',
    sourceKey: 'source-1',
    eventType: 'payment.received',
    tenantId: 'tenant-1',
    organizationId: 'org-1',
  }

  it('starts the local delivery worker when enqueueing in local mode', async () => {
    process.env.QUEUE_STRATEGY = 'local'

    const enqueue = jest.fn(async () => 'job-1')
    const processQueue = jest.fn(async () => ({ processed: -1, failed: -1, lastJobId: undefined }))
    const createModuleQueue = jest.requireMock('@open-mercato/queue').createModuleQueue as jest.Mock
    createModuleQueue.mockReturnValue({
      enqueue,
      process: processQueue,
      clear: jest.fn(),
      close: jest.fn(),
      getJobCounts: jest.fn(),
    })

    const { enqueueWebhookDelivery } = await import('../queue')

    await enqueueWebhookDelivery({
      deliveryId: 'delivery-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    })

    await enqueueWebhookDelivery({
      deliveryId: 'delivery-2',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    })

    expect(enqueue).toHaveBeenCalledTimes(2)
    expect(processQueue).toHaveBeenCalledTimes(1)
  })

  it('does not start the local worker when async queue mode is enabled', async () => {
    process.env.QUEUE_STRATEGY = 'async'

    const enqueue = jest.fn(async () => 'job-1')
    const processQueue = jest.fn(async () => ({ processed: -1, failed: -1, lastJobId: undefined }))
    const createModuleQueue = jest.requireMock('@open-mercato/queue').createModuleQueue as jest.Mock
    createModuleQueue.mockReturnValue({
      enqueue,
      process: processQueue,
      clear: jest.fn(),
      close: jest.fn(),
      getJobCounts: jest.fn(),
    })

    const { enqueueWebhookDelivery } = await import('../queue')

    await enqueueWebhookDelivery({
      deliveryId: 'delivery-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    })

    expect(enqueue).toHaveBeenCalledTimes(1)
    expect(processQueue).not.toHaveBeenCalled()
  })

  it('starts the local inbound worker by default and shares it across enqueues', async () => {
    process.env.QUEUE_STRATEGY = 'local'
    const { enqueue, processQueue } = mockInboundQueue()
    const { enqueueInboundDispatch } = await import('../queue')

    await expect(enqueueInboundDispatch(inboundJob)).resolves.toBe('inbound-job-1')
    await enqueueInboundDispatch({ ...inboundJob, ingestionId: 'ingestion-2' })

    expect(enqueue).toHaveBeenCalledTimes(2)
    expect(enqueue).toHaveBeenCalledWith(inboundJob)
    expect(processQueue).toHaveBeenCalledTimes(1)
  })

  it('can enqueue inbound work without starting the local worker', async () => {
    process.env.QUEUE_STRATEGY = 'local'
    const { enqueue, processQueue } = mockInboundQueue()
    const { enqueueInboundDispatch } = await import('../queue')

    await expect(enqueueInboundDispatch(inboundJob, { startLocalWorker: false })).resolves.toBe('inbound-job-1')

    expect(enqueue).toHaveBeenCalledWith(inboundJob)
    expect(processQueue).not.toHaveBeenCalled()
  })

  it('starts a deferred local inbound worker once when explicitly requested afterward', async () => {
    process.env.QUEUE_STRATEGY = 'local'
    const { enqueue, processQueue } = mockInboundQueue()
    const { enqueueInboundDispatch, ensureLocalInboundQueueWorkerStarted } = await import('../queue')
    await enqueueInboundDispatch(inboundJob, { startLocalWorker: false })

    expect(processQueue).not.toHaveBeenCalled()
    await Promise.all([
      ensureLocalInboundQueueWorkerStarted(),
      ensureLocalInboundQueueWorkerStarted(),
    ])

    expect(enqueue).toHaveBeenCalledTimes(1)
    expect(processQueue).toHaveBeenCalledTimes(1)
  })

  it('does not start an inbound worker in async mode, including explicit startup', async () => {
    process.env.QUEUE_STRATEGY = 'async'
    const { enqueue, processQueue, createModuleQueue } = mockInboundQueue()
    const { enqueueInboundDispatch, ensureLocalInboundQueueWorkerStarted } = await import('../queue')

    await ensureLocalInboundQueueWorkerStarted()
    expect(createModuleQueue).not.toHaveBeenCalled()
    await enqueueInboundDispatch(inboundJob)
    await ensureLocalInboundQueueWorkerStarted()

    expect(enqueue).toHaveBeenCalledWith(inboundJob)
    expect(processQueue).not.toHaveBeenCalled()
  })

  it('forwards delayMs and jobId without starting a local worker when scheduling rechecks', async () => {
    process.env.QUEUE_STRATEGY = 'local'
    const { enqueue, processQueue } = mockInboundQueue()
    const { enqueueInboundDispatch } = await import('../queue')

    await enqueueInboundDispatch(inboundJob, {
      startLocalWorker: false,
      delayMs: 15_000,
      jobId: 'webhook-inbound-recheck-ingestion-1-1000',
    })

    expect(enqueue).toHaveBeenCalledWith(inboundJob, {
      delayMs: 15_000,
      jobId: 'webhook-inbound-recheck-ingestion-1-1000',
    })
    expect(processQueue).not.toHaveBeenCalled()
  })

  it('binds normalized cache tenant inside local delivery and inbound queue workers and fails closed on conflicts or _tenant', async () => {
    process.env.QUEUE_STRATEGY = 'local'
    const tenantA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const tenantB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const observedDelivery: Array<string | null> = []
    const observedInbound: Array<string | null> = []

    const createRequestContainer = jest.fn(async () => ({
      resolve: jest.fn((name: string) => {
        if (name === 'em') return { fork: () => ({ id: 'forked-em' }) }
        return undefined
      }),
    }))
    const processWebhookDeliveryJob = jest.fn(async () => {
      observedDelivery.push(getCurrentCacheTenant())
    })
    const processInboundDispatchJob = jest.fn(async () => {
      observedInbound.push(getCurrentCacheTenant())
    })
    const maybeReclaimStaleInboundIngestions = jest.fn(async () => {
      observedInbound.push(getCurrentCacheTenant())
    })

    jest.doMock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer }))
    jest.doMock('../delivery', () => ({ processWebhookDeliveryJob }))
    jest.doMock('../inbound-dispatch', () => ({
      processInboundDispatchJob,
      maybeReclaimStaleInboundIngestions,
    }))

    let deliveryHandler: ((job: { payload: unknown; metadata?: Record<string, unknown> }) => Promise<void>) | undefined
    let inboundHandler: ((job: { payload: unknown; metadata?: Record<string, unknown> }) => Promise<void>) | undefined
    const createModuleQueue = jest.requireMock('@open-mercato/queue').createModuleQueue as jest.Mock
    createModuleQueue.mockImplementation((queueName: string) => ({
      enqueue: jest.fn(async () => 'job-id'),
      process: jest.fn(async (handler: (job: { payload: unknown; metadata?: Record<string, unknown> }) => Promise<void>) => {
        if (queueName === 'webhook-deliveries') deliveryHandler = handler
        else inboundHandler = handler
        return { processed: 0, failed: 0 }
      }),
      clear: jest.fn(),
      close: jest.fn(),
      getJobCounts: jest.fn(),
    }))

    const { enqueueWebhookDelivery, ensureLocalInboundQueueWorkerStarted } = await import('../queue')
    await enqueueWebhookDelivery({ deliveryId: 'd-1', tenantId: tenantA, organizationId: 'org-1' })
    await ensureLocalInboundQueueWorkerStarted()

    expect(deliveryHandler).toBeDefined()
    expect(inboundHandler).toBeDefined()

    await runWithCacheTenant(tenantA, async () => {
      await deliveryHandler!({ payload: { deliveryId: 'd-1', tenantId: tenantB.toUpperCase(), organizationId: 'org-1' } })
      await deliveryHandler!({ payload: { deliveryId: 'd-2' }, metadata: { _tenant: tenantB } })
      await deliveryHandler!({ payload: { deliveryId: 'd-3', tenantId: tenantB }, metadata: { tenantId: tenantA } })

      await inboundHandler!({ payload: { ...inboundJob, tenantId: tenantB.toUpperCase() } })
      await inboundHandler!({ payload: { ...inboundJob, tenantId: '' }, metadata: { _tenant: tenantB } })
      await inboundHandler!({ payload: { ...inboundJob, tenantId: tenantB }, metadata: { tenantId: tenantA } })

      expect(getCurrentCacheTenant()).toBe(tenantA)
    })

    expect(observedDelivery).toEqual([tenantB, null, null])
    expect(observedInbound).toEqual([tenantB, tenantB, null, null, null])
    expect(getCurrentCacheTenant()).toBeNull()
  })
})
