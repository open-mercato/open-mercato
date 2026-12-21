import { randomUUID } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { AssistedSellingParticipant } from '../data/entities'

type ParticipantScope = { tenantId: string; organizationId: string; threadId: string }

/**
 * The stored snapshot is the person's name or NULL. Readers render a localized role label for
 * NULL (spec §5.2); the e-mail is never a fallback, because the other party sees the snapshot.
 */
export function resolveDisplayName(user: Pick<User, 'name'> | null): string | null {
  const name = user?.name?.trim()
  return name ? name : null
}

export async function resolveOrBuildRepParticipant(
  em: EntityManager,
  scope: ParticipantScope,
  actorId: string,
): Promise<{ participant: AssistedSellingParticipant; isNew: boolean }> {
  const decryptionScope = { tenantId: scope.tenantId, organizationId: scope.organizationId }
  const existing = await findOneWithDecryption(
    em,
    AssistedSellingParticipant,
    { tenantId: scope.tenantId, organizationId: scope.organizationId, threadId: scope.threadId, actorType: 'rep', actorId, deletedAt: null },
    undefined,
    decryptionScope,
  )
  if (existing) return { participant: existing, isNew: false }

  const user = await findOneWithDecryption(
    em,
    User,
    { id: actorId, tenantId: scope.tenantId, deletedAt: null },
    undefined,
    decryptionScope,
  )
  const now = new Date()
  const participant = em.create(AssistedSellingParticipant, {
    id: randomUUID(),
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    threadId: scope.threadId,
    actorType: 'rep' as const,
    actorId,
    displayName: resolveDisplayName(user),
    joinedAt: now,
    createdAt: now,
    updatedAt: now,
  })
  return { participant, isNew: true }
}
