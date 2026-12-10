import type { EntityManager } from '@mikro-orm/postgresql'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { forbidden, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { assertActorCanModifySuperAdminUserTarget } from '@open-mercato/core/modules/auth/lib/grantChecks'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'

/**
 * Resolves the acting user id for device routes. Device ownership is per-user, so API-key
 * principals (which have no human user) are not valid device actors and yield null. Mirrors the
 * `auth.isApiKey ? null : auth.sub` convention used across the codebase; the target user id is
 * validated as a UUID by the command schemas downstream.
 */
export function resolveDeviceActorUserId(auth: AuthContext | null): string | null {
  if (!auth || auth.isApiKey) return null
  const subjectId = typeof auth.sub === 'string' ? auth.sub.trim() : ''
  return subjectId || null
}

type DeviceAdminTargetInput = {
  container: { resolve: (name: string) => unknown }
  auth: NonNullable<AuthContext>
  actorUserId: string
  targetUserId: string
}

/**
 * Admin device writes decide where another user's push notifications are delivered, so a caller who
 * is not a super administrator must not bind a device (and its push token) to a super administrator,
 * nor change or deactivate one of theirs. Reuses the platform's super-admin target guard (user edits
 * and deletes, ACL edits, MFA reset) and re-labels its 403 with a devices message. Acting on your own
 * devices is never restricted.
 */
export async function assertDeviceAdminCanTargetUser(input: DeviceAdminTargetInput): Promise<void> {
  if (input.targetUserId === input.actorUserId) return
  try {
    await assertActorCanModifySuperAdminUserTarget({
      em: input.container.resolve('em') as EntityManager,
      rbacService: input.container.resolve('rbacService') as RbacService,
      actorUserId: input.actorUserId,
      tenantId: input.auth.tenantId ?? null,
      organizationId: input.auth.orgId ?? null,
      targetUserId: input.targetUserId,
    })
  } catch (err) {
    if (!isCrudHttpError(err) || err.status !== 403) throw err
    const { translate } = await resolveTranslations()
    throw forbidden(translate(
      'devices.errors.superadmin_target_forbidden',
      'Only super administrators can register or change devices of super administrator accounts',
    ))
  }
}
