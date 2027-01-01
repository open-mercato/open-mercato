import { resolveQueueStrategySetting } from '@open-mercato/queue/factory'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createModuleQueue, type Queue } from '@open-mercato/queue'
import { runWithWorkerCacheTenant } from '@open-mercato/shared/lib/cache/worker-tenant'
import { createLogger } from '@open-mercato/shared/lib/logger'
import type { WebhookDeliveryJob } from './delivery'
import type { InboundDispatchJob } from './inbound-dispatch'

const logger = createLogger('webhooks')

const queues = new Map<string, Queue<WebhookDeliveryJob>>()
const inboundQueues = new Map<string, Queue<InboundDispatchJob>>()
const LOCAL_WORKER_PROMISE_KEY = '__openMercatoWebhookLocalWorkerPromise__'
const LOCAL_INBOUND_WORKER_PROMISE_KEY = '__openMercatoWebhookLocalInboundWorkerPromise__'

export const WEBHOOK_DELIVERIES_QUEUE = 'webhook-deliveries'
export const WEBHOOK_INBOUND_DISPATCH_QUEUE = 'webhook-inbound-dispatch'

export function getWebhookQueue(queueName: string = WEBHOOK_DELIVERIES_QUEUE): Queue<WebhookDeliveryJob> {
  const existing = queues.get(queueName)
  if (existing) return existing

  const concurrency = Math.max(1, Number.parseInt(process.env.WEBHOOK_QUEUE_CONCURRENCY ?? '10', 10) || 10)
  const created = createModuleQueue<WebhookDeliveryJob>(queueName, { concurrency })

  queues.set(queueName, created)
  return created
}

async function ensureLocalWebhookQueueWorkerStarted(): Promise<void> {
  if (resolveQueueStrategySetting() === 'async') return

  const globalStore = globalThis as typeof globalThis & {
    [LOCAL_WORKER_PROMISE_KEY]?: Promise<void>
  }

  if (globalStore[LOCAL_WORKER_PROMISE_KEY]) {
    await globalStore[LOCAL_WORKER_PROMISE_KEY]
    return
  }

  globalStore[LOCAL_WORKER_PROMISE_KEY] = (async () => {
    const queue = getWebhookQueue()

    await queue.process(async (job) => {
      await runWithWorkerCacheTenant({ payload: job.payload, metadata: job.metadata }, async () => {
        const [{ createRequestContainer }, { processWebhookDeliveryJob }] = await Promise.all([
          import('@open-mercato/shared/lib/di/container'),
          import('./delivery'),
        ])

        const container = await createRequestContainer()
        const em = (container.resolve('em') as EntityManager).fork()
        await processWebhookDeliveryJob(em, job.payload, { resolver: container })
      })
    })
  })().catch((error) => {
    delete globalStore[LOCAL_WORKER_PROMISE_KEY]
    logger.error('Failed to start local delivery worker', { err: error })
    throw error
  })

  await globalStore[LOCAL_WORKER_PROMISE_KEY]
}

export async function enqueueWebhookDelivery(job: WebhookDeliveryJob, delayMs?: number): Promise<string> {
  const queue = getWebhookQueue()
  const jobId = await queue.enqueue(job, delayMs && delayMs > 0 ? { delayMs } : undefined)
  await ensureLocalWebhookQueueWorkerStarted()
  return jobId
}

export async function enqueueWebhookDeliveryFromJob(job: WebhookDeliveryJob, delayMs: number): Promise<string> {
  return getWebhookQueue().enqueue(job, delayMs > 0 ? { delayMs } : undefined)
}

export function getInboundDispatchQueue(
  queueName: string = WEBHOOK_INBOUND_DISPATCH_QUEUE,
): Queue<InboundDispatchJob> {
  const existing = inboundQueues.get(queueName)
  if (existing) return existing

  const concurrency = Math.max(1, Number.parseInt(process.env.WEBHOOK_INBOUND_QUEUE_CONCURRENCY ?? '5', 10) || 5)
  const created = createModuleQueue<InboundDispatchJob>(queueName, { concurrency })

  inboundQueues.set(queueName, created)
  return created
}

export async function ensureLocalInboundQueueWorkerStarted(): Promise<void> {
  if (resolveQueueStrategySetting() === 'async') return

  const globalStore = globalThis as typeof globalThis & {
    [LOCAL_INBOUND_WORKER_PROMISE_KEY]?: Promise<void>
  }

  if (globalStore[LOCAL_INBOUND_WORKER_PROMISE_KEY]) {
    await globalStore[LOCAL_INBOUND_WORKER_PROMISE_KEY]
    return
  }

  globalStore[LOCAL_INBOUND_WORKER_PROMISE_KEY] = (async () => {
    const queue = getInboundDispatchQueue()

    await queue.process(async (job) => {
      await runWithWorkerCacheTenant({ payload: job.payload, metadata: job.metadata }, async () => {
        const [{ createRequestContainer }, { processInboundDispatchJob, maybeReclaimStaleInboundIngestions }] = await Promise.all([
          import('@open-mercato/shared/lib/di/container'),
          import('./inbound-dispatch'),
        ])

        const container = await createRequestContainer()
        const em = (container.resolve('em') as EntityManager).fork()
        await processInboundDispatchJob(em, job.payload, {
          resolve: <T,>(name: string) => container.resolve(name) as T,
        })
        if (job.payload?.tenantId && job.payload?.organizationId) {
          await maybeReclaimStaleInboundIngestions(em, {
            tenantId: job.payload.tenantId,
            organizationId: job.payload.organizationId,
            sourceKey: job.payload.sourceKey,
            startLocalWorker: false,
          })
        }
      })
    })
  })().catch((error) => {
    delete globalStore[LOCAL_INBOUND_WORKER_PROMISE_KEY]
    logger.error('Failed to start local inbound dispatch worker', { err: error })
    throw error
  })

  await globalStore[LOCAL_INBOUND_WORKER_PROMISE_KEY]
}

export async function enqueueInboundDispatch(
  job: InboundDispatchJob,
  options?: { startLocalWorker?: boolean; jobId?: string; timeoutMs?: number; delayMs?: number },
): Promise<string> {
  const queue = getInboundDispatchQueue()
  const enqueueOptions: { jobId?: string; timeoutMs?: number; delayMs?: number } = {}
  if (options?.jobId !== undefined) enqueueOptions.jobId = options.jobId
  if (options?.timeoutMs !== undefined) enqueueOptions.timeoutMs = options.timeoutMs
  if (options?.delayMs !== undefined && options.delayMs > 0) enqueueOptions.delayMs = options.delayMs
  const jobId = Object.keys(enqueueOptions).length > 0
    ? await queue.enqueue(job, enqueueOptions)
    : await queue.enqueue(job)
  if (options?.startLocalWorker !== false) await ensureLocalInboundQueueWorkerStarted()
  return jobId
}
