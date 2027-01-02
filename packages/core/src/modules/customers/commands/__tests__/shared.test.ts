import type { EntityManager } from '@mikro-orm/postgresql'
import * as shared from '../shared'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import {
  CustomerDeal,
  CustomerDictionaryEntry,
  CustomerEntity,
  CustomerTag,
  CustomerTagAssignment,
} from '../../data/entities'

const {
  ensureTenantScope,
  ensureOrganizationScope,
  ensureSameScope,
  extractUndoPayload,
  assertFound,
  requireCustomerEntity,
  requireTimelineParentEntity,
  requireDealInScope,
  ensureDictionaryEntry,
  invalidateDictionaryKindCaches,
  callerCanManageCustomerSettings,
  loadEntityTagIds,
  syncEntityTags,
} = shared

describe('customers commands shared utilities', () => {
  describe('scope guards', () => {
    it('allows matching tenant scope and throws on mismatch', () => {
      const ctx = { auth: { tenantId: 'tenant-1' } } as any
      expect(() => ensureTenantScope(ctx, 'tenant-1')).not.toThrow()
      expect(() => ensureTenantScope(ctx, 'tenant-2')).toThrow(CrudHttpError)
    })

    it('allows matching organization scope and throws on mismatch', () => {
      const ctx = { auth: { orgId: 'org-1' }, selectedOrganizationId: null } as any
      expect(() => ensureOrganizationScope(ctx, 'org-1')).not.toThrow()
      expect(() => ensureOrganizationScope(ctx, 'org-2')).toThrow(CrudHttpError)
    })

    it('ensures same scope for related entities', () => {
      const entity = { organizationId: 'org-1', tenantId: 'tenant-1' }
      expect(() => ensureSameScope(entity, 'org-1', 'tenant-1')).not.toThrow()
      expect(() => ensureSameScope(entity, 'org-2', 'tenant-1')).toThrow(CrudHttpError)
      expect(() => ensureSameScope(entity, 'org-1', 'tenant-2')).toThrow(CrudHttpError)
    })
  })

  describe('extractUndoPayload', () => {
    it('returns undo payload from direct property', () => {
      const logEntry = { commandPayload: { undo: { foo: 'bar' } } }
      expect(extractUndoPayload(logEntry as any)).toEqual({ foo: 'bar' })
    })

    it('returns undo payload from nested value property', () => {
      const logEntry = { commandPayload: { value: { undo: { id: 1 } } } }
      expect(extractUndoPayload(logEntry as any)).toEqual({ id: 1 })
    })

    it('returns null when undo payload is absent', () => {
      expect(extractUndoPayload(null)).toBeNull()
      expect(extractUndoPayload({ commandPayload: { something: {} } } as any)).toBeNull()
    })
  })

  describe('assertFound', () => {
    it('returns value when present and throws otherwise', () => {
      const record = { id: '123' }
      expect(assertFound(record, 'Missing')).toBe(record)
      expect(() => assertFound(null, 'Missing')).toThrow(CrudHttpError)
    })
  })

  const SCOPE = { tenantId: 'tenant-1', organizationId: 'org-1' } as const
  const OTHER_SCOPE = { tenantId: 'tenant-2', organizationId: 'org-2' } as const

  // Scope-aware mock: `findOne` honors the tenantId/organizationId in the where
  // clause so the tests prove the helpers filter by scope at query time (a
  // cross-tenant row is simply never returned) rather than fetching-then-checking.
  function makeEm(lookups: { entity?: any; deal?: any }) {
    const matchesScope = (record: any, where: any) =>
      !!record &&
      (where.tenantId === undefined || record.tenantId === where.tenantId) &&
      (where.organizationId === undefined || record.organizationId === where.organizationId)
    return {
      findOne: jest.fn(async (cls: unknown, where: any) => {
        if (cls === CustomerEntity) return matchesScope(lookups.entity, where) ? lookups.entity : null
        if (cls === CustomerDeal) return matchesScope(lookups.deal, where) ? lookups.deal : null
        return null
      }),
    }
  }

  describe('requireCustomerEntity', () => {
    const personEntity = Object.assign(new CustomerEntity(), { id: 'person-1', kind: 'person' as const, ...SCOPE })

    it('returns the entity when found in scope', async () => {
      const em = makeEm({ entity: personEntity })
      await expect(requireCustomerEntity(em as any, 'person-1', SCOPE)).resolves.toBe(personEntity)
    })

    it('throws 400 when the entity kind does not match', async () => {
      const em = makeEm({ entity: personEntity })
      await expect(requireCustomerEntity(em as any, 'person-1', SCOPE, 'company')).rejects.toMatchObject({
        status: 400,
        body: { error: 'Invalid entity type' },
      })
    })

    it('throws 404 (not 403) for a cross-tenant id so existence is not leaked', async () => {
      const em = makeEm({ entity: personEntity })
      await expect(
        requireCustomerEntity(em as any, 'person-1', OTHER_SCOPE, undefined, 'Customer not found'),
      ).rejects.toMatchObject({
        status: 404,
        body: { error: 'Customer not found' },
      })
    })
  })

  describe('requireTimelineParentEntity', () => {
    const personEntity = Object.assign(new CustomerEntity(), { id: 'person-1', kind: 'person' as const, ...SCOPE })
    const companyEntity = Object.assign(new CustomerEntity(), { id: 'company-1', kind: 'company' as const, ...SCOPE })
    const invalidKindEntity = Object.assign(new CustomerEntity(), { id: 'weird-1', kind: 'lead' as any, ...SCOPE })
    const dealRecord = Object.assign(new CustomerDeal(), { id: 'deal-1', ...SCOPE })

    it('returns a person or company entity', async () => {
      const personEm = makeEm({ entity: personEntity })
      const companyEm = makeEm({ entity: companyEntity })

      await expect(requireTimelineParentEntity(personEm as any, 'person-1', SCOPE)).resolves.toBe(personEntity)
      await expect(requireTimelineParentEntity(companyEm as any, 'company-1', SCOPE)).resolves.toBe(companyEntity)
    })

    it('throws 422 when entityId belongs to a deal record', async () => {
      const em = makeEm({ deal: dealRecord })

      await expect(requireTimelineParentEntity(em as any, 'deal-1', SCOPE)).rejects.toMatchObject({
        status: 422,
        body: { error: 'entityId must reference a person or company, not a deal' },
      })
    })

    it('throws 404 when neither a customer entity nor a deal exists', async () => {
      const em = makeEm({})

      await expect(requireTimelineParentEntity(em as any, 'missing-1', SCOPE)).rejects.toMatchObject({
        status: 404,
        body: { error: 'Customer not found' },
      })
    })

    it('throws 422 when the customer entity exists with an unsupported kind', async () => {
      const em = makeEm({ entity: invalidKindEntity })

      await expect(requireTimelineParentEntity(em as any, 'weird-1', SCOPE)).rejects.toMatchObject({
        status: 422,
        body: { error: 'entityId must reference a person or company' },
      })
    })

    it('throws 404 (not 403) for a cross-tenant id so existence is not leaked', async () => {
      const em = makeEm({ entity: personEntity })

      await expect(requireTimelineParentEntity(em as any, 'person-1', OTHER_SCOPE)).rejects.toMatchObject({
        status: 404,
        body: { error: 'Customer not found' },
      })
    })
  })

  describe('requireDealInScope', () => {
    const dealRecord = Object.assign(new CustomerDeal(), { id: 'deal-1', ...SCOPE })

    it('returns null when no dealId is provided', async () => {
      const em = makeEm({ deal: dealRecord })
      await expect(
        requireDealInScope(em as any, null, SCOPE.tenantId, SCOPE.organizationId),
      ).resolves.toBeNull()
    })

    it('returns the deal when found in scope', async () => {
      const em = makeEm({ deal: dealRecord })
      await expect(
        requireDealInScope(em as any, 'deal-1', SCOPE.tenantId, SCOPE.organizationId),
      ).resolves.toBe(dealRecord)
    })

    it('throws "Deal not found" (not 403) for a cross-tenant id so existence is not leaked', async () => {
      const em = makeEm({ deal: dealRecord })

      await expect(
        requireDealInScope(em as any, 'deal-1', OTHER_SCOPE.tenantId, OTHER_SCOPE.organizationId),
      ).rejects.toMatchObject({
        status: 400,
        body: { error: 'Deal not found' },
      })
    })
  })

  describe('ensureDictionaryEntry', () => {
    const createEm = () => ({
      findOne: jest.fn(),
      upsert: jest.fn(async (_cls, payload) => ({ id: 'new-entry', ...payload })),
      persist: jest.fn(),
    })

    const upsertOptions = {
      onConflictFields: ['organizationId', 'tenantId', 'kind', 'normalizedValue'],
      onConflictAction: 'ignore',
    }

    it('returns null when value is empty after trimming', async () => {
      const em = createEm()
      const result = await ensureDictionaryEntry(em as any, {
        tenantId: 't1',
        organizationId: 'o1',
        kind: 'status',
        value: '   ',
      })
      expect(result).toBeNull()
      expect(em.findOne).not.toHaveBeenCalled()
    })

    it('throws when dictionary kind is invalid', async () => {
      const em = createEm()
      await expect(
        ensureDictionaryEntry(em as any, {
          tenantId: 't1',
          organizationId: 'o1',
          kind: 'unsupported kind' as any,
          value: 'Hot',
        })
      ).rejects.toThrow(CrudHttpError)
    })

    it('accepts custom dictionary kind slugs', async () => {
      const em = createEm()
      em.findOne.mockResolvedValue(null)

      await ensureDictionaryEntry(em as any, {
        tenantId: 't1',
        organizationId: 'o1',
        kind: 'partner-stage',
        value: 'Active',
      })

      expect(em.upsert).toHaveBeenCalledWith(
        CustomerDictionaryEntry,
        expect.objectContaining({
          kind: 'partner-stage',
          value: 'Active',
          normalizedValue: 'active',
        }),
        upsertOptions,
      )
    })

    it.each([
      ['pipeline_stage', ' pink ', 'pink'],
      ['pipeline_stage', '#ABCDEF', '#abcdef'],
      ['pipeline_stage', null, null],
      ['pipeline_stage', 'chartreuse', null],
      ['status', 'pink', null],
    ] as const)('persists a normalized %s color from %s', async (kind, color, expected) => {
      const em = createEm()
      em.findOne.mockResolvedValue(null)

      await ensureDictionaryEntry(em as unknown as Parameters<typeof ensureDictionaryEntry>[0], {
        tenantId: 't1',
        organizationId: 'o1',
        kind,
        value: 'Qualified',
        color,
      })

      expect(em.upsert).toHaveBeenCalledWith(CustomerDictionaryEntry, expect.objectContaining({ color: expected }), upsertOptions)
    })

    it('updates existing entry with normalized color and icon', async () => {
      const existing = Object.assign(new CustomerDictionaryEntry(), {
        id: 'entry-1',
        tenantId: 't1',
        organizationId: 'o1',
        kind: 'status',
        value: 'Hot',
        normalizedValue: 'hot',
        label: 'Hot',
        color: '#ff0000',
        icon: 'flame',
        updatedAt: new Date(0),
      })

      const em = createEm()
      em.findOne.mockResolvedValue(existing)

      const iconInput = 'x'.repeat(60)
      const result = await ensureDictionaryEntry(em as any, {
        tenantId: 't1',
        organizationId: 'o1',
        kind: 'status',
        value: '  HOT ',
        color: '#ABCDEF',
        icon: iconInput,
      })

      expect(result).toBe(existing)
      expect(em.upsert).not.toHaveBeenCalled()
      expect(existing.color).toBe('#abcdef')
      expect(existing.icon).toBe(iconInput.slice(0, 48))
      expect(em.persist).toHaveBeenCalledWith(existing)
    })

    it('creates new entry when none exists', async () => {
      const em = createEm()
      em.findOne.mockResolvedValue(null)

      const result = await ensureDictionaryEntry(em as any, {
        tenantId: 't1',
        organizationId: 'o1',
        kind: 'status',
        value: ' Hot ',
      })

      expect(em.upsert).toHaveBeenCalledWith(
        CustomerDictionaryEntry,
        expect.objectContaining({
          tenantId: 't1',
          organizationId: 'o1',
          kind: 'status',
          value: 'Hot',
          label: 'Hot',
          normalizedValue: 'hot',
          color: null,
          icon: null,
        }),
        upsertOptions,
      )
      expect(em.persist).not.toHaveBeenCalled()
      expect(result).toMatchObject({
        id: 'new-entry',
        value: 'Hot',
        label: 'Hot',
        normalizedValue: 'hot',
      })
    })

    it('reuses the row a concurrent writer inserted instead of failing on the unique key', async () => {
      const concurrent = Object.assign(new CustomerDictionaryEntry(), {
        id: 'entry-from-other-request',
        tenantId: 't1',
        organizationId: 'o1',
        kind: 'job_title',
        value: 'Buyer',
        normalizedValue: 'buyer',
        label: 'Buyer',
        color: null,
        icon: null,
      })
      const em = createEm()
      em.findOne.mockResolvedValue(null)
      em.upsert.mockResolvedValue(concurrent)

      const result = await ensureDictionaryEntry(em as any, {
        tenantId: 't1',
        organizationId: 'o1',
        kind: 'job_title',
        value: 'buyer',
        color: '#00ff00',
      })

      expect(result).toBe(concurrent)
      expect(concurrent.color).toBe('#00ff00')
      expect(em.persist).toHaveBeenCalledWith(concurrent)
    })

    it('records the kind only when the entry was missing', async () => {
      const em = createEm()
      const createdKinds = new Set<string>()
      em.findOne.mockResolvedValueOnce(null)
      await ensureDictionaryEntry(em as any, { tenantId: 't1', organizationId: 'o1', kind: 'job_title', value: 'Buyer' }, createdKinds)

      em.findOne.mockResolvedValueOnce(Object.assign(new CustomerDictionaryEntry(), { kind: 'status', color: null, icon: null }))
      await ensureDictionaryEntry(em as any, { tenantId: 't1', organizationId: 'o1', kind: 'status', value: 'Active' }, createdKinds)

      expect(Array.from(createdKinds)).toEqual(['job_title'])
    })
  })

  describe('invalidateDictionaryKindCaches', () => {
    it('drops the organization-scoped dictionary tags once per kind', async () => {
      const cache = { deleteByTags: jest.fn(async () => 0) }
      const ctx = { container: { resolve: jest.fn(() => cache) } } as any

      await invalidateDictionaryKindCaches(ctx, { tenantId: 't1', organizationId: 'o1' }, ['job_title', 'status', 'job_title'])

      expect(cache.deleteByTags).toHaveBeenCalledTimes(2)
      expect(cache.deleteByTags).toHaveBeenCalledWith(['customers:dictionaries:t1:job_title:org:o1'])
      expect(cache.deleteByTags).toHaveBeenCalledWith(['customers:dictionaries:t1:status:org:o1'])
    })

    it('does nothing without kinds and tolerates a missing cache service', async () => {
      const resolve = jest.fn(() => {
        throw new Error('cache not registered')
      })
      const ctx = { container: { resolve } } as any

      await expect(invalidateDictionaryKindCaches(ctx, { tenantId: 't1', organizationId: 'o1' }, [])).resolves.toBeUndefined()
      expect(resolve).not.toHaveBeenCalled()
      await expect(invalidateDictionaryKindCaches(ctx, { tenantId: 't1', organizationId: 'o1' }, ['status'])).resolves.toBeUndefined()
    })
  })

  describe('entity tag helpers', () => {
    it('loads tag ids resolving references', async () => {
      const em = {
        find: jest.fn().mockResolvedValue([
          { tag: 'tag-1' },
          { tag: { id: 'tag-2' } },
        ]),
      }
      const entity = { id: 'entity' } as any
      const ids = await loadEntityTagIds(em as any, entity)
      expect(ids).toEqual(['tag-1', 'tag-2'])
      expect(em.find).toHaveBeenCalledWith(
        CustomerTagAssignment,
        { entity },
        { populate: ['tag'] }
      )
    })

    it('syncs entity tags by removing missing and adding new ones', async () => {
      const entity = { id: 'entity-1', tenantId: 't1', organizationId: 'o1' } as any
      const em = {
        nativeDelete: jest.fn().mockResolvedValue(undefined),
        find: jest.fn(async (model, where) => {
          if (model === CustomerTagAssignment) {
            return [{ tag: 'tag-1' }]
          }
          if (model === CustomerTag) {
            return [{ id: 'tag-2' }]
          }
          return []
        }),
        create: jest.fn((_cls, payload) => payload),
        persist: jest.fn(),
        getReference: jest.fn((_cls, id) => ({ id })),
      }

      await syncEntityTags(em as any, entity, ['tag-2', 'tag-2'])

      expect(em.nativeDelete).toHaveBeenCalledWith(CustomerTagAssignment, {
        entity,
        tag: { $in: ['tag-1'] },
      })
      expect(em.find).toHaveBeenCalledWith(
        CustomerTag,
        {
          id: { $in: ['tag-2'] },
          organizationId: 'o1',
          tenantId: 't1',
        }
      )
      expect(em.getReference).toHaveBeenCalledWith(CustomerTag, 'tag-2')
      expect(em.create).toHaveBeenCalledWith(
        CustomerTagAssignment,
        expect.objectContaining({
          tenantId: 't1',
          organizationId: 'o1',
          entity,
        })
      )
      expect(em.persist).toHaveBeenCalled()
    })

    it('throws when new tags are missing in scope', async () => {
      const entity = { id: 'entity-1', tenantId: 't1', organizationId: 'o1' } as any
      const em = {
        nativeDelete: jest.fn(),
        find: jest.fn(async (model) => {
          if (model === CustomerTagAssignment) {
            return []
          }
          if (model === CustomerTag) {
            return []
          }
          return []
        }),
        create: jest.fn(),
        persist: jest.fn(),
        getReference: jest.fn(),
      }

      await expect(syncEntityTags(em as any, entity, ['tag-2'])).rejects.toThrow(CrudHttpError)
    })

    it('restores only tags that still exist in the customer scope', async () => {
      const entity = { id: 'entity-1', tenantId: 't1', organizationId: 'o1' } as CustomerEntity
      const em = {
        find: jest.fn(async (model: unknown) => model === CustomerTag ? [{ id: 'tag-kept' }] : []),
        create: jest.fn((_model: unknown, values: object) => values),
        persist: jest.fn(),
        getReference: jest.fn((_model: unknown, id: string) => ({ id })),
      }

      await syncEntityTags(em as unknown as EntityManager, entity, ['tag-deleted', 'TAG-KEPT'], {
        ignoreMissing: true,
      })

      expect(em.find).toHaveBeenCalledWith(CustomerTag, {
        id: { $in: ['tag-deleted', 'tag-kept'] },
        organizationId: 'o1',
        tenantId: 't1',
      })
      expect(em.persist).toHaveBeenCalledTimes(1)
      expect(em.persist).toHaveBeenCalledWith({
        tenantId: 't1',
        organizationId: 'o1',
        tag: { id: 'tag-kept' },
        entity,
      })
    })

    it('skips work when tags argument is undefined', async () => {
      const entity = { id: 'entity-1', tenantId: 't1', organizationId: 'o1' } as any
      const em = {
        nativeDelete: jest.fn(),
        find: jest.fn(),
        create: jest.fn(),
        persist: jest.fn(),
        getReference: jest.fn(),
      }
      await syncEntityTags(em as any, entity, undefined)
      expect(em.find).not.toHaveBeenCalled()
      expect(em.nativeDelete).not.toHaveBeenCalled()
    })
  })

  describe('callerCanManageCustomerSettings', () => {
    const scope = { tenantId: 'tenant-1', organizationId: 'org-1' }

    it('allows dictionary auto-create for a trusted system actor and otherwise requires settings.manage', async () => {
      const userHasAllFeatures = jest.fn(async (_actor: string, features: string[]) => features.includes('customers.settings.manage'))
      const container = { resolve: jest.fn(() => ({ userHasAllFeatures })) }

      await expect(callerCanManageCustomerSettings({ container, auth: null, systemActor: true } as never, scope)).resolves.toBe(true)
      expect(userHasAllFeatures).not.toHaveBeenCalled()

      await expect(callerCanManageCustomerSettings({
        container,
        auth: { sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' },
      } as never, scope)).resolves.toBe(true)
      expect(userHasAllFeatures).toHaveBeenCalledWith('user-1', ['customers.settings.manage'], scope)

      await expect(callerCanManageCustomerSettings({
        container,
        auth: { keyId: 'key-42', tenantId: 'tenant-1', orgId: 'org-1' },
      } as never, scope)).resolves.toBe(true)
      expect(userHasAllFeatures).toHaveBeenCalledWith('api_key:key-42', ['customers.settings.manage'], scope)

      userHasAllFeatures.mockResolvedValueOnce(false)
      await expect(callerCanManageCustomerSettings({
        container,
        auth: { sub: 'user-2', tenantId: 'tenant-1', orgId: 'org-1' },
      } as never, scope)).resolves.toBe(false)
    })

    it('reports telemetry errors and fails closed when rbac lookup throws', async () => {
      const { registerTelemetryRuntime } = await import('@open-mercato/shared/lib/telemetry/runtime')
      const reportError = jest.fn()
      const unregister = registerTelemetryRuntime({ reportError } as never)
      try {
        const boom = new Error('rbac unavailable')
        const container = { resolve: jest.fn(() => ({ userHasAllFeatures: jest.fn(async () => { throw boom }) })) }

        await expect(callerCanManageCustomerSettings({
          container,
          auth: { sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' },
        } as never, scope)).resolves.toBe(false)
        expect(reportError).toHaveBeenCalledWith(boom, {
          module: 'customers',
          code: 'customers.settings_access_check_failed',
        })
      } finally {
        unregister()
      }
    })
  })
})
