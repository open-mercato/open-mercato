import { loadCustomFieldSnapshot } from '@open-mercato/shared/lib/commands/customFieldSnapshots'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { OrganizationHierarchyService } from '@open-mercato/shared/lib/auth/principal-service'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  CustomerEntity,
  CustomerInteraction,
  type CustomerInteractionMeetingDetails,
} from '../data/entities'
import { calendarEventBaseKindSchema } from '../calendar-event-types'
import { resolveCatalogEventType, resolveScopedCalendarEventTypes } from './calendar/eventTypeResolver'
import { canonicalCalendarTimezone } from './calendar/timezone'
import { listGrantsForViewerOnPerson, listSharedChannelIds } from './conversationShares'
import { isEmailHiddenFrom } from './visibilityFilter'

export type StoredSyncedParticipant = {
  userId?: string
  name?: string
  email?: string
  status?: string
  role?: string
  rsvpStatus?: string
}

export type StoredSyncedLinkedEntity = {
  id: string
  type: string
  label: string
}

export type StoredSyncedGuestPermissions = {
  canInviteOthers?: boolean
  canModify?: boolean
  canSeeList?: boolean
}

/**
 * Complete user-editable surface of a `CustomerInteraction` used by the calendar
 * sync watermark / effectively-pristine hash. Any user edit to any field here
 * changes the canonical representation.
 */
export type StoredSyncedFields = {
  interactionType: string
  title: string | null
  body: string | null
  status: string
  scheduledAt: string | null
  occurredAt: string | null
  durationMinutes: number | null
  allDay: boolean | null
  timezone: string | null
  location: string | null
  meetingUrl: string | null
  meetingProvider: string | null
  meetingDetails: CustomerInteractionMeetingDetails | null
  participants: StoredSyncedParticipant[] | null
  linkedEntities: StoredSyncedLinkedEntity[] | null
  entityId: string | null
  dealId: string | null
  ownerUserId: string | null
  visibility: string | null
  priority: number | null
  recurrenceRule: string | null
  recurrenceEnd: string | null
  reminderMinutes: number | null
  guestPermissions: StoredSyncedGuestPermissions | null
  customValues: Record<string, unknown> | null
}

export type StoredSyncedFieldsInput = {
  interactionType?: string | null
  title?: string | null
  body?: string | null
  status?: string | null
  scheduledAt?: Date | string | null
  occurredAt?: Date | string | null
  durationMinutes?: number | null
  allDay?: boolean | null
  timezone?: string | null
  location?: string | null
  meetingUrl?: string | null
  meetingProvider?: string | null
  meetingDetails?: CustomerInteractionMeetingDetails | null
  participants?: StoredSyncedParticipant[] | null
  linkedEntities?: Array<{ id: string; type: string; label: string }> | null
  entityId?: string | null
  entity?: { id?: string | null } | string | null
  dealId?: string | null
  ownerUserId?: string | null
  visibility?: string | null
  priority?: number | null
  recurrenceRule?: string | null
  recurrenceEnd?: Date | string | null
  reminderMinutes?: number | null
  guestPermissions?: { canInviteOthers?: boolean; canModify?: boolean; canSeeList?: boolean } | null
  customValues?: Record<string, unknown> | null
}

export type DescribeInteractionForUserInput = {
  interactionId: string
  userId: string | null
  tenantId: string
  organizationId: string
}

export type DescribeInteractionForUserResult = {
  visible: boolean
  baseKind: string | null
}

export interface CustomerInteractionAccess {
  resolveCustomerLinks?(input: { tenantId: string; organizationId: string; ids: string[] }): Promise<StoredSyncedLinkedEntity[]>
  readSyncSnapshot?(input: {
    interactionId: string
    tenantId: string
    organizationId: string
    includeDeleted?: boolean
    em?: EntityManager
  }): Promise<(StoredSyncedFieldsInput & { id: string; updatedAt: Date; deletedAt?: Date | null }) | null>
  resolvePersonLabels(input: { tenantId: string; organizationId: string; personIds: string[] }): Promise<Record<string, string>>
  describeForUser(input: DescribeInteractionForUserInput): Promise<DescribeInteractionForUserResult>
  toStoredSyncedFields(rowAndChanges: StoredSyncedFieldsInput): StoredSyncedFields
}

function normalizeOptionalString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  return value.trim()
}

function normalizeIsoDate(value: Date | string | null | undefined): string | null {
  if (value == null) return null
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString()
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) return null
    const parsed = new Date(trimmed)
    return Number.isNaN(parsed.getTime()) ? trimmed : parsed.toISOString()
  }
  return null
}

function normalizeMeetingDetails(
  value: CustomerInteractionMeetingDetails | null | undefined,
): CustomerInteractionMeetingDetails | null {
  if (!value || typeof value !== 'object') return null
  const out: CustomerInteractionMeetingDetails = {}
  if (typeof value.conferenceId === 'string') out.conferenceId = value.conferenceId.trim()
  if (Array.isArray(value.entryPoints)) {
    out.entryPoints = value.entryPoints.map((entry) => {
      const normalized: NonNullable<CustomerInteractionMeetingDetails['entryPoints']>[number] = {
        type: entry.type,
        uri: typeof entry.uri === 'string' ? entry.uri.trim() : '',
      }
      if (typeof entry.label === 'string') normalized.label = entry.label.trim()
      if (typeof entry.pin === 'string') normalized.pin = entry.pin.trim()
      if (typeof entry.regionCode === 'string') normalized.regionCode = entry.regionCode.trim()
      return normalized
    })
  }
  if (typeof value.notes === 'string') out.notes = value.notes.trim()
  return out
}

function normalizeParticipants(
  value: StoredSyncedFieldsInput['participants'],
): StoredSyncedParticipant[] | null {
  if (!Array.isArray(value)) return null
  return value.map((entry) => {
    const out: StoredSyncedParticipant = {}
    if (typeof entry.userId === 'string' && entry.userId.trim()) out.userId = entry.userId.trim()
    if (typeof entry.name === 'string') out.name = entry.name.trim()
    if (typeof entry.email === 'string') out.email = entry.email.trim()
    if (typeof entry.status === 'string') out.status = entry.status.trim()
    if (typeof entry.role === 'string') out.role = entry.role
    if (typeof entry.rsvpStatus === 'string') out.rsvpStatus = entry.rsvpStatus
    return out
  })
}

function normalizeLinkedEntities(
  value: StoredSyncedFieldsInput['linkedEntities'],
): StoredSyncedLinkedEntity[] | null {
  if (!Array.isArray(value)) return null
  return value.map((entry) => ({
    id: entry.id,
    type: entry.type,
    label: typeof entry.label === 'string' ? entry.label.trim() : '',
  }))
}

function normalizeGuestPermissions(
  value: StoredSyncedFieldsInput['guestPermissions'],
): StoredSyncedGuestPermissions | null {
  if (!value || typeof value !== 'object') return null
  const out: StoredSyncedGuestPermissions = {}
  if (typeof value.canInviteOthers === 'boolean') out.canInviteOthers = value.canInviteOthers
  if (typeof value.canModify === 'boolean') out.canModify = value.canModify
  if (typeof value.canSeeList === 'boolean') out.canSeeList = value.canSeeList
  return out
}

function normalizeCustomValues(
  value: Record<string, unknown> | null | undefined,
): Record<string, unknown> | null {
  if (!value || typeof value !== 'object') return null
  const entries = Object.entries(value)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b))
  if (entries.length === 0) return null
  return Object.fromEntries(entries)
}

function extractEntityId(input: StoredSyncedFieldsInput): string | null {
  if (input.entityId !== undefined) {
    return typeof input.entityId === 'string' && input.entityId.trim() ? input.entityId.trim().toLowerCase() : null
  }
  if (typeof input.entity === 'string') {
    return input.entity.trim() ? input.entity.trim().toLowerCase() : null
  }
  if (input.entity && typeof input.entity === 'object' && typeof input.entity.id === 'string') {
    return input.entity.id.trim() ? input.entity.id.trim().toLowerCase() : null
  }
  return null
}

/**
 * Pure normalization mirroring interaction validators & command persistence
 * (string trims, `canonicalCalendarTimezone`, canonical participant/linked shapes,
 * sorted custom values). No database access.
 */
export function toStoredSyncedFields(rowAndChanges: StoredSyncedFieldsInput): StoredSyncedFields {
  return {
    interactionType: typeof rowAndChanges.interactionType === 'string' ? rowAndChanges.interactionType.trim() : '',
    title: normalizeOptionalString(rowAndChanges.title),
    body: normalizeOptionalString(rowAndChanges.body),
    status: typeof rowAndChanges.status === 'string' && rowAndChanges.status.length > 0 ? rowAndChanges.status : 'planned',
    scheduledAt: normalizeIsoDate(rowAndChanges.scheduledAt),
    occurredAt: normalizeIsoDate(rowAndChanges.occurredAt),
    durationMinutes: typeof rowAndChanges.durationMinutes === 'number' ? rowAndChanges.durationMinutes : null,
    allDay: typeof rowAndChanges.allDay === 'boolean' ? rowAndChanges.allDay : null,
    timezone: canonicalCalendarTimezone(rowAndChanges.timezone) ?? null,
    location: normalizeOptionalString(rowAndChanges.location),
    meetingUrl: normalizeOptionalString(rowAndChanges.meetingUrl),
    meetingProvider: normalizeOptionalString(rowAndChanges.meetingProvider),
    meetingDetails: normalizeMeetingDetails(rowAndChanges.meetingDetails),
    participants: normalizeParticipants(rowAndChanges.participants),
    linkedEntities: normalizeLinkedEntities(rowAndChanges.linkedEntities),
    entityId: extractEntityId(rowAndChanges),
    dealId: typeof rowAndChanges.dealId === 'string' && rowAndChanges.dealId.trim() ? rowAndChanges.dealId.trim() : null,
    ownerUserId: typeof rowAndChanges.ownerUserId === 'string' && rowAndChanges.ownerUserId.trim() ? rowAndChanges.ownerUserId.trim() : null,
    visibility: normalizeOptionalString(rowAndChanges.visibility),
    priority: typeof rowAndChanges.priority === 'number' ? rowAndChanges.priority : null,
    recurrenceRule: normalizeOptionalString(rowAndChanges.recurrenceRule),
    recurrenceEnd: normalizeIsoDate(rowAndChanges.recurrenceEnd),
    reminderMinutes: typeof rowAndChanges.reminderMinutes === 'number' ? rowAndChanges.reminderMinutes : null,
    guestPermissions: normalizeGuestPermissions(rowAndChanges.guestPermissions),
    customValues: normalizeCustomValues(rowAndChanges.customValues),
  }
}

export function createCustomerInteractionAccess(
  em: EntityManager,
  hierarchy?: OrganizationHierarchyService | null,
  canRead?: (input: DescribeInteractionForUserInput) => Promise<boolean>,
): CustomerInteractionAccess {
  return {
    async resolveCustomerLinks({ tenantId, organizationId, ids }) {
      if (!tenantId || !organizationId || !ids.length) return []
      const scope = { tenantId, organizationId }
      const customers = await findWithDecryption(em, CustomerEntity,
        { ...scope, id: { $in: Array.from(new Set(ids)) }, kind: { $in: ['person', 'company'] }, deletedAt: null },
        { fields: ['id', 'kind', 'displayName'] }, scope)
      return customers.map(({ id, kind, displayName }) => ({ id, type: kind, label: displayName.trim().slice(0, 500) }))
    },
    async readSyncSnapshot({ interactionId, tenantId, organizationId, includeDeleted, em: transaction }) {
      if (!interactionId || !tenantId || !organizationId) return null
      const target = transaction ?? em.fork()
      const scope = { tenantId, organizationId }
      // A caller may have already loaded this record before acquiring the interaction lock.
      const row = await findOneWithDecryption(target, CustomerInteraction, {
        ...scope, id: interactionId, ...(!includeDeleted ? { deletedAt: null } : {}),
      }, { refresh: true }, scope)
      if (!row) return null
      const customValues = await loadCustomFieldSnapshot(target, {
        ...scope, entityId: 'customers:customer_interaction', recordId: interactionId,
      })
      return {
        id: row.id, updatedAt: row.updatedAt, deletedAt: row.deletedAt,
        entityId: typeof row.entity === 'string' ? row.entity : row.entity?.id ?? null,
        interactionType: row.interactionType, title: row.title, body: row.body, status: row.status,
        scheduledAt: row.scheduledAt, occurredAt: row.occurredAt, durationMinutes: row.durationMinutes,
        allDay: row.allDay, timezone: row.timezone, location: row.location,
        meetingUrl: row.meetingUrl, meetingProvider: row.meetingProvider, meetingDetails: row.meetingDetails,
        participants: row.participants, linkedEntities: row.linkedEntities, dealId: row.dealId,
        ownerUserId: row.ownerUserId, visibility: row.visibility, priority: row.priority,
        recurrenceRule: row.recurrenceRule, recurrenceEnd: row.recurrenceEnd,
        reminderMinutes: row.reminderMinutes, guestPermissions: row.guestPermissions, customValues,
      }
    },
    async resolvePersonLabels({ tenantId, organizationId, personIds }) {
      if (!tenantId || !organizationId || !personIds.length) return {}
      const scope = { tenantId, organizationId }
      const people = await findWithDecryption(
        em,
        CustomerEntity,
        { ...scope, id: { $in: Array.from(new Set(personIds)) }, kind: 'person', deletedAt: null },
        { fields: ['id', 'displayName'] },
        scope,
      )
      return Object.fromEntries(people.map(person => [person.id, person.displayName.trim().slice(0, 500)]))
    },
    async describeForUser(input) {
      if (canRead && !await canRead(input)) return { visible: false, baseKind: null }
      const scope = { tenantId: input.tenantId, organizationId: input.organizationId }
      const interaction = await findOneWithDecryption(
        em,
        CustomerInteraction,
        {
          id: input.interactionId,
          tenantId: input.tenantId,
          organizationId: input.organizationId,
          deletedAt: null,
        },
        undefined,
        scope,
      )
      if (!interaction) {
        return { visible: false, baseKind: null }
      }

      const personEntityId = typeof interaction.entity === 'string'
        ? interaction.entity
        : interaction.entity?.id ?? null

      const baseVisibility = {
        interactionType: interaction.interactionType,
        visibility: interaction.visibility,
        authorUserId: interaction.authorUserId,
        currentUserId: input.userId,
        personEntityId,
        channelId: interaction.channelId,
      }
      if (isEmailHiddenFrom(baseVisibility)) {
        const [sharedConversations, sharedChannelIds] = await Promise.all([
          personEntityId
            ? listGrantsForViewerOnPerson(em, scope, input.userId, personEntityId)
            : Promise.resolve([]),
          listSharedChannelIds(em, scope, input.userId),
        ])
        if (isEmailHiddenFrom({ ...baseVisibility, sharedConversations, sharedChannelIds })) {
          return { visible: false, baseKind: null }
        }
      }

      let baseKind: string | null = null
      try {
        const ancestors = hierarchy
          ? await hierarchy.resolveAncestorIds({ tenantId: input.tenantId, organizationId: input.organizationId })
          : []
        const readableOrganizationIds = ancestors === null
          ? [input.organizationId]
          : [input.organizationId, ...ancestors.slice().reverse()]
        const catalog = await resolveScopedCalendarEventTypes({
          em,
          tenantId: input.tenantId,
          organizationId: input.organizationId,
          readableOrganizationIds,
        })
        const resolved = resolveCatalogEventType(catalog, interaction.interactionType, { includeHistorical: true })
        baseKind = resolved?.behavior.baseKind ?? null
      } catch {
        const parsedBase = calendarEventBaseKindSchema.safeParse(interaction.interactionType)
        baseKind = parsedBase.success ? parsedBase.data : null
      }

      if (!baseKind) {
        const parsedBase = calendarEventBaseKindSchema.safeParse(interaction.interactionType)
        baseKind = parsedBase.success ? parsedBase.data : null
      }

      return { visible: true, baseKind }
    },

    toStoredSyncedFields,
  }
}
