import type { AwilixContainer } from 'awilix'
import { z } from 'zod'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { CustomEntity } from '../data/entities'
import { deriveCustomEntityRecordFeature } from './recordFeatures'

export const ENTITY_RESTRICTION_MANAGE_REQUIRED_ERROR_CODE = 'entity_restriction_manage_required'

export const entityRestrictionRefusedSchema = z.object({
  error: z.string(),
  code: z.literal(ENTITY_RESTRICTION_MANAGE_REQUIRED_ERROR_CODE),
  requiredFeatures: z.array(z.string()),
})

/** An omitted `accessRestricted` keeps the stored flag, as a metadata-only save does. */
type RestrictionChange = { accessRestricted?: boolean; isActive: boolean }

function lowersRestriction(current: CustomEntity, next: RestrictionChange): boolean {
  if (!current.accessRestricted) return false
  return next.accessRestricted === false || (current.isActive && !next.isActive)
}

/**
 * Opening the records of a restricted entity to everyone with the general record features needs the
 * same per-entity right as managing those records. Deactivating or deleting the definition counts
 * too, because only an active definition restricts access across the tenant.
 */
export async function assertEntityRestrictionChangeAllowed(
  container: AwilixContainer,
  actorUserId: string | null | undefined,
  current: CustomEntity | null,
  next: RestrictionChange,
): Promise<void> {
  if (!current || !lowersRestriction(current, next)) return
  const requiredFeature = deriveCustomEntityRecordFeature(current.entityId, 'manage')
  const rbac = container.resolve('rbacService') as RbacService
  const allowed = await rbac.userHasAllFeatures(actorUserId ?? '', [requiredFeature], {
    tenantId: current.tenantId ?? null,
    organizationId: current.organizationId ?? null,
  })
  if (allowed) return
  const { translate } = await resolveTranslations()
  throw new CrudHttpError(403, {
    error: translate(
      'entities.errors.restrictionManageRequired',
      'You need permission to manage the records of this entity to remove its access restriction.',
    ),
    code: ENTITY_RESTRICTION_MANAGE_REQUIRED_ERROR_CODE,
    requiredFeatures: [requiredFeature],
  })
}
