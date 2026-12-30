import type { EntityManager } from '@mikro-orm/postgresql'
import { tryResolve, type SoftResolver } from '@open-mercato/shared/lib/di/tryResolve'

export const SSO_ROLE_ASSIGNMENT_SYNC_HOOK_DI_KEY = 'accessScopeGrantSync'

export type SsoRoleAssignmentSyncInput = {
  em: EntityManager
  tenantId: string
  userId: string
  removedRoleIds: readonly string[]
  onCommit?: (callback: () => void | Promise<void>) => void
}

export type SsoRoleAssignmentSyncHook = {
  syncSsoGrants(input: SsoRoleAssignmentSyncInput): Promise<unknown>
}

export function isSsoRoleAssignmentSyncHook(candidate: unknown): candidate is SsoRoleAssignmentSyncHook {
  return typeof candidate === 'object'
    && candidate !== null
    && typeof (candidate as Partial<SsoRoleAssignmentSyncHook>).syncSsoGrants === 'function'
}

export function resolveRoleAssignmentSyncHook(container: SoftResolver): SsoRoleAssignmentSyncHook | undefined {
  const candidate = tryResolve<unknown>(container, SSO_ROLE_ASSIGNMENT_SYNC_HOOK_DI_KEY)
  return isSsoRoleAssignmentSyncHook(candidate) ? candidate : undefined
}
