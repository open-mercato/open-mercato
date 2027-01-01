import type { EntityManager } from '@mikro-orm/postgresql'
import {
  CalendarEventLink,
  CalendarInteractionStatus,
  type CalendarStatusBasis,
} from '../data/entities'
import { computeSyncedFieldsHash } from './content-hash'

export const UID_COLLISION_THRESHOLD_MS = 24 * 60 * 60 * 1000

export type StoredSyncedFieldsNormalizer = (input: Record<string, unknown>) => Record<string, unknown>

export type InteractionSnapshotRow = {
  id: string
  updatedAt: Date | string
  status?: string | null
  deletedAt?: Date | string | null
  entityId?: string | null
  linkedEntities?: Array<{ type: string; id: string; label?: string }> | null
  participants?: Array<Record<string, unknown>> | null
  interactionType?: string | null
  title?: string | null
  body?: string | null
  scheduledAt?: Date | string | null
  occurredAt?: Date | string | null
  durationMinutes?: number | null
  allDay?: boolean | null
  timezone?: string | null
  location?: string | null
  meetingUrl?: string | null
  meetingProvider?: string | null
  meetingDetails?: Record<string, unknown> | null
  dealId?: string | null
  ownerUserId?: string | null
  visibility?: string | null
  priority?: number | string | null
  recurrenceRule?: string | null
  recurrenceEnd?: Date | string | null
  reminderMinutes?: number | null
  guestPermissions?: Record<string, unknown> | null
  customValues?: Record<string, unknown> | null
  customFields?: Record<string, unknown> | null
}

export function mergePersonLinks(
  row: InteractionSnapshotRow,
  people: readonly { type: 'person' | 'company'; id: string; label: string }[],
) {
  const linkedEntities = [...(row.linkedEntities ?? [])]
  const personIds = new Set(linkedEntities.filter(link => link.type === 'person' || link.type === 'company').map(link => link.id))
  const addedPersonIds: string[] = []
  for (const person of people) {
    if (row.entityId === person.id || personIds.has(person.id)) continue
    linkedEntities.push(person)
    personIds.add(person.id)
    addedPersonIds.push(person.id)
  }
  return { addedPersonIds, patch: addedPersonIds.length ? { linkedEntities } : null }
}

export function addSiblingParticipants(row: InteractionSnapshotRow, userIds: string[]) {
  const participants = [...(row.participants ?? [])]
  const present = new Set(participants.map(participant => participant.userId))
  for (const userId of userIds) {
    if (!present.has(userId)) {
      participants.push({ userId, role: 'attendee', rsvpStatus: 'accepted' })
      present.add(userId)
    }
  }
  return participants.length === (row.participants?.length ?? 0) ? null : { participants }
}

export function isUidStartCollision(
  existingStartsAt: Date | null | undefined,
  incomingStartsAt: Date | null | undefined,
): boolean {
  if (!existingStartsAt || !incomingStartsAt) return false
  return Math.abs(existingStartsAt.getTime() - incomingStartsAt.getTime()) > UID_COLLISION_THRESHOLD_MS
}

export function isEligiblePrimaryLink(
  link: Pick<CalendarEventLink, 'placement' | 'state' | 'isPrivate' | 'deletedAt'>,
): boolean {
  if (link.deletedAt != null) return false
  if (link.placement !== 'interaction') return false
  if (link.state === 'unlinked' || link.state === 'deleting' || link.state === 'demoting') return false
  if (link.isPrivate) return false
  return true
}

export function primaryRankTuple(
  link: Pick<CalendarEventLink, 'isOrganizer' | 'origin' | 'createdAt' | 'id'>,
): [number, number, number, string] {
  const organizerRank = link.isOrganizer ? 0 : 1
  const originRank = link.origin === 'crm' ? 0 : 1
  const createdMs = link.createdAt ? link.createdAt.getTime() : Number.MAX_SAFE_INTEGER
  return [organizerRank, originRank, createdMs, link.id]
}

export function comparePrimaryRank(
  a: Pick<CalendarEventLink, 'isOrganizer' | 'origin' | 'createdAt' | 'id'>,
  b: Pick<CalendarEventLink, 'isOrganizer' | 'origin' | 'createdAt' | 'id'>,
): number {
  const ta = primaryRankTuple(a)
  const tb = primaryRankTuple(b)
  for (let i = 0; i < 3; i += 1) {
    if (ta[i] !== tb[i]) return (ta[i] as number) - (tb[i] as number)
  }
  return ta[3].localeCompare(tb[3])
}

export function linkMatchesInteractionMeetingKey(
  link: Pick<CalendarEventLink, 'icalUid' | 'instanceKey'>,
  meetingKey: { icalUid: string | null | undefined; instanceKey: string },
): boolean {
  if (!meetingKey.icalUid) return true
  return link.icalUid === meetingKey.icalUid && (link.instanceKey ?? '') === (meetingKey.instanceKey ?? '')
}

export function selectBestPrimaryCandidate(
  links: readonly CalendarEventLink[],
  meetingKey?: { icalUid: string | null | undefined; instanceKey: string },
): CalendarEventLink | null {
  const eligible = links.filter((link) => {
    if (!isEligiblePrimaryLink(link)) return false
    if (meetingKey && !linkMatchesInteractionMeetingKey(link, meetingKey)) return false
    return true
  })
  if (eligible.length === 0) return null
  eligible.sort(comparePrimaryRank)
  return eligible[0]
}

/**
 * Two-phase primary swap inside one transaction so Postgres's per-statement
 * partial unique index (interaction_id WHERE is_primary = true) is never violated.
 * Copies only interaction-level watermark/pending-write facts; keeps per-link
 * externalUpdatedAt, contentHash, and externalStatus untouched.
 */
export async function swapPrimaryTwoPhase(
  trx: EntityManager,
  oldPrimary: CalendarEventLink | null,
  newPrimary: CalendarEventLink,
): Promise<void> {
  if (oldPrimary && oldPrimary.id === newPrimary.id) {
    if (!newPrimary.isPrimary) {
      newPrimary.isPrimary = true
      await trx.flush()
    }
    return
  }

  if (oldPrimary) {
    newPrimary.syncedInteractionUpdatedAt = oldPrimary.syncedInteractionUpdatedAt ?? null
    newPrimary.pendingWriteHash = oldPrimary.pendingWriteHash ?? null
    newPrimary.pendingWriteWasPristine = oldPrimary.pendingWriteWasPristine ?? null

    oldPrimary.isPrimary = false
    oldPrimary.pendingWriteHash = null
    oldPrimary.pendingWriteWasPristine = null
    await trx.flush()
  }

  newPrimary.isPrimary = true
  await trx.flush()
}

export async function handoverPrimary(
  trx: EntityManager,
  removedPrimary: CalendarEventLink,
  siblings: readonly CalendarEventLink[],
  meetingKey?: { icalUid: string | null | undefined; instanceKey: string },
): Promise<CalendarEventLink | null> {
  const remaining = siblings.filter((l) => l.id !== removedPrimary.id)
  const key = meetingKey ?? { icalUid: removedPrimary.icalUid, instanceKey: removedPrimary.instanceKey }
  const candidate = selectBestPrimaryCandidate(remaining, key)

  const carriedSyncedAt = removedPrimary.syncedInteractionUpdatedAt ?? null
  const carriedHash = removedPrimary.pendingWriteHash ?? null
  const carriedPristine = removedPrimary.pendingWriteWasPristine ?? null

  removedPrimary.isPrimary = false
  removedPrimary.pendingWriteHash = null
  removedPrimary.pendingWriteWasPristine = null
  await trx.flush()

  if (!candidate) return null

  candidate.syncedInteractionUpdatedAt = carriedSyncedAt
  candidate.pendingWriteHash = carriedHash
  candidate.pendingWriteWasPristine = carriedPristine
  candidate.isPrimary = true
  await trx.flush()
  return candidate
}

function toTimestampMs(value: Date | string | null | undefined): number | null {
  if (!value) return null
  const d = value instanceof Date ? value : new Date(value)
  const ms = d.getTime()
  return Number.isNaN(ms) ? null : ms
}

export function isEffectivelyPristine(
  row: InteractionSnapshotRow,
  primaryLink: Pick<
    CalendarEventLink,
    'syncedInteractionUpdatedAt' | 'pendingWriteHash' | 'pendingWriteWasPristine'
  > | null,
  toStoredSyncedFields: StoredSyncedFieldsNormalizer,
): boolean {
  if (!primaryLink) return false
  const rowMs = toTimestampMs(row.updatedAt)
  const syncedMs = toTimestampMs(primaryLink.syncedInteractionUpdatedAt)
  if (rowMs !== null && syncedMs !== null && rowMs === syncedMs) {
    return true
  }
  if (primaryLink.pendingWriteHash && primaryLink.pendingWriteWasPristine === true) {
    const currentHash = computeSyncedFieldsHash(toStoredSyncedFields(row as unknown as Record<string, unknown>))
    if (currentHash === primaryLink.pendingWriteHash) {
      return true
    }
  }
  return false
}

export async function recoverPendingWriteMarker(
  trx: EntityManager,
  row: InteractionSnapshotRow,
  primaryLink: CalendarEventLink | null,
  toStoredSyncedFields: StoredSyncedFieldsNormalizer,
): Promise<boolean> {
  if (!primaryLink || !primaryLink.pendingWriteHash) return false
  const rowUpdated = row.updatedAt instanceof Date ? row.updatedAt : new Date(row.updatedAt)
  const currentHash = computeSyncedFieldsHash(toStoredSyncedFields(row as unknown as Record<string, unknown>))
  const matches = currentHash === primaryLink.pendingWriteHash

  if (matches && primaryLink.pendingWriteWasPristine === true) {
    primaryLink.syncedInteractionUpdatedAt = rowUpdated
  }
  primaryLink.pendingWriteHash = null
  primaryLink.pendingWriteWasPristine = null
  await trx.flush()
  return matches
}

export async function upsertInteractionStatus(
  trx: EntityManager,
  input: {
    tenantId: string
    organizationId: string
    interactionId: string
    statusBasis?: CalendarStatusBasis
    basisUserOwned?: boolean
    observedCanceled?: boolean
    statusPushPendingAt?: Date | null
    lastStatusPushUpdatedAt?: Date | null
    lastStatusPushProviderKey?: string | null
  },
): Promise<CalendarInteractionStatus> {
  let row = await trx.findOne(CalendarInteractionStatus, {
    tenantId: input.tenantId,
    organizationId: input.organizationId,
    interactionId: input.interactionId,
  })
  if (!row) {
    row = trx.create(CalendarInteractionStatus, {
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      interactionId: input.interactionId,
      statusBasis: input.statusBasis ?? 'live',
      basisUserOwned: input.basisUserOwned ?? false,
      observedCanceled: input.observedCanceled ?? false,
      statusPushPendingAt: input.statusPushPendingAt ?? null,
      lastStatusPushUpdatedAt: input.lastStatusPushUpdatedAt ?? null,
      lastStatusPushProviderKey: input.lastStatusPushProviderKey ?? null,
    })
    trx.persist(row)
  } else {
    if (input.statusBasis !== undefined) row.statusBasis = input.statusBasis
    if (input.basisUserOwned !== undefined) row.basisUserOwned = input.basisUserOwned
    if (input.observedCanceled !== undefined) row.observedCanceled = input.observedCanceled
    if (input.statusPushPendingAt !== undefined) row.statusPushPendingAt = input.statusPushPendingAt
    if (input.lastStatusPushUpdatedAt !== undefined) row.lastStatusPushUpdatedAt = input.lastStatusPushUpdatedAt
    if (input.lastStatusPushProviderKey !== undefined) row.lastStatusPushProviderKey = input.lastStatusPushProviderKey
    row.updatedAt = new Date()
  }
  await trx.flush()
  return row
}
