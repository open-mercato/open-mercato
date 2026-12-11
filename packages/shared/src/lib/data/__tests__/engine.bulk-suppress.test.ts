import type { AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import { DefaultDataEngine } from '../engine'
import { isReadProjectionAlwaysConsistent } from '../consistency'
import { isDatabaseRuntimeEnabled } from '../../db/runtime'
import {
  CRUD_QUERY_INDEX_MANAGED_PAYLOAD_KEY,
  type CrudEventsConfig,
  type CrudIndexerConfig,
} from '../../crud/types'

jest.mock('../consistency', () => ({
  isReadProjectionAlwaysConsistent: jest.fn(() => false),
}))
jest.mock('../../db/runtime', () => ({
  ...jest.requireActual('../../db/runtime'),
  isDatabaseRuntimeEnabled: jest.fn(() => false),
}))

// The bulk-import deferral (`suppress`) must gate the two per-record side effects `emitOrmEntityEvent`
// fans out — the `<module>.<entity>.<action>` domain event and the inline `query_index.upsert_one`
// reindex — while leaving normal (unsuppressed) writes untouched. It is threaded as a call parameter,
// never stored on the engine, so it must not leak between successive calls on the same instance.

const EVENTS: CrudEventsConfig<unknown> = { module: 'sales', entity: 'order', persistent: false }
const INDEXER: CrudIndexerConfig<unknown> = { entityType: 'sales:sales_order' }
const IDENTIFIERS = { id: 'rec-1', organizationId: 'org-1', tenantId: 'tenant-1' }

function buildEngine() {
  const emitEvent = jest.fn().mockResolvedValue(undefined)
  const container = {
    resolve: (token: string) => {
      if (token === 'eventBus') return { emitEvent }
      throw new Error(`unexpected resolve(${token})`)
    },
  } as unknown as AwilixContainer
  const em = {} as EntityManager
  const engine = new DefaultDataEngine(em, container)
  const emittedNames = () => emitEvent.mock.calls.map((c) => c[0] as string)
  return { engine, em, container, emitEvent, emittedNames }
}

function expectManagedDomainPayload(emitEvent: jest.Mock, eventName: string): void {
  const call = emitEvent.mock.calls.find(([name]) => name === eventName)
  expect(call).toBeDefined()
  const payload = call?.[1] as Record<string, unknown>
  expect(payload[CRUD_QUERY_INDEX_MANAGED_PAYLOAD_KEY]).toBe(true)
  expect(Object.keys(payload)).not.toContain(CRUD_QUERY_INDEX_MANAGED_PAYLOAD_KEY)
  expect(JSON.stringify(payload)).not.toContain(CRUD_QUERY_INDEX_MANAGED_PAYLOAD_KEY)
}

describe('DefaultDataEngine bulk-import suppression', () => {
  // The test events are intentionally not registered in the event registry; silence the
  // one-time "undeclared event" warning so it doesn't clutter the suite output.
  let warnSpy: jest.SpyInstance
  beforeAll(() => { warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined) })
  afterAll(() => { warnSpy.mockRestore() })
  afterEach(() => {
    jest.mocked(isReadProjectionAlwaysConsistent).mockReturnValue(false)
    jest.mocked(isDatabaseRuntimeEnabled).mockReturnValue(false)
  })

  it('awaits the post-write coverage refresh when database scope is active', async () => {
    jest.mocked(isDatabaseRuntimeEnabled).mockReturnValue(true)
    const { engine, emitEvent } = buildEngine()
    let finishRefresh!: () => void
    const refresh = new Promise<void>((resolve) => { finishRefresh = resolve })
    emitEvent.mockImplementation((name: string) =>
      name === 'query_index.coverage.refresh' ? refresh : Promise.resolve())
    const onComplete = jest.fn()
    const write = engine.emitOrmEntityEvent({
      action: 'created',
      entity: {},
      indexer: { entityType: 'test:scoped_coverage' },
      identifiers: IDENTIFIERS,
    }).then(onComplete)

    await new Promise<void>((resolve) => setImmediate(resolve))
    try {
      expect(emitEvent).toHaveBeenCalledWith('query_index.coverage.refresh', expect.objectContaining({ tenantId: IDENTIFIERS.tenantId }))
      expect(onComplete).not.toHaveBeenCalled()
    } finally {
      finishRefresh()
      await write
    }
  })

  it('emits both the domain event and the reindex when unsuppressed', async () => {
    const { engine, emitEvent, emittedNames } = buildEngine()
    await engine.emitOrmEntityEvent({ action: 'created', entity: {}, events: EVENTS, indexer: INDEXER, identifiers: IDENTIFIERS })
    expect(emittedNames()).toEqual(expect.arrayContaining(['sales.order.created', 'query_index.upsert_one']))
    expectManagedDomainPayload(emitEvent, 'sales.order.created')
  })

  it('skips the domain event but keeps the reindex with skipEvents', async () => {
    const { engine, emittedNames } = buildEngine()
    await engine.emitOrmEntityEvent({ action: 'created', entity: {}, events: EVENTS, indexer: INDEXER, identifiers: IDENTIFIERS, suppress: { skipEvents: true } })
    const names = emittedNames()
    expect(names).not.toContain('sales.order.created')
    expect(names).toContain('query_index.upsert_one')
  })

  it('skips the reindex but keeps the domain event with skipReindex', async () => {
    const { engine, emitEvent, emittedNames } = buildEngine()
    await engine.emitOrmEntityEvent({ action: 'created', entity: {}, events: EVENTS, indexer: INDEXER, identifiers: IDENTIFIERS, suppress: { skipReindex: true } })
    const names = emittedNames()
    expect(names).toContain('sales.order.created')
    expect(names).not.toContain('query_index.upsert_one')
    expectManagedDomainPayload(emitEvent, 'sales.order.created')
  })

  it('emits nothing when both are suppressed', async () => {
    const { engine, emitEvent } = buildEngine()
    await engine.emitOrmEntityEvent({ action: 'created', entity: {}, events: EVENTS, indexer: INDEXER, identifiers: IDENTIFIERS, suppress: { skipEvents: true, skipReindex: true } })
    expect(emitEvent).not.toHaveBeenCalled()
  })

  it('flushOrmEntityChanges threads suppress to every queued entry, and does not leak to later flushes', async () => {
    const { engine, emitEvent, emittedNames } = buildEngine()
    // Queue one change, flush it suppressed → nothing emitted.
    engine.markOrmEntityChange({ action: 'created', entity: {}, events: EVENTS, indexer: INDEXER, identifiers: IDENTIFIERS })
    await engine.flushOrmEntityChanges({ skipEvents: true, skipReindex: true })
    expect(emitEvent).not.toHaveBeenCalled()

    // A subsequent normal flush on the SAME engine must be unaffected (no stored suppression).
    engine.markOrmEntityChange({ action: 'created', entity: {}, events: EVENTS, indexer: INDEXER, identifiers: { ...IDENTIFIERS, id: 'rec-2' } })
    await engine.flushOrmEntityChanges()
    expect(emittedNames()).toEqual(expect.arrayContaining(['sales.order.created', 'query_index.upsert_one']))
  })

  it('attempts every effect in deferred and pending batches after ambient commit', async () => {
    jest.mocked(isReadProjectionAlwaysConsistent).mockReturnValue(true)
    const { engine, em, container, emitEvent } = buildEngine()
    const deferredFailure = new Error('[internal] Deferred index write failed')
    const pendingFailure = new Error('[internal] Pending index write failed')
    const indexed: string[] = []
    emitEvent.mockImplementation(async (name: string, payload: { recordId: string }) => {
      if (name !== 'query_index.upsert_one') return
      indexed.push(payload.recordId)
      if (payload.recordId === 'deferred-rejected') throw deferredFailure
      if (payload.recordId === 'pending-rejected') throw pendingFailure
    })
    const scope = engine.createCommandTransactionScope(em, container)
    const mark = (id: string) => scope.dataEngine.markOrmEntityChange({
      action: 'created', entity: {}, events: EVENTS, indexer: INDEXER,
      identifiers: { ...IDENTIFIERS, id },
    })
    mark('deferred-rejected')
    mark('deferred-remaining')
    await scope.dataEngine.flushOrmEntityChanges()
    mark('pending-rejected')
    mark('pending-remaining')
    expect(emitEvent).not.toHaveBeenCalled()

    await expect(scope.complete('committed')).rejects.toMatchObject({ errors: [deferredFailure, pendingFailure] })
    expect(indexed).toEqual(['deferred-rejected', 'deferred-remaining', 'pending-rejected', 'pending-remaining'])
    await expect(scope.complete('committed')).resolves.toBeUndefined()
    expect(indexed).toHaveLength(4)
  })

  it.each([
    ['enqueue-only' as const, { persistent: false, deliverInline: false, skipInlineDispatch: true }],
    ['inline-only' as const, { persistent: false, skipPersistentSubscribersInline: true }],
  ])('keeps %s dispatch, skipReindex and rethrowEventErrors when effects are deferred to commit', async (eventDispatch, expected) => {
    const { engine, em, container, emitEvent, emittedNames } = buildEngine()
    const failure = new Error('[internal] Event enqueue rejected')
    emitEvent.mockRejectedValue(failure)
    const scope = engine.createCommandTransactionScope(em, container)
    scope.dataEngine.markOrmEntityChange({ action: 'updated', entity: {}, events: EVENTS, indexer: INDEXER, identifiers: IDENTIFIERS })
    await scope.dataEngine.flushOrmEntityChanges({ eventDispatch, skipReindex: true, rethrowEventErrors: true })
    expect(emitEvent).not.toHaveBeenCalled()

    await expect(scope.complete('committed')).rejects.toMatchObject({ errors: [failure] })
    expect(emittedNames()).toEqual(['sales.order.updated'])
    expect(emitEvent.mock.calls[0][2]).toMatchObject(expected)
  })

  it('continues to fail fast on legacy always-consistent flushes', async () => {
    jest.mocked(isReadProjectionAlwaysConsistent).mockReturnValue(true)
    const { engine, emitEvent } = buildEngine()
    const failure = new Error('[internal] Legacy index write failed')
    emitEvent.mockRejectedValue(failure)
    for (const id of ['legacy-rejected', 'legacy-remaining']) {
      engine.markOrmEntityChange({ action: 'created', entity: {}, indexer: INDEXER, identifiers: { ...IDENTIFIERS, id } })
    }

    await expect(engine.flushOrmEntityChanges()).rejects.toBe(failure)
    expect(emitEvent).toHaveBeenCalledTimes(1)
  })
})
