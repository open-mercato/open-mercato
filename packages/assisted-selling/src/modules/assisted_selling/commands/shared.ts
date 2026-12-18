import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { forbidden } from '@open-mercato/shared/lib/crud/errors'
import { enforceCommandOptimisticLockWithGuards } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'

export { ensureOrganizationScope, ensureSameScope, ensureTenantScope } from '@open-mercato/shared/lib/commands/scope'

export const ASSISTED_SELLING_STORE_SETTINGS_RESOURCE_KIND = 'assisted_selling.store_settings'
export const ASSISTED_SELLING_THREAD_RESOURCE_KIND = 'assisted_selling.thread'

/**
 * Wildcard-aware feature check through `rbacService` (spec §6.1, S21), evaluated in the
 * organization of the record the action touches, never with `organizationId: null`.
 */
export async function requireAssistedSellingFeatures(
  ctx: CommandRuntimeContext,
  features: string[],
  organizationId: string,
): Promise<void> {
  const auth = ctx.auth
  if (!auth?.sub || !auth.tenantId) {
    throw forbidden(`[internal] this action requires an authenticated principal holding "${features.join('", "')}"`)
  }
  const rbac = ctx.container.resolve<RbacService | null>('rbacService')
  const granted =
    !!rbac && (await rbac.userHasAllFeatures(auth.sub, features, { tenantId: auth.tenantId, organizationId }))
  if (!granted) {
    throw forbidden(`[internal] missing required feature(s) "${features.join('", "')}"`)
  }
}

export type VersionedRecord = {
  id: string
  updatedAt?: Date | string | null
}

export async function enforceAssistedSellingOptimisticLock(
  ctx: CommandRuntimeContext,
  record: VersionedRecord | null | undefined,
  resourceKind = ASSISTED_SELLING_STORE_SETTINGS_RESOURCE_KIND,
  expected?: string | Date | null,
): Promise<void> {
  if (!record) return
  await enforceCommandOptimisticLockWithGuards(ctx.container, {
    resourceKind,
    resourceId: record.id,
    current: record.updatedAt ?? null,
    expected: expected ?? undefined,
    request: ctx.request ?? null,
  })
}
