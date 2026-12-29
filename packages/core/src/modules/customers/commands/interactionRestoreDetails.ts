import type { EntityManager } from '@mikro-orm/postgresql'
import { E } from '#generated/entities.ids.generated'
import { loadCustomFieldValues } from '@open-mercato/shared/lib/crud/custom-fields'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { reviveSnapshotDates } from '@open-mercato/shared/lib/commands/undo'
import { CustomerInteraction, type CustomerEntity } from '../data/entities'

/**
 * Interaction columns a Person/Company delete snapshot must carry so that undo can recreate each interaction
 * exactly as it was. Every key is optional because delete logs written before these columns were captured
 * do not contain them.
 */
export type InteractionRestoreDetails = {
  bodyFormat?: CustomerInteraction['bodyFormat']
  externalMessageId?: string | null
  channelProviderKey?: string | null
  channelId?: string | null
  durationMinutes?: number | null
  location?: string | null
  meetingUrl?: string | null
  meetingProvider?: string | null
  meetingDetails?: CustomerInteraction['meetingDetails']
  allDay?: boolean | null
  recurrenceRule?: string | null
  recurrenceEnd?: Date | string | null
  participants?: CustomerInteraction['participants']
  reminderMinutes?: number | null
  visibility?: string | null
  linkedEntities?: CustomerInteraction['linkedEntities']
  guestPermissions?: CustomerInteraction['guestPermissions']
  pinned?: boolean
}

const INTERACTION_RESTORE_DETAIL_KEYS = [
  'bodyFormat',
  'externalMessageId',
  'channelProviderKey',
  'channelId',
  'durationMinutes',
  'location',
  'meetingUrl',
  'meetingProvider',
  'meetingDetails',
  'allDay',
  'recurrenceRule',
  'recurrenceEnd',
  'participants',
  'reminderMinutes',
  'visibility',
  'linkedEntities',
  'guestPermissions',
  'pinned',
] as const satisfies ReadonlyArray<keyof InteractionRestoreDetails>

export function captureInteractionRestoreDetails(interaction: CustomerInteraction): Required<InteractionRestoreDetails> {
  return {
    bodyFormat: interaction.bodyFormat ?? null,
    externalMessageId: interaction.externalMessageId ?? null,
    channelProviderKey: interaction.channelProviderKey ?? null,
    channelId: interaction.channelId ?? null,
    durationMinutes: interaction.durationMinutes ?? null,
    location: interaction.location ?? null,
    meetingUrl: interaction.meetingUrl ?? null,
    meetingProvider: interaction.meetingProvider ?? null,
    meetingDetails: interaction.meetingDetails ?? null,
    allDay: interaction.allDay ?? null,
    recurrenceRule: interaction.recurrenceRule ?? null,
    recurrenceEnd: interaction.recurrenceEnd ?? null,
    participants: interaction.participants ?? null,
    reminderMinutes: interaction.reminderMinutes ?? null,
    visibility: interaction.visibility ?? null,
    linkedEntities: interaction.linkedEntities ?? null,
    guestPermissions: interaction.guestPermissions ?? null,
    pinned: interaction.pinned === true,
  }
}

/**
 * A delete log written before visibility was captured cannot tell whether an email was private. An email that
 * has an author is restored private: its author still reads it and can share it again. An email without an
 * author keeps the previous behaviour, because a private row without an author is readable and changeable by
 * nobody.
 */
function resolveRestoredVisibility(snapshot: { interactionType: string; authorUserId: string | null } & InteractionRestoreDetails): string | null {
  if (Object.prototype.hasOwnProperty.call(snapshot, 'visibility')) return snapshot.visibility ?? null
  return snapshot.interactionType === 'email' && snapshot.authorUserId ? 'private' : null
}

export function restoreInteractionRestoreDetails(
  snapshot: { interactionType: string; authorUserId: string | null } & InteractionRestoreDetails,
) {
  const { recurrenceEnd } = reviveSnapshotDates({ recurrenceEnd: snapshot.recurrenceEnd ?? null }, ['recurrenceEnd'])
  return {
    bodyFormat: snapshot.bodyFormat ?? null,
    externalMessageId: snapshot.externalMessageId ?? null,
    channelProviderKey: snapshot.channelProviderKey ?? null,
    channelId: snapshot.channelId ?? null,
    durationMinutes: snapshot.durationMinutes ?? null,
    location: snapshot.location ?? null,
    meetingUrl: snapshot.meetingUrl ?? null,
    meetingProvider: snapshot.meetingProvider ?? null,
    meetingDetails: snapshot.meetingDetails ?? null,
    allDay: snapshot.allDay ?? null,
    recurrenceRule: snapshot.recurrenceRule ?? null,
    recurrenceEnd: recurrenceEnd as Date | null,
    participants: snapshot.participants ?? null,
    reminderMinutes: snapshot.reminderMinutes ?? null,
    visibility: resolveRestoredVisibility(snapshot),
    linkedEntities: snapshot.linkedEntities ?? null,
    guestPermissions: snapshot.guestPermissions ?? null,
    pinned: snapshot.pinned === true,
  }
}

/**
 * The delete log's `snapshotBefore` is what the audit log shows; the restore details stay in the undo payload only.
 */
export function omitInteractionRestoreDetails<TSnapshot extends { interactions?: ReadonlyArray<InteractionRestoreDetails> }>(
  snapshot: TSnapshot,
): TSnapshot {
  if (!Array.isArray(snapshot.interactions)) return snapshot
  return {
    ...snapshot,
    interactions: snapshot.interactions.map((interaction) => {
      const visible: Record<string, unknown> = { ...interaction }
      for (const key of INTERACTION_RESTORE_DETAIL_KEYS) delete visible[key]
      return visible
    }),
  }
}

export type InteractionSnapshot = {
  id: string
  interactionType: string
  title: string | null
  body: string | null
  status: string
  scheduledAt: Date | null
  timezone?: string | null
  occurredAt: Date | null
  priority: number | null
  authorUserId: string | null
  ownerUserId: string | null
  appearanceIcon: string | null
  appearanceColor: string | null
  source: string | null
  dealId: string | null
  createdAt: Date
  updatedAt: Date
  deletedAt: Date | null
  custom?: Record<string, unknown>
} & InteractionRestoreDetails

const CUSTOM_FIELD_BATCH_SIZE = 500

export async function loadInteractionSnapshots(
  em: EntityManager,
  entity: CustomerEntity,
  includeRestoreDetails = false,
): Promise<InteractionSnapshot[]> {
  const scope = { tenantId: entity.tenantId, organizationId: entity.organizationId }
  const interactions = await findWithDecryption(
    em,
    CustomerInteraction,
    { entity, ...scope },
    { orderBy: { createdAt: 'asc' } },
    scope,
  )
  const snapshots: InteractionSnapshot[] = []
  for (let offset = 0; offset < interactions.length; offset += CUSTOM_FIELD_BATCH_SIZE) {
    const batch = interactions.slice(offset, offset + CUSTOM_FIELD_BATCH_SIZE)
    const recordIds = batch.map(({ id }) => id)
    const values = await loadCustomFieldValues({
      em,
      entityId: E.customers.customer_interaction,
      recordIds,
      tenantIdByRecord: Object.fromEntries(recordIds.map((id) => [id, scope.tenantId])),
      organizationIdByRecord: Object.fromEntries(recordIds.map((id) => [id, scope.organizationId])),
      tenantFallbacks: [scope.tenantId],
    })
    for (const interaction of batch) {
      const custom = Object.fromEntries(Object.entries(values[interaction.id] ?? {})
        .filter(([key]) => key.startsWith('cf_'))
        .map(([key, value]) => [key.slice(3), value]))
      snapshots.push({
        id: interaction.id,
        interactionType: interaction.interactionType,
        title: interaction.title ?? null,
        body: interaction.body ?? null,
        status: interaction.status,
        scheduledAt: interaction.scheduledAt ?? null,
        timezone: interaction.timezone ?? null,
        occurredAt: interaction.occurredAt ?? null,
        priority: interaction.priority ?? null,
        authorUserId: interaction.authorUserId ?? null,
        ownerUserId: interaction.ownerUserId ?? null,
        appearanceIcon: interaction.appearanceIcon ?? null,
        appearanceColor: interaction.appearanceColor ?? null,
        source: interaction.source ?? null,
        dealId: interaction.dealId ?? null,
        createdAt: interaction.createdAt,
        updatedAt: interaction.updatedAt,
        deletedAt: interaction.deletedAt ?? null,
        ...(includeRestoreDetails ? captureInteractionRestoreDetails(interaction) : {}),
        custom,
      })
    }
  }
  return snapshots
}
