import type { EntityManager } from '@mikro-orm/postgresql'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'

export type ChannelOwnerScope = {
  tenantId: string
  organizationId?: string | null
}

/**
 * Returns `true` when a channel is allowed to sync:
 *   - Shared / tenant-wide channels (`userId == null`) have no personal owner and stay eligible.
 *   - Personal channels (`userId != null`) require an existing, non-deleted, active (`isConfirmed: true`)
 *     owner account in the same tenant (issue #13938).
 *
 * Scoped by `(id, tenantId)` without pinning `organizationId` so active users whose home
 * organization differs from the channel's organization keep syncing.
 */
export async function isChannelOwnerActive(
  em: EntityManager,
  userId: string | null | undefined,
  scope: ChannelOwnerScope,
): Promise<boolean> {
  if (!userId) return true
  const owner = await findOneWithDecryption(
    em,
    User,
    {
      id: userId,
      tenantId: scope.tenantId,
      deletedAt: null,
      isConfirmed: true,
    },
    { fields: ['id'] },
    { tenantId: scope.tenantId, organizationId: scope.organizationId ?? null },
  )
  return Boolean(owner)
}

/**
 * Batch-resolves which personal channel owner IDs have an active (`isConfirmed: true`,
 * non-deleted) user account in the tenant. Returns an empty set without querying when no
 * personal owner IDs are passed.
 */
export async function findActiveChannelOwnerIds(
  em: EntityManager,
  userIds: Iterable<string | null | undefined>,
  scope: ChannelOwnerScope,
): Promise<Set<string>> {
  const uniqueIds = Array.from(
    new Set(
      Array.from(userIds).filter((value): value is string => typeof value === 'string' && value.length > 0),
    ),
  )
  if (uniqueIds.length === 0) return new Set()
  const owners = await findWithDecryption(
    em,
    User,
    {
      id: { $in: uniqueIds },
      tenantId: scope.tenantId,
      deletedAt: null,
      isConfirmed: true,
    },
    { fields: ['id'] },
    { tenantId: scope.tenantId, organizationId: scope.organizationId ?? null },
  )
  return new Set(owners.map((owner) => String(owner.id)))
}
