import type { ModuleWorker } from '@open-mercato/shared/modules/registry'
import {
  getModuleResourceUsageReport,
  resetModuleResourceUsage,
} from '@open-mercato/shared/lib/modules/resource-usage'
import { bindRequestScopeContainer, getRequestScopeContainer } from '@open-mercato/shared/lib/di/request-scope'
import { getCurrentCacheTenant, runWithCacheTenant } from '@open-mercato/shared/lib/cache/worker-tenant'
import { createPerJobWorkerHandler, type WorkerJobContainer } from '../worker-job-handler'

type FakeContainer = WorkerJobContainer & {
  id: number
  em: { clear: jest.Mock }
}

function makeContainerFactory() {
  const containers: FakeContainer[] = []
  let nextId = 0
  const factory = jest.fn(async (): Promise<WorkerJobContainer> => {
    const em = { clear: jest.fn() }
    const container: FakeContainer = {
      id: nextId++,
      em,
      resolve: <T = unknown>(name: string): T => {
        if (name === 'em') return em as unknown as T
        return undefined as unknown as T
      },
    }
    containers.push(container)
    return container
  })
  return { factory, containers }
}

function makeWorker(id: string, handler: ModuleWorker['handler']): ModuleWorker {
  return { id, queue: 'test', concurrency: 1, handler }
}

const baseCtx = { jobId: 'job-1', attemptNumber: 1, queueName: 'test' }

describe('createPerJobWorkerHandler', () => {
  beforeEach(() => {
    resetModuleResourceUsage()
  })

  afterEach(() => {
    resetModuleResourceUsage()
  })

  it('creates a fresh container for every job invocation', async () => {
    const { factory } = makeContainerFactory()
    const worker = makeWorker('w', jest.fn())
    const handler = createPerJobWorkerHandler([worker], factory)

    await handler({ id: 'a' }, { ...baseCtx, jobId: 'a' })
    await handler({ id: 'b' }, { ...baseCtx, jobId: 'b' })

    expect(factory).toHaveBeenCalledTimes(2)
  })

  it('passes each worker a resolve bound to that job container', async () => {
    const { factory, containers } = makeContainerFactory()
    const seenEms: unknown[] = []
    const worker = makeWorker('w', (_job, ctx) => {
      const resolve = (ctx as { resolve: (name: string) => unknown }).resolve
      seenEms.push(resolve('em'))
    })
    const handler = createPerJobWorkerHandler([worker], factory)

    await handler({ id: 'a' }, { ...baseCtx, jobId: 'a' })
    await handler({ id: 'b' }, { ...baseCtx, jobId: 'b' })

    expect(seenEms).toHaveLength(2)
    expect(seenEms[0]).toBe(containers[0].em)
    expect(seenEms[1]).toBe(containers[1].em)
    expect(seenEms[0]).not.toBe(seenEms[1])
  })

  it('passes the job container itself as ctx.container when it supports register()', async () => {
    const register = jest.fn()
    const realContainer: WorkerJobContainer = {
      resolve: <T = unknown>(): T => undefined as unknown as T,
      register,
    }
    const seen: unknown[] = []
    const worker = makeWorker('w', (_job, ctx) => {
      seen.push((ctx as { container?: unknown }).container)
    })
    const handler = createPerJobWorkerHandler([worker], async () => realContainer)

    await handler({ id: 'a' }, { ...baseCtx, jobId: 'a' })

    expect(seen).toEqual([realContainer])
  })

  it('leaves ctx.container undefined when the job container only resolves', async () => {
    const { factory } = makeContainerFactory()
    const seen: unknown[] = []
    const worker = makeWorker('w', (_job, ctx) => {
      seen.push((ctx as { container?: unknown }).container)
    })
    const handler = createPerJobWorkerHandler([worker], factory)

    await handler({ id: 'a' }, { ...baseCtx, jobId: 'a' })

    expect(seen).toEqual([undefined])
  })

  it('isolates concurrent jobs in distinct containers (no shared EntityManager)', async () => {
    const { factory, containers } = makeContainerFactory()
    let release: (() => void) | null = null
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const resolvedEms: unknown[] = []
    let firstEntered = false
    const worker = makeWorker('w', async (_job, ctx) => {
      const resolve = (ctx as { resolve: (name: string) => unknown }).resolve
      resolvedEms.push(resolve('em'))
      if (!firstEntered) {
        firstEntered = true
        // Hold the first job open so the second job starts concurrently.
        await gate
      }
    })
    const handler = createPerJobWorkerHandler([worker], factory)

    const first = handler({ id: 'a' }, { ...baseCtx, jobId: 'a' })
    const second = handler({ id: 'b' }, { ...baseCtx, jobId: 'b' })
    release?.()
    await Promise.all([first, second])

    expect(factory).toHaveBeenCalledTimes(2)
    expect(resolvedEms[0]).toBe(containers[0].em)
    expect(resolvedEms[1]).toBe(containers[1].em)
    expect(resolvedEms[0]).not.toBe(resolvedEms[1])
  })

  it('exposes each concurrent job container as that job request scope container', async () => {
    const { factory, containers } = makeContainerFactory()
    let release: (() => void) | null = null
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const scoped: unknown[] = []
    let firstEntered = false
    const worker = makeWorker('w', async () => {
      if (!firstEntered) {
        firstEntered = true
        await gate
      }
      scoped.push(getRequestScopeContainer())
    })
    const handler = createPerJobWorkerHandler([worker], factory)

    const first = handler({ id: 'a' }, { ...baseCtx, jobId: 'a' })
    const second = handler({ id: 'b' }, { ...baseCtx, jobId: 'b' })
    await Promise.resolve()
    await new Promise((resolve) => setImmediate(resolve))
    release?.()
    await Promise.all([first, second])

    expect(scoped).toEqual([containers[1], containers[0]])
    expect(getRequestScopeContainer()).toBeNull()
  })

  it('retains job ownership when a worker builds and binds a sibling container', async () => {
    const { factory, containers } = makeContainerFactory()
    const observed: unknown[] = []
    const handler = createPerJobWorkerHandler([
      makeWorker('first', async () => {
        const sibling = await factory()
        bindRequestScopeContainer(sibling)
        await new Promise((resolve) => setImmediate(resolve))
        observed.push(getRequestScopeContainer())
      }),
      makeWorker('second', () => { observed.push(getRequestScopeContainer()) }),
    ], factory)

    await handler({ id: 'a' }, baseCtx)

    expect(containers).toHaveLength(2)
    expect(observed).toEqual([containers[0], containers[0]])
    expect(containers[0].em.clear).toHaveBeenCalledTimes(1)
    expect(containers[1].em.clear).not.toHaveBeenCalled()
    expect(getRequestScopeContainer()).toBeNull()
  })

  it('runs every worker for the queue against the same per-job container', async () => {
    const { factory, containers } = makeContainerFactory()
    const seen: unknown[] = []
    const record = (_job: unknown, ctx: unknown) => {
      seen.push((ctx as { resolve: (name: string) => unknown }).resolve('em'))
    }
    const handler = createPerJobWorkerHandler(
      [makeWorker('w1', record), makeWorker('w2', record)],
      factory,
    )

    await handler({ id: 'a' }, baseCtx)

    expect(factory).toHaveBeenCalledTimes(1)
    expect(seen).toHaveLength(2)
    expect(seen[0]).toBe(containers[0].em)
    expect(seen[1]).toBe(containers[0].em)
  })

  it('clears the job container EntityManager after the job completes', async () => {
    const { factory, containers } = makeContainerFactory()
    const handler = createPerJobWorkerHandler([makeWorker('w', jest.fn())], factory)

    await handler({ id: 'a' }, baseCtx)

    expect(containers[0].em.clear).toHaveBeenCalledTimes(1)
  })

  it('clears the EntityManager and rethrows when a worker fails', async () => {
    const { factory, containers } = makeContainerFactory()
    const boom = new Error('worker failed')
    const handler = createPerJobWorkerHandler(
      [makeWorker('w', () => {
        throw boom
      })],
      factory,
    )

    await expect(handler({ id: 'a' }, baseCtx)).rejects.toBe(boom)
    expect(containers[0].em.clear).toHaveBeenCalledTimes(1)
  })

  it('attributes worker execution to the owning module', async () => {
    const { factory } = makeContainerFactory()
    const handler = createPerJobWorkerHandler(
      [makeWorker('customers:workers:bulk-update', jest.fn())],
      factory,
    )

    await handler({ id: 'a' }, baseCtx)

    const report = getModuleResourceUsageReport()
    expect(report.modules).toHaveLength(1)
    expect(report.modules[0].moduleId).toBe('customers')
    expect(report.modules[0].surfaces[0].surface).toBe('worker')
    expect(report.modules[0].topOperations[0].operation).toBe('customers:workers:bulk-update')
  })

  it('binds normalized lowercase cache tenant across container creation, execution, and disposal when DB runtime is disabled', async () => {
    const tenantId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const observed: Array<string | null> = []
    const factory = jest.fn(async (): Promise<WorkerJobContainer> => {
      observed.push(getCurrentCacheTenant())
      return {
        resolve: <T = unknown>(name: string): T => (name === 'em' ? { clear: () => observed.push(getCurrentCacheTenant()) } : undefined) as T,
        dispose: async () => { observed.push(getCurrentCacheTenant()) },
      }
    })
    const handler = createPerJobWorkerHandler(
      [makeWorker('w', async () => { observed.push(getCurrentCacheTenant()) })],
      factory,
    )

    await handler(
      { id: 'job-tenant', payload: { tenantId: `  ${tenantId.toUpperCase()}  ` } },
      baseCtx,
    )

    expect(observed).toEqual([tenantId, tenantId, tenantId, tenantId])
    expect(getCurrentCacheTenant()).toBeNull()
  })

  it('clears ambient outer cache tenant for global jobs, ignores metadata._tenant, and fails closed on conflicts', async () => {
    const tenantA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const tenantB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const { factory } = makeContainerFactory()
    const observed: Array<string | null> = []
    const handler = createPerJobWorkerHandler(
      [makeWorker('w', () => { observed.push(getCurrentCacheTenant()) })],
      factory,
    )

    await runWithCacheTenant(tenantA, async () => {
      // Global job with no tenant
      await handler({ id: 'global', payload: {} }, baseCtx)
      // Observability-only metadata._tenant must be ignored
      await handler({ id: 'obs', payload: {}, metadata: { _tenant: tenantB } }, baseCtx)
      // Conflicting metadata.tenantId vs payload.tenantId must fail closed to null
      await handler({ id: 'conflict', payload: { tenantId: tenantB }, metadata: { tenantId: tenantA } }, baseCtx)
      // Trusted event envelope options.tenantId resolves cleanly
      await handler({ id: 'event', payload: { event: 'sales.order.created', payload: {}, options: { tenantId: tenantB.toUpperCase() } } }, baseCtx)
      // Trusted payload.scope.tenantId resolves cleanly
      await handler({ id: 'scope', payload: { scope: { tenantId: tenantB } } }, baseCtx)
      expect(getCurrentCacheTenant()).toBe(tenantA)
    })

    expect(observed).toEqual([null, null, null, tenantB, tenantB])
  })

  it('isolates cache tenant context across concurrent jobs for different tenants', async () => {
    const tenantA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const tenantB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const { factory } = makeContainerFactory()
    let releaseFirst: (() => void) | null = null
    const gate = new Promise<void>((resolve) => { releaseFirst = resolve })
    const observed: Record<string, Array<string | null>> = {}

    const handler = createPerJobWorkerHandler(
      [makeWorker('w', async (queued) => {
        const jobId = (queued as { id: string }).id
        observed[jobId] = [getCurrentCacheTenant()]
        if (jobId === 'first') await gate
        else await Promise.resolve()
        observed[jobId].push(getCurrentCacheTenant())
      })],
      factory,
    )

    const first = handler({ id: 'first', payload: { tenantId: tenantA } }, { ...baseCtx, jobId: 'first' })
    const second = handler({ id: 'second', payload: { tenantId: tenantB } }, { ...baseCtx, jobId: 'second' })
    await second
    releaseFirst?.()
    await first

    expect(observed.first).toEqual([tenantA, tenantA])
    expect(observed.second).toEqual([tenantB, tenantB])
    expect(getCurrentCacheTenant()).toBeNull()
  })
})
