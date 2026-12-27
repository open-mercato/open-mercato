import { randomUUID } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { TranslateWithFallbackFn } from '@open-mercato/shared/lib/i18n/translate'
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

/**
 * The buyer participant of a thread: the identified customer user, or the one guest row (NULL
 * `actorId`, unique NULLS NOT DISTINCT). No name is stored; readers render the role label (§5.2).
 */
export async function resolveOrBuildBuyerParticipant(
  em: EntityManager,
  scope: ParticipantScope,
  customerUserId: string | null,
): Promise<{ participant: AssistedSellingParticipant; isNew: boolean }> {
  const existing = await findOneWithDecryption(
    em,
    AssistedSellingParticipant,
    {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      threadId: scope.threadId,
      actorType: 'buyer',
      actorId: customerUserId,
      deletedAt: null,
    },
    undefined,
    { tenantId: scope.tenantId, organizationId: scope.organizationId },
  )
  if (existing) return { participant: existing, isNew: false }

  const now = new Date()
  const participant = em.create(AssistedSellingParticipant, {
    id: randomUUID(),
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    threadId: scope.threadId,
    actorType: 'buyer' as const,
    actorId: customerUserId,
    displayName: null,
    joinedAt: now,
    createdAt: now,
    updatedAt: now,
  })
  return { participant, isNew: true }
}

export type LabelledParticipant =Pick<AssistedSellingParticipant, 'actorType' | 'actorId' | 'displayName'>

/**
 * Spec §5.2 (rev 6.8, D-AS2b-1): the stored name, else a localized role label. A rep is a former
 * team member only when the `auth.User` is deleted or gone; a current user without a name is a
 * team member. No label is ever stored.
 */
export function resolveParticipantDisplayLabel(
  participant: LabelledParticipant,
  activeStaffUserIds: ReadonlySet<string>,
  translate: TranslateWithFallbackFn,
): string {
  const name = participant.displayName?.trim()
  if (name) return name
  if (participant.actorType === 'buyer') {
    return participant.actorId
      ? translate('assisted_selling.participants.roleLabel.customer', 'Customer')
      : translate('assisted_selling.participants.roleLabel.guest', 'Guest')
  }
  return participant.actorId && activeStaffUserIds.has(participant.actorId)
    ? translate('assisted_selling.participants.roleLabel.teamMember', 'Team member')
    : translate('assisted_selling.participants.roleLabel.formerTeamMember', 'Former team member')
}

function uniqueUserIds(ids: Array<string | null | undefined>): string[] {
  return Array.from(new Set(ids.filter((id): id is string => typeof id === 'string' && id.length > 0)))
}

/** The staff users among `userIds` that still exist and are not deleted, read in one batch. */
export async function loadActiveStaffUserIds(
  em: EntityManager,
  tenantId: string,
  userIds: Array<string | null | undefined>,
): Promise<Set<string>> {
  const ids = uniqueUserIds(userIds)
  if (ids.length === 0) return new Set()
  const users = await findWithDecryption(
    em,
    User,
    { id: { $in: ids }, tenantId },
    { fields: ['id', 'deletedAt'] },
    { tenantId, organizationId: null },
  )
  return new Set(users.filter((user) => !user.deletedAt).map((user) => user.id))
}

/** Names of staff users that are not deleted; a departed user resolves to no entry. */
export async function resolveStaffNames(
  em: EntityManager,
  scope: { tenantId: string; organizationId: string | null },
  userIds: Array<string | null | undefined>,
): Promise<Map<string, string | null>> {
  const ids = uniqueUserIds(userIds)
  if (ids.length === 0) return new Map()
  const users = await findWithDecryption(
    em,
    User,
    { id: { $in: ids }, tenantId: scope.tenantId, deletedAt: null },
    { fields: ['id', 'name'] },
    scope,
  )
  return new Map(users.map((user) => [user.id, resolveDisplayName(user)]))
}
