import type { EntityManager } from '@mikro-orm/postgresql'
import { asFunction, asValue, createContainer } from 'awilix'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { registerTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { ensureDictionaryEntry } from '../../commands/shared'
import { seedCustomerDictionaries } from '../../cli'
import { CustomerDictionaryEntry, CustomerDictionaryKindSetting } from '../../data/entities'
import { setup } from '../../setup'
import { COMPANY_RELATIONSHIP_TYPE_DEFAULTS, COMPANY_RELATIONSHIP_TYPE_KIND } from '../companyRelationshipTypeConstants'
import { prepareCompanyRelationshipTypeCacheInvalidation, seedCompanyRelationshipTypes } from '../companyRelationshipTypes'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
  findWithDecryption: jest.fn(),
}))
jest.mock('../../commands/shared', () => ({ ensureDictionaryEntry: jest.fn() }))
jest.mock('../../cli', () => ({ seedCustomerDictionaries: jest.fn() }))
jest.mock('../../data/entities', () => ({
  CustomerDictionaryEntry: 'CustomerDictionaryEntry',
  CustomerDictionaryKindSetting: 'CustomerDictionaryKindSetting',
}))

const scope = { tenantId: 'tenant', organizationId: 'child' }
const hierarchy = ['root', 'parent']
const kind = COMPANY_RELATIONSHIP_TYPE_KIND

function seedContext() {
  const resolveAncestorIds = jest.fn(async () => hierarchy)
  const container = createContainer()
  container.register({ organizationHierarchyService: asValue({ resolveAncestorIds }) })
  const manager = {
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => data),
    persist: jest.fn(),
    flush: jest.fn(async () => undefined),
    execute: jest.fn(async () => []),
  }
  const em = manager as unknown as EntityManager
  const seed = () => seedCompanyRelationshipTypes(em, container, scope)
  return { container, em, manager, resolveAncestorIds, seed }
}

describe('seedCompanyRelationshipTypes', () => {
  beforeEach(() => {
    jest.resetAllMocks()
    jest.mocked(findOneWithDecryption).mockResolvedValue(null)
    jest.mocked(findWithDecryption).mockResolvedValue([])
  })

  it('creates six defaults and a hidden multi-select marker at the top-most organization using the supplied manager', async () => {
    const { em, manager, resolveAncestorIds, seed } = seedContext()
    await expect(seed()).resolves.toBe('seeded')
    expect(resolveAncestorIds).toHaveBeenCalledWith(scope)
    const where = { kind, tenantId: scope.tenantId, organizationId: { $in: ['child', 'parent', 'root'] } }
    expect(jest.mocked(findOneWithDecryption).mock.calls[0]?.slice(0, 3)).toEqual([em, CustomerDictionaryKindSetting, where])
    expect(jest.mocked(findWithDecryption).mock.calls[0]?.slice(0, 3)).toEqual([em, CustomerDictionaryEntry, where])
    expect(ensureDictionaryEntry).toHaveBeenCalledTimes(6)
    for (const entry of COMPANY_RELATIONSHIP_TYPE_DEFAULTS) {
      expect(ensureDictionaryEntry).toHaveBeenCalledWith(em, { tenantId: scope.tenantId, organizationId: 'root', kind, ...entry })
    }
    const marker = expect.objectContaining({ tenantId: scope.tenantId, organizationId: 'root', kind, selectionMode: 'multi', visibleInTags: false })
    expect(manager.create).toHaveBeenCalledWith(CustomerDictionaryKindSetting, marker)
    expect(manager.persist).toHaveBeenCalledWith(marker)
    expect(manager.flush).toHaveBeenCalled()
  })

  it('seeds the built-in kind next to a legacy custom company-relationship-types dictionary without reading or writing it', async () => {
    const legacyKind = 'company-relationship-types'
    const legacyMarker = { tenantId: scope.tenantId, organizationId: 'root', kind: legacyKind, visibleInTags: true }
    const legacyEntry = { tenantId: scope.tenantId, organizationId: 'root', kind: legacyKind, value: 'legacy-partner' }
    const byKind = (where: unknown) => (where as { kind?: string }).kind
    jest.mocked(findOneWithDecryption).mockImplementation(async (_em, _entity, where) => (byKind(where) === legacyKind ? legacyMarker : null) as never)
    jest.mocked(findWithDecryption).mockImplementation(async (_em, _entity, where) => (byKind(where) === legacyKind ? [legacyEntry] : []) as never)
    const { manager, seed } = seedContext()
    await expect(seed()).resolves.toBe('seeded')
    const queriedKinds = [...jest.mocked(findOneWithDecryption).mock.calls, ...jest.mocked(findWithDecryption).mock.calls].map(([, , where]) => byKind(where))
    expect(new Set(queriedKinds)).toEqual(new Set([kind]))
    for (const [, written] of jest.mocked(ensureDictionaryEntry).mock.calls) expect(written).toMatchObject({ kind })
    for (const [, written] of manager.create.mock.calls) expect(written).toMatchObject({ kind })
    expect(legacyMarker).toEqual({ tenantId: scope.tenantId, organizationId: 'root', kind: legacyKind, visibleInTags: true })
    expect(legacyEntry).toEqual({ tenantId: scope.tenantId, organizationId: 'root', kind: legacyKind, value: 'legacy-partner' })
  })

  it('serializes seeding per tenant before reading the marker so sibling organizations cannot both seed one ancestor', async () => {
    const { manager, seed } = seedContext()
    await seed()
    expect(manager.execute).toHaveBeenCalledWith('select pg_advisory_xact_lock(hashtextextended(?, 0))', [
      'customers:company-relationship-type-seed:tenant',
    ])
    expect(manager.execute.mock.invocationCallOrder[0]).toBeLessThan(jest.mocked(findOneWithDecryption).mock.invocationCallOrder[0])
  })

  it('seeds a root organization without ancestors in place', async () => {
    const { container, manager } = seedContext()
    container.register({ organizationHierarchyService: asValue({ resolveAncestorIds: jest.fn(async () => []) }) })
    const rootScope = { tenantId: scope.tenantId, organizationId: 'root' }
    await expect(seedCompanyRelationshipTypes(manager as unknown as EntityManager, container, rootScope)).resolves.toBe('seeded')
    expect(ensureDictionaryEntry).toHaveBeenCalledWith(manager, { ...rootScope, kind, ...COMPANY_RELATIONSHIP_TYPE_DEFAULTS[0] })
    expect(manager.create).toHaveBeenCalledWith(CustomerDictionaryKindSetting, expect.objectContaining({ ...rootScope, kind }))
  })

  it('leaves an inherited marker alone even when its organization has no entries', async () => {
    jest.mocked(findOneWithDecryption).mockResolvedValue({ ...scope, organizationId: 'root', kind })
    const { manager, seed } = seedContext()
    await expect(seed()).resolves.toBe('present')
    expect(findWithDecryption).not.toHaveBeenCalled()
    expect(ensureDictionaryEntry).not.toHaveBeenCalled()
    expect(manager.persist).not.toHaveBeenCalled()
  })

  it.each([
    [['root', 'parent'], 'parent'],
    [['root', 'child', 'parent'], 'child'],
  ] as const)('adopts curated entries owned by %j at %s', async (owners, nearest) => {
    jest.mocked(findWithDecryption).mockResolvedValue(owners.map((organizationId) => ({
      ...scope, kind, organizationId, value: 'custom', normalizedValue: 'custom',
    })))
    const { manager, seed } = seedContext()
    await expect(seed()).resolves.toBe('adopted')
    expect(ensureDictionaryEntry).not.toHaveBeenCalled()
    expect(manager.persist).toHaveBeenCalledWith(expect.objectContaining({
      tenantId: scope.tenantId, organizationId: nearest, kind, selectionMode: 'multi', visibleInTags: false,
    }))
    expect(manager.flush).toHaveBeenCalled()
  })

  it('remains idempotent on a rerun and after an administrator removes every entry', async () => {
    const { manager, seed } = seedContext()
    await expect(seed()).resolves.toBe('seeded')
    jest.mocked(findOneWithDecryption).mockResolvedValue(manager.create.mock.results[0].value)
    jest.mocked(findWithDecryption).mockResolvedValue(COMPANY_RELATIONSHIP_TYPE_DEFAULTS.map((entry) => ({ ...scope, kind, ...entry })))
    await expect(seed()).resolves.toBe('present')
    jest.mocked(findWithDecryption).mockResolvedValue([])
    await expect(seed()).resolves.toBe('present')
    expect(ensureDictionaryEntry).toHaveBeenCalledTimes(6)
    expect(manager.persist).toHaveBeenCalledTimes(1)
  })

  it('rolls back provisioning on the supplied manager when one default fails', async () => {
    const { em, manager, container } = seedContext()
    const transaction = { begin: jest.fn(), commit: jest.fn(), rollback: jest.fn() }
    Object.assign(manager, transaction)
    const failure = new Error('[internal] Seed failed')
    jest.mocked(ensureDictionaryEntry).mockResolvedValueOnce(null).mockRejectedValueOnce(failure)
    await expect(setup.seedDefaults?.({ em, container, ...scope })).rejects.toBe(failure)
    expect(seedCustomerDictionaries).toHaveBeenCalledWith(em, scope)
    expect(jest.mocked(seedCustomerDictionaries).mock.invocationCallOrder[0]).toBeLessThan(transaction.begin.mock.invocationCallOrder[0])
    expect(transaction.begin.mock.invocationCallOrder[0]).toBeLessThan(jest.mocked(ensureDictionaryEntry).mock.invocationCallOrder[0])
    expect(transaction.rollback).toHaveBeenCalledTimes(1)
    expect(transaction.commit).not.toHaveBeenCalled()
    expect(manager.create).not.toHaveBeenCalled()
  })
})

describe('prepareCompanyRelationshipTypeCacheInvalidation', () => {
  function cacheContainer() {
    const deleteByTags = jest.fn(async () => 0)
    const container = createContainer()
    container.register({
      organizationHierarchyService: asValue({ resolveAncestorIds: jest.fn(async () => hierarchy) }),
      cache: asValue({ deleteByTags }),
    })
    return { container, deleteByTags }
  }

  it('invalidates the dictionary cache for the organization and every ancestor only when called', async () => {
    const { container, deleteByTags } = cacheContainer()
    const invalidate = await prepareCompanyRelationshipTypeCacheInvalidation(container, scope)
    expect(deleteByTags).not.toHaveBeenCalled()
    await invalidate?.()
    expect(deleteByTags).toHaveBeenCalledWith([
      `customers:dictionaries:tenant:${kind}:org:child`,
      `customers:dictionaries:tenant:${kind}:org:parent`,
      `customers:dictionaries:tenant:${kind}:org:root`,
    ])
  })

  it('returns nothing when the cache is absent or cannot be resolved', async () => {
    await expect(prepareCompanyRelationshipTypeCacheInvalidation(createContainer(), scope)).resolves.toBeNull()
    const unavailable = createContainer().register({ cache: asFunction(() => { throw new Error('[internal] Cache unavailable') }) })
    await expect(prepareCompanyRelationshipTypeCacheInvalidation(unavailable, scope)).resolves.toBeNull()
  })

  it('still returns nothing when the telemetry reporter throws while reporting an unavailable cache', async () => {
    const reportError = jest.fn(() => { throw new Error('[internal] Reporter unavailable') })
    const unregister = registerTelemetryRuntime({ reportError } as unknown as Parameters<typeof registerTelemetryRuntime>[0])
    try {
      const unavailable = createContainer().register({ cache: asFunction(() => { throw new Error('[internal] Cache unavailable') }) })
      await expect(prepareCompanyRelationshipTypeCacheInvalidation(unavailable, scope)).resolves.toBeNull()
      expect(reportError).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({
        module: 'customers', code: 'customers.company_relationship_type_seed_cache_unavailable',
      }))
    } finally {
      unregister()
    }
  })
})
