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

<<<<<<< HEAD
export async function isSsoUserDeactivated(em: EntityManager, scope: DeactivationScope): Promise<boolean> {
  if (!scope.organizationId) return false

=======
const NONMATCHING_ID = '00000000-0000-0000-0000-000000000000'

export async function isSsoUserDeactivated(
  em: EntityManager,
  scope: DeactivationScope,
): Promise<boolean> {
  const organizationId = scope.organizationId ?? NONMATCHING_ID
>>>>>>> 78ef1aba6c (fix(sso): revoke session-bound API keys on SCIM deactivation (#14412))
  const deactivation = await findOneWithDecryption(
    em,
    SsoUserDeactivation,
    {
      userId: scope.userId,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      reactivatedAt: null,
      ...(scope.ssoConfigId ? { ssoConfigId: scope.ssoConfigId } : {}),
    },
    {},
    { tenantId: scope.tenantId, organizationId: scope.organizationId },
  )
  if (deactivation) return true
  if (!scope.tenantId) return false

  const legacyDeactivation = await findOneWithDecryption(
    em, SsoUserDeactivation,
    {
      userId: scope.userId,
      tenantId: null,
      organizationId: scope.organizationId,
      reactivatedAt: null,
      ...(scope.ssoConfigId ? { ssoConfigId: scope.ssoConfigId } : {}),
    },
    {},
    { tenantId: scope.tenantId, organizationId: scope.organizationId },
  )
  if (!legacyDeactivation) return false

  const organization = await findOneWithDecryption(
    em, Organization,
    { id: scope.organizationId, tenant: scope.tenantId },
    { fields: ['id'] },
    { tenantId: scope.tenantId, organizationId: scope.organizationId },
  )
  if (!organization) return false

  const config = await findOneWithDecryption(
    em, SsoConfig,
    { id: legacyDeactivation.ssoConfigId, organizationId: scope.organizationId, tenantId: null },
    { fields: ['id'] },
    { tenantId: null, organizationId: scope.organizationId },
  )
  return config !== null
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

  const legacyRows = rows.filter(
    (row): row is SsoUserDeactivation & { organizationId: string } =>
      row.tenantId === null && Boolean(row.organizationId),
  )
  if (legacyRows.length === 0) return false

  const legacyOrgIds = Array.from(new Set(legacyRows.map((row) => row.organizationId)))
  const organizations = await findWithDecryption(
    em,
    Organization,
    { id: { $in: legacyOrgIds }, tenant: scope.tenantId },
    { fields: ['id'], refresh: true },
    { tenantId: scope.tenantId, organizationId: null },
  )
  if (organizations.length === 0) return false

  const matchedOrgIds = new Set(organizations.map((organization) => organization.id))
  const matchedRows = legacyRows.filter((row) => matchedOrgIds.has(row.organizationId))
  if (matchedRows.length === 0) return false

  const matchedConfigIds = Array.from(new Set(matchedRows.map((row) => row.ssoConfigId)))
  const matchedRowOrgIds = Array.from(new Set(matchedRows.map((row) => row.organizationId)))
  const configs = await findWithDecryption(
    em,
    SsoConfig,
    { id: { $in: matchedConfigIds }, organizationId: { $in: matchedRowOrgIds }, tenantId: null },
    { fields: ['id', 'organizationId'], refresh: true },
    { tenantId: null, organizationId: null },
  )
  if (configs.length === 0) return false

  const configPairKeys = new Set(configs.map((config) => `${config.id}:${config.organizationId}`))
  return matchedRows.some((row) => configPairKeys.has(`${row.ssoConfigId}:${row.organizationId}`))
}
