import type { EntityManager } from '@mikro-orm/postgresql'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { seedRecordId } from '@open-mercato/shared/lib/perfSeed'
import type { SeedScope } from './types'

export const DEFAULT_TENANT_OWNERS_LIMIT = 200
export const DRY_RUN_OWNER_COUNT = 24

/**
 * Validates that `--org` is active and belongs to `--tenant`, and that every user
 * supplied via `--owners-file` exists and belongs to `--tenant`.
 */
export async function validatePerfSeedScope(
  em: EntityManager,
  scope: SeedScope,
  owners: readonly string[],
): Promise<string | null> {
  const organization = await findOneWithDecryption(
    em,
    Organization,
    { id: scope.organizationId, tenant: scope.tenantId, isActive: true, deletedAt: null },
    { fields: ['id'] },
    scope,
  )
  if (!organization) {
    return 'The organization must be active and belong to the selected tenant.'
  }

  const uniqueOwners = Array.from(new Set(owners))
  if (uniqueOwners.length > 0) {
    const users = await findWithDecryption(
      em,
      User,
      { id: { $in: uniqueOwners }, tenantId: scope.tenantId, deletedAt: null },
      { fields: ['id'] },
      scope,
    )
    if (users.length !== uniqueOwners.length) {
      return 'Every owner must be an existing user of the selected tenant.'
    }
  }

  return null
}

/**
 * Resolves the deterministic pool of tenant users used as senders and recipients
 * when `--owners-file` is omitted.
 */
export async function loadTenantOwnerIds(
  em: EntityManager,
  scope: SeedScope,
  limit: number = DEFAULT_TENANT_OWNERS_LIMIT,
): Promise<string[]> {
  const users = await findWithDecryption(
    em,
    User,
    { tenantId: scope.tenantId, deletedAt: null },
    { fields: ['id'], orderBy: { id: 'ASC' }, limit },
    scope,
  )
  return Array.from(new Set(users.map((user) => user.id.toLowerCase())))
}

export function buildPlaceholderOwners(namespace: string, count: number = DRY_RUN_OWNER_COUNT): string[] {
  return Array.from({ length: Math.max(1, count) }, (_, index) =>
    seedRecordId(namespace, 'owner', index),
  )
}
