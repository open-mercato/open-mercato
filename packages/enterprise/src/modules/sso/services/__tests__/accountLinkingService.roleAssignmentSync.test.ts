import type { EntityManager } from '@mikro-orm/postgresql'
import { Role, UserRole, type User } from '@open-mercato/core/modules/auth/data/entities'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { SsoRoleGrant, type SsoConfig } from '../../data/entities'
import { AccountLinkingService } from '../accountLinkingService'
import type { SsoAuthorizationService } from '../ssoAuthorizationService'
import {
  resolveRoleAssignmentSyncHook,
  type SsoRoleAssignmentSyncHook,
} from '../../lib/role-assignment-sync-hook'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({ findOneWithDecryption: jest.fn(async () => null) }))
jest.mock('../../events', () => ({ emitSsoEvent: jest.fn(async () => undefined) }))
jest.mock('@open-mercato/core/modules/auth/lib/authorizationStateLocks', () => ({
  lockUserRoleWriterAuthorizationState: jest.fn(async () => undefined),
}))

type SyncMappedRoles = (
  em: EntityManager,
  user: User,
  config: SsoConfig,
  tenantId: string,
  idpGroups: string[] | undefined,
  authorizedRoleIds: ReadonlySet<string>,
) => Promise<void>

const config = {
  id: 'config-1', tenantId: 'tenant-1', organizationId: 'org-1',
  appRoleMappings: { employees: 'employee' },
} as unknown as SsoConfig
const user = { id: 'user-1', tenantId: 'tenant-1', organizationId: 'org-1' } as User

const FIXED_GHOST_DELETED_AT = new Date('2026-01-01T00:00:00.000Z')

function fixture(hook?: SsoRoleAssignmentSyncHook) {
  const roles = [{ id: 'role-employee', name: 'employee' }, { id: 'role-manager', name: 'manager' }]
  const ssoGrants = [{ id: 'sso-grant-manager', roleId: 'role-manager' }]
  const managerAssignment = { id: 'assignment-manager', role: { id: 'role-manager' }, deletedAt: null }
  const ghostAssignment = { id: 'assignment-ghost', role: { id: 'role-employee' }, deletedAt: FIXED_GHOST_DELETED_AT }
  const manualAssignment = { id: 'assignment-manual', role: { id: 'role-admin' }, deletedAt: null }
  const em = {
    find: jest.fn(async (entity: unknown) => {
      if (entity === Role) return roles
      if (entity === SsoRoleGrant) return ssoGrants
      if (entity === UserRole) return [managerAssignment, ghostAssignment, manualAssignment]
      return []
    }),
    findOne: jest.fn(async (entity: unknown, where: { role?: string }) => {
      if (entity === UserRole && where.role === 'role-manager') return managerAssignment
      return null
    }),
    create: jest.fn((_entity: unknown, data: object) => data),
    persist: jest.fn(),
    remove: jest.fn(),
    flush: jest.fn(async () => undefined),
  }
  const service = new AccountLinkingService(
    em as unknown as EntityManager,
    {} as SsoAuthorizationService,
    hook,
  )
  const syncMappedRoles = (Reflect.get(service, 'syncMappedRoles') as SyncMappedRoles).bind(service)
  const run = () => syncMappedRoles(
    em as unknown as EntityManager,
    user,
    config,
    'tenant-1',
    ['employees'],
    new Set(['role-employee', 'role-manager']),
  )
  return { em, run, managerAssignment, ghostAssignment, manualAssignment }
}

describe('SSO role sync notifies the optional role assignment sync hook', () => {
  beforeEach(() => jest.mocked(findOneWithDecryption).mockResolvedValue(null))

  it('reports the roles removed from the user through the transaction entity manager', async () => {
    const hook = { syncSsoGrants: jest.fn(async () => ({ pruned: 1 })) }
    const { em, run, managerAssignment, ghostAssignment, manualAssignment } = fixture(hook)

    await run()

    expect(em.remove).toHaveBeenCalledWith(managerAssignment)
    expect(em.remove).toHaveBeenCalledWith(ghostAssignment)
    expect(em.remove).not.toHaveBeenCalledWith(manualAssignment)
    expect(hook.syncSsoGrants).toHaveBeenCalledTimes(1)
    expect(hook.syncSsoGrants).toHaveBeenCalledWith({
      em,
      tenantId: 'tenant-1',
      userId: 'user-1',
      removedRoleIds: ['role-manager', 'role-employee'],
    })
    expect(em.flush.mock.invocationCallOrder[0]).toBeLessThan(hook.syncSsoGrants.mock.invocationCallOrder[0])
  })

  it('keeps role sync unchanged when access_scopes is disabled (no hook registered)', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-06-01T12:00:00.000Z'))
    try {
      const withHook = fixture({ syncSsoGrants: jest.fn(async () => ({ pruned: 0 })) })
      const withoutHook = fixture()

      await withHook.run()
      await expect(withoutHook.run()).resolves.toBeUndefined()

      expect(withoutHook.em.remove.mock.calls).toEqual(withHook.em.remove.mock.calls)
      expect(withoutHook.em.persist.mock.calls).toEqual(withHook.em.persist.mock.calls)
      expect(withoutHook.em.flush).toHaveBeenCalledTimes(1)
    } finally {
      jest.useRealTimers()
    }
  })

  it('does not call the hook when no role assignment was removed', async () => {
    const hook = { syncSsoGrants: jest.fn(async () => ({ pruned: 0 })) }
    const { em, run } = fixture(hook)
    em.find.mockImplementation(async (entity: unknown) => {
      if (entity === Role) return [{ id: 'role-employee', name: 'employee' }]
      if (entity === SsoRoleGrant) return [{ id: 'sso-grant-employee', roleId: 'role-employee' }]
      if (entity === UserRole) return [{ id: 'assignment-employee', role: { id: 'role-employee' }, deletedAt: null }]
      return []
    })

    await run()

    expect(hook.syncSsoGrants).not.toHaveBeenCalled()
  })
})

describe('resolveRoleAssignmentSyncHook', () => {
  function containerWith(registrations: Record<string, unknown>) {
    return {
      resolve: (name: string) => {
        if (name in registrations) return registrations[name]
        const error = new Error(`Could not resolve '${name}'.`)
        error.name = 'AwilixResolutionError'
        throw error
      },
    } as unknown as Parameters<typeof resolveRoleAssignmentSyncHook>[0]
  }

  it('returns undefined when access_scopes is not registered', () => {
    expect(resolveRoleAssignmentSyncHook(containerWith({}))).toBeUndefined()
  })

  it('ignores a registration without the hook contract', () => {
    expect(resolveRoleAssignmentSyncHook(containerWith({ accessScopeGrantSync: {} }))).toBeUndefined()
  })

  it('returns the registered hook', () => {
    const hook = { syncSsoGrants: async () => undefined }
    expect(resolveRoleAssignmentSyncHook(containerWith({ accessScopeGrantSync: hook }))).toBe(hook)
  })
})
