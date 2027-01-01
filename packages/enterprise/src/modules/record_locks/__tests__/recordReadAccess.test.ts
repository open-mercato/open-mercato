import { createRecordAccess } from '@open-mercato/shared/lib/access/facade'
import type { AccessScopeQueryHook } from '@open-mercato/shared/lib/access/types'
import type { EntityManager } from '@mikro-orm/postgresql'
import * as grantChecks from '@open-mercato/core/modules/auth/lib/grantChecks'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { resolveOrganizationScope } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { isOrmBackedSystemEntityId } from '@open-mercato/shared/lib/data/engine'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { getModules } from '@open-mercato/shared/lib/i18n/server'
import { canReadRecordLockTarget, filterRecordLockTargetReaders, projectRecordLockNotificationChanges } from '../lib/recordReadAccess'

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScope: jest.fn(),
}))
jest.mock('@open-mercato/shared/lib/data/engine', () => ({
  isOrmBackedSystemEntityId: jest.fn().mockReturnValue(false),
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
  findWithDecryption: jest.fn(),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  getModules: jest.fn().mockReturnValue([]),
}))

const tenantId = '60000000-0000-4000-8000-000000000001'
const organizationId = '70000000-0000-4000-8000-000000000001'
const userId = '40000000-0000-4000-8000-000000000001'
const resourceId = '20000000-0000-4000-8000-000000000001'
const target = { tenantId, organizationId, userId, resourceId, resourceKind: 'customers.person' }

function fixture(features: string[]) {
  const findMetadata = jest.fn().mockReturnValue({ class: 'CustomerEntity', properties: { deletedAt: {} } })
  const readEm = { getMetadata: () => ({ getByClassName: findMetadata }) }
  const em = { fork: () => readEm } as unknown as EntityManager
  const rbac = {
    loadAclWithEntityManager: jest.fn().mockResolvedValue({ features, organizations: [organizationId], isSuperAdmin: false }),
  }
  jest.mocked(resolveOrganizationScope).mockResolvedValue({
    tenantId,
    selectedId: organizationId,
    filterIds: [organizationId],
    allowedIds: [organizationId],
  })
  jest.mocked(findOneWithDecryption).mockImplementation(async (_em, entity) => (
    entity === User ? { id: userId, organizationId } : { id: resourceId }
  ) as never)
  return { em, readEm, rbac, findMetadata }
}

beforeEach(() => jest.resetAllMocks())

test.each([
  ['record_locks.view', 'customers.people.view'],
  ['record_locks.view', 'customers.*'],
  ['*'],
])('permits a scoped reader with grants %j', async (...features) => {
  const { em, readEm, rbac } = fixture(features)

  await expect(canReadRecordLockTarget(em, rbac, target)).resolves.toBe(true)

  expect(rbac.loadAclWithEntityManager).toHaveBeenCalledWith(readEm, userId, { tenantId, organizationId })
  expect(findOneWithDecryption).toHaveBeenLastCalledWith(
    readEm,
    'CustomerEntity',
    { id: resourceId, tenantId, organizationId, kind: 'person', deletedAt: null },
    { fields: ['id'] },
    { tenantId, organizationId },
  )
})

test('requires the target read grant before checking if a person exists', async () => {
  const { em, rbac } = fixture(['record_locks.view', 'customers.companies.view'])

  await expect(canReadRecordLockTarget(em, rbac, target)).resolves.toBe(false)

  expect(findOneWithDecryption).toHaveBeenCalledTimes(1)
  expect(findOneWithDecryption).toHaveBeenCalledWith(
    expect.anything(), User, { id: userId, tenantId, deletedAt: null, isConfirmed: true },
    expect.anything(), { tenantId, organizationId },
  )
})

test.each(['catalog.price.kind', 'catalog.price_kind', 'catalog.priceKind'])(
  'uses the catalog price-kind read grant for %s',
  async (resourceKind) => {
    const { em, readEm, rbac, findMetadata } = fixture(['record_locks.view', 'catalog.settings.manage'])
    findMetadata.mockReturnValue({ class: 'CatalogPriceKind', properties: { deletedAt: {} } })

    await expect(canReadRecordLockTarget(em, rbac, { ...target, resourceKind })).resolves.toBe(true)
    expect(findOneWithDecryption).toHaveBeenLastCalledWith(
      readEm,
      'CatalogPriceKind',
      { id: resourceId, tenantId, deletedAt: null },
      { fields: ['id'] },
      { tenantId, organizationId },
    )
  },
)

test('rejects an empty organization scope even with the read feature', async () => {
  const { em, rbac } = fixture(['*'])
  jest.mocked(resolveOrganizationScope).mockResolvedValue({
    tenantId, selectedId: null, allowedIds: [], filterIds: [],
  })

  await expect(canReadRecordLockTarget(em, rbac, target)).resolves.toBe(false)
  expect(findOneWithDecryption).toHaveBeenCalledTimes(1)
})

test('rejects unavailable targets and tenant principals through the same decision', async () => {
  const { em, rbac, findMetadata } = fixture(['*'])
  jest.mocked(findOneWithDecryption).mockResolvedValueOnce({ id: userId, organizationId }).mockResolvedValueOnce(null)
  await expect(canReadRecordLockTarget(em, rbac, target)).resolves.toBe(false)

  jest.mocked(findOneWithDecryption).mockResolvedValueOnce(null)
  await expect(canReadRecordLockTarget(em, rbac, target)).resolves.toBe(false)

  findMetadata.mockReturnValue(undefined)
  await expect(canReadRecordLockTarget(em, rbac, target)).resolves.toBe(false)
  await expect(canReadRecordLockTarget(em, rbac, { ...target, resourceKind: 'unknown.record' })).resolves.toBe(false)
})

test('authorizes staff.leave_request with staff.leave_requests.manage', async () => {
  const { em, readEm, rbac, findMetadata } = fixture(['record_locks.view', 'staff.leave_requests.manage'])
  findMetadata.mockReturnValue({ class: 'StaffLeaveRequest', properties: { deletedAt: {} } })

  await expect(canReadRecordLockTarget(em, rbac, { ...target, resourceKind: 'staff.leave_request' })).resolves.toBe(true)
  expect(findOneWithDecryption).toHaveBeenLastCalledWith(
    readEm,
    'StaffLeaveRequest',
    { id: resourceId, tenantId, organizationId, deletedAt: null },
    { fields: ['id'] },
    { tenantId, organizationId },
  )
})

test('enforces per-entity view access for restricted custom entities without importing entities module', async () => {
  const findMetadata = jest.fn((name: string) => ({ class: name, properties: { deletedAt: {} } }))
  const readEm = { getMetadata: () => ({ getByClassName: findMetadata }), findOne: jest.fn().mockResolvedValue(null) }
  const em = { fork: () => readEm } as unknown as EntityManager
  jest.mocked(isOrmBackedSystemEntityId).mockReturnValue(false)
  jest.mocked(getModules).mockReturnValue([
    { customEntities: [{ id: 'acme:secret_item', accessRestricted: true }] },
  ] as never)
  jest.mocked(resolveOrganizationScope).mockResolvedValue({
    tenantId,
    selectedId: organizationId,
    filterIds: [organizationId],
    allowedIds: [organizationId],
  })
  jest.mocked(findOneWithDecryption).mockResolvedValue({ id: userId, organizationId } as never)
  jest.mocked(findWithDecryption).mockResolvedValue([{ id: resourceId, entityType: 'acme:secret_item' }] as never)

  const deniedRbac = {
    loadAclWithEntityManager: jest.fn().mockResolvedValue({
      features: ['record_locks.view', 'entities.records.view'],
      organizations: [organizationId],
      isSuperAdmin: false,
    }),
  }
  await expect(canReadRecordLockTarget(em, deniedRbac, { ...target, resourceKind: 'entities.record' })).resolves.toBe(false)

  const allowedRbac = {
    loadAclWithEntityManager: jest.fn().mockResolvedValue({
      features: ['record_locks.view', 'entities.records.view', 'entities.records.acme:secret_item.view'],
      organizations: [organizationId],
      isSuperAdmin: false,
    }),
  }
  await expect(canReadRecordLockTarget(em, allowedRbac, { ...target, resourceKind: 'entities.record' })).resolves.toBe(true)

  jest.mocked(isOrmBackedSystemEntityId).mockReturnValueOnce(true)
  await expect(canReadRecordLockTarget(em, allowedRbac, { ...target, resourceKind: 'entities.record' })).resolves.toBe(false)
})


test('enforces a real shared row deny even for wildcard users and refreshes revocations', async () => {
  const { em, rbac } = fixture(['*'])
  const decide = jest.fn().mockResolvedValue({ kind: 'unrestricted' })
  const hook: AccessScopeQueryHook = { governs: (entityId) => entityId === 'customers:customer_entity', decide }
  const access = () => createRecordAccess({ queryHook: hook })
  await expect(canReadRecordLockTarget(em, rbac, target, access)).resolves.toBe(true)
  decide.mockResolvedValue({ kind: 'deny', reason: 'revoked' })
  await expect(canReadRecordLockTarget(em, rbac, target, access)).resolves.toBe(false)
  expect(decide).toHaveBeenLastCalledWith('customers:customer_entity', {
    kind: 'principal', userId, tenantId, apiKeyId: null,
    effectiveOrganizationId: organizationId, requiredFeatures: ['customers.people.view'],
  })
})

test('uses canonical row terms rather than only testing the coarse feature', async () => {
  const { em, rbac } = fixture(['*'])
  const runIdQuery = jest.fn().mockResolvedValue([])
  const access = () => createRecordAccess({
    queryHook: { governs: () => true, decide: async () => ({
      kind: 'terms', terms: [{ op: 'eq', column: 'owner_user_id', value: userId }], fingerprint: 'owner',
    }) }, runIdQuery,
  })
  await expect(canReadRecordLockTarget(em, rbac, target, access)).resolves.toBe(false)
  runIdQuery.mockResolvedValue([resourceId])
  await expect(canReadRecordLockTarget(em, rbac, target, access)).resolves.toBe(true)
  expect(runIdQuery).toHaveBeenCalledWith(expect.objectContaining({ entityId: 'customers:customer_entity', ids: [resourceId] }))
})

test.each([
  ['business_rules.ruleSet', 'RuleSet', 'business_rules.view'],
  ['data_sync.schedule', 'SyncSchedule', 'data_sync.configure'],
  ['staff.teamMember', 'StaffTeamMember', 'staff.view'],
  ['staff.teamRole', 'StaffTeamRole', 'staff.view'],
  ['resources.resourceType', 'ResourcesResourceType', 'resources.view'],
  ['resources.resource_type', 'ResourcesResourceType', 'resources.view'],
])('preserves the live %s host and rejects lock-only access', async (resourceKind, entity, feature) => {
  const { em, rbac, findMetadata } = fixture(['record_locks.view', feature])
  findMetadata.mockReturnValue({ class: entity, properties: { deletedAt: {} } })
  await expect(canReadRecordLockTarget(em, rbac, { ...target, resourceKind })).resolves.toBe(true)
  rbac.loadAclWithEntityManager.mockResolvedValue({ features: ['record_locks.view'], organizations: [organizationId], isSuperAdmin: false })
  await expect(canReadRecordLockTarget(em, rbac, { ...target, resourceKind })).resolves.toBe(false)
})

test.each(['staff.leaveRequest', 'staff.leave_request'])('limits self-service %s to the caller own member', async (resourceKind) => {
  const { em, readEm, rbac, findMetadata } = fixture(['record_locks.view', 'staff.my_leave_requests.view'])
  findMetadata.mockImplementation((name: string) => ({ class: name, properties: { deletedAt: {} } }))
  const memberId = '80000000-0000-4000-8000-000000000001'
  jest.mocked(findOneWithDecryption).mockImplementation(async (_em, entity, where) => {
    if (entity === User) return { id: userId, organizationId } as never
    if (entity === 'StaffTeamMember') return { id: memberId } as never
    return (where as Record<string, unknown>).member === memberId ? { id: resourceId } as never : null
  })
  await expect(canReadRecordLockTarget(em, rbac, { ...target, resourceKind })).resolves.toBe(true)
  expect(findOneWithDecryption).toHaveBeenLastCalledWith(readEm, 'StaffLeaveRequest',
    { id: resourceId, tenantId, organizationId, deletedAt: null, member: memberId },
    { fields: ['id'] }, { tenantId, organizationId })
  jest.mocked(findOneWithDecryption).mockResolvedValueOnce({ id: userId, organizationId } as never).mockResolvedValueOnce(null)
  await expect(canReadRecordLockTarget(em, rbac, { ...target, resourceKind })).resolves.toBe(false)
})


test('batches principals, ACLs, scopes and target lookup while rechecking queued recipients freshly', async () => {
  const { em, rbac } = fixture(['*'])
  const ids = Array.from({ length: 12 }, (_, index) => `40000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`)
  const snapshots = new Map(ids.map((id) => [id, { features: ['*'], organizations: [organizationId], isSuperAdmin: false }]))
  const batchRbac = { ...rbac, loadAclsForUsersWithEntityManager: jest.fn().mockResolvedValue(snapshots) }
  jest.mocked(findWithDecryption).mockImplementation(async (_em, entity) => (
    entity === User ? ids.map((id) => ({ id, organizationId })) : [{ id: organizationId }]
  ) as never)
  const revoked = new Set<string>()
  const decide = jest.fn(async (_entityId, subject) => revoked.has(subject.userId)
    ? { kind: 'deny' as const, reason: 'revoked' }
    : { kind: 'unrestricted' as const })
  const access = () => createRecordAccess({ queryHook: { governs: () => true, decide } })
  expect(await filterRecordLockTargetReaders(em, batchRbac, target, ids, access)).toEqual(ids)
  expect(batchRbac.loadAclsForUsersWithEntityManager).toHaveBeenCalledTimes(1)
  expect(rbac.loadAclWithEntityManager).not.toHaveBeenCalled()
  expect(findOneWithDecryption).toHaveBeenCalledTimes(1)
  expect(findWithDecryption).toHaveBeenCalledTimes(2)
  expect(resolveOrganizationScope).toHaveBeenCalledTimes(1)
  revoked.add(ids[2])
  revoked.add(ids[7])
  expect(await filterRecordLockTargetReaders(em, batchRbac, target, ids, access)).toEqual(ids.filter((id) => !revoked.has(id)))
  expect(decide).toHaveBeenCalledTimes(24)
  expect(findOneWithDecryption).toHaveBeenCalledTimes(2)
})


test('shares custom target classification across recipients but keeps each principal row decision', async () => {
  const { em, rbac, findMetadata } = fixture(['*'])
  const ids = [userId, '40000000-0000-4000-8000-000000000002', '40000000-0000-4000-8000-000000000003']
  findMetadata.mockImplementation((name: string) => name === 'CustomEntity'
    ? undefined : { class: name, properties: { deletedAt: {} } })
  jest.mocked(isOrmBackedSystemEntityId).mockReturnValue(false)
  jest.mocked(getModules).mockReturnValue([{ customEntities: [{ id: 'acme:work_item', accessRestricted: false }] }] as never)
  jest.mocked(findWithDecryption).mockImplementation(async (_em, entity) => (
    entity === User ? ids.map((id) => ({ id, organizationId }))
      : entity === 'CustomEntityStorage' ? [{ id: resourceId, entityType: 'acme:work_item' }] : [{ id: organizationId }]
  ) as never)
  const batchRbac = { ...rbac, loadAclsForUsersWithEntityManager: jest.fn().mockResolvedValue(new Map(ids.map((id) => [id, {
    features: ['*'], organizations: [organizationId], isSuperAdmin: false,
  }]))) }
  const decide = jest.fn(async (_entity, subject) => subject.userId === ids[1]
    ? { kind: 'deny' as const, reason: 'row-denied' } : { kind: 'unrestricted' as const })
  const access = () => createRecordAccess({ queryHook: { governs: () => true, decide } })
  expect(await filterRecordLockTargetReaders(em, batchRbac, { ...target, resourceKind: 'entities.record' }, ids, access))
    .toEqual([ids[0], ids[2]])
  expect(findWithDecryption).toHaveBeenCalledTimes(3)
  expect(isOrmBackedSystemEntityId).toHaveBeenCalledTimes(1)
  expect(decide).toHaveBeenCalledTimes(3)
})

test('shares a protected role-ACL target lookup without conflating recipients row policies', async () => {
  const { em, rbac, findMetadata } = fixture(['*'])
  const ids = [userId, '40000000-0000-4000-8000-000000000002']
  findMetadata.mockImplementation((name: string) => ({ class: name, properties: { deletedAt: {} } }))
  jest.mocked(findWithDecryption).mockImplementation(async (_em, entity) => (
    entity === User ? ids.map((id) => ({ id, organizationId })) : [{ id: organizationId }]
  ) as never)
  jest.mocked(findOneWithDecryption).mockResolvedValue({ id: resourceId, role: { id: resourceId } } as never)
  const protectedRole = jest.spyOn(grantChecks, 'isRoleEffectivelySuperAdmin').mockResolvedValue(false)
  try {
    const batchRbac = { ...rbac, loadAclsForUsersWithEntityManager: jest.fn().mockResolvedValue(new Map(ids.map((id) => [id, {
      features: ['*'], organizations: [organizationId], isSuperAdmin: false,
    }]))) }
    expect(await filterRecordLockTargetReaders(em, batchRbac, { ...target, resourceKind: 'auth.role_acl' }, ids)).toEqual(ids)
    expect(findOneWithDecryption).toHaveBeenCalledTimes(1)
    expect(protectedRole).toHaveBeenCalledTimes(1)
  } finally {
    protectedRole.mockRestore()
  }
})


test('dictionary hosts retain inherited organization reads and deny lock-only principals', async () => {
  const { em, readEm, rbac, findMetadata } = fixture(['record_locks.view', 'dictionaries.view'])
  const ancestorId = '70000000-0000-4000-8000-000000000002'
  findMetadata.mockImplementation((name: string) => ({ class: name, properties: { deletedAt: {} } }))
  jest.mocked(findWithDecryption).mockResolvedValue([{ id: organizationId, ancestorIds: [ancestorId] }] as never)
  await expect(canReadRecordLockTarget(em, rbac, { ...target, resourceKind: 'dictionaries.dictionary' })).resolves.toBe(true)
  expect(findOneWithDecryption).toHaveBeenLastCalledWith(readEm, 'Dictionary', {
    id: resourceId, tenantId, organizationId: { $in: [organizationId, ancestorId] }, deletedAt: null,
  }, { fields: ['id'] }, { tenantId, organizationId })
  rbac.loadAclWithEntityManager.mockResolvedValue({ features: ['record_locks.view'], organizations: [organizationId], isSuperAdmin: false })
  await expect(canReadRecordLockTarget(em, rbac, { ...target, resourceKind: 'dictionaries.dictionary' })).resolves.toBe(false)
})

test.each([false, true])('ambiguous staff membership preserves the single-reader decision, reversed rows=%s', async (reverse) => {
  const { em, rbac, findMetadata } = fixture(['record_locks.view', 'staff.my_leave_requests.view'])
  const firstMember = '80000000-0000-4000-8000-000000000001'
  const secondMember = '80000000-0000-4000-8000-000000000002'
  findMetadata.mockImplementation((name: string) => ({ class: name, properties: { deletedAt: {} } }))
  jest.mocked(findWithDecryption).mockImplementation(async (_em, entity) => (
    entity === User ? [{ id: userId, organizationId }]
      : entity === 'StaffTeamMember' ? (reverse ? [secondMember, firstMember] : [firstMember, secondMember]).map((id) => ({ id, userId }))
        : [{ id: organizationId }]
  ) as never)
  jest.mocked(findOneWithDecryption).mockImplementation(async (_em, entity, where) => {
    if (entity === User) return { id: userId, organizationId } as never
    if (entity === 'StaffTeamMember') return { id: firstMember } as never
    const query = where as Record<string, unknown>
    return query.member === firstMember && query.id === firstMember ? { id: firstMember } as never : null
  })
  const batchRbac = { ...rbac, loadAclsForUsersWithEntityManager: jest.fn().mockResolvedValue(new Map([[userId, {
    features: ['record_locks.view', 'staff.my_leave_requests.view'], organizations: [organizationId], isSuperAdmin: false,
  }]])) }
  for (const resourceId of [firstMember, secondMember]) {
    const input = { ...target, resourceKind: 'staff.leaveRequest', resourceId }
    const single = await canReadRecordLockTarget(em, rbac, input)
    expect(await filterRecordLockTargetReaders(em, batchRbac, input, [userId])).toEqual(single ? [userId] : [])
  }
})


test('projects notification fields for each recipient and suppresses legacy labelled-only values', async () => {
  const { em } = fixture(['*'])
  jest.mocked(findOneWithDecryption).mockResolvedValue({ id: resourceId, valueAmount: 500, secret: 'new secret' } as never)
  const otherUserId = '40000000-0000-4000-8000-000000000002'
  const access = () => createRecordAccess({ fieldHook: {
    governs: () => true,
    validateQuery: async () => {},
    projectRows: async (_entityId, subject, rows) => rows.map((row) => {
      if (subject.kind !== 'principal' || subject.userId !== userId) return row
      const result = { ...row, valueAmount: 'MASKED' }
      delete (result as Record<string, unknown>).secret
      return result
    }),
  } })
  const changes = {
    changedFields: 'Value Amount, Secret',
    changedRowsJson: JSON.stringify([
      { field: 'Value Amount', fieldKey: 'valueAmount', current: '400', incoming: '500' },
      { field: 'Secret', fieldKey: 'secret', current: 'previous secret', incoming: 'new secret' },
    ]),
  }
  const result = await projectRecordLockNotificationChanges(em, target, [userId, otherUserId], changes, access)
  expect(JSON.parse(result.get(userId)!.changedRowsJson)).toEqual([{ field: 'Value Amount', current: 'MASKED', incoming: '-' }])
  expect(result.get(userId)!.changedFields).toBe('Value Amount')
  expect(JSON.parse(result.get(otherUserId)!.changedRowsJson)).toEqual([
    { field: 'Value Amount', current: '500', incoming: '-' },
    { field: 'Secret', current: 'new secret', incoming: '-' },
  ])
  const legacy = { ...changes, changedRowsJson: JSON.stringify([{ field: 'Value Amount', current: '400', incoming: '500' }]) }
  expect((await projectRecordLockNotificationChanges(em, target, [userId], legacy, access)).get(userId))
    .toEqual({ changedFields: '-', changedRowsJson: '' })
  expect((await projectRecordLockNotificationChanges(em, target, [userId], legacy)).get(userId)).toEqual(legacy)
})


test.each([
  { resourceKind: 'customers.company', profileClass: 'CustomerCompanyProfile', profileEntityId: 'customers:customer_company_profile', profileKey: 'domain', label: 'Domain' },
  { resourceKind: 'customers.person', profileClass: 'CustomerPersonProfile', profileEntityId: 'customers:customer_person_profile', profileKey: 'firstName', label: 'First Name' },
])('projects typed record and profile fields separately for $resourceKind', async (scenario) => {
  const { em, readEm, findMetadata } = fixture(['*'])
  const profileId = '30000000-0000-4000-8000-000000000001'
  findMetadata.mockImplementation((name: string) => ({
    class: name, properties: name === 'CustomerEntity' ? { deletedAt: {} } : {},
  }))
  jest.mocked(findOneWithDecryption)
    .mockResolvedValueOnce({ id: resourceId, description: 'Current description', [scenario.profileKey]: 'Different root value' } as never)
    .mockResolvedValueOnce({ id: profileId, [scenario.profileKey]: 'Current profile value' } as never)
  const otherUserId = '40000000-0000-4000-8000-000000000002'
  const access = createRecordAccess({ fieldHook: {
    governs: (entityId) => entityId === scenario.profileEntityId,
    validateQuery: async () => {},
    projectRows: async (_entityId, subject, rows) => subject.kind === 'principal' && subject.userId === userId
      ? rows.map(({ [scenario.profileKey]: _omit, ...row }) => row)
      : rows,
  } })
  const changes = {
    changedFields: `Description, ${scenario.label}, Unavailable`,
    changedRowsJson: JSON.stringify([
      { field: 'Description', fieldKey: 'entity.description', current: 'Old', incoming: 'History' },
      { field: scenario.label, fieldKey: `profile.${scenario.profileKey}`, current: 'Old', incoming: 'History' },
      { field: 'Unavailable', fieldKey: 'related.description', current: 'Old', incoming: 'History' },
    ]),
  }
  const result = await projectRecordLockNotificationChanges(
    em, { ...target, resourceKind: scenario.resourceKind }, [userId, otherUserId], changes, () => access,
  )

  expect(findOneWithDecryption).toHaveBeenLastCalledWith(
    readEm, scenario.profileClass, { entity: resourceId, tenantId, organizationId }, {}, { tenantId, organizationId },
  )
  const description = { field: 'Description', current: 'Current description', incoming: '-' }
  expect(result.get(userId)).toEqual({ changedFields: 'Description', changedRowsJson: JSON.stringify([description]) })
  expect(result.get(otherUserId)).toEqual({
    changedFields: `Description, ${scenario.label}`,
    changedRowsJson: JSON.stringify([description, { field: scenario.label, current: 'Current profile value', incoming: '-' }]),
  })
})

test('keeps canonical deal labels and applies the current field mask to dotted audit keys', async () => {
  const { em, findMetadata } = fixture(['*'])
  findMetadata.mockReturnValue({ class: 'CustomerDeal', properties: { hiddenField: { hidden: true } } })
  jest.mocked(findOneWithDecryption).mockResolvedValue({
    id: resourceId, title: 'Current deal title', valueAmount: 120, hiddenField: 'Internal',
  } as never)
  const access = createRecordAccess({ fieldHook: {
    validateQuery: async () => {},
    projectRows: async (_entityId, _subject, rows) => rows.map((row) => ({ ...row, valueAmount: 'MASKED' })),
  } })
  const changes = {
    changedFields: 'Title, Value Amount, Internal',
    changedRowsJson: JSON.stringify([
      { field: 'Title', fieldKey: 'deal.title', current: 'Previous title', incoming: 'Historical title' },
      { field: 'Value Amount', fieldKey: 'deal.valueAmount', current: '100', incoming: '120' },
      { field: 'Internal', fieldKey: 'deal.hiddenField', current: '-', incoming: '-' },
    ]),
  }
  const result = await projectRecordLockNotificationChanges(
    em, { ...target, resourceKind: 'customers.deal' }, [userId], changes, () => access,
  )

  expect(result.get(userId)).toEqual({
    changedFields: 'Title, Value Amount',
    changedRowsJson: JSON.stringify([
      { field: 'Title', current: 'Current deal title', incoming: '-' },
      { field: 'Value Amount', current: 'MASKED', incoming: '-' },
    ]),
  })
  expect(findOneWithDecryption).toHaveBeenCalledTimes(1)
})

test('loads the interaction and sharing inputs once while preserving private owner and revoked recipient rules', async () => {
  const { em, readEm, rbac, findMetadata } = fixture(['*'])
  const otherId = '40000000-0000-4000-8000-000000000002'
  const ids = [userId, otherId]
  findMetadata.mockImplementation((name: string) => ({ class: name, properties: { deletedAt: {} } }))
  const execute = jest.fn().mockResolvedValue([])
  Object.assign(readEm, { getConnection: () => ({ execute }), find: jest.fn().mockResolvedValue([]) })
  jest.mocked(findWithDecryption).mockImplementation(async (_em, entity) => (
    entity === User ? ids.map((id) => ({ id, organizationId })) : [{ id: organizationId }]
  ) as never)
  jest.mocked(findOneWithDecryption).mockResolvedValue({ id: resourceId, interactionType: 'email', visibility: 'private', authorUserId: userId } as never)
  const batchRbac = { ...rbac, loadAclsForUsersWithEntityManager: jest.fn().mockResolvedValue(new Map(ids.map((id) => [id, {
    features: ['*'], organizations: [organizationId], isSuperAdmin: false,
  }]))) }
  expect(await filterRecordLockTargetReaders(em, batchRbac, { ...target, resourceKind: 'customers.interaction' }, ids)).toEqual([userId])
  expect(execute).toHaveBeenCalledTimes(1)
  expect(findOneWithDecryption).toHaveBeenCalledTimes(1)
  expect(readEm.find).toHaveBeenCalledTimes(1)
})

test('formatted boolean history cannot replace the typed current field-policy context', async () => {
  const { em } = fixture(['*'])
  const context = { id: resourceId, organizationId, tenantId, isActive: false, primaryEmail: 'new@example.test' }
  jest.mocked(findOneWithDecryption).mockResolvedValue(context as never)
  const access = createRecordAccess({ fieldHook: {
    governs: () => true,
    validateQuery: async () => {},
    projectRows: async (_entity, _subject, rows) => rows.map((row) => row.isActive === false ? { ...row, primaryEmail: 'MASKED' } : row),
  } })
  const subject = { kind: 'principal' as const, userId, tenantId, effectiveOrganizationId: organizationId, requiredFeatures: ['customers.people.view'] }
  expect((await access.projectRecord('customers:customer_entity', subject, context)).primaryEmail).toBe('MASKED')
  const rows = [
    { field: 'Active', fieldKey: 'isActive', current: 'true', incoming: 'false' },
    { field: 'Primary Email', fieldKey: 'primaryEmail', current: 'old@example.test', incoming: 'new@example.test' },
  ]
  const result = await projectRecordLockNotificationChanges(em, target, [userId], { changedFields: 'Active, Primary Email', changedRowsJson: JSON.stringify(rows) }, () => access)
  const delivered = JSON.parse(result.get(userId)!.changedRowsJson)
  expect(delivered.find((row: { field: string }) => row.field === 'Primary Email')).toEqual({ field: 'Primary Email', current: 'MASKED', incoming: '-' })
})

test('historical ownership cannot weaken the current field-policy context', async () => {
  const { em } = fixture(['*'])
  const context = { id: resourceId, ownerUserId: '40000000-0000-4000-8000-000000000002', primaryEmail: 'new@example.test' }
  jest.mocked(findOneWithDecryption).mockResolvedValue(context as never)
  const access = createRecordAccess({ fieldHook: {
    governs: () => true, validateQuery: async () => {},
    projectRows: async (_entity, subject, rows) => rows.map((row) => subject.kind === 'principal' && row.ownerUserId !== subject.userId ? { ...row, primaryEmail: 'MASKED' } : row),
  } })
  const rows = [
    { field: 'Owner', fieldKey: 'ownerUserId', current: userId, incoming: '40000000-0000-4000-8000-000000000002' },
    { field: 'Primary Email', fieldKey: 'primaryEmail', current: 'old@example.test', incoming: 'new@example.test' },
  ]
  const result = await projectRecordLockNotificationChanges(em, target, [userId], { changedFields: 'Owner, Primary Email', changedRowsJson: JSON.stringify(rows) }, () => access)
  const delivered = JSON.parse(result.get(userId)!.changedRowsJson)
  expect(delivered.find((row: { field: string }) => row.field === 'Primary Email')).toEqual({ field: 'Primary Email', current: 'MASKED', incoming: '-' })
})

test('share-query failure denies single and batched readers consistently', async () => {
  const { em, readEm, rbac, findMetadata } = fixture(['*'])
  findMetadata.mockImplementation((name: string) => ({ class: name, properties: { deletedAt: {} } }))
  const execute = jest.fn().mockRejectedValue(new Error('[internal] share query unavailable'))
  Object.assign(readEm, { getConnection: () => ({ execute }), find: jest.fn(async (entity) => {
    if (typeof entity !== 'string') throw new Error('[internal] share query unavailable')
    return []
  }) })
  jest.mocked(findWithDecryption).mockImplementation(async (_em, entity) => (
    entity === User ? [{ id: userId, organizationId }] : [{ id: organizationId }]
  ) as never)
  jest.mocked(findOneWithDecryption).mockImplementation(async (_em, entity) => (
    entity === User ? { id: userId, organizationId } : { id: resourceId, interactionType: 'email', visibility: 'private', authorUserId: userId }
  ) as never)
  const batchRbac = { ...rbac, loadAclsForUsersWithEntityManager: jest.fn().mockResolvedValue(new Map([[userId, {
    features: ['*'], organizations: [organizationId], isSuperAdmin: false,
  }]])) }
  const input = { ...target, resourceKind: 'customers.interaction' }
  const single = await canReadRecordLockTarget(em, rbac, input)
  const batch = await filterRecordLockTargetReaders(em, batchRbac, input, [userId])
  expect(single).toBe(false)
  expect(batch).toEqual([])
})

test('no-organization dictionary single and batch both include authorized descendants', async () => {
  const { em, readEm, rbac, findMetadata } = fixture(['record_locks.view', 'dictionaries.view'])
  const childId = '70000000-0000-4000-8000-000000000002'
  const organizations = [{ id: organizationId, descendantIds: [childId], ancestorIds: [] }, { id: childId, descendantIds: [], ancestorIds: [organizationId] }]
  findMetadata.mockImplementation((name: string) => ({ class: name, properties: { deletedAt: {} } }))
  Object.assign(readEm, { find: jest.fn(async (_entity, where) => organizations.filter((row) => where.id.$in.includes(row.id))) })
  jest.mocked(resolveOrganizationScope).mockImplementation(jest.requireActual('@open-mercato/core/modules/directory/utils/organizationScope').resolveOrganizationScope)
  jest.mocked(findWithDecryption).mockImplementation(async (_em, entity, where) => {
    if (entity === User) return [{ id: userId, organizationId }] as never
    const query = where as { id?: { $in?: string[] } }
    return organizations.filter((row) => !query.id?.$in || query.id.$in.includes(row.id)) as never
  })
  jest.mocked(findOneWithDecryption).mockImplementation(async (_em, entity, where) => {
    if (entity === User) return { id: userId, organizationId } as never
    const query = where as { organizationId?: { $in?: string[] } }
    return query.organizationId?.$in?.includes(childId) ? { id: resourceId, organizationId: childId } as never : null
  })
  const batchRbac = { ...rbac, loadAclsForUsersWithEntityManager: jest.fn().mockResolvedValue(new Map([[userId, {
    features: ['record_locks.view', 'dictionaries.view'], organizations: [organizationId], isSuperAdmin: false,
  }]])) }
  const input = { ...target, organizationId: null, resourceKind: 'dictionaries.dictionary' }
  expect(await canReadRecordLockTarget(em, rbac, input)).toBe(true)
  expect(await filterRecordLockTargetReaders(em, batchRbac, input, [userId])).toEqual([userId])
})


test.each([
  { grantFailure: true, channelFailure: false, viaChannel: false },
  { grantFailure: true, channelFailure: false, viaChannel: true },
  { grantFailure: false, channelFailure: true, viaChannel: false },
  { grantFailure: false, channelFailure: true, viaChannel: true },
  { grantFailure: true, channelFailure: true, viaChannel: false },
  { grantFailure: true, channelFailure: true, viaChannel: true },
])('interaction failure parity: %j', async ({ grantFailure, channelFailure, viaChannel }) => {
  const { em, readEm, rbac, findMetadata } = fixture(['*'])
  findMetadata.mockImplementation((name: string) => ({ class: name, properties: { deletedAt: {} } }))
  Object.assign(readEm, {
    getConnection: () => ({ execute: jest.fn(async () => {
      if (grantFailure) throw new Error('[internal] grant unavailable')
      return []
    }) }),
    find: jest.fn(async (entity) => {
      if (typeof entity !== 'string') {
        if (grantFailure) throw new Error('[internal] grant unavailable')
        return []
      }
      if (channelFailure) throw new Error('[internal] channel unavailable')
      return [{ id: 'shared-channel', userId: 'other-owner' }]
    }),
  })
  jest.mocked(findWithDecryption).mockImplementation(async (_em, entity) => (
    entity === User ? [{ id: userId, organizationId }] : [{ id: organizationId }]
  ) as never)
  jest.mocked(findOneWithDecryption).mockImplementation(async (_em, entity) => (
    entity === User ? { id: userId, organizationId } : { id: resourceId, interactionType: 'email', visibility: 'private',
      authorUserId: viaChannel ? 'other-owner' : userId, channelId: 'shared-channel' }
  ) as never)
  const batchRbac = { ...rbac, loadAclsForUsersWithEntityManager: jest.fn().mockResolvedValue(new Map([[userId, {
    features: ['*'], organizations: [organizationId], isSuperAdmin: false,
  }]])) }
  const input = { ...target, resourceKind: 'customers.interaction' }
  const single = await canReadRecordLockTarget(em, rbac, input)
  expect(single).toBe(!grantFailure && !viaChannel)
  expect(await filterRecordLockTargetReaders(em, batchRbac, input, [userId])).toEqual(single ? [userId] : [])
})


test.each([null, organizationId])('directory organization row and field decisions use the same target scope for selected %s', async (selectedOrganizationId) => {
  const { em, rbac, findMetadata } = fixture(['record_locks.view', 'directory.organizations.view'])
  findMetadata.mockImplementation((name: string) => ({ class: name, properties: { deletedAt: {} } }))
  jest.mocked(resolveOrganizationScope).mockResolvedValue({
    tenantId, selectedId: resourceId, filterIds: [organizationId, resourceId], allowedIds: [organizationId, resourceId],
  })
  const context = { id: resourceId, tenantId, name: 'Restricted organization name' }
  jest.mocked(findOneWithDecryption).mockImplementation(async (_em, entity) => (
    entity === User ? { id: userId, organizationId } : context
  ) as never)
  const decide = jest.fn(async () => ({ kind: 'unrestricted' as const }))
  const fieldSubjects: Array<string | null> = []
  const access = createRecordAccess({
    queryHook: { governs: () => true, decide },
    fieldHook: {
      governs: () => true, validateQuery: async () => {},
      projectRows: async (_entity, subject, rows) => {
        if (subject.kind !== 'principal') return []
        fieldSubjects.push(subject.effectiveOrganizationId)
        return rows.map((row) => subject.effectiveOrganizationId === resourceId ? { ...row, name: 'MASKED' } : row)
      },
    },
  })
  const input = { ...target, organizationId: selectedOrganizationId, resourceKind: 'directory.organization' }
  expect(await canReadRecordLockTarget(em, rbac, input, () => access)).toBe(true)
  const projected = await projectRecordLockNotificationChanges(em, input, [userId], {
    changedFields: 'Name', changedRowsJson: JSON.stringify([{ field: 'Name', fieldKey: 'name', current: 'Previous name', incoming: context.name }]),
  }, () => access)
  expect(JSON.parse(projected.get(userId)!.changedRowsJson)).toEqual([{ field: 'Name', current: 'MASKED', incoming: '-' }])
  expect(decide).toHaveBeenCalledWith('directory:organization', expect.objectContaining({ effectiveOrganizationId: resourceId }))
  expect(fieldSubjects).toEqual([resourceId])
})

describe('contact point lock readers', () => {
  const pointTarget = { ...target, resourceKind: 'customers.contact_point' }
  const parentId = '30000000-0000-4000-8000-000000000001'

  function contactFixture(features: string[], kind: string | null) {
    const context = fixture(features)
    context.findMetadata.mockImplementation((name: string) => ({ class: name }))
    jest.mocked(findOneWithDecryption).mockImplementation(async (_em, entity) => {
      if (entity === User) return { id: userId, organizationId } as never
      if (entity === 'CustomerContactPoint') return { id: resourceId, entity: { id: parentId } } as never
      return (kind ? { id: parentId, kind } : null) as never
    })
    return context
  }

  test.each([
    ['person', 'customers.people.view', true],
    ['company', 'customers.companies.view', true],
    ['person', 'customers.companies.view', false],
    ['company', 'customers.people.view', false],
    ['company', 'customers.*', true],
    ['unknown', 'customers.*', false],
    [null, 'customers.*', false],
  ] as const)('checks a live scoped %s parent with %s', async (kind, feature, expected) => {
    const { em, readEm, rbac } = contactFixture(['record_locks.view', feature], kind)
    await expect(canReadRecordLockTarget(em, rbac, pointTarget)).resolves.toBe(expected)
    const scope = { tenantId, organizationId }
    expect(findOneWithDecryption).toHaveBeenCalledWith(
      readEm, 'CustomerContactPoint', { ...scope, id: resourceId, deletedAt: null }, { fields: ['id', 'entity'] }, scope,
    )
    expect(findOneWithDecryption).toHaveBeenCalledWith(
      readEm, 'CustomerEntity', { ...scope, id: parentId, deletedAt: null }, { fields: ['id', 'kind'] }, scope,
    )
  })

  test.each(['customers:customer_entity', 'customers:customer_contact_point'])('honors row denial on %s', async (entityId) => {
    const { em, rbac } = contactFixture(['*'], 'person')
    const decide = jest.fn().mockResolvedValue({ kind: 'deny', reason: 'revoked' })
    const access = () => createRecordAccess({ queryHook: { governs: (id) => id === entityId, decide } })
    await expect(canReadRecordLockTarget(em, rbac, pointTarget, access)).resolves.toBe(false)
    expect(decide).toHaveBeenCalledWith(entityId, expect.objectContaining({ requiredFeatures: ['customers.people.view'] }))
  })

  test('shares the parent lookup while checking each notification recipient’s own grants', async () => {
    const { em, rbac } = contactFixture([], 'company')
    const otherId = '40000000-0000-4000-8000-000000000002'
    const ids = [userId, otherId]
    const acl = { organizations: [organizationId], isSuperAdmin: false }
    const snapshots = new Map([
      [userId, { ...acl, features: ['record_locks.view', 'customers.people.view'] }],
      [otherId, { ...acl, features: ['record_locks.view', 'customers.companies.view'] }],
    ])
    const batchRbac = { ...rbac, loadAclsForUsersWithEntityManager: jest.fn().mockResolvedValue(snapshots) }
    jest.mocked(findWithDecryption).mockImplementation(async (_em, entity) => (
      entity === User ? ids.map((id) => ({ id, organizationId })) : [{ id: organizationId }]
    ) as never)
    expect(await filterRecordLockTargetReaders(em, batchRbac, pointTarget, ids)).toEqual([otherId])
    expect(findOneWithDecryption).toHaveBeenCalledTimes(2)
  })

  test('keeps contact values out of notification previews', async () => {
    const { em } = contactFixture(['*'], 'person')
    const changes = { changedFields: 'value', changedRowsJson: '[{"field":"value","current":"private"}]' }
    const result = await projectRecordLockNotificationChanges(em, pointTarget, [userId], changes)
    expect(result.get(userId)).toEqual({ changedFields: '-', changedRowsJson: '' })
  })
})

test.each([
  ['currencies.exchange_rate', 'ExchangeRate', 'currencies.rates.view'],
  ['dictionaries.dictionary_entry', 'DictionaryEntry', 'dictionaries.view'],
  ['resources.resource.type', 'ResourcesResourceType', 'resources.view'],
] as const)('maps published host/alias %s to %s with %s', async (resourceKind, entityName, feature) => {
  const { em, rbac, findMetadata } = fixture(['record_locks.view', feature])
  findMetadata.mockImplementation((name: string) => name === entityName ? { class: name, properties: { deletedAt: {} } } : undefined)
  jest.mocked(findOneWithDecryption).mockImplementation(async (_em, entity) => (
    entity === User ? { id: userId, organizationId } : { id: resourceId }
  ) as never)

  expect(await canReadRecordLockTarget(em, rbac, { ...target, resourceKind })).toBe(true)
})

test('directory.tenant requires superadmin and queries Tenant without tenantId', async () => {
  const { em, rbac, findMetadata } = fixture(['record_locks.view', 'directory.tenants.view'])
  findMetadata.mockImplementation((name: string) => name === 'Tenant' ? { class: 'Tenant', properties: { deletedAt: {} } } : undefined)
  jest.mocked(findOneWithDecryption).mockImplementation(async (_em, entity) => (
    entity === User ? { id: userId, organizationId } : { id: resourceId }
  ) as never)

  expect(await canReadRecordLockTarget(em, rbac, { ...target, resourceKind: 'directory.tenant' })).toBe(false)

  rbac.loadAclWithEntityManager.mockResolvedValue({
    features: ['*'],
    organizations: null,
    isSuperAdmin: true,
  })
  expect(await canReadRecordLockTarget(em, rbac, { ...target, resourceKind: 'directory.tenant' })).toBe(true)
  const tenantCall = jest.mocked(findOneWithDecryption).mock.calls.find(([, entity]) => entity === 'Tenant')
  expect(tenantCall?.[2]).toEqual({ id: resourceId, deletedAt: null })
})

test('projects dotted entity and profile keys for customers.company and enforces related-entity field hooks', async () => {
  const { em, findMetadata } = fixture(['*'])
  findMetadata.mockImplementation((name: string) => (
    name === 'CustomerEntity' || name === 'CustomerCompanyProfile'
      ? { class: name, properties: name === 'CustomerEntity' ? { deletedAt: {} } : {} }
      : undefined
  ))
  jest.mocked(findOneWithDecryption).mockImplementation(async (_em, entity) => (
    entity === 'CustomerCompanyProfile'
      ? { id: '50000000-0000-4000-8000-000000000001', entity: resourceId, domain: 'acme.example' }
      : { id: resourceId, kind: 'company', description: 'Updated company description' }
  ) as never)
  const otherUserId = '40000000-0000-4000-8000-000000000002'
  const access = () => createRecordAccess({
    fieldHook: {
      validateQuery: async () => {},
      projectRows: async (entityId, subject, rows) => {
        if (subject.kind !== 'principal' || subject.userId !== userId) return rows
        return rows.map((row) => {
          const next = { ...row }
          if (entityId === 'customers:customer_entity' && 'description' in next) next.description = '••••'
          if (entityId === 'customers:customer_company_profile') delete next.domain
          return next
        })
      },
    },
  })
  const changes = {
    changedFields: 'Description, Domain',
    changedRowsJson: JSON.stringify([
      { field: 'Description', fieldKey: 'entity.description', current: 'Old', incoming: 'Updated company description' },
      { field: 'Domain', fieldKey: 'profile.domain', current: 'old.example', incoming: 'acme.example' },
    ]),
  }

  const result = await projectRecordLockNotificationChanges(
    em,
    { ...target, resourceKind: 'customers.company' },
    [userId, otherUserId],
    changes,
    access,
  )

  expect(result.get(otherUserId)).toEqual({
    changedFields: 'Description, Domain',
    changedRowsJson: JSON.stringify([
      { field: 'Description', current: 'Updated company description', incoming: '-' },
      { field: 'Domain', current: 'acme.example', incoming: '-' },
    ]),
  })
  expect(result.get(userId)).toEqual({
    changedFields: 'Description',
    changedRowsJson: JSON.stringify([
      { field: 'Description', current: '••••', incoming: '-' },
    ]),
  })
  const profileCall = jest.mocked(findOneWithDecryption).mock.calls.find(([, entity]) => entity === 'CustomerCompanyProfile')
  expect(profileCall?.[2]).toEqual({ entity: resourceId, tenantId, organizationId })
})

test('projects dotted profile keys even when fieldHook governs only the profile entity', async () => {
  const { em, findMetadata } = fixture(['*'])
  findMetadata.mockImplementation((name: string) => (
    name === 'CustomerEntity' || name === 'CustomerCompanyProfile'
      ? { class: name, properties: name === 'CustomerEntity' ? { deletedAt: {} } : {} }
      : undefined
  ))
  jest.mocked(findOneWithDecryption).mockImplementation(async (_em, entity) => (
    entity === 'CustomerCompanyProfile'
      ? { id: '50000000-0000-4000-8000-000000000001', entity: resourceId, domain: 'secret.example' }
      : { id: resourceId, kind: 'company', description: 'Public description' }
  ) as never)
  const projectRows = jest.fn(async (entityId: string, _subject: unknown, rows: Array<Record<string, unknown>>) => {
    if (entityId !== 'customers:customer_company_profile') return rows
    return rows.map((row) => {
      const next = { ...row }
      delete next.domain
      return next
    })
  })
  const access = () => createRecordAccess({
    fieldHook: {
      governs: (entityId) => entityId === 'customers:customer_company_profile',
      validateQuery: async () => {},
      projectRows,
    },
  })
  const changes = {
    changedFields: 'Description, Domain',
    changedRowsJson: JSON.stringify([
      { field: 'Description', fieldKey: 'entity.description', current: '', incoming: '' },
      { field: 'Domain', fieldKey: 'profile.domain', current: '', incoming: '' },
    ]),
  }

  const result = await projectRecordLockNotificationChanges(
    em,
    { ...target, resourceKind: 'customers.company' },
    [userId],
    changes,
    access,
  )

  expect(result.get(userId)).toEqual({
    changedFields: 'Description',
    changedRowsJson: JSON.stringify([
      { field: 'Description', current: 'Public description', incoming: '-' },
    ]),
  })
  expect(projectRows).toHaveBeenCalledTimes(1)
  expect(projectRows).toHaveBeenCalledWith('customers:customer_company_profile', expect.anything(), expect.anything())
})

test('projects dotted deal keys and drops unmapped, deep, or forbidden dotted paths', async () => {
  const { em, findMetadata } = fixture(['*'])
  findMetadata.mockImplementation((name: string) => name === 'CustomerDeal' ? { class: name, properties: { deletedAt: {} } } : undefined)
  jest.mocked(findOneWithDecryption).mockResolvedValue({
    id: resourceId,
    title: 'Enterprise Renewal',
    valueAmount: '500.00',
    secretNote: 'classified',
  } as never)
  const otherUserId = '40000000-0000-4000-8000-000000000002'
  const access = () => createRecordAccess({
    fieldHook: {
      governs: (entityId) => entityId === 'customers:customer_deal',
      validateQuery: async () => {},
      projectRows: async (_entityId, subject, rows) => {
        if (subject.kind !== 'principal' || subject.userId !== userId) return rows
        return rows.map((row) => {
          const next = { ...row, valueAmount: '••••' }
          delete (next as Record<string, unknown>).secretNote
          return next
        })
      },
    },
  })
  const changes = {
    changedFields: 'Title, Value Amount, Secret Note, Foreign, Deep, Proto',
    changedRowsJson: JSON.stringify([
      { field: 'Title', fieldKey: 'deal.title', current: '', incoming: '' },
      { field: 'Value Amount', fieldKey: 'deal.valueAmount', current: '', incoming: '' },
      { field: 'Secret Note', fieldKey: 'deal.secretNote', current: '', incoming: '' },
      { field: 'Foreign', fieldKey: 'profile.title', current: '', incoming: '' },
      { field: 'Deep', fieldKey: 'deal.nested.title', current: '', incoming: '' },
      { field: 'Proto', fieldKey: 'deal.__proto__', current: '', incoming: '' },
    ]),
  }

  const result = await projectRecordLockNotificationChanges(
    em,
    { ...target, resourceKind: 'customers.deal' },
    [userId, otherUserId],
    changes,
    access,
  )

  expect(result.get(otherUserId)).toEqual({
    changedFields: 'Title, Value Amount, Secret Note',
    changedRowsJson: JSON.stringify([
      { field: 'Title', current: 'Enterprise Renewal', incoming: '-' },
      { field: 'Value Amount', current: '500.00', incoming: '-' },
      { field: 'Secret Note', current: 'classified', incoming: '-' },
    ]),
  })
  expect(result.get(userId)).toEqual({
    changedFields: 'Title, Value Amount',
    changedRowsJson: JSON.stringify([
      { field: 'Title', current: 'Enterprise Renewal', incoming: '-' },
      { field: 'Value Amount', current: '••••', incoming: '-' },
    ]),
  })
})

test.each(['staff.timesheets.time_entry', 'staff.timesheets.time.entry'])(
  'authorizes %s for manage_all and restricts view/manage_own to own staffMemberId',
  async (resourceKind) => {
    const { em, readEm, rbac, findMetadata } = fixture(['record_locks.view', 'staff.timesheets.manage_all'])
    findMetadata.mockImplementation((name: string) => ({ class: name, properties: { deletedAt: {} } }))

    await expect(canReadRecordLockTarget(em, rbac, { ...target, resourceKind })).resolves.toBe(true)
    expect(findOneWithDecryption).toHaveBeenLastCalledWith(
      readEm,
      'StaffTimeEntry',
      { id: resourceId, tenantId, organizationId, deletedAt: null },
      { fields: ['id'] },
      { tenantId, organizationId },
    )

    const memberId = '80000000-0000-4000-8000-000000000001'
    const otherMemberId = '80000000-0000-4000-8000-000000000002'
    rbac.loadAclWithEntityManager.mockResolvedValue({
      features: ['record_locks.view', 'staff.timesheets.manage_own'],
      organizations: [organizationId],
      isSuperAdmin: false,
    })
    jest.mocked(findOneWithDecryption).mockImplementation(async (_em, entity, where) => {
      if (entity === User) return { id: userId, organizationId } as never
      if (entity === 'StaffTeamMember') return { id: memberId } as never
      return (where as Record<string, unknown>).staffMemberId === memberId ? { id: resourceId } as never : null
    })
    await expect(canReadRecordLockTarget(em, rbac, { ...target, resourceKind })).resolves.toBe(true)
    expect(findOneWithDecryption).toHaveBeenLastCalledWith(
      readEm,
      'StaffTimeEntry',
      { id: resourceId, tenantId, organizationId, deletedAt: null, staffMemberId: memberId },
      { fields: ['id'] },
      { tenantId, organizationId },
    )

    const batchRbac = {
      ...rbac,
      loadAclsForUsersWithEntityManager: jest.fn().mockResolvedValue(new Map([
        [userId, { features: ['record_locks.view', 'staff.timesheets.view'], organizations: [organizationId], isSuperAdmin: false }],
        ['40000000-0000-4000-8000-000000000002', { features: ['record_locks.view', 'staff.timesheets.manage_own'], organizations: [organizationId], isSuperAdmin: false }],
        ['40000000-0000-4000-8000-000000000003', { features: ['staff.timesheets.manage_all'], organizations: [organizationId], isSuperAdmin: false }],
      ])),
    }
    jest.mocked(findWithDecryption).mockImplementation(async (_em, entity) => (
      entity === User
        ? [
          { id: userId, organizationId },
          { id: '40000000-0000-4000-8000-000000000002', organizationId },
          { id: '40000000-0000-4000-8000-000000000003', organizationId },
        ]
        : entity === 'StaffTeamMember'
          ? [
            { id: memberId, userId },
            { id: otherMemberId, userId: '40000000-0000-4000-8000-000000000002' },
          ]
          : [{ id: organizationId }]
    ) as never)
    jest.mocked(findOneWithDecryption).mockImplementation(async (_em, entity) => (
      entity === 'StaffTimeEntry' ? { id: resourceId, staffMemberId: memberId } as never : null
    ))
    expect(await filterRecordLockTargetReaders(
      em,
      batchRbac,
      { ...target, resourceKind },
      [userId, '40000000-0000-4000-8000-000000000002', '40000000-0000-4000-8000-000000000003'],
    )).toEqual([userId])

    rbac.loadAclWithEntityManager.mockResolvedValue({
      features: ['record_locks.view'],
      organizations: [organizationId],
      isSuperAdmin: false,
    })
    await expect(canReadRecordLockTarget(em, rbac, { ...target, resourceKind })).resolves.toBe(false)
  },
)

test('retains Date and object fields under an active field hook without serializing nested object internals', async () => {
  const { em, findMetadata } = fixture(['*'])
  const expectedCloseAt = new Date('2026-12-31T15:30:00.000Z')
  findMetadata.mockImplementation((name: string) => (
    name === 'CustomerDeal'
      ? { class: name, properties: { deletedAt: {}, hiddenMeta: { hidden: true } } }
      : undefined
  ))
  jest.mocked(findOneWithDecryption).mockResolvedValue({
    id: resourceId,
    title: 'Enterprise Renewal',
    expectedCloseAt,
    metadata: { internalSecret: 'do-not-serialize' },
    hiddenMeta: { hiddenSecret: 'nope' },
  } as never)
  const otherUserId = '40000000-0000-4000-8000-000000000002'
  const access = () => createRecordAccess({
    fieldHook: {
      governs: (entityId) => entityId === 'customers:customer_deal',
      validateQuery: async () => {},
      projectRows: async (_entityId, subject, rows) => {
        if (subject.kind !== 'principal' || subject.userId !== userId) return rows
        return rows.map((row) => {
          const next = { ...row }
          delete (next as Record<string, unknown>).metadata
          return next
        })
      },
    },
  })

  const changes = {
    changedFields: 'Title, Expected Close At, Metadata, Hidden Meta',
    changedRowsJson: JSON.stringify([
      { field: 'Title', fieldKey: 'deal.title', current: '', incoming: '' },
      { field: 'Expected Close At', fieldKey: 'deal.expectedCloseAt', current: '', incoming: '' },
      { field: 'Metadata', fieldKey: 'deal.metadata', current: '', incoming: '' },
      { field: 'Hidden Meta', fieldKey: 'deal.hiddenMeta', current: '', incoming: '' },
    ]),
  }

  const result = await projectRecordLockNotificationChanges(
    em,
    { ...target, resourceKind: 'customers.deal' },
    [userId, otherUserId],
    changes,
    access,
  )

  expect(result.get(otherUserId)).toEqual({
    changedFields: 'Title, Expected Close At, Metadata',
    changedRowsJson: JSON.stringify([
      { field: 'Title', current: 'Enterprise Renewal', incoming: '-' },
      { field: 'Expected Close At', current: '2026-12-31T15:30:00.000Z', incoming: '-' },
      { field: 'Metadata', current: '-', incoming: '-' },
    ]),
  })
  expect(result.get(otherUserId)!.changedRowsJson).not.toContain('do-not-serialize')
  expect(result.get(userId)).toEqual({
    changedFields: 'Title, Expected Close At',
    changedRowsJson: JSON.stringify([
      { field: 'Title', current: 'Enterprise Renewal', incoming: '-' },
      { field: 'Expected Close At', current: '2026-12-31T15:30:00.000Z', incoming: '-' },
    ]),
  })

  const dateOnlyResult = await projectRecordLockNotificationChanges(
    em,
    { ...target, resourceKind: 'customers.deal' },
    [userId],
    {
      changedFields: 'Expected Close At',
      changedRowsJson: JSON.stringify([
        { field: 'Expected Close At', fieldKey: 'deal.expectedCloseAt', current: '', incoming: '' },
      ]),
    },
    access,
  )
  expect(dateOnlyResult.get(userId)).toEqual({
    changedFields: 'Expected Close At',
    changedRowsJson: JSON.stringify([
      { field: 'Expected Close At', current: '2026-12-31T15:30:00.000Z', incoming: '-' },
    ]),
  })
})
