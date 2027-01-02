import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { ApiKey } from '@open-mercato/core/modules/api_keys/data/entities'
import {
  isSessionBoundApiKey,
  resolveVerifiedSessionKeyUserId,
} from '@open-mercato/core/modules/api_keys/services/sessionKeyRoles'
import { User } from '../data/entities'
import { isUserEffectivelySuperAdmin } from './grantChecks'
import { isStaffTenantActive } from './tenantEligibility'

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const API_KEY_ACTOR_PREFIX = 'api_key:'

async function findLiveUser(em: EntityManager, userId: string): Promise<User | null> {
  const user = await findOneWithDecryption(
    em,
    User,
    { id: userId, deletedAt: null },
    { disableIdentityMap: true },
    { tenantId: null, organizationId: null },
  )
  return user && user.anonymizedAt == null ? user : null
}

async function findActiveStaffUser(em: EntityManager, userId: string): Promise<User | null> {
  const user = await findLiveUser(em, userId)
  return user?.isConfirmed === true ? user : null
}

/**
 * Returns the recorded actor when background work in `tenantId` may still run
 * under that identity, otherwise null. Callers MUST refuse on null and never
 * substitute another identity.
 *
 * A user must be confirmed, not deleted and not anonymized, in an active tenant;
 * a user of another tenant must also be a super administrator. An `api_key:<id>`
 * actor must be a live key of the tenant whose owner or creator is still active.
 *
 * Execution principals are never confirmed, so they pass only for a caller that
 * sets `allowExecutionPrincipal`, and only in their own tenant.
 */
export async function resolveActiveStaffActorId(
  em: EntityManager,
  actorId: string | null | undefined,
  tenantId: string,
  options?: { allowExecutionPrincipal?: boolean },
): Promise<string | null> {
  const candidate = typeof actorId === 'string' ? actorId.trim() : ''
  if (!candidate) return null
  if (!(await isStaffTenantActive(em, tenantId))) return null

  if (candidate.startsWith(API_KEY_ACTOR_PREFIX)) {
    const apiKeyId = candidate.slice(API_KEY_ACTOR_PREFIX.length)
    if (!UUID_PATTERN.test(apiKeyId)) return null
    const key = await findOneWithDecryption(
      em,
      ApiKey,
      { id: apiKeyId, tenantId, deletedAt: null },
      {},
      { tenantId, organizationId: null },
    )
    if (!key) return null
    if (key.expiresAt && key.expiresAt.getTime() <= Date.now()) return null
    if (isSessionBoundApiKey(key) || Boolean(key.sessionToken)) {
      const ownerId = await resolveVerifiedSessionKeyUserId(em, key)
      if (!ownerId) return null
      return await findActiveStaffUser(em, ownerId) ? candidate : null
    }
    if (key.createdBy && UUID_PATTERN.test(key.createdBy)) {
      const creator = await findActiveStaffUser(em, key.createdBy)
      if (!creator) return null
      if (creator.tenantId && !(await isStaffTenantActive(em, String(creator.tenantId)))) return null
    }
    return candidate
  }

  if (!UUID_PATTERN.test(candidate)) return null
  const user = await findLiveUser(em, candidate)
  if (!user) return null
  const ownTenant = Boolean(user.tenantId) && String(user.tenantId) === tenantId
  if (user.isConfirmed !== true) {
    const isPrincipal = user.kind === 'service' || user.kind === 'agent'
    return options?.allowExecutionPrincipal && isPrincipal && ownTenant ? candidate : null
  }
  if (ownTenant) return candidate
  if (user.tenantId && !(await isStaffTenantActive(em, String(user.tenantId)))) return null
  return await isUserEffectivelySuperAdmin(em, candidate) ? candidate : null
}
