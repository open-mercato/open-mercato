import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import { SsoConfig, SsoUserDeactivation } from '../data/entities'

type DeactivationScope = {
  userId: string
  tenantId: string | null
  organizationId: string | null
  ssoConfigId?: string
}

type DeactivationOptions = {
  refresh?: boolean
}

const NONMATCHING_ID = '00000000-0000-0000-0000-000000000000'

export async function isSsoUserDeactivated(
  em: EntityManager,
  scope: DeactivationScope,
  options: DeactivationOptions = {},
): Promise<boolean> {
  const organizationId = scope.organizationId ?? NONMATCHING_ID
  const deactivationOptions = options.refresh ? { refresh: true } : {}
  const lookupOptions = options.refresh ? { fields: ['id'] as const, refresh: true } : { fields: ['id'] as const }

  const deactivation = await findOneWithDecryption(
    em,
    SsoUserDeactivation,
    {
      userId: scope.userId,
      tenantId: scope.tenantId,
      organizationId,
      reactivatedAt: null,
      ...(scope.ssoConfigId ? { ssoConfigId: scope.ssoConfigId } : {}),
    },
    deactivationOptions,
    { tenantId: scope.tenantId, organizationId: scope.organizationId },
  )
  const legacyDeactivation = await findOneWithDecryption(
    em, SsoUserDeactivation,
    {
      userId: scope.userId,
      tenantId: null,
      organizationId,
      reactivatedAt: null,
      ...(scope.ssoConfigId ? { ssoConfigId: scope.ssoConfigId } : {}),
    },
    deactivationOptions,
    { tenantId: scope.tenantId, organizationId: scope.organizationId },
  )
  const organization = await findOneWithDecryption(
    em, Organization,
    { id: organizationId, tenant: scope.tenantId ?? NONMATCHING_ID },
    lookupOptions,
    { tenantId: scope.tenantId, organizationId: scope.organizationId },
  )
  const config = await findOneWithDecryption(
    em, SsoConfig,
    { id: legacyDeactivation?.ssoConfigId ?? NONMATCHING_ID, organizationId, tenantId: null },
    lookupOptions,
    { tenantId: null, organizationId: scope.organizationId },
  )
  return Boolean(scope.organizationId && (deactivation || (
    scope.tenantId && legacyDeactivation && organization && config
  )))
}

/**
 * Fast, short-circuiting deactivation check for session-bound API key owners.
 * Unlike `isSsoUserDeactivated` (which runs a fixed 4-query schedule for
 * password-login timing equalization), this runs a single indexed query on
 * `sso_user_deactivations(user_id)` in the common active-user case and checks
 * across all organizations within the tenant so tenant-wide (`organizationId: null`)
 * or cross-organization session keys cannot bypass an active SSO deactivation.
 */
export async function isSsoUserDeactivatedForSessionOwner(
  em: EntityManager,
  scope: Omit<DeactivationScope, 'ssoConfigId'>,
): Promise<boolean> {
  const where: FilterQuery<SsoUserDeactivation> = {
    userId: scope.userId,
    reactivatedAt: null,
    ...(scope.tenantId !== null
      ? { $or: [{ tenantId: scope.tenantId }, { tenantId: null }] }
      : { tenantId: null }),
  }
  const rows = await findWithDecryption(
    em,
    SsoUserDeactivation,
    where,
    { refresh: true },
    { tenantId: scope.tenantId, organizationId: scope.organizationId },
  )
  if (rows.length === 0) return false

  if (scope.tenantId !== null && rows.some((row) => row.tenantId === scope.tenantId)) {
    return true
  }

  if (scope.tenantId === null) {
    return Boolean(scope.organizationId && rows.some((row) => row.organizationId === scope.organizationId))
  }

  for (const row of rows) {
    if (row.tenantId !== null || !row.organizationId) continue
    const organization = await findOneWithDecryption(
      em,
      Organization,
      { id: row.organizationId, tenant: scope.tenantId },
      { fields: ['id'], refresh: true },
      { tenantId: scope.tenantId, organizationId: row.organizationId },
    )
    if (!organization) continue
    const config = await findOneWithDecryption(
      em,
      SsoConfig,
      { id: row.ssoConfigId, organizationId: row.organizationId, tenantId: null },
      { fields: ['id'], refresh: true },
      { tenantId: null, organizationId: row.organizationId },
    )
    if (config) return true
  }

  return false
}
