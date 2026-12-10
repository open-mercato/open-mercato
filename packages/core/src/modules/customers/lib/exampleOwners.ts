import type { EntityManager } from '@mikro-orm/postgresql'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'

const MAX_EXAMPLE_OWNERS = 5

type ExampleOwnerScope = { tenantId: string; organizationId: string }

/** Users of the organization that example records can be assigned to, oldest first. */
export async function loadExampleOwnerIds(em: EntityManager, scope: ExampleOwnerScope): Promise<string[]> {
  const users = await findWithDecryption(
    em,
    User,
    { tenantId: scope.tenantId, organizationId: scope.organizationId, deletedAt: null },
    { orderBy: { createdAt: 'ASC' }, limit: MAX_EXAMPLE_OWNERS },
    scope,
  )
  return users.map((user) => String(user.id))
}

/** Spreads example records evenly over the owners; `null` when the organization has no users yet. */
export function pickExampleOwner(ownerIds: readonly string[], index: number): string | null {
  if (ownerIds.length === 0) return null
  return ownerIds[index % ownerIds.length] ?? null
}
