import type { EntityManager } from '@mikro-orm/postgresql'
import type { Module } from '@open-mercato/shared/modules/registry'
import type { Role } from '@open-mercato/core/modules/auth/data/entities'
import { ensureCustomRoleAcls, ensureDefaultRoleAcls, ensureRoleAclFor } from '../../setup-app'

export function legacySetupAppConsumers(em: EntityManager, tenantId: string, modules: Module[], role: Role) {
  const syncCustomRoles: () => Promise<void> = () => ensureCustomRoleAcls(em, tenantId, modules)
  const syncDefaultRoles: () => Promise<void> = () =>
    ensureDefaultRoleAcls(em, tenantId, modules, { includeSuperadminRole: false })
  const syncSingleRole: () => Promise<void> = () =>
    ensureRoleAclFor(em, role, tenantId, ['auth.view'], { isSuperAdmin: false })
  return { syncCustomRoles, syncDefaultRoles, syncSingleRole }
}
