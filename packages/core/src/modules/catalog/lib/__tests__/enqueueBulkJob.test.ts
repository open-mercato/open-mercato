/** @jest-environment node */

import type { AwilixContainer } from 'awilix'
import { publishWithTimeout } from '@open-mercato/queue/publication'
import { createProgressService } from '../../../progress/lib/progressServiceImpl'
import {
  PROGRESS_JOB_NON_RESTARTABLE_META_KEY,
  STALE_SWEEP_ERROR_PREFIX,
  type ProgressServiceContext,
} from '../../../progress/lib/progressService'
import { PROGRESS_EVENTS } from '../../../progress/lib/events'
import type { ProgressJob } from '../../../progress/data/entities'
import { CATALOG_BULK_ENQUEUE_TIMEOUT_MS, enqueueBulkJob } from '../enqueueBulkJob'
import { deleteCatalogProductsWithProgress } from '../bulkDelete'
import { createCatalogProductsWithProgress } from '../bulkCreateProducts'
import { createCatalogCategoriesWithProgress } from '../bulkCreateCategories'
import { categorizeProductsWithProgress } from '../aiCategorization/bulkCategorize'

jest.mock('@open-mercato/shared/lib/crud/cache', () => ({
  invalidateCrudCache: jest.fn(async () => undefined),
}))

jest.mock('@open-mercato/cache', () => ({
  runWithCacheTenant: jest.fn(async (_tenantId: string, fn: () => Promise<unknown>) => fn()),
}))

const scope = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  organizationId: '22222222-2222-4222-8222-222222222222',
  userId: '33333333-3333-4333-8333-333333333333',
}

function createInMemoryProgressHarness() {
  const rows = new Map<string, ProgressJob>()
  let counter = 0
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
    const like = (where.errorMessage as { $like?: string } | undefined)?.$like
    if (like) {
      const prefix = like.endsWith('%') ? like.slice(0, -1) : like
      if (!row.errorMessage?.startsWith(prefix)) return false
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
      counter += 1
      const id = `00000000-0000-4000-8000-${String(counter).padStart(12, '0')}`
      const now = new Date()
      const row = {
        id,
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
      return row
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

  const progressService = createProgressService(em as never, eventBus)
  return { progressService, rows, events, eventBus }
}

describe('enqueueBulkJob — publication timeout and late delivery guard', () => {
  it('uses a fixed 10 s default timeout constant', () => {
    expect(CATALOG_BULK_ENQUEUE_TIMEOUT_MS).toBe(10_000)
  })

  it('bounds a hanging enqueue, marks the job non-restartable failed, and skips late delivery across all four catalog handlers', async () => {
    const { progressService, rows, events } = createInMemoryProgressHarness()
    const progressContext: ProgressServiceContext = { ...scope }
    const uncertainMessage = 'Could not confirm the bulk operation was queued in time. It will not run — please try again.'

    const handlers = [
      {
        name: 'bulkDelete',
        run: async (progressJobId: string) => {
          const execute = jest.fn()
          const container = {
            resolve: (token: string) => {
              if (token === 'commandBus') return { execute }
              if (token === 'progressService') return progressService
              return undefined
            },
          } as unknown as AwilixContainer
          const summary = await deleteCatalogProductsWithProgress({
            container,
            progressJobId,
            ids: ['prod-1', 'prod-2'],
            scope,
          })
          expect(summary).toEqual({ affectedCount: 0 })
          expect(execute).not.toHaveBeenCalled()
        },
      },
      {
        name: 'bulkCreateProducts',
        run: async (progressJobId: string) => {
          const execute = jest.fn()
          const find = jest.fn()
          const container = {
            resolve: (token: string) => {
              if (token === 'commandBus') return { execute }
              if (token === 'progressService') return progressService
              if (token === 'em') return { find }
              return undefined
            },
          } as unknown as AwilixContainer
          const summary = await createCatalogProductsWithProgress({
            container,
            progressJobId,
            items: [{ title: 'Late product', sku: 'SKU-LATE' }],
            scope,
          })
          expect(summary).toEqual({ createdCount: 0, failedCount: 0, createdIds: [], failedItems: [] })
          expect(find).not.toHaveBeenCalled()
          expect(execute).not.toHaveBeenCalled()
        },
      },
      {
        name: 'bulkCreateCategories',
        run: async (progressJobId: string) => {
          const execute = jest.fn()
          const find = jest.fn()
          const flush = jest.fn()
          const container = {
            resolve: (token: string) => {
              if (token === 'commandBus') return { execute }
              if (token === 'progressService') return progressService
              if (token === 'em') return { find, flush }
              return undefined
            },
          } as unknown as AwilixContainer
          const summary = await createCatalogCategoriesWithProgress({
            container,
            progressJobId,
            items: [{ name: 'Late category', slug: 'late-category' }],
            scope,
          })
          expect(summary).toEqual({ createdCount: 0, failedCount: 0, createdIds: [], failedItems: [] })
          expect(find).not.toHaveBeenCalled()
          expect(execute).not.toHaveBeenCalled()
          expect(flush).not.toHaveBeenCalled()
        },
      },
      {
        name: 'bulkCategorize',
        run: async (progressJobId: string) => {
          const suggester = jest.fn()
          const getStatus = jest.fn(async () => ({ effective: true }))
          const container = {
            resolve: (token: string) => {
              if (token === 'progressService') return progressService
              if (token === 'catalogCategorizationService') return { getStatus }
              return undefined
            },
          } as unknown as AwilixContainer
          const summary = await categorizeProductsWithProgress({
            container,
            progressJobId,
            ids: ['prod-1'],
            scope,
            deps: { suggester },
          })
          expect(summary).toEqual({
            processedCount: 0,
            suggestedCount: 0,
            noMatchCount: 0,
            failedCount: 0,
            failedItems: [],
          })
          expect(suggester).not.toHaveBeenCalled()
          expect(getStatus).not.toHaveBeenCalled()
        },
      },
    ]

    for (const handler of handlers) {
      let releaseBroker!: () => void
      const brokerConnected = new Promise<void>((resolve) => {
        releaseBroker = resolve
      })
      const bufferedPayloads: Array<Record<string, unknown>> = []

      const job = await progressService.createJob(
        { jobType: `catalog.test.${handler.name}`, name: handler.name, totalCount: 1, meta: { source: handler.name } },
        progressContext,
      )

      const startedAt = Date.now()
      const result = await enqueueBulkJob({
        queueName: `queue-${handler.name}`,
        getQueue: () => ({
          enqueue: (payload, options) =>
            publishWithTimeout(async () => {
              await brokerConnected
              bufferedPayloads.push(payload)
              return 'late-job-id'
            }, options?.timeoutMs),
        }),
        payload: { progressJobId: job.id },
        progressService,
        progressContext,
        failureMessage: 'The bulk operation could not be queued',
        uncertainFailureMessage: uncertainMessage,
        timeoutMs: 30,
      })
      const elapsedMs = Date.now() - startedAt

      expect(result).toEqual({ ok: false, outcomeUncertain: true, message: uncertainMessage })
      expect(elapsedMs).toBeLessThan(1_000)

      const failedRow = rows.get(job.id)!
      expect(failedRow.status).toBe('failed')
      expect(failedRow.errorMessage).toBe(uncertainMessage)
      expect(failedRow.meta).toEqual({
        source: handler.name,
        enqueueOutcome: 'uncertain',
        [PROGRESS_JOB_NON_RESTARTABLE_META_KEY]: true,
      })

      // Broker returns later and delivers the buffered job to the worker.
      releaseBroker()
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(bufferedPayloads).toHaveLength(1)

      const startedBefore = events.filter((e) => e.event === PROGRESS_EVENTS.JOB_STARTED).length
      await handler.run(job.id)
      const startedAfter = events.filter((e) => e.event === PROGRESS_EVENTS.JOB_STARTED).length

      expect(startedAfter).toBe(startedBefore)
      expect(rows.get(job.id)?.status).toBe('failed')
      expect(rows.get(job.id)?.errorMessage).toBe(uncertainMessage)
    }
  })

  it('still allows startJob to restart genuinely failed and stale-swept jobs', async () => {
    const { progressService, rows } = createInMemoryProgressHarness()
    const progressContext: ProgressServiceContext = { ...scope }

    const retriable = await progressService.createJob(
      { jobType: 'catalog.products.bulk_delete', name: 'Delete selected products', totalCount: 2 },
      progressContext,
    )
    await progressService.failJob(retriable.id, { errorMessage: 'Transient database error' }, progressContext)
    expect(rows.get(retriable.id)?.status).toBe('failed')

    const restarted = await progressService.startJob(retriable.id, progressContext)
    expect(restarted.status).toBe('running')

    const staleSwept = await progressService.createJob(
      { jobType: 'catalog.products.bulk_delete', name: 'Delete selected products', totalCount: 2 },
      progressContext,
    )
    await progressService.failJob(
      staleSwept.id,
      { errorMessage: `${STALE_SWEEP_ERROR_PREFIX} never started within 900 seconds` },
      progressContext,
    )
    const recovered = await progressService.startJob(staleSwept.id, progressContext)
    expect(recovered.status).toBe('running')
  })

  it.each(['running', 'completed'] as const)(
    'returns ok without clobbering the job when a worker already moved it to %s before the timeout handler runs',
    async (alreadyStatus) => {
      const { progressService, rows } = createInMemoryProgressHarness()
      const progressContext: ProgressServiceContext = { ...scope }
      const job = await progressService.createJob(
        { jobType: 'catalog.products.bulk_delete', name: 'Delete selected products', totalCount: 1 },
        progressContext,
      )

      const result = await enqueueBulkJob({
        queueName: 'queue-race',
        getQueue: () => ({
          enqueue: (_payload, options) =>
            publishWithTimeout(async () => {
              // Worker pops the job and starts (or completes) it right before the enqueue deadline expires.
              await progressService.startJob(job.id, progressContext)
              if (alreadyStatus === 'completed') {
                await progressService.completeJob(job.id, { resultSummary: { affectedCount: 1 } }, progressContext)
              }
              return new Promise<string>(() => {})
            }, options?.timeoutMs),
        }),
        payload: { progressJobId: job.id },
        progressService,
        progressContext,
        failureMessage: 'The bulk operation could not be queued',
        uncertainFailureMessage: 'Could not confirm the bulk operation was queued in time. It will not run — please try again.',
        timeoutMs: 30,
      })

      expect(result).toEqual({ ok: true })
      expect(rows.get(job.id)?.status).toBe(alreadyStatus)
      expect(rows.get(job.id)?.meta?.[PROGRESS_JOB_NON_RESTARTABLE_META_KEY]).toBeUndefined()
    },
  )

  it('falls back to failureMessage when failJob throws on a publication timeout so it does not claim the job will not run', async () => {
    const progressContext: ProgressServiceContext = { ...scope }
    const progressService = {
      failJob: jest.fn(async () => {
        throw new Error('[internal] database unavailable')
      }),
    }

    const result = await enqueueBulkJob({
      queueName: 'queue-db-down',
      getQueue: () => ({
        enqueue: (_payload, options) =>
          publishWithTimeout(() => new Promise<string>(() => {}), options?.timeoutMs),
      }),
      payload: { progressJobId: '00000000-0000-4000-8000-000000000099' },
      progressService: progressService as never,
      progressContext,
      failureMessage: 'The bulk operation could not be queued',
      uncertainFailureMessage: 'Could not confirm the bulk operation was queued in time. It will not run — please try again.',
      timeoutMs: 20,
    })

    expect(result).toEqual({
      ok: false,
      outcomeUncertain: true,
      message: 'The bulk operation could not be queued',
    })
  })
})
