import { registerLoggerExtension } from '@open-mercato/shared/lib/logger'
import { flushPendingCrudAccessLogs, logCrudAccess } from '@open-mercato/shared/lib/crud/factory'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { isDatabaseRuntimeEnabled } from '@open-mercato/shared/lib/db/runtime'

jest.mock('@open-mercato/shared/lib/db/runtime', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/db/runtime'),
  isDatabaseRuntimeEnabled: jest.fn(() => false),
}))

function makeContainer(service: { log: jest.Mock; logMany?: jest.Mock }) {
  const registrations = { accessLogService: service }
  return {
    registrations,
    resolve: (key: string) => (key === 'accessLogService' ? service : undefined),
  } as any
}

const auth: AuthContext = {
  sub: '11111111-1111-4111-8111-111111111111',
  email: 'u@example.com',
  tenantId: '22222222-2222-4222-8222-222222222222',
  orgId: '33333333-3333-4333-8333-333333333333',
} as any

function makeItems(count: number) {
  return Array.from({ length: count }, (_, idx) => ({
    id: `00000000-0000-4000-8000-${String(idx).padStart(12, '0')}`,
    title: `Row ${idx}`,
  }))
}

describe('logCrudAccess', () => {
  const originalBlocking = process.env.OM_CRUD_ACCESS_LOG_BLOCKING
  const originalMaxPending = process.env.AUDIT_LOGS_MAX_PENDING

  afterEach(async () => {
    jest.mocked(isDatabaseRuntimeEnabled).mockReturnValue(false)
    await flushPendingCrudAccessLogs()
    if (originalBlocking === undefined) delete process.env.OM_CRUD_ACCESS_LOG_BLOCKING
    else process.env.OM_CRUD_ACCESS_LOG_BLOCKING = originalBlocking
    if (originalMaxPending === undefined) delete process.env.AUDIT_LOGS_MAX_PENDING
    else process.env.AUDIT_LOGS_MAX_PENDING = originalMaxPending
  })

  it('keeps admitted scoped access writes inside the API invocation', async () => {
    delete process.env.OM_CRUD_ACCESS_LOG_BLOCKING
    jest.mocked(isDatabaseRuntimeEnabled).mockReturnValue(true)
    let finishWrite!: () => void
    const write = new Promise<void>((resolve) => { finishWrite = resolve })
    const service = { log: jest.fn(), logMany: jest.fn(() => write) }
    const onComplete = jest.fn()
    const logging = logCrudAccess({
      container: makeContainer(service),
      auth,
      items: makeItems(1),
      resourceKind: 'example.todo',
    }).then(onComplete)

    await new Promise<void>((resolve) => setImmediate(resolve))
    try {
      expect(service.logMany).toHaveBeenCalledTimes(1)
      expect(onComplete).not.toHaveBeenCalled()
    } finally {
      finishWrite()
      await logging
    }
    expect(onComplete).toHaveBeenCalledWith({ mode: 'blocking', count: 1, pending: 0 })
  })

  it('prefers logMany() when the service exposes it', async () => {
    process.env.OM_CRUD_ACCESS_LOG_BLOCKING = '1'
    const service = {
      log: jest.fn(async () => {}),
      logMany: jest.fn(async (_payloads: unknown[]) => {}),
    }
    const items = makeItems(50)
    const result = await logCrudAccess({
      container: makeContainer(service),
      auth,
      items,
      idField: 'id',
      resourceKind: 'example.todo',
    })
    expect(service.logMany).toHaveBeenCalledTimes(1)
    const batch = service.logMany.mock.calls[0]?.[0] as Array<Record<string, unknown>>
    expect(Array.isArray(batch)).toBe(true)
    expect(batch).toHaveLength(50)
    expect(service.log).not.toHaveBeenCalled()
    expect(result.mode).toBe('blocking')
    expect(result.count).toBe(50)
  })

  it('falls back to per-row log() when logMany is missing', async () => {
    process.env.OM_CRUD_ACCESS_LOG_BLOCKING = '1'
    const service = { log: jest.fn(async () => {}) }
    const items = makeItems(3)
    const result = await logCrudAccess({
      container: makeContainer(service),
      auth,
      items,
      idField: 'id',
      resourceKind: 'example.todo',
    })
    expect(service.log).toHaveBeenCalledTimes(3)
    // dispatchMode reflects the underlying service shape even when the outer
    // call blocks — the profiler payload needs to distinguish "batched into
    // one INSERT" from "fanned out N INSERTs in blocking mode".
    expect(result.mode).toBe('blocking')
    expect(result.count).toBe(3)
  })

  it('does not await writes when OM_CRUD_ACCESS_LOG_BLOCKING is unset', async () => {
    delete process.env.OM_CRUD_ACCESS_LOG_BLOCKING
    let resolveLogMany: () => void = () => {}
    const pendingLogMany = new Promise<void>((resolve) => {
      resolveLogMany = resolve
    })
    const service = {
      log: jest.fn(async () => {}),
      logMany: jest.fn(async (_payloads: unknown[]) => {
        await pendingLogMany
      }),
    }
    const items = makeItems(5)
    const start = process.hrtime.bigint()
    const result = await logCrudAccess({
      container: makeContainer(service),
      auth,
      items,
      idField: 'id',
      resourceKind: 'example.todo',
    })
    const elapsedMs = Number(process.hrtime.bigint() - start) / 1_000_000
    // The outer logCrudAccess call should return immediately, even though
    // logMany has not resolved yet. Allow a generous 50 ms ceiling for CI noise.
    expect(elapsedMs).toBeLessThan(50)
    expect(service.logMany).toHaveBeenCalledTimes(1)
    expect(result.mode).toBe('batch')
    expect(result.count).toBe(5)
    expect(result.pending).toBeGreaterThan(0)
    resolveLogMany()
    await flushPendingCrudAccessLogs()
  })

  it('flushPendingCrudAccessLogs drains in-flight writes', async () => {
    delete process.env.OM_CRUD_ACCESS_LOG_BLOCKING
    let completed = 0
    const service = {
      log: jest.fn(async () => {}),
      logMany: jest.fn(async () => {
        await new Promise((resolve) => setTimeout(resolve, 5))
        completed += 1
      }),
    }
    await logCrudAccess({
      container: makeContainer(service),
      auth,
      items: makeItems(2),
      idField: 'id',
      resourceKind: 'example.todo',
    })
    expect(completed).toBe(0)
    await flushPendingCrudAccessLogs()
    expect(completed).toBe(1)
  })

  it.each(['0', '1'])('rejects newest work before dispatch when blocking mode is %s', async (blocking) => {
    process.env.AUDIT_LOGS_MAX_PENDING = '2'
    process.env.OM_CRUD_ACCESS_LOG_BLOCKING = '0'
    let releaseFirst: () => void = () => {}
    const firstWrite = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    const service = {
      log: jest.fn(async () => {}),
      logMany: jest.fn(async () => {
        await firstWrite
      }),
    }
    const options = {
      container: makeContainer(service),
      auth,
      items: makeItems(2),
      idField: 'id',
      resourceKind: 'example.todo',
    }

    const accepted = await logCrudAccess(options)
    process.env.OM_CRUD_ACCESS_LOG_BLOCKING = blocking
    const rejected = await logCrudAccess(options)

    expect(accepted.mode).toBe('batch')
    expect(accepted.dropped).toBeUndefined()
    expect(rejected).toEqual({ mode: 'skipped', count: 0, pending: 1, dropped: true })
    expect(service.logMany).toHaveBeenCalledTimes(1)

    releaseFirst()
    await flushPendingCrudAccessLogs()
  })

  it('does not flag skipped results that had nothing to log as dropped', async () => {
    process.env.AUDIT_LOGS_MAX_PENDING = '2'
    process.env.OM_CRUD_ACCESS_LOG_BLOCKING = '0'
    let releaseFirst: () => void = () => {}
    const firstWrite = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    const service = {
      log: jest.fn(async () => {}),
      logMany: jest.fn(async () => {
        await firstWrite
      }),
    }
    const container = makeContainer(service)
    const base = { container, idField: 'id', resourceKind: 'example.todo' }

    try {
      await logCrudAccess({ ...base, auth, items: makeItems(1) })

      const results = [
        await logCrudAccess({ ...base, auth: null, items: makeItems(1) }),
        await logCrudAccess({ ...base, auth, items: [] }),
        await logCrudAccess({ ...base, auth, items: [{ id: '' }] }),
        await logCrudAccess({ ...base, container: { resolve: () => undefined } as never, auth, items: makeItems(1) }),
      ]

      for (const result of results) {
        expect(result).toEqual({ mode: 'skipped', count: 0, pending: 1 })
        expect(result.dropped).toBeUndefined()
      }
      expect(service.logMany).toHaveBeenCalledTimes(1)
    } finally {
      releaseFirst()
      await flushPendingCrudAccessLogs()
    }
  })

  it('keeps dispatch capacity for another tenant when one tenant saturates its allocation', async () => {
    process.env.AUDIT_LOGS_MAX_PENDING = '2'
    process.env.OM_CRUD_ACCESS_LOG_BLOCKING = '0'
    let releaseWrites!: () => void
    const gate = new Promise<void>((resolve) => { releaseWrites = resolve })
    const service = { log: jest.fn(() => gate) }
    const options = {
      container: makeContainer(service), auth, items: makeItems(1),
      idField: 'id', resourceKind: 'example.todo',
    }
    try {
      expect((await logCrudAccess(options)).dropped).toBeUndefined()
      expect((await logCrudAccess(options)).dropped).toBe(true)
      const other = await logCrudAccess({ ...options, auth: { ...auth, tenantId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' } })
      expect(other.dropped).toBeUndefined()
      expect(other.pending).toBe(2)
      expect(service.log).toHaveBeenCalledTimes(2)
      expect(service.log).toHaveBeenLastCalledWith(expect.objectContaining({ tenantId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }))
      expect((await logCrudAccess({ ...options, auth: { ...auth, tenantId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' } })).dropped).toBe(true)
    } finally {
      releaseWrites()
      await flushPendingCrudAccessLogs()
    }
    expect((await logCrudAccess(options)).dropped).toBeUndefined()
    await flushPendingCrudAccessLogs()
  })

  it('reports counted capacity warnings without a telemetry provider', async () => {
    process.env.AUDIT_LOGS_MAX_PENDING = '4'
    process.env.OM_CRUD_ACCESS_LOG_BLOCKING = '0'
    const emit = jest.fn()
    const dispose = registerLoggerExtension({ emit })
    let releaseWrites!: () => void
    const gate = new Promise<void>((resolve) => { releaseWrites = resolve })
    const service = { log: jest.fn(() => gate) }
    const options = {
      container: makeContainer(service), auth, items: makeItems(1),
      idField: 'id', resourceKind: 'example.todo',
    }
    try {
      await logCrudAccess(options)
      await logCrudAccess(options)
      await logCrudAccess(options)
      await logCrudAccess(options)
      expect(emit).toHaveBeenCalledTimes(1)
      expect(emit).toHaveBeenCalledWith(expect.objectContaining({
        level: 'warn',
        message: 'Dropped access-log dispatches because pending capacity was full',
        fields: {
          component: 'crud',
          backlogDrained: false,
          capacity: 4,
          stage: 'crud_dispatch',
          dropped: 1,
          totalDropped: 1,
        },
      }))
    } finally {
      releaseWrites()
      await flushPendingCrudAccessLogs()
      dispose()
    }
    expect(emit).toHaveBeenCalledTimes(2)
    expect(emit).toHaveBeenLastCalledWith(expect.objectContaining({
      level: 'warn',
      message: 'Dropped access-log dispatches because pending capacity was full',
      fields: {
        component: 'crud',
        backlogDrained: true,
        capacity: 4,
        stage: 'crud_dispatch',
        dropped: 1,
        totalDropped: 2,
      },
    }))
  })

  it('skips items without a normalized id and dedupes duplicate ids', async () => {
    process.env.OM_CRUD_ACCESS_LOG_BLOCKING = '1'
    const service = {
      log: jest.fn(async () => {}),
      logMany: jest.fn(async (_payloads: unknown[]) => {}),
    }
    const items = [
      { id: '00000000-0000-4000-8000-000000000001' },
      { id: '00000000-0000-4000-8000-000000000001' }, // dup
      { id: '' }, // empty
      { id: '00000000-0000-4000-8000-000000000002' },
    ]
    await logCrudAccess({
      container: makeContainer(service),
      auth,
      items,
      idField: 'id',
      resourceKind: 'example.todo',
    })
    const batch = service.logMany.mock.calls[0]?.[0] as Array<Record<string, unknown>>
    expect(batch).toHaveLength(2)
    expect(batch.map((p) => p.resourceId)).toEqual([
      '00000000-0000-4000-8000-000000000001',
      '00000000-0000-4000-8000-000000000002',
    ])
  })
})
