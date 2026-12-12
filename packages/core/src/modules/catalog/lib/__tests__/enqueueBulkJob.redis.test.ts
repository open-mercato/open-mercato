/** @jest-environment node */

/**
 * End-to-end BullMQ + Redis down-then-up regression test for issue #11772.
 *
 * Follows the same opt-in pattern as `packages/queue/src/__tests__/async.coalescing.redis.test.ts`
 * and `packages/core/src/modules/customer_accounts/workers/__tests__/authLinkDelivery.boundary.async.redis.test.ts`:
 * skips unless `QUEUE_TEST_REDIS_URL` is set (CI provisions a Redis service on the `test` job).
 *
 * To run locally against a throwaway container:
 *   docker run -d --rm --name om-queue-test-redis -p 6579:6379 redis:7-alpine
 *   QUEUE_TEST_REDIS_URL=redis://127.0.0.1:6579/0 yarn workspace @open-mercato/core test --runInBand src/modules/catalog/lib/__tests__/enqueueBulkJob.redis.test.ts
 *
 * The test binds an ephemeral port, closes it so Redis is unreachable at that address, runs
 * `enqueueBulkJob` against a real BullMQ async queue pointing to the closed port, verifies the
 * request fails within the timeout bound and marks the progress job `failed`, then starts a TCP
 * proxy on that same port forwarding to the real Redis server so ioredis flushes its buffered
 * `queue.add` command. A real BullMQ worker receives the late delivery and verifies no data is
 * mutated and the progress job stays `failed`.
 */

import crypto from 'node:crypto'
import net from 'node:net'
import type { AwilixContainer } from 'awilix'
import { createQueue } from '@open-mercato/queue'
import { createProgressService } from '../../../progress/lib/progressServiceImpl'
import {
  PROGRESS_JOB_NON_RESTARTABLE_META_KEY,
  type ProgressServiceContext,
} from '../../../progress/lib/progressService'
import { PROGRESS_EVENTS } from '../../../progress/lib/events'
import type { ProgressJob } from '../../../progress/data/entities'
import { enqueueBulkJob } from '../enqueueBulkJob'
import {
  deleteCatalogProductsWithProgress,
  type CatalogProductBulkDeleteJobPayload,
} from '../bulkDelete'

jest.mock('@open-mercato/shared/lib/crud/cache', () => ({
  invalidateCrudCache: jest.fn(async () => undefined),
}))

jest.mock('@open-mercato/cache', () => ({
  runWithCacheTenant: jest.fn(async (_tenantId: string, fn: () => Promise<unknown>) => fn()),
}))

const redisUrl = process.env.QUEUE_TEST_REDIS_URL
const describeWithRedis = redisUrl ? describe : describe.skip

const scope = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  organizationId: '22222222-2222-4222-8222-222222222222',
  userId: '33333333-3333-4333-8333-333333333333',
}

async function allocateClosedPort(): Promise<number> {
  const probe = net.createServer()
  await new Promise<void>((resolve, reject) => {
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => resolve())
  })
  const address = probe.address()
  if (!address || typeof address === 'string') {
    probe.close()
    throw new Error('Failed to allocate ephemeral TCP port')
  }
  const { port } = address
  await new Promise<void>((resolve, reject) => {
    probe.close((err) => (err ? reject(err) : resolve()))
  })
  return port
}

async function startTcpProxy(listenPort: number, targetHost: string, targetPort: number): Promise<{ close: () => Promise<void> }> {
  const sockets = new Set<net.Socket>()
  const server = net.createServer((clientSocket) => {
    const upstreamSocket = net.connect({ host: targetHost, port: targetPort })
    sockets.add(clientSocket)
    sockets.add(upstreamSocket)
    clientSocket.pipe(upstreamSocket)
    upstreamSocket.pipe(clientSocket)
    const cleanup = () => {
      sockets.delete(clientSocket)
      sockets.delete(upstreamSocket)
      clientSocket.destroy()
      upstreamSocket.destroy()
    }
    clientSocket.on('error', cleanup)
    upstreamSocket.on('error', cleanup)
    clientSocket.on('close', cleanup)
    upstreamSocket.on('close', cleanup)
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(listenPort, '127.0.0.1', () => resolve())
  })
  return {
    close: async () => {
      for (const socket of sockets) socket.destroy()
      sockets.clear()
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
      })
    },
  }
}

async function waitUntil(
  condition: () => boolean,
  description: string,
  timeoutMs = 20_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error(`[internal] Timed out after ${timeoutMs}ms waiting for ${description}`)
    }
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

function createInMemoryProgressService() {
  const rows = new Map<string, ProgressJob>()
  const events: Array<{ event: string; payload: Record<string, unknown> }> = []
  const eventBus = {
    emit: jest.fn(async (event: string, payload: Record<string, unknown>) => {
      events.push({ event, payload })
    }),
  }

  function matchesFilter(row: ProgressJob, where: Record<string | symbol, unknown>): boolean {
    if (where.id !== undefined && row.id !== where.id) return false
    if (where.tenantId !== undefined && row.tenantId !== where.tenantId) return false
    if (where.organizationId !== undefined && row.organizationId !== where.organizationId) return false
    if (where.status !== undefined) {
      if (typeof where.status === 'string') {
        if (row.status !== where.status) return false
      } else if (Array.isArray((where.status as { $in?: string[] }).$in)) {
        if (!(where.status as { $in: string[] }).$in.includes(row.status)) return false
      }
    }
    const hasNonRestartableGuard = Object.getOwnPropertySymbols(where).some((sym) =>
      String(sym).includes(PROGRESS_JOB_NON_RESTARTABLE_META_KEY),
    )
    if (hasNonRestartableGuard && row.meta?.[PROGRESS_JOB_NON_RESTARTABLE_META_KEY] === true) {
      return false
    }
    return true
  }

  const clone = (row: ProgressJob): ProgressJob => ({
    ...row,
    meta: row.meta ? { ...row.meta } : row.meta,
    resultSummary: row.resultSummary ? { ...row.resultSummary } : row.resultSummary,
  })

  const em = {
    create(_entity: unknown, data: Record<string, unknown>) {
      const now = new Date()
      return {
        id: crypto.randomUUID(),
        status: 'pending',
        progressPercent: 0,
        processedCount: 0,
        cancellable: false,
        createdAt: now,
        updatedAt: now,
        meta: null,
        resultSummary: null,
        errorMessage: null,
        errorStack: null,
        startedAt: null,
        heartbeatAt: null,
        finishedAt: null,
        ...data,
      } as unknown as ProgressJob
    },
    persist(entity: ProgressJob) {
      return {
        flush: async () => {
          rows.set(entity.id, clone(entity))
        },
      }
    },
    async findOne(_entity: unknown, where: Record<string | symbol, unknown>) {
      for (const row of rows.values()) {
        if (matchesFilter(row, where)) return clone(row)
      }
      return null
    },
    async findOneOrFail(entity: unknown, where: Record<string | symbol, unknown>) {
      const found = await em.findOne(entity, where)
      if (!found) throw new Error('ProgressJob not found')
      return found
    },
    async nativeUpdate(
      _entity: unknown,
      where: Record<string | symbol, unknown>,
      data: Record<string, unknown>,
    ) {
      let affected = 0
      for (const [id, row] of rows.entries()) {
        if (!matchesFilter(row, where)) continue
        rows.set(id, { ...row, ...data } as ProgressJob)
        affected += 1
      }
      return affected
    },
    fork() {
      return em
    },
  }

  return {
    progressService: createProgressService(em as never, eventBus),
    rows,
    events,
  }
}

describeWithRedis('enqueueBulkJob — Redis down-then-up (real BullMQ)', () => {
  it('fails within the timeout bound when Redis is unreachable and skips the buffered late delivery when Redis returns', async () => {
    const parsedTarget = new URL(redisUrl!)
    const targetHost = parsedTarget.hostname || '127.0.0.1'
    const targetPort = Number(parsedTarget.port || '6379')
    const proxyPort = await allocateClosedPort()
    const proxyUrl = new URL(redisUrl!)
    proxyUrl.hostname = '127.0.0.1'
    proxyUrl.port = String(proxyPort)
    const queueName = `catalog-bulk-down-up-${crypto.randomUUID()}`

    const producer = createQueue<Record<string, unknown>>(queueName, 'async', {
      connection: { url: proxyUrl.toString() },
    })
    const consumer = createQueue<CatalogProductBulkDeleteJobPayload>(queueName, 'async', {
      connection: { url: redisUrl },
      concurrency: 1,
    })

    const { progressService, rows, events } = createInMemoryProgressService()
    const progressContext: ProgressServiceContext = { ...scope }
    const uncertainMessage = 'Could not confirm the bulk operation was queued in time. It will not run — please try again.'
    const execute = jest.fn()
    const container = {
      resolve: (token: string) => {
        if (token === 'commandBus') return { execute }
        if (token === 'progressService') return progressService
        return undefined
      },
    } as unknown as AwilixContainer

    let proxy: { close: () => Promise<void> } | null = null
    let lateDeliveries = 0

    try {
      const progressJob = await progressService.createJob(
        {
          jobType: 'catalog.products.bulk_delete',
          name: 'Delete selected products',
          totalCount: 2,
          meta: { source: 'catalog.bulk-delete', scope: 'selected' },
        },
        progressContext,
      )

      const startedAt = Date.now()
      const enqueueResult = await enqueueBulkJob({
        queueName,
        getQueue: () => producer,
        payload: {
          progressJobId: progressJob.id,
          ids: ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'],
          scope,
        },
        progressService,
        progressContext,
        failureMessage: 'The bulk operation could not be queued',
        uncertainFailureMessage: uncertainMessage,
        timeoutMs: 300,
      })
      const elapsedMs = Date.now() - startedAt

      expect(enqueueResult).toEqual({
        ok: false,
        outcomeUncertain: true,
        message: uncertainMessage,
      })
      expect(elapsedMs).toBeLessThan(3_000)

      const failedRow = rows.get(progressJob.id)!
      expect(failedRow.status).toBe('failed')
      expect(failedRow.errorMessage).toBe(uncertainMessage)
      expect(failedRow.meta).toEqual({
        source: 'catalog.bulk-delete',
        scope: 'selected',
        enqueueOutcome: 'uncertain',
        [PROGRESS_JOB_NON_RESTARTABLE_META_KEY]: true,
      })

      // Start the consumer worker, then bring Redis "back up" on the closed port so ioredis
      // flushes the buffered `queue.add` into real Redis and BullMQ delivers the job late.
      await consumer.process(async (job) => {
        await deleteCatalogProductsWithProgress({
          container,
          progressJobId: job.payload.progressJobId,
          ids: job.payload.ids,
          scope: job.payload.scope,
        })
        lateDeliveries += 1
      })

      proxy = await startTcpProxy(proxyPort, targetHost, targetPort)

      await waitUntil(() => lateDeliveries >= 1, 'late BullMQ job to be delivered after Redis returns')

      expect(execute).not.toHaveBeenCalled()
      expect(rows.get(progressJob.id)?.status).toBe('failed')
      expect(rows.get(progressJob.id)?.errorMessage).toBe(uncertainMessage)
      expect(events.some((entry) => entry.event === PROGRESS_EVENTS.JOB_STARTED)).toBe(false)
    } finally {
      await Promise.allSettled([
        consumer.close(),
        producer.close(),
      ])
      if (proxy) {
        await proxy.close().catch(() => undefined)
      }
      const cleaner = createQueue(queueName, 'async', { connection: { url: redisUrl } })
      try {
        await cleaner.clear()
      } finally {
        await cleaner.close().catch(() => undefined)
      }
    }
  }, 30_000)
})
