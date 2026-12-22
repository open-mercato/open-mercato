import type { EntityManager } from '@mikro-orm/postgresql'
import { RoleAcl, User } from '@open-mercato/core/modules/auth/data/entities'
import { isRoleEffectivelySuperAdmin, listSuperAdminUserIds } from '@open-mercato/core/modules/auth/lib/grantChecks'
import { resolveOrganizationScope } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { isOrmBackedSystemEntityId } from '@open-mercato/shared/lib/data/engine'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { getModules } from '@open-mercato/shared/lib/i18n/server'
import { registerTelemetryRuntime, resetTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { canReadRecordLockTarget, createRecordAccess, type ReadTarget } from '../lib/recordReadAccess'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
  findWithDecryption: jest.fn(),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScope: jest.fn(),
}))

jest.mock('@open-mercato/core/modules/auth/lib/grantChecks', () => ({
  isRoleEffectivelySuperAdmin: jest.fn(),
  listSuperAdminUserIds: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/data/engine', () => ({
  isOrmBackedSystemEntityId: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  getModules: jest.fn(() => []),
}))

jest.mock('@open-mercato/core/modules/customers/lib/conversationShares', () => ({
  listGrantsForViewer: jest.fn(),
  listSharedChannelIds: jest.fn(),
}))

jest.mock('@open-mercato/core/modules/customers/lib/visibilityFilter', () => ({
  isEmailHiddenFrom: jest.fn(),
}))

const target: ReadTarget = {
  tenantId: '10000000-0000-4000-8000-000000000001',
  organizationId: '20000000-0000-4000-8000-000000000001',
  userId: '30000000-0000-4000-8000-000000000001',
  resourceKind: 'customers.person',
  resourceId: '40000000-0000-4000-8000-000000000001',
}

function makeEm(options?: { properties?: Record<string, unknown>; classes?: Record<string, unknown> }) {
  const classes = new Map<string, { class: unknown; properties: Record<string, unknown> }>([
    ['CustomerEntity', { class: class CustomerEntity {}, properties: options?.properties ?? { id: {}, deletedAt: {} } }],
    ['Organization', { class: class Organization {}, properties: { id: {}, deletedAt: {} } }],
    ['Role', { class: class Role {}, properties: { id: {}, deletedAt: {} } }],
    ['User', { class: User, properties: { id: {}, deletedAt: {} } }],
    ['RoleAcl', { class: RoleAcl, properties: { id: {}, deletedAt: {} } }],
    ['StaffLeaveRequest', { class: class StaffLeaveRequest {}, properties: { id: {}, deletedAt: {} } }],
    ['StaffTeamMember', { class: class StaffTeamMember {}, properties: { id: {}, deletedAt: {} } }],
    ['CustomerInteraction', { class: class CustomerInteraction {}, properties: { id: {}, deletedAt: {} } }],
    ['CustomEntityStorage', { class: class CustomEntityStorage {}, properties: { id: {}, deletedAt: {} } }],
    ['CustomEntity', { class: class CustomEntity {}, properties: { id: {}, deletedAt: {} } }],
  ])
  for (const [name, meta] of Object.entries(options?.classes ?? {})) {
    classes.set(name, meta as { class: unknown; properties: Record<string, unknown> })
  }
  const readEm = {
    getMetadata: () => ({
      getByClassName: (name: string) => classes.get(name) ?? null,
    }),
  }
  const fork = jest.fn(() => readEm)
  return { em: { fork } as unknown as EntityManager, readEm, fork }
}

function makeRbac(features: string[], options?: { isSuperAdmin?: boolean; organizations?: string[] | null }) {
  return {
    loadAclWithEntityManager: jest.fn().mockResolvedValue({
      features,
      isSuperAdmin: options?.isSuperAdmin ?? false,
      organizations: options?.organizations ?? [target.organizationId],
    }),
  }
}

describe('canReadRecordLockTarget', () => {
  beforeEach(() => {
    jest.resetAllMocks()
    resetTelemetryRuntime()
    jest.mocked(resolveOrganizationScope).mockResolvedValue({
      selectedId: target.organizationId,
      filterIds: [target.organizationId!],
      allowedIds: [target.organizationId!],
      tenantId: target.tenantId,
    })
    jest.mocked(isRoleEffectivelySuperAdmin).mockResolvedValue(false)
    jest.mocked(listSuperAdminUserIds).mockResolvedValue(new Set())
    jest.mocked(isOrmBackedSystemEntityId).mockReturnValue(false)
    jest.mocked(getModules).mockReturnValue([])
  })

  afterEach(() => {
    resetTelemetryRuntime()
  })

  test('fails closed when rbac is missing, resourceKind is unknown, or IDs are not UUIDs', async () => {
    const { em } = makeEm()
    const rbac = makeRbac(['record_locks.view', 'customers.people.view'])

    expect(await canReadRecordLockTarget(em, null, target)).toBe(false)
    expect(await canReadRecordLockTarget(em, rbac, { ...target, resourceKind: 'unknown.entity' })).toBe(false)
    expect(await canReadRecordLockTarget(em, rbac, { ...target, resourceId: 'not-a-uuid' })).toBe(false)
    expect(await canReadRecordLockTarget(em, rbac, { ...target, organizationId: 'not-a-uuid' })).toBe(false)
  })

  test('denies caller missing record_locks.view or target view feature', async () => {
    const { em } = makeEm()
    jest.mocked(findOneWithDecryption).mockResolvedValue({ id: target.userId, organizationId: target.organizationId })

    expect(await canReadRecordLockTarget(em, makeRbac(['customers.people.view']), target)).toBe(false)
    expect(await canReadRecordLockTarget(em, makeRbac(['record_locks.view']), target)).toBe(false)
  })

  test('denies rejected or empty organization scope', async () => {
    const { em } = makeEm()
    const rbac = makeRbac(['record_locks.view', 'customers.people.view'])
    jest.mocked(findOneWithDecryption).mockResolvedValue({ id: target.userId, organizationId: target.organizationId })

    jest.mocked(resolveOrganizationScope).mockResolvedValueOnce({
      selectedId: target.organizationId,
      filterIds: [target.organizationId!],
      allowedIds: [target.organizationId!],
      tenantId: target.tenantId,
      selectionRejected: true,
    })
    expect(await canReadRecordLockTarget(em, rbac, target)).toBe(false)

    jest.mocked(resolveOrganizationScope).mockResolvedValueOnce({
      selectedId: null,
      filterIds: [],
      allowedIds: [],
      tenantId: target.tenantId,
    })
    expect(await canReadRecordLockTarget(em, rbac, target)).toBe(false)
  })

  test('allows an authorized reader when target exists and denies when missing', async () => {
    const { em, fork } = makeEm()
    const rbac = makeRbac(['record_locks.view', 'customers.people.view'])

    jest.mocked(findOneWithDecryption)
      .mockResolvedValueOnce({ id: target.userId, organizationId: target.organizationId })
      .mockResolvedValueOnce({ id: target.resourceId })
    expect(await canReadRecordLockTarget(em, rbac, target)).toBe(true)
    expect(fork).toHaveBeenCalledTimes(1)

    jest.mocked(findOneWithDecryption)
      .mockResolvedValueOnce({ id: target.userId, organizationId: target.organizationId })
      .mockResolvedValueOnce(null)
    expect(await canReadRecordLockTarget(em, rbac, target)).toBe(false)
  })

  test('enforces recordAccess.assertReadable hook decision', async () => {
    const { em } = makeEm()
    const rbac = makeRbac(['record_locks.view', 'customers.people.view'])
    jest.mocked(findOneWithDecryption)
      .mockResolvedValueOnce({ id: target.userId, organizationId: target.organizationId })
      .mockResolvedValueOnce({ id: target.resourceId })

    const deniedAccess = () => createRecordAccess({
      queryHook: {
        governs: () => true,
        decide: () => ({ kind: 'deny' }),
      },
    })
    expect(await canReadRecordLockTarget(em, rbac, target, deniedAccess)).toBe(false)
  })

  test('denies unconfirmed/missing principal and fails closed on query errors', async () => {
    const { em } = makeEm()
    const rbac = makeRbac(['record_locks.view', 'customers.people.view'])

    jest.mocked(findOneWithDecryption).mockResolvedValueOnce(null)
    expect(await canReadRecordLockTarget(em, rbac, target)).toBe(false)

    jest.mocked(findOneWithDecryption).mockRejectedValueOnce(new Error('db down'))
    expect(await canReadRecordLockTarget(em, rbac, target)).toBe(false)
  })

  test('enforces superadmin protections on Role, User, and RoleAcl', async () => {
    const { em } = makeEm()
    const rbac = makeRbac(['record_locks.view', 'auth.roles.list', 'auth.users.list', 'auth.acl.manage'])

    jest.mocked(findOneWithDecryption).mockResolvedValueOnce({ id: target.userId, organizationId: target.organizationId })
    jest.mocked(isRoleEffectivelySuperAdmin).mockResolvedValueOnce(true)
    expect(await canReadRecordLockTarget(em, rbac, { ...target, resourceKind: 'auth.role' })).toBe(false)

    jest.mocked(findOneWithDecryption).mockResolvedValueOnce({ id: target.userId, organizationId: target.organizationId })
    jest.mocked(listSuperAdminUserIds).mockResolvedValueOnce(new Set([target.resourceId]))
    expect(await canReadRecordLockTarget(em, rbac, { ...target, resourceKind: 'auth.user' })).toBe(false)

    jest.mocked(findOneWithDecryption)
      .mockResolvedValueOnce({ id: target.userId, organizationId: target.organizationId })
      .mockResolvedValueOnce({ id: target.resourceId, role: { id: '50000000-0000-4000-8000-000000000001' } })
    jest.mocked(isRoleEffectivelySuperAdmin).mockResolvedValueOnce(true)
    expect(await canReadRecordLockTarget(em, rbac, { ...target, resourceKind: 'auth.role_acl' })).toBe(false)
  })

  test('enforces owner membership for StaffLeaveRequest without manage grant', async () => {
    const { em } = makeEm()
    const rbac = makeRbac(['record_locks.view', 'staff.my_leave_requests.view'])

    jest.mocked(findOneWithDecryption)
      .mockResolvedValueOnce({ id: target.userId, organizationId: target.organizationId })
      .mockResolvedValueOnce(null)
    expect(await canReadRecordLockTarget(em, rbac, { ...target, resourceKind: 'staff.leave_request' })).toBe(false)
  })

  test('enforces restricted custom entity feature check', async () => {
    const { em } = makeEm()
    const rbac = makeRbac(['record_locks.view', 'entities.records.view'])
    jest.mocked(findWithDecryption).mockResolvedValueOnce([{ id: '1', entityType: 'custom:secret' }])
    jest.mocked(findOneWithDecryption)
      .mockResolvedValueOnce({ id: target.userId, organizationId: target.organizationId })
      .mockResolvedValueOnce({ id: 'reg-1', accessRestricted: true })

    expect(await canReadRecordLockTarget(em, rbac, { ...target, resourceKind: 'entities.record' })).toBe(false)
  })

  test('reports telemetry and fails closed without DB fallback when module registry throws', async () => {
    const { em } = makeEm()
    const rbac = makeRbac(['record_locks.view', 'entities.records.view'])
    const reportError = jest.fn()
    registerTelemetryRuntime({
      canUseGlobalTracePropagation: () => false,
      captureTraceContext: () => ({}),
      continueTrace: (_carrier, _name, fn) => fn(),
      recordHttpDuration: () => {},
      reportError,
      shutdown: async () => {},
    })
    const registryError = new Error('module registry unavailable')
    jest.mocked(getModules).mockImplementationOnce(() => {
      throw registryError
    })
    jest.mocked(findWithDecryption).mockResolvedValueOnce([{ id: '1', entityType: 'custom:secret' }])
    jest.mocked(findOneWithDecryption)
      .mockResolvedValueOnce({ id: target.userId, organizationId: target.organizationId })
      .mockResolvedValueOnce({ id: 'reg-1', accessRestricted: false })

    expect(await canReadRecordLockTarget(em, rbac, { ...target, resourceKind: 'entities.record' })).toBe(false)
    expect(reportError).toHaveBeenCalledTimes(1)
    expect(reportError).toHaveBeenCalledWith(registryError, {
      module: 'record_locks',
      code: 'record_locks.module_registry_failed',
    })
    expect(findOneWithDecryption).toHaveBeenCalledTimes(1)
  })
})
