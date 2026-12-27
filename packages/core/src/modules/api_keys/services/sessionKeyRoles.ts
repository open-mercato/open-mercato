import type { EntityManager } from '@mikro-orm/postgresql'
import type { ApiKey } from '../data/entities'
<<<<<<< HEAD
import { UserRole } from '@open-mercato/core/modules/auth/data/entities'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'

export function isSessionBoundApiKey(key: ApiKey): boolean {
  return Boolean(key.sessionToken || key.sessionUserId || key.sessionSecretEncrypted || key.opencodeSessionId)
=======
import { User, UserRole } from '@open-mercato/core/modules/auth/data/entities'
import { isSessionOwnerEligibleByCheckers } from '@open-mercato/shared/lib/auth/sessionOwnerEligibility'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'

export function isSessionBoundApiKey(key: ApiKey): boolean {
  return Boolean(
    key.sessionTokenHash
    || key.sessionToken
    || key.sessionUserId
    || key.sessionSecretEncrypted
    || key.opencodeSessionId,
  )
}

/**
 * Returns the user a session-bound key acts for, verified as API-key authentication
 * verifies it: not deleted, confirmed, and in the key's tenant and organization.
 * Regular keys and session keys whose user fails verification return null.
 */
export async function resolveVerifiedSessionKeyUserId(em: EntityManager, key: ApiKey): Promise<string | null> {
  if (!isSessionBoundApiKey(key)) return null
  const userId = key.sessionUserId?.trim()
  if (!userId) return null
  const tenantId = key.tenantId ?? null
  const organizationId = key.organizationId ?? null
  const user = await findOneWithDecryption(em, User, {
    id: userId,
    deletedAt: null,
    isConfirmed: true,
    tenantId,
    organizationId,
  }, { refresh: true }, { tenantId, organizationId })
  if (!user || (user.tenantId ?? null) !== tenantId || (user.organizationId ?? null) !== organizationId) return null
  if (!(await isSessionOwnerEligibleByCheckers(em, { userId, tenantId, organizationId }))) return null
  return userId
>>>>>>> 78ef1aba6c (fix(sso): revoke session-bound API keys on SCIM deactivation (#14412))
}

export type ResolveApiKeyRoleIdsOptions = {
  skipOwnerEligibilityCheck?: boolean
}

export async function resolveApiKeyRoleIds(
  em: EntityManager,
  key: ApiKey,
  tenantId: string | null = key.tenantId ?? null,
  options: ResolveApiKeyRoleIdsOptions = {},
): Promise<string[]> {
  const issuedRoleIds = Array.isArray(key.rolesJson)
    ? key.rolesJson.filter((roleId): roleId is string => typeof roleId === 'string' && roleId.length > 0)
    : []
  if (!isSessionBoundApiKey(key)) return issuedRoleIds
  const ownerId = key.sessionUserId?.trim()
  if (!ownerId || !tenantId || tenantId !== key.tenantId || !issuedRoleIds.length) return []
  if (
    !options.skipOwnerEligibilityCheck
    && !(await isSessionOwnerEligibleByCheckers(em, {
      userId: ownerId,
      tenantId,
      organizationId: key.organizationId ?? null,
    }))
  ) return []

  const links = await findWithDecryption(
    em,
    UserRole,
    {
      user: { id: ownerId, tenantId, deletedAt: null },
      role: { id: { $in: issuedRoleIds }, tenantId, deletedAt: null },
      deletedAt: null,
    },
    { populate: ['role'] },
    { tenantId, organizationId: null },
  )
  const currentRoleIds = new Set(links.map((link) => typeof link.role === 'string' ? link.role : link.role.id))
  return issuedRoleIds.filter((roleId) => currentRoleIds.has(roleId))
}
