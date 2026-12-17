import { randomUUID } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createEventBus } from '@open-mercato/events/bus'
import processEvent from '@open-mercato/events/modules/events/workers/events.worker'
import { registerEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'
import {
  databaseTenantInferred,
  eventScopeProvenanceVersion,
} from '@open-mercato/shared/lib/events/organization-scope'
import reindexOnUpdate, { metadata as updateMetadata } from '../../subscribers/reindex'
import reindexOnDelete from '../../subscribers/reindex-on-delete'

const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
const payload = {
  entityType: 'dictionaries:dictionary_entry',
  entityId: randomUUID(),
  ...scope,
}

type FakeMetadata = {
  className: string
  tableName: string
  properties: Record<string, { fieldNames: string[] }>
}

const dictionaryMetadata: FakeMetadata = {
  className: 'DictionaryEntry',
  tableName: 'dictionary_entries',
  properties: {
    id: { fieldNames: ['id'] },
    tenantId: { fieldNames: ['tenant_id'] },
    organizationId: { fieldNames: ['organization_id'] },
  },
}

const globalMetadata: FakeMetadata = {
  className: 'FeatureToggle',
  tableName: 'feature_toggles',
  properties: {
    id: { fieldNames: ['id'] },
  },
}

function createMockEm(row: Record<string, string | null> | undefined, metadata: FakeMetadata[] = [dictionaryMetadata]) {
  const selectFrom = jest.fn(() => {
    const chain = {
      select: jest.fn(() => chain),
      where: jest.fn(() => chain),
      executeTakeFirst: jest.fn(async () => row),
    }
    return chain
  })
  const em = {
    getKysely: jest.fn(() => ({ selectFrom })),
    getMetadata: () => ({
      find: (className: string) => metadata.find((item) => item.className === className),
      getAll: () => new Map(metadata.map((item) => [item.className, item])),
    }),
  } as unknown as EntityManager
  return { em, selectFrom }
}

describe.each([reindexOnUpdate, reindexOnDelete])('translation reindex subscriber', (handle) => {
  beforeAll(() => {
    registerEntityIds({
      dictionaries: { dictionary_entry: 'dictionaries:dictionary_entry' },
      feature_toggles: { feature_toggle: 'feature_toggles:feature_toggle' },
    })
  })

  it('skips the compound identity used for custom-field label translations', async () => {
    const resolve = jest.fn()

    await handle({ entityType: 'entities:custom_field_def', entityId: 'user:example:status' }, { resolve })

    expect(resolve).not.toHaveBeenCalled()
  })

  it('emits scoped reindex events for persisted records', async () => {
    const emitEvent = jest.fn().mockResolvedValue(undefined)
    const resolve = jest.fn().mockReturnValue({ emitEvent })
    await handle(payload, { resolve, eventScope: scope })

    expect(emitEvent).toHaveBeenCalledWith('query_index.upsert_one', {
      entityType: payload.entityType,
      recordId: payload.entityId,
      ...scope,
      translationRefresh: true,
    }, { ...scope, rethrowHandlerErrors: true })
  })

  it.each([
    ['mismatched tenant', { tenantId: randomUUID(), organizationId: scope.organizationId }],
    ['mismatched organization', { tenantId: scope.tenantId, organizationId: randomUUID() }],
    ['missing organization in explicit scope', { tenantId: scope.tenantId }],
    ['allowAllTenants', { tenantId: null, organizationId: null, allowAllTenants: true }],
  ])('rejects explicit scope mismatch (%s) without querying the database', async (_label, eventScope) => {
    const resolve = jest.fn()

    await expect(handle(payload, { resolve, eventScope })).rejects.toThrow(
      'matching trusted tenant and organization scope',
    )
    expect(resolve).not.toHaveBeenCalled()
  })

  it('reconciles a legacy unscoped job via authoritative owner scope', async () => {
    const emitEvent = jest.fn().mockResolvedValue(undefined)
    const { em, selectFrom } = createMockEm({
      tenant_id: scope.tenantId,
      organization_id: scope.organizationId,
    })
    const resolve = jest.fn((name: string) => (name === 'em' ? em : { emitEvent }))

    await handle(payload, { resolve })

    expect(selectFrom).toHaveBeenCalledWith('dictionary_entries')
    expect(emitEvent).toHaveBeenCalledWith('query_index.upsert_one', {
      entityType: payload.entityType,
      recordId: payload.entityId,
      ...scope,
      translationRefresh: true,
    }, { ...scope, rethrowHandlerErrors: true })
  })

  it('reconciles a legacy RLS-inferred job when inferred tenant and payload match DB owner scope', async () => {
    const emitEvent = jest.fn().mockResolvedValue(undefined)
    const { em } = createMockEm({
      tenant_id: scope.tenantId,
      organization_id: scope.organizationId,
    })
    const resolve = jest.fn((name: string) => (name === 'em' ? em : { emitEvent }))

    await handle(payload, {
      resolve,
      eventScope: { tenantId: scope.tenantId },
      ...databaseTenantInferred,
    } as never)

    expect(emitEvent).toHaveBeenCalledWith('query_index.upsert_one', {
      entityType: payload.entityType,
      recordId: payload.entityId,
      ...scope,
      translationRefresh: true,
    }, { ...scope, rethrowHandlerErrors: true })
  })

  it('rejects a legacy RLS-inferred job when eventScope.organizationId disagrees with DB owner scope', async () => {
    const emitEvent = jest.fn().mockResolvedValue(undefined)
    const { em } = createMockEm({
      tenant_id: scope.tenantId,
      organization_id: scope.organizationId,
    })
    const resolve = jest.fn((name: string) => (name === 'em' ? em : { emitEvent }))

    await expect(handle(payload, {
      resolve,
      eventScope: { tenantId: scope.tenantId, organizationId: randomUUID() },
      ...databaseTenantInferred,
    } as never)).rejects.toThrow('matching trusted tenant and organization scope')
    expect(emitEvent).not.toHaveBeenCalled()
  })

  it('returns cleanly without emitting when a legacy unscoped job owner is missing or global', async () => {
    const emitEvent = jest.fn().mockResolvedValue(undefined)
    const missing = createMockEm(undefined)
    await expect(handle(payload, {
      resolve: (name: string) => (name === 'em' ? missing.em : { emitEvent }) as never,
    })).resolves.toBeUndefined()

    const globalEm = createMockEm(undefined, [globalMetadata])
    await expect(handle({
      entityType: 'feature_toggles:feature_toggle',
      entityId: randomUUID(),
      tenantId: null,
      organizationId: null,
    }, {
      resolve: (name: string) => (name === 'em' ? globalEm.em : { emitEvent }) as never,
    })).resolves.toBeUndefined()

    expect(emitEvent).not.toHaveBeenCalled()
  })

  it('rejects a spoofed payload on a legacy unscoped job when payload scope conflicts with DB owner', async () => {
    const emitEvent = jest.fn().mockResolvedValue(undefined)
    const { em } = createMockEm({
      tenant_id: scope.tenantId,
      organization_id: scope.organizationId,
    })
    const resolve = jest.fn((name: string) => (name === 'em' ? em : { emitEvent }))

    await expect(handle({ ...payload, organizationId: randomUUID() }, { resolve })).rejects.toThrow(
      'matching trusted tenant and organization scope',
    )
    await expect(handle({ ...payload, tenantId: randomUUID() }, { resolve })).rejects.toThrow(
      'matching trusted tenant and organization scope',
    )
    await expect(handle(payload, {
      resolve,
      eventScope: { tenantId: randomUUID() },
      ...databaseTenantInferred,
    } as never)).rejects.toThrow('matching trusted tenant and organization scope')
    expect(emitEvent).not.toHaveBeenCalled()
  })
})

describe('translation reindex via events worker', () => {
  beforeAll(() => {
    registerEntityIds({
      dictionaries: { dictionary_entry: 'dictionaries:dictionary_entry' },
    })
  })

  it('lets the events worker retry a failed projection from the same translation event', async () => {
    const resolve = jest.fn()
    const bus = createEventBus({ resolve })
    resolve.mockReturnValue(bus)
    bus.registerModuleSubscribers([{ ...updateMetadata, handler: reindexOnUpdate }])
    const project = jest.fn().mockRejectedValueOnce(new Error('projection temporarily unavailable'))
    bus.on('query_index.upsert_one', project)

    const job = {
      id: 'translation-update',
      payload: {
        event: updateMetadata.event,
        payload,
        options: scope,
        scopeProvenance: eventScopeProvenanceVersion,
      },
      createdAt: new Date().toISOString(),
    }
    const ctx = { jobId: job.id, attemptNumber: 1, queueName: 'events', resolve }

    await expect(processEvent(job, ctx)).rejects.toThrow(updateMetadata.id)
    await expect(processEvent(job, { ...ctx, attemptNumber: 2 })).resolves.toBeUndefined()
    expect(project).toHaveBeenCalledTimes(2)
    expect(project).toHaveBeenLastCalledWith(
      expect.objectContaining({ recordId: payload.entityId }),
      expect.objectContaining({ eventScope: scope }),
    )
  })

  it.each([
    ['undefined options', undefined],
    ['persistent-only options', { persistent: true } as never],
    ['legacy tenant-only options without scopeProvenance', { tenantId: scope.tenantId }],
  ])('reconciles pre-upgrade worker job with %s via authoritative owner scope', async (_label, options) => {
    const { em } = createMockEm({
      tenant_id: scope.tenantId,
      organization_id: scope.organizationId,
    })
    let bus!: ReturnType<typeof createEventBus>
    const resolve = jest.fn((name: string) => {
      if (name === 'em') return em
      if (name === 'eventBus') return bus
      throw new Error(`Unexpected resolve(${name})`)
    })
    bus = createEventBus({ resolve })
    bus.registerModuleSubscribers([{ ...updateMetadata, handler: reindexOnUpdate }])
    const project = jest.fn().mockResolvedValue(undefined)
    bus.on('query_index.upsert_one', project)

    const job = {
      id: 'legacy-translation-update',
      payload: { event: updateMetadata.event, payload, options },
      createdAt: new Date().toISOString(),
    }
    const ctx = { jobId: job.id, attemptNumber: 1, queueName: 'events', resolve }

    await expect(processEvent(job, ctx)).resolves.toBeUndefined()
    expect(project).toHaveBeenCalledTimes(1)
    expect(project).toHaveBeenCalledWith(
      expect.objectContaining({
        entityType: payload.entityType,
        recordId: payload.entityId,
        ...scope,
        translationRefresh: true,
      }),
      expect.objectContaining({ eventScope: scope }),
    )
  })
})
