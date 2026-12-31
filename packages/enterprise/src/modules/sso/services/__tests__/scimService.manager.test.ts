import type { EntityManager } from '@mikro-orm/postgresql'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { SsoConfig, SsoIdentity, SsoUserDeactivation } from '../../data/entities'
import type { ScimScope } from '../../api/scim/context'
import type { SsoAuthorizationService } from '../ssoAuthorizationService'
import type { SsoReportingLineSyncHook } from '../../lib/reporting-line-sync-hook'
import { resolveReportingLineSyncHook } from '../../lib/reporting-line-sync-hook'
import { parseScimPatchOperations } from '../../lib/scim-patch'
import {
  readScimManagerFromPatch,
  readScimManagerFromResource,
  SCIM_ENTERPRISE_MANAGER_PATH,
  SCIM_ENTERPRISE_USER_SCHEMA,
} from '../../lib/scim-manager'
import { ScimService } from '../scimService'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
  findWithDecryption: jest.fn(),
}))

jest.mock('@open-mercato/core/modules/auth/lib/authorizationStateLocks', () => ({
  lockAuthorizationUserRows: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({ translate: (key: string) => key })),
}))

const baseUrl = 'https://mercato.example'
const now = new Date('2026-12-11T00:00:00.000Z')
const MANAGER_IDENTITY_ID = '40000000-0000-4000-8000-000000000001'

type Where = Record<string, unknown>

function fixture(options: { hook?: SsoReportingLineSyncHook | null } = {}) {
  const config = {
    id: 'config-1',
    organizationId: 'org-1',
    tenantId: 'tenant-1',
    isActive: true,
    jitEnabled: false,
    deletedAt: null,
  } as SsoConfig
  const user = { id: 'user-1', tenantId: 'tenant-1', organizationId: 'org-1', name: 'Staff', email: 'staff@example.com', deletedAt: null } as User
  const identity = {
    id: 'identity-1',
    userId: user.id,
    tenantId: 'tenant-1',
    organizationId: 'org-1',
    ssoConfigId: config.id,
    externalId: 'staff-ext',
    idpEmail: user.email,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
  } as SsoIdentity
  const managerIdentity = {
    ...identity,
    id: MANAGER_IDENTITY_ID,
    userId: 'manager-user',
    externalId: 'manager-ext',
    idpEmail: 'manager@example.com',
  } as SsoIdentity
  const identities = [identity, managerIdentity]
  const scope: ScimScope = { ssoConfigId: config.id, organizationId: 'org-1', tenantId: 'tenant-1', actorUserId: 'token-author', config }
  const matchesIdentity = (candidate: SsoIdentity, where: Where): boolean => Object.entries(where).every(([key, value]) => {
    if (key === '$or') return (value as Where[]).some((branch) => matchesIdentity(candidate, branch))
    return (candidate as unknown as Where)[key] === value || (value === null && (candidate as unknown as Where)[key] == null)
  })
  const em = {
    transactional: jest.fn(),
    fork: jest.fn(),
    findOne: jest.fn(async (entity: unknown, where: Where) => {
      if (entity === SsoIdentity) return identities.find((candidate) => matchesIdentity(candidate, where)) ?? null
      if (entity === SsoUserDeactivation) return null
      return null
    }),
    create: jest.fn((entity: unknown, values: Record<string, unknown>) => {
      const record = { id: entity === User ? 'new-user' : 'new-identity', createdAt: now, updatedAt: now, deletedAt: null, ...values }
      if (entity === SsoIdentity) identities.push(record as unknown as SsoIdentity)
      return record
    }),
    persist: jest.fn(),
    flush: jest.fn(async () => undefined),
    nativeDelete: jest.fn(async () => 0),
  }
  em.persist.mockReturnValue(em)
  em.fork.mockReturnValue(em)
  em.transactional.mockImplementation(async (operation: (manager: EntityManager) => Promise<unknown>) => operation(em as unknown as EntityManager))
  jest.mocked(findOneWithDecryption).mockImplementation(async (_manager, entity, where) => {
    if (entity === SsoConfig) return config
    if (entity === User) return (where as Where).id ? user : null
    return null
  })
  const authorization = {
    assertConfiguration: jest.fn().mockResolvedValue('tenant-1'),
    assertAccount: jest.fn().mockResolvedValue('tenant-1'),
  }
  const service = new ScimService(
    em as unknown as EntityManager,
    authorization as unknown as SsoAuthorizationService,
    options.hook ?? undefined,
  )
  return { service, scope, em, user }
}

function hookMock() {
  return { syncSsoManager: jest.fn(async () => ({ status: 'applied', changed: true })) }
}

describe('SCIM enterprise manager mapping', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('maps a PATCH manager reference to the manager user with the actor and tenant', async () => {
    const hook = hookMock()
    const { service, scope } = fixture({ hook })
    await service.patchUser('identity-1', [
      { op: 'replace', path: SCIM_ENTERPRISE_MANAGER_PATH, value: { value: MANAGER_IDENTITY_ID } },
    ], scope, baseUrl)
    expect(hook.syncSsoManager).toHaveBeenCalledWith({
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      userId: 'user-1',
      managerUserId: 'manager-user',
      actorUserId: 'token-author',
    })
  })

  it('resolves a manager by external id on create and clears the line when the manager is removed', async () => {
    const hook = hookMock()
    const { service, scope } = fixture({ hook })
    await service.createUser({
      userName: 'new@example.com',
      [SCIM_ENTERPRISE_USER_SCHEMA]: { manager: { value: 'manager-ext' } },
    }, scope, baseUrl)
    expect(hook.syncSsoManager).toHaveBeenLastCalledWith(expect.objectContaining({ userId: 'new-user', managerUserId: 'manager-user' }))
    await service.patchUser('identity-1', [{ op: 'remove', path: SCIM_ENTERPRISE_MANAGER_PATH }], scope, baseUrl)
    expect(hook.syncSsoManager).toHaveBeenLastCalledWith(expect.objectContaining({ userId: 'user-1', managerUserId: null }))
  })

  it('keeps the existing reporting line when the manager reference cannot be resolved', async () => {
    const hook = hookMock()
    const { service, scope } = fixture({ hook })
    await service.patchUser('identity-1', [
      { op: 'replace', path: SCIM_ENTERPRISE_MANAGER_PATH, value: 'unknown-manager' },
    ], scope, baseUrl)
    await service.patchUser('identity-1', [
      { op: 'replace', path: SCIM_ENTERPRISE_MANAGER_PATH, value: { value: 'another-unknown-manager' } },
    ], scope, baseUrl)
    await service.createUser({
      userName: 'late@example.com',
      [SCIM_ENTERPRISE_USER_SCHEMA]: { manager: { value: 'not-provisioned-ext' } },
    }, scope, baseUrl)
    expect(hook.syncSsoManager).not.toHaveBeenCalled()
  })

  it('keeps the existing reporting line when the manager value is unreadable', async () => {
    const hook = hookMock()
    const { service, scope } = fixture({ hook })
    await service.patchUser('identity-1', [
      { op: 'replace', path: SCIM_ENTERPRISE_MANAGER_PATH, value: { value: 42 } },
    ], scope, baseUrl)
    await service.patchUser('identity-1', [
      { op: 'replace', path: SCIM_ENTERPRISE_MANAGER_PATH, value: 'x'.repeat(256) },
    ], scope, baseUrl)
    expect(hook.syncSsoManager).not.toHaveBeenCalled()
  })

  it('clears the line only when the manager attribute is explicitly empty or null', async () => {
    const hook = hookMock()
    const { service, scope } = fixture({ hook })
    const explicitEmpty = [
      { op: 'replace', path: SCIM_ENTERPRISE_MANAGER_PATH, value: '' },
      { op: 'replace', path: SCIM_ENTERPRISE_MANAGER_PATH, value: null },
      { op: 'replace', path: SCIM_ENTERPRISE_MANAGER_PATH, value: { value: '  ' } },
      { op: 'replace', path: SCIM_ENTERPRISE_MANAGER_PATH, value: { value: null } },
    ]
    for (const operation of explicitEmpty) {
      await service.patchUser('identity-1', [operation], scope, baseUrl)
    }
    expect(hook.syncSsoManager).toHaveBeenCalledTimes(explicitEmpty.length)
    for (const call of hook.syncSsoManager.mock.calls as unknown as Array<[{ managerUserId: string | null }]>) {
      expect(call[0].managerUserId).toBeNull()
    }
  })

  it('does not call the hook when the payload carries no manager', async () => {
    const hook = hookMock()
    const { service, scope } = fixture({ hook })
    await service.patchUser('identity-1', [{ op: 'replace', path: 'displayName', value: 'Renamed' }], scope, baseUrl)
    expect(hook.syncSsoManager).not.toHaveBeenCalled()
  })

  it('works unchanged when access_scopes is disabled (no hook registered)', async () => {
    const { service, scope, em, user } = fixture({ hook: null })
    const resource = await service.patchUser('identity-1', [
      { op: 'replace', path: SCIM_ENTERPRISE_MANAGER_PATH, value: MANAGER_IDENTITY_ID },
      { op: 'replace', path: 'displayName', value: 'Renamed' },
    ], scope, baseUrl)
    expect(resource.id).toBe('identity-1')
    expect(user.name).toBe('Renamed')
    expect(em.fork).not.toHaveBeenCalled()
    expect(resolveReportingLineSyncHook({ resolve: () => undefined })).toBeUndefined()
  })

  it('never fails provisioning when the hook throws', async () => {
    const hook = { syncSsoManager: jest.fn(async () => { throw new Error('[internal] boom') }) }
    const { service, scope } = fixture({ hook })
    await expect(service.patchUser('identity-1', [
      { op: 'replace', path: SCIM_ENTERPRISE_MANAGER_PATH, value: MANAGER_IDENTITY_ID },
    ], scope, baseUrl)).resolves.toMatchObject({ id: 'identity-1' })
  })
})

describe('SCIM manager parsing', () => {
  it('keeps manager operations through the PATCH allowlist, including Entra short path and array value', () => {
    const operations = parseScimPatchOperations({
      Operations: [
        { op: 'Add', path: 'urn:ietf:params:scim:schemas:extension:enterprise:2.0:User:manager', value: 'mgr' },
        { op: 'Replace', path: 'urn:ietf:params:scim:schemas:extension:enterprise:2.0:User:department', value: 'x' },
      ],
    })
    expect(operations).toHaveLength(1)
    expect(readScimManagerFromPatch(operations)).toEqual({ present: true, ref: 'mgr' })

    const entraOperations = parseScimPatchOperations({
      Operations: [
        { op: 'Add', path: 'manager', value: [{ $ref: 'https://example.com/scim/Users/mgr-entra', value: 'mgr-entra' }] },
      ],
    })
    expect(entraOperations).toHaveLength(1)
    expect(readScimManagerFromPatch(entraOperations)).toEqual({ present: true, ref: 'mgr-entra' })

    const urnArrayOperations = parseScimPatchOperations({
      Operations: [
        { op: 'Replace', path: SCIM_ENTERPRISE_MANAGER_PATH, value: [{ $ref: 'https://example.com/scim/Users/mgr-urn', value: 'mgr-urn' }] },
      ],
    })
    expect(readScimManagerFromPatch(urnArrayOperations)).toEqual({ present: true, ref: 'mgr-urn' })
  })

  it('reads path-less and extension-object forms, last operation wins', () => {
    expect(readScimManagerFromPatch([
      { op: 'replace', value: { [SCIM_ENTERPRISE_MANAGER_PATH]: 'first' } },
      { op: 'replace', value: { [SCIM_ENTERPRISE_USER_SCHEMA]: { manager: { value: 'second' } } } },
    ])).toEqual({ present: true, ref: 'second' })
    expect(readScimManagerFromPatch([
      { op: 'replace', path: SCIM_ENTERPRISE_USER_SCHEMA, value: { manager: '' } },
    ])).toEqual({ present: true, ref: null })
    expect(readScimManagerFromPatch([{ op: 'replace', path: 'displayName', value: 'x' }])).toEqual({ present: false })
    expect(readScimManagerFromResource({ userName: 'a' })).toEqual({ present: false })
    expect(readScimManagerFromResource({ [SCIM_ENTERPRISE_USER_SCHEMA]: { department: 'x' } })).toEqual({ present: false })
  })

  it('tells an explicitly empty manager apart from an unreadable one', () => {
    expect(readScimManagerFromResource({ [SCIM_ENTERPRISE_USER_SCHEMA]: { manager: null } })).toEqual({ present: true, ref: null })
    expect(readScimManagerFromResource({ [SCIM_ENTERPRISE_USER_SCHEMA]: { manager: { value: '' } } })).toEqual({ present: true, ref: null })
    expect(readScimManagerFromResource({ [SCIM_ENTERPRISE_USER_SCHEMA]: { manager: { Value: 'mgr-cap' } } })).toEqual({ present: true, ref: 'mgr-cap' })
    expect(readScimManagerFromResource({ [SCIM_ENTERPRISE_USER_SCHEMA]: { manager: { displayName: 'Alice' } } }))
      .toEqual({ present: true, ref: null, unreadable: true })
    expect(readScimManagerFromResource({ [SCIM_ENTERPRISE_USER_SCHEMA]: { manager: {} } }))
      .toEqual({ present: true, ref: null, unreadable: true })
    expect(readScimManagerFromResource({ [SCIM_ENTERPRISE_USER_SCHEMA]: { manager: { value: 7 } } }))
      .toEqual({ present: true, ref: null, unreadable: true })
    expect(readScimManagerFromPatch([{ op: 'replace', path: SCIM_ENTERPRISE_MANAGER_PATH, value: ['a', 'b'] }]))
      .toEqual({ present: true, ref: null, unreadable: true })
    expect(readScimManagerFromPatch([{ op: 'replace', path: SCIM_ENTERPRISE_MANAGER_PATH, value: [] }]))
      .toEqual({ present: true, ref: null, unreadable: true })
    expect(readScimManagerFromPatch([{ op: 'remove', path: SCIM_ENTERPRISE_MANAGER_PATH }])).toEqual({ present: true, ref: null })
    expect(readScimManagerFromPatch([{ op: 'remove', path: 'manager' }])).toEqual({ present: true, ref: null })
  })
})
