import { sanitizeExternalHttpUrl } from './external-url'
import { resolvePersonLinks } from './person-links'
import { findOneExternalEventForLink, findExternalEventsForLink } from './external-event-reads'
import { randomUUID } from 'node:crypto'
import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  CalendarConnection,
  CalendarEventLink,
  CalendarExternalEvent,
  CalendarInteractionStatus,
  CalendarSyncSettings,
  type CalendarExternalAttendee,
  type CalendarExternalEventKind,
} from '../data/entities'
import { readCalendarSyncConfig } from './config'
import {
  arraysEqualSorted,
  attendeeLookupCandidates,
  computeEventContentHash,
  computeIdempotencyKey,
  computeSyntheticIcalUid,
  computeSyncedFieldsHash,
  extractEmailDomain,
  extractRecurrenceEnd,
  hashAttendeeEmail,
  normalizeEventDescription,
  sanitizeConferenceData,
} from './content-hash'
import {
  clearOrphanInteractionStatus,
  demoteInteractionToExternal,
  mergeUidCollision,
  type DemotionDeps,
  type HubCommandRunner,
  type HubEventEmitter,
  type HubInteractionReader,
  type HubQueueDispatcher,
} from './demotion'
import {
  addSiblingParticipants,
  comparePrimaryRank,
  handoverPrimary,
  isEffectivelyPristine,
  isEligiblePrimaryLink,
  isUidStartCollision,
  mergePersonLinks,
  linkMatchesInteractionMeetingKey,
  recoverPendingWriteMarker,
  selectBestPrimaryCandidate,
  swapPrimaryTwoPhase,
  upsertInteractionStatus,
  type InteractionSnapshotRow,
} from './interaction-status'
import { runHubReadCommittedTx } from './lifecycle'
import {
  acquireInteractionLock,
  acquireMeetingLock,
  acquireMeetingLocksOrdered,
  assertReadCommitted,
  CalendarHubConflictError,
  checkHubFence,
  type HubFenceSpec,
} from './meeting-locks'
import {
  minimalCancelledEventSchema,
  normalizedCalendarEventSchema,
  type MinimalCancelledEvent,
  type NormalizedCalendarAttendee,
  type NormalizedCalendarEvent,
} from './provider/types'

export type PersonEmailMatch = {
  email: string
  personId: string
  displayName?: string | null
}

export type PersonEmailMatcherService = {
  matchPeopleByEmails(input: {
    emails: string[]
    tenantId: string
    organizationId: string
  }): Promise<Map<string, string> | Record<string, string> | PersonEmailMatch[]>
}

export type AutoCreatePeopleHandler = (input: {
  tenantId: string
  organizationId: string
  providerKey: string
  eligibleAttendees: NormalizedCalendarAttendee[]
}) => Promise<string[]>

export type ApplyEventDeps = {
  em: EntityManager
  commands: HubCommandRunner
  interactions: HubInteractionReader
  personMatcher?: PersonEmailMatcherService | null
  autoCreatePeople?: AutoCreatePeopleHandler
  events?: HubEventEmitter
  queues: HubQueueDispatcher
  now?: () => Date
}

export type ApplyEventInput = {
  connection: CalendarConnection
  rawEvent: unknown
  fromDeletedIds?: boolean
  runMode: 'incremental' | 'full'
  fence?: HubFenceSpec
  lookbackCutoff?: Date
}

export type ApplyEventOutcome = {
  action:
    | 'skipped'
    | 'adopted'
    | 'echo_skipped'
    | 'created_interaction'
    | 'attached'
    | 'updated_interaction'
    | 'cancelled_interaction'
    | 'restored_interaction'
    | 'unlinked_attendee'
    | 'demoted'
    | 'privacy_kept'
    | 'external_upserted'
    | 'external_deleted'
    | 'conflict_kept_crm'
    | 'gone_unlinked'
  linkId?: string
  interactionId?: string | null
  skipReason?: string
}

function parseIsoDate(raw: string): Date {
  const d = new Date(raw)
  return Number.isNaN(d.getTime()) ? new Date() : d
}

function isEventOrganizer(event: NormalizedCalendarEvent): boolean {
  if (event.organizer?.self) return true
  return event.attendees.some((a) => a.self && a.organizer)
}

function isUniqueConstraintError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const e = err as { code?: unknown; cause?: { code?: unknown } }
  return e.code === '23505' || e.cause?.code === '23505'
}

function normalizeMatchResult(
  raw: Map<string, string> | Record<string, string> | PersonEmailMatch[] | null | undefined,
): Map<string, string> {
  const out = new Map<string, string>()
  if (!raw) return out
  if (raw instanceof Map) {
    for (const [email, personId] of raw.entries()) {
      if (email && personId) out.set(email.trim().toLowerCase(), personId)
    }
    return out
  }
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (item?.email && item?.personId) {
        out.set(item.email.trim().toLowerCase(), item.personId)
      }
    }
    return out
  }
  for (const [email, personId] of Object.entries(raw)) {
    if (email && personId) out.set(email.trim().toLowerCase(), personId)
  }
  return out
}

export function getEligibleAttendees(
  attendees: readonly NormalizedCalendarAttendee[],
  excludedDomains?: readonly string[],
): NormalizedCalendarAttendee[] {
  const excludedSet = new Set((excludedDomains ?? []).map((d) => d.trim().toLowerCase()))
  const seen = new Set<string>()
  const result: NormalizedCalendarAttendee[] = []
  for (const att of attendees) {
    if (att.resource || att.self) continue
    const email = att.email?.trim().toLowerCase()
    if (!email || !email.includes('@')) continue
    if (seen.has(email)) continue
    if (excludedSet.size > 0) {
      const domain = extractEmailDomain(email)
      if (domain && excludedSet.has(domain)) continue
    }
    seen.add(email)
    result.push({ ...att, email })
  }
  return result
}

export function buildAttendeeHashes(attendees: readonly NormalizedCalendarAttendee[]): string[] {
  const hashes = new Set<string>()
  for (const att of attendees) {
    if (att.resource || att.self) continue
    const email = att.email?.trim().toLowerCase()
    if (!email || !email.includes('@')) continue
    hashes.add(hashAttendeeEmail(email))
  }
  return [...hashes].sort((first, second) => (first < second ? -1 : first > second ? 1 : 0))
}

function buildExternalAttendees(attendees: readonly NormalizedCalendarAttendee[]): CalendarExternalAttendee[] {
  return attendees.map((a) => ({
    email: a.email.trim().toLowerCase(),
    name: a.name ?? null,
    status: a.status,
    isOrganizer: Boolean(a.organizer),
    isResource: Boolean(a.resource),
  }))
}

function computeDurationMinutes(start: Date, end: Date): number {
  const diffMs = Math.max(0, end.getTime() - start.getTime())
  return Math.max(1, Math.round(diffMs / 60_000))
}

function attendeeParticipant(attendee: NormalizedCalendarAttendee) {
  return {
    email: attendee.email.trim().toLowerCase(),
    name: attendee.name?.trim().slice(0, 200) || undefined,
    role: attendee.organizer ? 'organizer' : 'attendee',
    rsvpStatus: attendee.status,
  }
}

function mapInteractionFieldsFromEvent(
  event: NormalizedCalendarEvent,
  connection: CalendarConnection,
  people: Awaited<ReturnType<typeof resolvePersonLinks>>,
  userId: string,
  now: Date,
): Record<string, unknown> {
  const startDate = parseIsoDate(event.start)
  const endDate = parseIsoDate(event.end)
  const conference = sanitizeConferenceData(event)
  const ended = endDate.getTime() < now.getTime()
  const initialStatus =
    event.status === 'cancelled' ? 'canceled' : ended ? 'done' : 'planned'

  const participants: Array<Record<string, unknown>> = event.attendees
    .filter((a) => !a.resource)
    .map((a) => ({
      ...attendeeParticipant(a),
      ...(a.self ? { userId } : {}),
    }))

  const hasSelf = participants.some((p) => p.userId === userId)
  if (!hasSelf) {
    participants.push({
      userId,
      role: isEventOrganizer(event) ? 'organizer' : 'attendee',
      rsvpStatus: 'accepted',
    })
  }

  const primaryEntityId = people[0].id
  const linkedEntities = people.slice(1)
  const rrule = event.recurrence?.find((line) => /^RRULE:/i.test(line)) ?? event.recurrence?.[0] ?? null
  const recurrenceEnd = extractRecurrenceEnd(event.recurrence)

  return {
    entityId: primaryEntityId,
    linkedEntities,
    interactionType: connection.importInteractionType || 'meeting',
    title: event.title?.trim().slice(0, 500) || null,
    body: normalizeEventDescription(event.description)?.slice(0, 10000) ?? null,
    bodyFormat: 'text',
    status: initialStatus,
    scheduledAt: startDate.toISOString(),
    ...(initialStatus === 'done' ? { occurredAt: startDate.toISOString() } : {}),
    durationMinutes: computeDurationMinutes(startDate, endDate),
    allDay: event.allDay,
    timezone: event.timezone ?? null,
    location: event.location ? event.location.trim().slice(0, 500) : null,
    meetingUrl: conference.meetingUrl,
    meetingProvider: conference.meetingProvider,
    meetingDetails: conference.meetingDetails,
    participants,
    ownerUserId: userId,
    visibility: 'team',
    source: `calendar_sync:${connection.providerKey}`,
    ...(rrule ? { recurrenceRule: rrule.replace(/^RRULE:/i, '') } : {}),
    ...(recurrenceEnd ? { recurrenceEnd: recurrenceEnd.toISOString() } : {}),
    syncOrigin: 'calendar_sync',
  }
}

function mergeUserParticipant(
  existingParticipants: Array<Record<string, unknown>> | null | undefined,
  userId: string,
  event: NormalizedCalendarEvent,
): { participants: Array<Record<string, unknown>>; changed: boolean } {
  const list = Array.isArray(existingParticipants)
    ? existingParticipants.map((p) => ({ ...p }))
    : []
  const selfAtt = event.attendees.find((a) => a.self)
  const rsvpStatus = selfAtt?.status ?? 'accepted'
  const role = isEventOrganizer(event) ? 'organizer' : 'attendee'
  const selfEmail = selfAtt?.email.trim().toLowerCase()
  let idx = list.findIndex((participant) => participant.userId === userId)
  if (idx === -1 && selfEmail) {
    idx = list.findIndex((participant) => !participant.userId && typeof participant.email === 'string' &&
      participant.email.trim().toLowerCase() === selfEmail)
  }
  if (idx === -1) {
    list.push({
      userId,
      ...(selfAtt?.email ? { email: selfAtt.email.trim().toLowerCase() } : {}),
      ...(selfAtt?.name ? { name: selfAtt.name.slice(0, 200) } : {}),
      role,
      rsvpStatus,
    })
    return { participants: list, changed: true }
  }
  const current = list[idx]
  const missingEmail = selfEmail && !current.email
  if (!missingEmail && current.userId === userId && current.rsvpStatus === rsvpStatus && current.role === role) {
    return { participants: list, changed: false }
  }
  list[idx] = { ...current, userId, role, rsvpStatus, ...(missingEmail ? { email: selfEmail } : {}) }
  return { participants: list, changed: true }
}

function reconcilePrimaryParticipants(
  row: InteractionSnapshotRow,
  userId: string,
  event: NormalizedCalendarEvent,
  previousHashes: readonly string[],
) {
  const { participants } = mergeUserParticipant(row.participants, userId, event)
  const managed = new Set(previousHashes)
  const incoming = new Map(getEligibleAttendees(event.attendees).map((guest) => [guest.email, guest]))
  const userEmails = new Set<string>()
  for (const participant of participants) {
    if (participant.userId && typeof participant.email === 'string') {
      userEmails.add(participant.email.trim().toLowerCase())
    }
  }
  const result: Array<Record<string, unknown>> = []
  for (const participant of participants) {
    if (participant.userId || typeof participant.email !== 'string') {
      result.push(participant)
      continue
    }
    const email = participant.email.trim().toLowerCase()
    if (userEmails.has(email)) continue
    const guest = incoming.get(email)
    if (guest) {
      result.push({ ...participant, ...attendeeParticipant(guest) })
      incoming.delete(email)
    } else if (!attendeeLookupCandidates(email).some((hash) => managed.has(hash))) {
      result.push(participant)
    }
  }
  for (const [email, guest] of incoming) {
    if (!userEmails.has(email)) result.push(attendeeParticipant(guest))
  }
  return result
}

function participantPatch(row: InteractionSnapshotRow, userId: string, event: NormalizedCalendarEvent) {
  const merged = mergeUserParticipant(row.participants, userId, event)
  return merged.changed ? { participants: merged.participants } : null
}

function buildExternalKind(event: NormalizedCalendarEvent): CalendarExternalEventKind {
  if (event.kind === 'focus_time') return 'focus_time'
  if (event.kind === 'out_of_office') return 'out_of_office'
  const otherAttendees = event.attendees.filter((a) => !a.resource && !a.self)
  return otherAttendees.length > 0 ? 'meeting' : 'event'
}

async function upsertExternalEventRow(
  trx: EntityManager,
  link: CalendarEventLink,
  connection: CalendarConnection,
  event: NormalizedCalendarEvent,
): Promise<CalendarExternalEvent> {
  const startDate = parseIsoDate(event.start)
  const endDate = parseIsoDate(event.end)
  const conference = sanitizeConferenceData(event)
  const attendees = buildExternalAttendees(event.attendees)
  let ext = await findOneExternalEventForLink(trx, link)
  if (!ext) {
    ext = trx.create(CalendarExternalEvent, {
      tenantId: connection.tenantId,
      organizationId: connection.organizationId!,
      link,
      connectionId: connection.id,
      ownerUserId: connection.userId,
      providerKey: connection.providerKey,
      kind: buildExternalKind(event),
      isPrivate: event.isPrivate,
      isBusy: event.isBusy,
      allDay: event.allDay,
      startsAt: startDate,
      endsAt: endDate,
      timezone: event.timezone ?? null,
      title: event.title?.trim() ?? null,
      description: normalizeEventDescription(event.description),
      location: event.location ? event.location.trim().slice(0, 500) : null,
      meetingUrl: conference.meetingUrl,
      meetingProvider: conference.meetingProvider,
      meetingDetails: conference.meetingDetails,
      organizerEmail: event.organizer?.email ?? null,
      attendees,
      attendeeCount: attendees.filter((a) => !a.isResource).length,
      htmlLink: sanitizeExternalHttpUrl(event.htmlLink),
    })
    trx.persist(ext)
  } else {
    ext.kind = buildExternalKind(event)
    ext.isPrivate = event.isPrivate
    ext.isBusy = event.isBusy
    ext.allDay = event.allDay
    ext.startsAt = startDate
    ext.endsAt = endDate
    ext.timezone = event.timezone ?? null
    ext.title = event.title?.trim() ?? null
    ext.description = normalizeEventDescription(event.description)
    ext.location = event.location ? event.location.trim().slice(0, 500) : null
    ext.meetingUrl = conference.meetingUrl
    ext.meetingProvider = conference.meetingProvider
    ext.meetingDetails = conference.meetingDetails
    ext.organizerEmail = event.organizer?.email ?? null
    ext.attendees = attendees
    ext.attendeeCount = attendees.filter((a) => !a.isResource).length
    ext.htmlLink = sanitizeExternalHttpUrl(event.htmlLink)
    ext.updatedAt = new Date()
  }
  await trx.flush()
  return ext
}

class SharingRevokedDuringPromotionError extends Error {
  constructor(message = '[internal] Automatic promotion aborted because sharing was disabled or event became private/inactive') {
    super(message)
    this.name = 'SharingRevokedDuringPromotionError'
  }
}

async function isConnectionSharingEnabledLive(
  trx: EntityManager,
  connection: CalendarConnection,
  fence?: HubFenceSpec,
  options?: { lockMode?: LockMode },
): Promise<boolean> {
  if (!connection.organizationId) return false
  if (fence) {
    const fenced = await checkHubFence(trx, fence)
    const live = options?.lockMode
      ? await trx.findOne(
          CalendarConnection,
          {
            id: connection.id,
            tenantId: connection.tenantId,
            organizationId: connection.organizationId,
            deletedAt: null,
          },
          { lockMode: options.lockMode, refresh: true },
        )
      : fenced.connection
    if (!live) return false
    return (
      live.deletedAt == null &&
      live.organizationId === connection.organizationId &&
      live.status === 'active' &&
      live.shareEventDetails === true
    )
  }
  const live = await trx.findOne(
    CalendarConnection,
    {
      id: connection.id,
      tenantId: connection.tenantId,
      organizationId: connection.organizationId,
      deletedAt: null,
    },
    options?.lockMode ? { lockMode: options.lockMode, refresh: true } : undefined,
  )
  if (!live) return false
  return live.deletedAt == null && live.status === 'active' && live.shareEventDetails === true
}

function toDemotionDeps(deps: ApplyEventDeps): DemotionDeps {
  return {
    em: deps.em,
    commands: deps.commands,
    interactions: deps.interactions,
    events: deps.events,
    queues: deps.queues,
    now: deps.now,
  }
}

export async function applyNormalizedEvent(
  deps: ApplyEventDeps,
  input: ApplyEventInput,
): Promise<ApplyEventOutcome> {
  const now = (deps.now ?? (() => new Date()))()
  const config = readCalendarSyncConfig()
  const { connection, runMode, fence } = input

  if (!connection.organizationId) {
    return { action: 'skipped', skipReason: 'organization_required' }
  }
  const organizationId = connection.organizationId

  const fullParsed = normalizedCalendarEventSchema.safeParse(input.rawEvent)
  if (!fullParsed.success) {
    const minParsed = minimalCancelledEventSchema.safeParse(input.rawEvent)
    if (!minParsed.success) {
      throw fullParsed.error
    }
    return applyMinimalCancelledEvent(deps, {
      connection,
      event: minParsed.data,
      fromDeletedIds: input.fromDeletedIds,
      fence,
      now,
    })
  }
  const event = fullParsed.data
  const startDate = parseIsoDate(event.start)
  const endDate = parseIsoDate(event.end)
  const updatedAtDate = parseIsoDate(event.updatedAt)
  const organizerFlag = isEventOrganizer(event)

  // 1. Skip unsupported event kinds
  if (event.kind === 'working_location' || event.kind === 'birthday' || event.kind === 'other') {
    const linkId = await recordSkippedLink(deps.em, connection, event, 'event_type', fence, now)
    return { action: 'skipped', linkId, skipReason: 'event_type' }
  }

  // 2. ADOPT check: own CRM push seen by inbound before outbound committed identity
  if (!event.seriesExternalId) {
    const adopted = await tryAdoptOwnPush(deps, { connection, event, updatedAtDate, fence, now })
    if (adopted) return adopted
  }

  // 3. Skip provider-owned series master
  if (event.isSeriesMaster) {
    const existingMaster = await deps.em.fork().findOne(CalendarEventLink, {
      connection: connection.id,
      externalEventId: event.externalId,
      deletedAt: null,
    })
    if (!existingMaster || existingMaster.origin !== 'crm') {
      const linkId = await recordSkippedLink(deps.em, connection, event, 'series_master', fence, now)
      return { action: 'skipped', linkId, skipReason: 'series_master' }
    }
  }

  // 4. Lookback check
  const lookbackCutoff =
    input.lookbackCutoff ??
    new Date(now.getTime() - config.importLookbackDays * 24 * 60 * 60 * 1000)
  const recurrenceEnd = extractRecurrenceEnd(event.recurrence)
  const effectiveEnd = event.isSeriesMaster && recurrenceEnd ? recurrenceEnd : endDate
  if (effectiveEnd.getTime() < lookbackCutoff.getTime()) {
    const linkId = await recordSkippedLink(deps.em, connection, event, 'before_lookback', fence, now)
    return { action: 'skipped', linkId, skipReason: 'before_lookback' }
  }

  const contentHash = computeEventContentHash(event)
  const attendeeHashes = buildAttendeeHashes(event.attendees)
  let resolvedIcalUid =
    event.icalUid && event.icalUid.trim().length > 0
      ? event.icalUid.trim()
      : computeSyntheticIcalUid(connection.providerKey, connection.id, event.externalId)
  const instanceKey = event.instanceKey ?? ''

  const existingLink = await deps.em.fork().findOne(CalendarEventLink, {
    connection: connection.id,
    externalEventId: event.externalId,
    deletedAt: null,
  })

  if (existingLink?.state === 'promoting' || existingLink?.state === 'demoting') {
    return { action: 'skipped', linkId: existingLink.id, skipReason: existingLink.state }
  }
  if (existingLink && existingLink.state === 'deleting') {
    return { action: 'skipped', linkId: existingLink.id, skipReason: 'deleting' }
  }

  if (
    existingLink?.externalUpdatedAt &&
    updatedAtDate.getTime() < existingLink.externalUpdatedAt.getTime()
  ) {
    return { action: 'skipped', linkId: existingLink.id, skipReason: 'stale_version' }
  }

  // Echo skip (incremental only)
  if (
    runMode === 'incremental' &&
    existingLink &&
    existingLink.state === 'linked' &&
    existingLink.contentHash === contentHash &&
    existingLink.externalStatus === event.status
  ) {
    const liveOk = await isPlacementLiveAndConsistent(
      deps,
      existingLink,
      connection,
      organizationId,
      resolvedIcalUid,
      instanceKey,
    )
    if (liveOk) {
      await stampLinkSeen(deps.em, existingLink.id, fence, now)
      return {
        action: 'echo_skipped',
        linkId: existingLink.id,
        interactionId: existingLink.interactionId ?? null,
      }
    }
  }

  if (
    existingLink &&
    existingLink.placement === 'interaction' &&
    existingLink.interactionId &&
    existingLink.state === 'linked'
  ) {
    return applyUpdateToExistingInteractionLink(deps, {
      connection,
      link: existingLink,
      event,
      startDate,
      endDate,
      updatedAtDate,
      contentHash,
      attendeeHashes,
      fence,
      now,
    })
  }

  if (event.status === 'cancelled') {
    return handleExternalCancellation(deps, {
      connection,
      existingLink,
      event,
      updatedAtDate,
      resolvedIcalUid,
      instanceKey,
      attendeeHashes,
      fence,
      now,
    })
  }

  // 5. Shared-meeting lookup
  const sharedCheck = await findSharedInteractionTarget(deps.em, {
    tenantId: connection.tenantId,
    organizationId,
    connectionId: connection.id,
    icalUid: resolvedIcalUid,
    instanceKey,
    eventStart: startDate,
  })

  let uidCollisionError: string | null = null
  if (sharedCheck.uidCollision) {
    resolvedIcalUid = computeSyntheticIcalUid(connection.providerKey, connection.id, event.externalId)
    uidCollisionError = 'uid_collision'
  } else if (
    sharedCheck.targetInteractionId &&
    !event.isPrivate &&
    event.kind !== 'focus_time' &&
    event.kind !== 'out_of_office' &&
    connection.shareEventDetails === true
  ) {
    return attachToSharedInteraction(deps, {
      connection,
      existingLink,
      event,
      startDate,
      endDate,
      updatedAtDate,
      organizerFlag,
      targetInteractionId: sharedCheck.targetInteractionId,
      isSeriesAttach: sharedCheck.isSeriesAttach,
      icalUid: resolvedIcalUid,
      instanceKey,
      contentHash,
      attendeeHashes,
      fence,
      now,
    })
  }

  // 6. Focus time / out-of-office -> EXTERNAL
  if (event.kind === 'focus_time' || event.kind === 'out_of_office') {
    return placeExternal(deps, {
      connection,
      existingLink,
      event,
      startDate,
      updatedAtDate,
      organizerFlag,
      icalUid: resolvedIcalUid,
      instanceKey,
      contentHash,
      attendeeHashes,
      lastError: uidCollisionError,
      fence,
      now,
    })
  }

  // 7. Private event -> EXTERNAL
  if (event.isPrivate) {
    return placeExternal(deps, {
      connection,
      existingLink,
      event,
      startDate,
      updatedAtDate,
      organizerFlag,
      icalUid: resolvedIcalUid,
      instanceKey,
      contentHash,
      attendeeHashes,
      lastError: uidCollisionError,
      fence,
      now,
    })
  }

  // 7b. Sharing disabled on connection -> EXTERNAL (never auto-promote into team-visible interaction)
  if (connection.shareEventDetails !== true) {
    return placeExternal(deps, {
      connection,
      existingLink,
      event,
      startDate,
      updatedAtDate,
      organizerFlag,
      icalUid: resolvedIcalUid,
      instanceKey,
      contentHash,
      attendeeHashes,
      lastError: uidCollisionError,
      fence,
      now,
    })
  }

  // 8. Auto-promote suppression check
  if (
    existingLink?.autoPromoteSuppressedAt &&
    arraysEqualSorted(existingLink.autoPromoteSuppressedHashes, attendeeHashes)
  ) {
    return placeExternal(deps, {
      connection,
      existingLink,
      event,
      startDate,
      updatedAtDate,
      organizerFlag,
      icalUid: resolvedIcalUid,
      instanceKey,
      contentHash,
      attendeeHashes,
      lastError: uidCollisionError,
      fence,
      now,
    })
  }

  // Re-verify live DB sharing setting before matching/auto-creating people (guards mid-sync toggles)
  const liveSharingBeforeMatch = await isConnectionSharingEnabledLive(deps.em.fork(), connection)
  if (!liveSharingBeforeMatch) {
    return placeExternal(deps, {
      connection,
      existingLink,
      event,
      startDate,
      updatedAtDate,
      organizerFlag,
      icalUid: resolvedIcalUid,
      instanceKey,
      contentHash,
      attendeeHashes,
      lastError: uidCollisionError,
      fence,
      now,
    })
  }

  // 9. Match people by attendee email
  const allEligibleForMatch = getEligibleAttendees(event.attendees)
  let matchedPersonIds: string[] = []
  if (deps.personMatcher && allEligibleForMatch.length > 0) {
    const matched = normalizeMatchResult(
      await deps.personMatcher.matchPeopleByEmails({
        emails: allEligibleForMatch.map((a) => a.email),
        tenantId: connection.tenantId,
        organizationId,
      }),
    )
    matchedPersonIds = [...new Set([...matched.values()])]
  }

  let shouldAutoCreate = false
  let eligibleForAutoCreate: NormalizedCalendarAttendee[] = []
  if (matchedPersonIds.length === 0 && deps.autoCreatePeople) {
    const settings = await deps.em.fork().findOne(CalendarSyncSettings, {
      tenantId: connection.tenantId,
      organizationId,
      deletedAt: null,
    })
    if (settings?.autoCreateEnabled) {
      eligibleForAutoCreate = getEligibleAttendees(
        event.attendees,
        settings.autoCreateExcludedDomains,
      )
      if (
        eligibleForAutoCreate.length > 0 &&
        eligibleForAutoCreate.length <= settings.autoCreateMaxAttendees
      ) {
        shouldAutoCreate = true
      }
    }
  }

  if (matchedPersonIds.length === 0 && !shouldAutoCreate) {
    return placeExternal(deps, {
      connection,
      existingLink,
      event,
      startDate,
      updatedAtDate,
      organizerFlag,
      icalUid: resolvedIcalUid,
      instanceKey,
      contentHash,
      attendeeHashes,
      lastError: uidCollisionError,
      fence,
      now,
    })
  }

  // 10. Reserve-first primary link -> create interaction -> finalize
  const reservedInteractionId = randomUUID()
  let reservedLinkId: string | null = null
  let sharingBlocked = false

  try {
    reservedLinkId = await runHubReadCommittedTx(deps.em.fork(), async (trx) => {
      const sharingOk = await isConnectionSharingEnabledLive(trx, connection, fence, {
        lockMode: LockMode.PESSIMISTIC_READ,
      })
      if (!sharingOk) {
        sharingBlocked = true
        return null
      }
      await acquireMeetingLock(trx, organizationId, resolvedIcalUid)

      const winner = await trx.findOne(CalendarEventLink, {
        tenantId: connection.tenantId,
        organizationId,
        icalUid: resolvedIcalUid,
        instanceKey,
        placement: 'interaction',
        isPrimary: true,
        deletedAt: null,
        state: { $nin: ['unlinked', 'deleting'] },
      })
      if (winner && winner.interactionId) {
        return null
      }

      let link = existingLink
        ? await trx.findOne(CalendarEventLink, { id: existingLink.id, deletedAt: null })
        : null
      if (existingLink && (!link || link.state !== 'linked')) throw new CalendarHubConflictError()
      if (!link) {
        link = trx.create(CalendarEventLink, {
          tenantId: connection.tenantId,
          organizationId,
          connection: trx.getReference(CalendarConnection, connection.id),
          providerKey: connection.providerKey,
          placement: 'interaction',
          isPrimary: true,
          interactionId: reservedInteractionId,
          externalEventId: event.externalId,
          externalSeriesId: event.seriesExternalId ?? null,
          icalUid: resolvedIcalUid,
          instanceKey,
          origin: 'provider',
          state: 'promoting',
          stateChangedAt: now,
          startsAt: startDate,
          isOrganizer: organizerFlag,
          isPrivate: event.isPrivate,
          externalStatus: event.status,
          externalVersion: event.version ?? null,
          externalUpdatedAt: updatedAtDate,
          contentHash,
          attendeeEmailHashes: attendeeHashes,
          htmlLink: sanitizeExternalHttpUrl(event.htmlLink),
          lastSeenAt: now,
          lastError: uidCollisionError,
        })
        trx.persist(link)
      } else {
        link.placement = 'interaction'
        link.isPrimary = true
        link.interactionId = reservedInteractionId
        link.icalUid = resolvedIcalUid
        link.instanceKey = instanceKey
        link.state = 'promoting'
        link.stateChangedAt = now
        link.startsAt = startDate
        link.isOrganizer = organizerFlag
        link.isPrivate = event.isPrivate
        link.externalStatus = event.status
        link.externalVersion = event.version ?? null
        link.externalUpdatedAt = updatedAtDate
        link.contentHash = contentHash
        link.attendeeEmailHashes = attendeeHashes
        link.htmlLink = sanitizeExternalHttpUrl(event.htmlLink)
        link.lastSeenAt = now
        link.lastError = uidCollisionError
      }
      await trx.flush()
      return link.id
    })
  } catch (err) {
    if (isUniqueConstraintError(err)) {
      reservedLinkId = null
    } else {
      throw err
    }
  }

  if (sharingBlocked) {
    return placeExternal(deps, {
      connection,
      existingLink,
      event,
      startDate,
      updatedAtDate,
      organizerFlag,
      icalUid: resolvedIcalUid,
      instanceKey,
      contentHash,
      attendeeHashes,
      lastError: uidCollisionError,
      fence,
      now,
    })
  }

  if (!reservedLinkId) {
    const winner = await deps.em.fork().findOne(CalendarEventLink, {
      tenantId: connection.tenantId,
      organizationId,
      icalUid: resolvedIcalUid,
      instanceKey,
      placement: 'interaction',
      isPrimary: true,
      deletedAt: null,
      state: { $nin: ['unlinked', 'deleting'] },
    })
    if (winner?.interactionId) {
      return attachToSharedInteraction(deps, {
        connection,
        existingLink,
        event,
        startDate,
        endDate,
        updatedAtDate,
        organizerFlag,
        targetInteractionId: winner.interactionId,
        isSeriesAttach: false,
        icalUid: resolvedIcalUid,
        instanceKey,
        contentHash,
        attendeeHashes,
        fence,
        now,
      })
    }
    return placeExternal(deps, {
      connection,
      existingLink,
      event,
      startDate,
      updatedAtDate,
      organizerFlag,
      icalUid: resolvedIcalUid,
      instanceKey,
      contentHash,
      attendeeHashes,
      lastError: uidCollisionError,
      fence,
      now,
    })
  }

  let pendingHash: string
  let personIds = [...matchedPersonIds]
  let sharingRevokedAtWrite = false
  try {
    if (personIds.length === 0 && shouldAutoCreate && deps.autoCreatePeople) {
      const stillSharingBeforeAutoCreate = await isConnectionSharingEnabledLive(deps.em.fork(), connection)
      if (!stillSharingBeforeAutoCreate) {
        sharingRevokedAtWrite = true
        throw new SharingRevokedDuringPromotionError()
      }
      personIds.push(...await deps.autoCreatePeople({
        tenantId: connection.tenantId,
        organizationId,
        providerKey: connection.providerKey,
        eligibleAttendees: eligibleForAutoCreate,
      }))
    }

    const people = await resolvePersonLinks(deps.interactions, connection.tenantId, organizationId, personIds, 'skipMissing')
    personIds = people.map(person => person.id)
    if (personIds.length === 0) {
      await releaseFailedReservation(deps, {
        connection,
        reservedLinkId,
        reservedInteractionId,
        event,
        icalUid: resolvedIcalUid,
        instanceKey,
        contentHash,
        attendeeHashes,
        now,
      })
      return { action: 'external_upserted', linkId: reservedLinkId, interactionId: null }
    }

    const createPayload = {
      tenantId: connection.tenantId,
      organizationId,
      id: reservedInteractionId,
      ...mapInteractionFieldsFromEvent(event, connection, people, connection.userId, now),
    }
    pendingHash = computeSyncedFieldsHash(
      deps.interactions.toStoredSyncedFields(createPayload),
    )

    await deps.commands.execute('customers.interactions.create', createPayload, {
      tenantId: connection.tenantId,
      organizationId,
      userId: connection.userId,
      syncOrigin: 'calendar_sync',
      beforeTransactionalWrite: async (txEm) => {
        await assertReadCommitted(txEm)
        // Reload connection under FOR SHARE (PESSIMISTIC_READ) before interaction lock:
        // strictly serializes with commands/connection.ts (FOR UPDATE / PESSIMISTIC_WRITE) and
        // lifecycle.ts (FOR UPDATE), follows the global CalendarConnection -> interaction lock
        // order, and avoids lock-upgrade deadlocks with checkHubFence (FOR SHARE).
        const sharingOk = await isConnectionSharingEnabledLive(txEm, connection, fence, {
          lockMode: LockMode.PESSIMISTIC_READ,
        })
        await acquireInteractionLock(txEm, reservedInteractionId)
        const primary = await txEm.findOne(
          CalendarEventLink,
          {
            id: reservedLinkId!,
            tenantId: connection.tenantId,
            organizationId,
            interactionId: reservedInteractionId,
            state: 'promoting',
            isPrimary: true,
            deletedAt: null,
          },
          { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
        )
        if (!primary) throw new CalendarHubConflictError()
        if (!sharingOk || primary.isPrivate || event.isPrivate) {
          sharingRevokedAtWrite = true
          throw new SharingRevokedDuringPromotionError()
        }
        primary.pendingWriteHash = pendingHash
        primary.pendingWriteWasPristine = true
        await txEm.flush()
      },
    })
  } catch (error) {
    await releaseFailedReservation(deps, {
      connection, reservedLinkId, reservedInteractionId, event, icalUid: resolvedIcalUid,
      instanceKey, contentHash, attendeeHashes, now,
    })
    if (error instanceof SharingRevokedDuringPromotionError || sharingRevokedAtWrite) {
      return {
        action: 'external_upserted',
        linkId: reservedLinkId,
        interactionId: null,
      }
    }
    throw error
  }

  await finalizeInteractionPromotion(deps, {
    connection,
    reservedLinkId,
    interactionId: reservedInteractionId,
    icalUid: resolvedIcalUid,
    instanceKey,
    personIds,
    pendingHash,
    event,
    fence,
    now,
  })

  return {
    action: 'created_interaction',
    linkId: reservedLinkId,
    interactionId: reservedInteractionId,
  }
}

async function recordSkippedLink(
  em: EntityManager,
  connection: CalendarConnection,
  event: NormalizedCalendarEvent,
  skipReason: 'event_type' | 'before_lookback' | 'series_master',
  fence: HubFenceSpec | undefined,
  now: Date,
): Promise<string> {
  const startDate = parseIsoDate(event.start)
  const updatedAtDate = parseIsoDate(event.updatedAt)
  const recurrenceEnd = extractRecurrenceEnd(event.recurrence)
  return runHubReadCommittedTx(em.fork(), async (trx) => {
    if (fence) await checkHubFence(trx, fence)
    let link = await trx.findOne(CalendarEventLink, {
      connection: connection.id,
      externalEventId: event.externalId,
      deletedAt: null,
    })
    const icalUid =
      event.icalUid && event.icalUid.trim().length > 0
        ? event.icalUid.trim()
        : computeSyntheticIcalUid(connection.providerKey, connection.id, event.externalId)
    if (!link) {
      link = trx.create(CalendarEventLink, {
        tenantId: connection.tenantId,
        organizationId: connection.organizationId!,
        connection: trx.getReference(CalendarConnection, connection.id),
        providerKey: connection.providerKey,
        placement: 'skipped',
        skipReason,
        externalEventId: event.externalId,
        externalSeriesId: event.seriesExternalId ?? null,
        icalUid,
        instanceKey: event.instanceKey ?? '',
        origin: 'provider',
        state: 'linked',
        startsAt: startDate,
        recurrenceEndsAt: recurrenceEnd,
        externalVersion: event.version ?? null,
        externalUpdatedAt: updatedAtDate,
        externalStatus: event.status,
        lastSeenAt: now,
      })
      trx.persist(link)
    } else {
      link.placement = 'skipped'
      link.skipReason = skipReason
      link.startsAt = startDate
      link.recurrenceEndsAt = recurrenceEnd
      link.externalVersion = event.version ?? null
      link.externalUpdatedAt = updatedAtDate
      link.externalStatus = event.status
      link.lastSeenAt = now
    }
    await trx.flush()
    return link.id
  })
}

async function tryAdoptOwnPush(
  deps: ApplyEventDeps,
  input: {
    connection: CalendarConnection
    event: NormalizedCalendarEvent
    updatedAtDate: Date
    fence?: HubFenceSpec
    now: Date
  },
): Promise<ApplyEventOutcome | null> {
  const { connection, event, updatedAtDate, fence, now } = input
  const organizationId = connection.organizationId!
  const em = deps.em.fork()

  const candidates = await em.find(CalendarEventLink, {
    connection: connection.id,
    tenantId: connection.tenantId,
    organizationId,
    externalEventId: null,
    state: { $in: ['linked', 'deleting'] },
    deletedAt: null,
  })
  const match = candidates.find((link) => {
    if (link.pendingExternalEventId && link.pendingExternalEventId === event.externalId) {
      return true
    }
    if (event.crmInteractionId) {
      return event.crmInteractionId === computeIdempotencyKey(link.id, link.insertGeneration)
    }
    return false
  })
  if (!match) return null

  const providerUid = event.icalUid?.trim() || match.icalUid || null
  let needsMergeWith: string | null = null
  let enqueueOutboundForDeleting = false

  await runHubReadCommittedTx(deps.em.fork(), async (trx) => {
    if (fence) await checkHubFence(trx, fence)
    await acquireMeetingLocksOrdered(
      trx,
      organizationId,
      [match.icalUid ?? '', providerUid ?? ''].filter(Boolean),
    )

    const link = await trx.findOne(CalendarEventLink, { id: match.id, deletedAt: null })
    if (!link || link.externalEventId != null) return

    link.externalEventId = event.externalId
    link.externalIdentityAt = now
    link.pendingExternalEventId = null
    link.externalVersion = event.version ?? null
    link.attendeeEmailHashes = buildAttendeeHashes(event.attendees)
    link.externalUpdatedAt = updatedAtDate
    link.externalStatus = event.status
    link.htmlLink = sanitizeExternalHttpUrl(event.htmlLink ?? link.htmlLink)
    link.lastSeenAt = now

    if (link.state === 'deleting') {
      enqueueOutboundForDeleting = true
      await trx.flush()
      return
    }

    if (providerUid && providerUid !== link.icalUid) {
      const collidingPrimary = await trx.findOne(CalendarEventLink, {
        tenantId: connection.tenantId,
        organizationId,
        icalUid: providerUid,
        instanceKey: link.instanceKey,
        placement: 'interaction',
        isPrimary: true,
        deletedAt: null,
        id: { $ne: link.id },
      })
      if (
        collidingPrimary?.interactionId &&
        link.interactionId &&
        collidingPrimary.interactionId !== link.interactionId
      ) {
        needsMergeWith = collidingPrimary.interactionId
      } else {
        link.icalUid = providerUid
      }
    }
    await trx.flush()
  })

  if (enqueueOutboundForDeleting && match.interactionId) {
    await deps.queues.enqueueOutbound({
      connectionId: connection.id,
      tenantId: connection.tenantId,
      organizationId,
      interactionId: match.interactionId,
      linkId: match.id,
    })
  } else if (needsMergeWith && match.interactionId && providerUid) {
    await mergeUidCollision(toDemotionDeps(deps), {
      tenantId: connection.tenantId,
      organizationId,
      survivingInteractionId: match.interactionId,
      duplicateInteractionId: needsMergeWith,
      survivingPrimaryLinkId: match.id,
      providerIcalUid: providerUid,
    })
  }

  return {
    action: 'adopted',
    linkId: match.id,
    interactionId: match.interactionId ?? null,
  }
}

async function isPlacementLiveAndConsistent(
  deps: ApplyEventDeps,
  link: CalendarEventLink,
  connection: Pick<CalendarConnection, 'shareEventDetails'>,
  organizationId: string,
  icalUid: string,
  instanceKey: string,
): Promise<boolean> {
  const em = deps.em.fork()
  if (link.placement === 'external') {
    const ext = await findOneExternalEventForLink(em, link)
    if (!ext) return false
    if (
      link.isPrivate ||
      ext.isPrivate ||
      ext.kind === 'focus_time' ||
      ext.kind === 'out_of_office' ||
      connection.shareEventDetails !== true
    ) {
      return true
    }
    const sharedPrimary = await em.findOne(CalendarEventLink, {
      tenantId: link.tenantId,
      organizationId,
      icalUid,
      instanceKey,
      placement: 'interaction',
      isPrimary: true,
      deletedAt: null,
      state: { $nin: ['unlinked', 'deleting'] },
    })
    return !sharedPrimary
  }
  if (link.placement === 'interaction' && link.interactionId) {
    const row = await deps.interactions.findById({
      interactionId: link.interactionId,
      tenantId: link.tenantId,
      organizationId,
    })
    return Boolean(row && !row.deletedAt)
  }
  return false
}

async function stampLinkSeen(
  em: EntityManager,
  linkId: string,
  fence: HubFenceSpec | undefined,
  now: Date,
): Promise<void> {
  await runHubReadCommittedTx(em.fork(), async (trx) => {
    if (fence) await checkHubFence(trx, fence)
    const link = await trx.findOne(CalendarEventLink, { id: linkId, deletedAt: null })
    if (link) {
      link.lastSeenAt = now
      await trx.flush()
    }
  })
}

async function findSharedInteractionTarget(
  em: EntityManager,
  input: {
    tenantId: string
    organizationId: string
    connectionId: string
    icalUid: string
    instanceKey: string
    eventStart: Date
  },
): Promise<{ targetInteractionId: string | null; isSeriesAttach: boolean; uidCollision: boolean }> {
  const fork = em.fork()
  const exactMatches = await fork.find(CalendarEventLink, {
    tenantId: input.tenantId,
    organizationId: input.organizationId,
    icalUid: input.icalUid,
    instanceKey: input.instanceKey,
    placement: 'interaction',
    deletedAt: null,
    state: { $nin: ['unlinked', 'deleting', 'demoting'] },
    connection: { $ne: input.connectionId },
  })
  const exact = exactMatches.find((l) => l.isPrimary) ?? exactMatches[0] ?? null
  if (exact?.interactionId) {
    if (isUidStartCollision(exact.startsAt, input.eventStart)) {
      return { targetInteractionId: null, isSeriesAttach: false, uidCollision: true }
    }
    return { targetInteractionId: exact.interactionId, isSeriesAttach: false, uidCollision: false }
  }

  if (input.instanceKey !== '') {
    const masterMatches = await fork.find(CalendarEventLink, {
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      icalUid: input.icalUid,
      instanceKey: '',
      placement: 'interaction',
      deletedAt: null,
      state: { $nin: ['unlinked', 'deleting', 'demoting'] },
    })
    const master = masterMatches.find((l) => l.isPrimary) ?? masterMatches[0] ?? null
    if (master?.interactionId) {
      return { targetInteractionId: master.interactionId, isSeriesAttach: true, uidCollision: false }
    }
  }

  return { targetInteractionId: null, isSeriesAttach: false, uidCollision: false }
}

async function placeExternal(
  deps: ApplyEventDeps,
  input: {
    connection: CalendarConnection
    existingLink: CalendarEventLink | null
    event: NormalizedCalendarEvent
    startDate: Date
    updatedAtDate: Date
    organizerFlag: boolean
    icalUid: string
    instanceKey: string
    contentHash: string
    attendeeHashes: string[]
    lastError: string | null
    fence?: HubFenceSpec
    now: Date
  },
): Promise<ApplyEventOutcome> {
  const {
    connection,
    existingLink,
    event,
    startDate,
    updatedAtDate,
    organizerFlag,
    icalUid,
    instanceKey,
    contentHash,
    attendeeHashes,
    lastError,
    fence,
    now,
  } = input
  const organizationId = connection.organizationId!

  const linkId = await runHubReadCommittedTx(deps.em.fork(), async (trx) => {
    if (fence) await checkHubFence(trx, fence)
    await acquireMeetingLock(trx, organizationId, icalUid)

    let link = existingLink
      ? await trx.findOne(CalendarEventLink, { id: existingLink.id, deletedAt: null })
      : null
    if (!link) {
      link = trx.create(CalendarEventLink, {
        tenantId: connection.tenantId,
        organizationId,
        connection: trx.getReference(CalendarConnection, connection.id),
        providerKey: connection.providerKey,
        placement: 'external',
        isPrimary: false,
        externalEventId: event.externalId,
        externalSeriesId: event.seriesExternalId ?? null,
        icalUid,
        instanceKey,
        origin: 'provider',
        state: 'linked',
        stateChangedAt: now,
        startsAt: startDate,
        isOrganizer: organizerFlag,
        isPrivate: event.isPrivate,
        externalStatus: event.status,
        externalVersion: event.version ?? null,
        externalUpdatedAt: updatedAtDate,
        contentHash,
        attendeeEmailHashes: attendeeHashes,
        htmlLink: sanitizeExternalHttpUrl(event.htmlLink),
        lastSeenAt: now,
        lastSyncedAt: now,
        lastError,
      })
      trx.persist(link)
    } else {
      link.placement = 'external'
      link.isPrimary = false
      link.interactionId = null
      link.icalUid = icalUid
      link.instanceKey = instanceKey
      link.state = 'linked'
      link.startsAt = startDate
      link.isOrganizer = organizerFlag
      link.isPrivate = event.isPrivate
      link.externalStatus = event.status
      link.externalVersion = event.version ?? null
      link.externalUpdatedAt = updatedAtDate
      link.contentHash = contentHash
      link.attendeeEmailHashes = attendeeHashes
      link.htmlLink = sanitizeExternalHttpUrl(event.htmlLink)
      link.lastSeenAt = now
      link.lastSyncedAt = now
      link.lastError = lastError
    }
    await trx.flush()
    await upsertExternalEventRow(trx, link, connection, event)
    return link.id
  })

  return { action: 'external_upserted', linkId, interactionId: null }
}

async function handleExternalCancellation(
  deps: ApplyEventDeps,
  input: {
    connection: CalendarConnection
    existingLink: CalendarEventLink | null
    event: NormalizedCalendarEvent
    updatedAtDate: Date
    resolvedIcalUid: string
    instanceKey: string
    attendeeHashes: string[]
    fence?: HubFenceSpec
    now: Date
  },
): Promise<ApplyEventOutcome> {
  const { connection, existingLink, event, updatedAtDate, resolvedIcalUid, instanceKey, attendeeHashes, fence, now } = input
  const organizationId = connection.organizationId!

  const linkId = await runHubReadCommittedTx(deps.em.fork(), async (trx) => {
    if (fence) await checkHubFence(trx, fence)
    await acquireMeetingLock(trx, organizationId, resolvedIcalUid)

    if (!existingLink) return undefined
    const link = await trx.findOne(CalendarEventLink, { id: existingLink.id, deletedAt: null })
    if (!link) return undefined

    link.externalStatus = 'cancelled'
    link.contentHash = null
    link.externalUpdatedAt = updatedAtDate
    link.externalVersion = event.version ?? null
    link.attendeeEmailHashes = attendeeHashes
    link.detachedFromInteractionId = null
    link.statusAtDetach = null
    link.lastSeenAt = now
    link.icalUid = resolvedIcalUid
    link.instanceKey = instanceKey

    const extRows = await findExternalEventsForLink(trx, link)
    for (const ext of extRows) ext.deletedAt = now
    await trx.flush()
    return link.id
  })

  return { action: 'external_deleted', linkId, interactionId: null }
}

async function attachToSharedInteraction(
  deps: ApplyEventDeps,
  input: {
    connection: CalendarConnection
    existingLink: CalendarEventLink | null
    event: NormalizedCalendarEvent
    startDate: Date
    endDate: Date
    updatedAtDate: Date
    organizerFlag: boolean
    targetInteractionId: string
    isSeriesAttach: boolean
    icalUid: string
    instanceKey: string
    contentHash: string
    attendeeHashes: string[]
    fence?: HubFenceSpec
    now: Date
  },
): Promise<ApplyEventOutcome> {
  const {
    connection,
    existingLink,
    event,
    startDate,
    updatedAtDate,
    organizerFlag,
    targetInteractionId,
    isSeriesAttach,
    icalUid,
    instanceKey,
    contentHash,
    attendeeHashes,
    fence,
    now,
  } = input
  const organizationId = connection.organizationId!

  const attached = await runHubReadCommittedTx(deps.em.fork(), async (trx) => {
    const sharingOk = await isConnectionSharingEnabledLive(trx, connection, fence, {
      lockMode: LockMode.PESSIMISTIC_READ,
    })
    if (!sharingOk) {
      return { sharingBlocked: true as const }
    }
    await acquireMeetingLock(trx, organizationId, icalUid)
    await acquireInteractionLock(trx, targetInteractionId)

    const siblings = await trx.find(CalendarEventLink, {
      tenantId: connection.tenantId,
      organizationId,
      interactionId: targetInteractionId,
      deletedAt: null,
      state: { $nin: ['unlinked', 'deleting', 'demoting'] },
    })
    const currentPrimary = siblings.find((l) => l.isPrimary) ?? null
    const winnerStillPromoting = currentPrimary?.state === 'promoting'

    let link = existingLink
      ? await trx.findOne(CalendarEventLink, { id: existingLink.id, deletedAt: null })
      : null
    const newPlacement = link?.placement !== 'interaction' || link.interactionId !== targetInteractionId
    if (!link) {
      link = trx.create(CalendarEventLink, {
        tenantId: connection.tenantId,
        organizationId,
        connection: trx.getReference(CalendarConnection, connection.id),
        providerKey: connection.providerKey,
        placement: 'interaction',
        isPrimary: false,
        interactionId: targetInteractionId,
        externalEventId: event.externalId,
        externalSeriesId: event.seriesExternalId ?? null,
        icalUid,
        instanceKey,
        origin: 'provider',
        state: 'linked',
        stateChangedAt: now,
        startsAt: startDate,
        isOrganizer: organizerFlag,
        isPrivate: event.isPrivate,
        externalStatus: event.status,
        htmlLink: sanitizeExternalHttpUrl(event.htmlLink),
        lastSeenAt: now,
      })
      trx.persist(link)
    } else {
      link.placement = 'interaction'
      link.interactionId = targetInteractionId
      link.isPrimary = false
      link.icalUid = icalUid
      link.instanceKey = instanceKey
      link.state = 'linked'
      link.stateChangedAt = now
      link.startsAt = startDate
      link.isOrganizer = organizerFlag
      link.isPrivate = event.isPrivate
      link.externalStatus = event.status
      link.htmlLink = sanitizeExternalHttpUrl(event.htmlLink)
      link.detachedFromInteractionId = null
      link.statusAtDetach = null
      link.lastSeenAt = now
    }
    await trx.flush()

    const extRows = await findExternalEventsForLink(trx, link)
    for (const ext of extRows) ext.deletedAt = now
    await trx.flush()

    const shouldTakeOver =
      !isSeriesAttach &&
      isEligiblePrimaryLink(link) &&
      (!currentPrimary ||
        (linkMatchesInteractionMeetingKey(link, {
          icalUid: currentPrimary.icalUid,
          instanceKey: currentPrimary.instanceKey,
        }) &&
          comparePrimaryRank(link, currentPrimary) < 0))
    if (shouldTakeOver) {
      if (newPlacement) {
        link.externalVersion = null
        link.externalUpdatedAt = null
        link.contentHash = null
        link.lastSyncedAt = null
      }
      if (currentPrimary) link.attendeeEmailHashes = [...currentPrimary.attendeeEmailHashes]
      if (winnerStillPromoting) {
        link.replaceRequestedAt = now
        link.replaceNextAt = now
        link.replaceAttempts = 0
        link.replaceFailedAt = null
        await trx.flush()
      } else {
        await swapPrimaryTwoPhase(trx, currentPrimary, link)
      }
    } else {
      link.externalVersion = event.version ?? null
      link.externalUpdatedAt = updatedAtDate
      link.contentHash = contentHash
      link.attendeeEmailHashes = attendeeHashes
      link.lastSyncedAt = now
      await trx.flush()
    }

    return { sharingBlocked: false as const, linkId: link.id, winnerStillPromoting, shouldTakeOver, link }
  })

  if (attached.sharingBlocked) {
    return placeExternal(deps, {
      connection,
      existingLink,
      event,
      startDate,
      updatedAtDate,
      organizerFlag,
      icalUid,
      instanceKey,
      contentHash,
      attendeeHashes,
      lastError: null,
      fence,
      now,
    })
  }

  if (attached.winnerStillPromoting) {
    if (attached.shouldTakeOver) {
      await deps.queues.enqueueReplace({ connectionId: connection.id, tenantId: connection.tenantId, organizationId, linkId: attached.linkId })
    }
    return { action: 'attached', linkId: attached.linkId, interactionId: targetInteractionId }
  }

  if (attached.link.isPrimary) {
    await applyUpdateToExistingInteractionLink(deps, { ...input, link: attached.link })
    return { action: 'attached', linkId: attached.linkId, interactionId: targetInteractionId }
  }

  const row = await deps.interactions.findById({
    interactionId: targetInteractionId,
    tenantId: connection.tenantId,
    organizationId,
  })
  if (!row || row.deletedAt) {
    return { action: 'attached', linkId: attached.linkId, interactionId: targetInteractionId }
  }

  await executeInteractionUpdateWithWatermark(deps, {
    connection,
    interactionId: targetInteractionId,
    updatePatch: current => participantPatch(current, connection.userId, event),
    expectedRow: row,
    fence,
  })

  return { action: 'attached', linkId: attached.linkId, interactionId: targetInteractionId }
}

async function releaseFailedReservation(
  deps: ApplyEventDeps,
  input: {
    connection: CalendarConnection
    reservedLinkId: string
    reservedInteractionId: string
    event: NormalizedCalendarEvent
    icalUid: string
    instanceKey: string
    contentHash: string
    attendeeHashes: string[]
    now: Date
  },
): Promise<void> {
  const { connection, reservedLinkId, reservedInteractionId, event, icalUid, instanceKey, attendeeHashes, now } = input
  const organizationId = connection.organizationId!
  const replaceRequests: Array<{ connectionId: string; linkId: string }> = []

  // Intentionally omit checkHubFence here: rollback is uniquely scoped to this attempt's random
  // reservedInteractionId after confirming no interaction was created, so an inactive/paused/revoked
  // connection or lost lease still cleans up its own uncommitted 'promoting' reservation cleanly.
  await runHubReadCommittedTx(deps.em.fork(), async (trx) => {
    await acquireMeetingLock(trx, organizationId, icalUid)

    await acquireInteractionLock(trx, reservedInteractionId)
    if (await deps.interactions.findById({
      tenantId: connection.tenantId, organizationId, interactionId: reservedInteractionId, em: trx,
    })) return
    const links = await trx.find(
      CalendarEventLink,
      {
        tenantId: connection.tenantId,
        organizationId,
        interactionId: reservedInteractionId,
        deletedAt: null,
        state: { $nin: ['unlinked', 'deleting'] },
      },
      { populate: ['connection'] },
    )
    for (const link of links) {
      if (link.id === reservedLinkId && link.state !== 'promoting') continue
      link.placement = 'external'
      link.state = 'linked'
      link.stateChangedAt = now
      link.interactionId = null
      link.isPrimary = false
      link.pendingWriteHash = null
      link.pendingWriteWasPristine = null
      if (link.id === reservedLinkId) {
        link.contentHash = null
        link.attendeeEmailHashes = attendeeHashes
        link.icalUid = icalUid
        link.instanceKey = instanceKey
        await trx.flush()
        if (link.connection.deletedAt == null && link.connection.status !== 'paused') {
          await upsertExternalEventRow(trx, link, connection, event)
        }
      } else {
        link.contentHash = null
        link.replaceRequestedAt = now
        link.replaceNextAt = now
        link.replaceAttempts = 0
        link.replaceFailedAt = null
        if (link.connection.status === 'active' && link.connection.deletedAt == null) {
          replaceRequests.push({ connectionId: link.connection.id, linkId: link.id })
        }
      }
    }
    await trx.flush()
  })

  for (const req of replaceRequests) {
    await deps.queues.enqueueReplace({
      connectionId: req.connectionId,
      tenantId: connection.tenantId,
      organizationId,
      linkId: req.linkId,
    })
  }
}

async function finalizeInteractionPromotion(
  deps: ApplyEventDeps,
  input: {
    connection: CalendarConnection
    reservedLinkId: string
    interactionId: string
    icalUid: string
    instanceKey: string
    personIds: string[]
    pendingHash: string
    event: NormalizedCalendarEvent
    fence?: HubFenceSpec
    now: Date
  },
): Promise<void> {
  const { connection, reservedLinkId, interactionId, icalUid, instanceKey, personIds, pendingHash, event, fence, now } = input
  const organizationId = connection.organizationId!

  const createdRow = await deps.interactions.findById({
    interactionId,
    tenantId: connection.tenantId,
    organizationId,
  })
  const createdUpdatedAt = createdRow
    ? createdRow.updatedAt instanceof Date
      ? createdRow.updatedAt
      : new Date(createdRow.updatedAt)
    : now

  const attachedUserIds: string[] = []

  await runHubReadCommittedTx(deps.em.fork(), async (trx) => {
    if (fence) await checkHubFence(trx, fence)
    await acquireMeetingLock(trx, organizationId, icalUid)
    await acquireInteractionLock(trx, interactionId)

    const primary = await trx.findOne(CalendarEventLink, { id: reservedLinkId, tenantId: connection.tenantId, organizationId, interactionId, state: 'promoting', deletedAt: null })
    if (!primary) return
    primary.state = 'linked'
    primary.stateChangedAt = now
    primary.managedPersonIds = [...personIds]
    primary.syncedInteractionUpdatedAt = createdUpdatedAt
    if (primary.pendingWriteHash === pendingHash) {
      primary.pendingWriteHash = null
      primary.pendingWriteWasPristine = null
    }
    primary.lastSyncedAt = now
    await trx.flush()

    const sameKeyExternalLinks = await trx.find(
      CalendarEventLink,
      {
        tenantId: connection.tenantId,
        organizationId,
        icalUid,
        instanceKey,
        placement: 'external',
        deletedAt: null,
        state: { $nin: ['unlinked', 'deleting'] },
        id: { $ne: primary.id },
      },
      { populate: ['connection'] },
    )
    for (const sib of sameKeyExternalLinks) {
      if (
        sib.isPrivate ||
        sib.connection.status !== 'active' ||
        sib.connection.deletedAt != null ||
        sib.connection.shareEventDetails !== true
      ) continue
      sib.placement = 'interaction'
      sib.interactionId = interactionId
      sib.isPrimary = false
      sib.state = 'linked'
      sib.stateChangedAt = now
      sib.detachedFromInteractionId = null
      sib.statusAtDetach = null
      attachedUserIds.push(sib.connection.userId)
      const extRows = await findExternalEventsForLink(trx, sib)
      for (const ext of extRows) ext.deletedAt = now
    }

    const ownExtRows = await findExternalEventsForLink(trx, primary)
    for (const ext of ownExtRows) ext.deletedAt = now

    await upsertInteractionStatus(trx, {
      tenantId: connection.tenantId,
      organizationId,
      interactionId,
      statusBasis: event.status === 'cancelled' ? 'cancelled' : 'live',
      basisUserOwned: false,
      observedCanceled: event.status === 'cancelled',
    })

    const allLinks = await trx.find(
      CalendarEventLink,
      {
        tenantId: connection.tenantId,
        organizationId,
        interactionId,
        deletedAt: null,
        state: { $nin: ['unlinked', 'deleting', 'demoting'] },
      },
      { populate: ['connection'] },
    )
    for (const l of allLinks) {
      if (l.id !== primary.id && l.connection.userId !== connection.userId) {
        attachedUserIds.push(l.connection.userId)
      }
    }
    const best = selectBestPrimaryCandidate(allLinks, { icalUid, instanceKey })
    if (best && best.id !== primary.id) {
      await swapPrimaryTwoPhase(trx, primary, best)
    }
    await trx.flush()
  })

  const uniqueSibUsers = [...new Set(attachedUserIds)].filter((u) => u !== connection.userId)
  if (uniqueSibUsers.length > 0 && createdRow) {
    await executeInteractionUpdateWithWatermark(deps, {
      connection,
      interactionId,
      updatePatch: current => addSiblingParticipants(current, uniqueSibUsers),
      expectedRow: createdRow,
      fence,
    })
  }
}

async function applyUpdateToExistingInteractionLink(
  deps: ApplyEventDeps,
  input: {
    connection: CalendarConnection
    link: CalendarEventLink
    event: NormalizedCalendarEvent
    startDate: Date
    endDate: Date
    updatedAtDate: Date
    contentHash: string
    attendeeHashes: string[]
    fence?: HubFenceSpec
    now: Date
  },
): Promise<ApplyEventOutcome> {
  const { connection, link, event, startDate, endDate, updatedAtDate, contentHash, attendeeHashes, fence, now } = input
  const organizationId = connection.organizationId!
  const interactionId = link.interactionId!

  if (!link.isPrimary && link.replaceRequestedAt) {
    const scope = { tenantId: connection.tenantId, organizationId }
    const primary = await findOneWithDecryption(deps.em, CalendarEventLink, {
      ...scope, interactionId, isPrimary: true, deletedAt: null,
    }, { disableIdentityMap: true }, scope)
    if (primary?.state === 'promoting' || primary?.id === link.id) throw new CalendarHubConflictError()
  }

  const row = await deps.interactions.findById({
    interactionId,
    tenantId: connection.tenantId,
    organizationId,
    includeDeleted: true,
  })
  if (!row || row.deletedAt) {
    return handleMissingInteractionOnApply(deps, {
      connection,
      link,
      event,
      isSoftDeleted: Boolean(row?.deletedAt),
      contentHash,
      attendeeHashes,
      fence,
      now,
    })
  }

  await runHubReadCommittedTx(deps.em.fork(), async (trx) => {
    if (fence) await checkHubFence(trx, fence)
    await acquireInteractionLock(trx, interactionId)
    const primary = await trx.findOne(CalendarEventLink, {
      tenantId: connection.tenantId,
      organizationId,
      interactionId,
      isPrimary: true,
      deletedAt: null,
    })
    await recoverPendingWriteMarker(trx, row, primary, deps.interactions.toStoredSyncedFields)
  })

  if (event.status === 'cancelled') {
    return applyCancellationEdge(deps, {
      connection,
      link,
      row,
      eventUpdatedAt: updatedAtDate,
      eventVersion: event.version ?? null,
      isGone: false,
      fromDeletedIds: false,
      fence,
      now,
    })
  }

  if (link.externalStatus === 'cancelled' && (event.status === 'confirmed' || event.status === 'tentative')) {
    const restoreOutcome = await applyRestoreEdge(deps, {
      connection,
      link,
      row,
      event,
      startDate,
      endDate,
      updatedAtDate,
      fence,
      now,
    })
    if (restoreOutcome) return restoreOutcome
  }

  // Organizer primary turning private (false -> true)
  if (link.isPrimary && link.isOrganizer && !link.isPrivate && event.isPrivate) {
    await runHubReadCommittedTx(deps.em.fork(), async (trx) => {
      if (fence) await checkHubFence(trx, fence)
      const persisted = await trx.findOne(CalendarEventLink, { id: link.id, deletedAt: null })
      if (persisted) {
        persisted.isPrivate = true
        persisted.externalUpdatedAt = updatedAtDate
        persisted.externalVersion = event.version ?? null
        persisted.lastSeenAt = now
        await trx.flush()
      }
    })

    const pristine =
      link.origin === 'provider' &&
      isEffectivelyPristine(row, link, deps.interactions.toStoredSyncedFields)
    if (pristine) {
      const demoteRes = await demoteInteractionToExternal(toDemotionDeps(deps), {
        tenantId: connection.tenantId,
        organizationId,
        interactionId,
      })
      if (demoteRes.demoted) {
        return { action: 'demoted', linkId: link.id, interactionId }
      }
    }

    await runHubReadCommittedTx(deps.em.fork(), async (trx) => {
      if (fence) await checkHubFence(trx, fence)
      const persisted = await trx.findOne(CalendarEventLink, { id: link.id, deletedAt: null })
      if (persisted) {
        persisted.lastError = 'privacy_changed_kept'
        await trx.flush()
      }
    })
    await deps.events?.emit('calendar_sync.event_link.privacy_changed_kept', {
      tenantId: connection.tenantId,
      organizationId,
      linkId: link.id,
      interactionId,
      connectionId: connection.id,
    })
    return { action: 'privacy_kept', linkId: link.id, interactionId }
  }

  if (event.isPrivate) {
    await runHubReadCommittedTx(deps.em.fork(), async (trx) => {
      if (fence) await checkHubFence(trx, fence)
      const persisted = await trx.findOne(CalendarEventLink, { id: link.id, deletedAt: null })
      if (persisted) {
        persisted.isPrivate = true
        persisted.externalStatus = event.status
        persisted.externalUpdatedAt = updatedAtDate
        persisted.externalVersion = event.version ?? null
        persisted.lastSeenAt = now
        await trx.flush()
      }
    })
    return { action: 'privacy_kept', linkId: link.id, interactionId }
  }

  if (!link.isPrimary) {
    await executeInteractionUpdateWithWatermark(deps, {
      connection,
      interactionId,
      updatePatch: current => participantPatch(current, connection.userId, event),
      expectedRow: row,
      fence,
    })
    await runHubReadCommittedTx(deps.em.fork(), async (trx) => {
      if (fence) await checkHubFence(trx, fence)
      const persisted = await trx.findOne(CalendarEventLink, { id: link.id, deletedAt: null })
      if (persisted) {
        persisted.isPrivate = false
        persisted.externalStatus = event.status
        persisted.externalUpdatedAt = updatedAtDate
        persisted.externalVersion = event.version ?? null
        persisted.contentHash = contentHash
        persisted.attendeeEmailHashes = attendeeHashes
        persisted.lastSeenAt = now
        persisted.lastSyncedAt = now
        await trx.flush()
      }
    })
    return { action: 'updated_interaction', linkId: link.id, interactionId }
  }

  const providerChanged =
    (link.contentHash !== null && link.contentHash !== contentHash) ||
    (link.externalUpdatedAt !== null &&
      link.externalUpdatedAt !== undefined &&
      updatedAtDate.getTime() > link.externalUpdatedAt.getTime()) ||
    (link.contentHash === null &&
      link.externalUpdatedAt == null &&
      isEffectivelyPristine(row, link, deps.interactions.toStoredSyncedFields))

  const crmEdited = !isEffectivelyPristine(row, link, deps.interactions.toStoredSyncedFields)

  if (!providerChanged) {
    if (link.contentHash == null && link.externalUpdatedAt == null) {
      await executeInteractionUpdateWithWatermark(deps, {
        connection,
        interactionId,
        updatePatch: current => participantPatch(current, connection.userId, event),
        expectedRow: row,
        fence,
      })
    }
    if (crmEdited && link.pushEnabled) {
      await deps.queues.enqueueOutbound({
        connectionId: connection.id,
        tenantId: connection.tenantId,
        organizationId,
        interactionId,
        linkId: link.id,
      })
    }
    await runHubReadCommittedTx(deps.em.fork(), async (trx) => {
      if (fence) await checkHubFence(trx, fence)
      const persisted = await trx.findOne(CalendarEventLink, { id: link.id, deletedAt: null })
      if (persisted) {
        persisted.isPrivate = false
        persisted.lastError = persisted.lastError === 'privacy_changed_kept' ? null : persisted.lastError
        persisted.externalStatus = event.status
        persisted.externalUpdatedAt = updatedAtDate
        persisted.externalVersion = event.version ?? null
        persisted.contentHash = contentHash
        persisted.attendeeEmailHashes = attendeeHashes
        persisted.lastSeenAt = now
        await trx.flush()
      }
    })
    return { action: 'conflict_kept_crm', linkId: link.id, interactionId }
  }

  if (crmEdited) {
    const crmUpdatedMs = (row.updatedAt instanceof Date ? row.updatedAt : new Date(row.updatedAt)).getTime()
    const providerUpdatedMs = updatedAtDate.getTime()
    if (crmUpdatedMs >= providerUpdatedMs) {
      await runHubReadCommittedTx(deps.em.fork(), async (trx) => {
        if (fence) await checkHubFence(trx, fence)
        const persisted = await trx.findOne(CalendarEventLink, { id: link.id, deletedAt: null })
        if (persisted) {
          persisted.lastConflictAt = now
          persisted.externalUpdatedAt = updatedAtDate
          persisted.externalVersion = event.version ?? null
          persisted.lastSeenAt = now
          await trx.flush()
        }
      })
      await deps.events?.emit('calendar_sync.event_link.conflict_resolved', {
        tenantId: connection.tenantId,
        organizationId,
        linkId: link.id,
        interactionId,
        winner: 'crm',
      })
      if (link.pushEnabled) {
        await deps.queues.enqueueOutbound({
          connectionId: connection.id,
          tenantId: connection.tenantId,
          organizationId,
          interactionId,
          linkId: link.id,
        })
      }
      return { action: 'conflict_kept_crm', linkId: link.id, interactionId }
    }
    await deps.events?.emit('calendar_sync.event_link.conflict_resolved', {
      tenantId: connection.tenantId,
      organizationId,
      linkId: link.id,
      interactionId,
      winner: 'provider',
    })
  }

  const eligible = getEligibleAttendees(event.attendees)
  const matched = deps.personMatcher && eligible.length
    ? normalizeMatchResult(await deps.personMatcher.matchPeopleByEmails({
        tenantId: connection.tenantId, organizationId, emails: eligible.map(attendee => attendee.email),
      }))
    : new Map<string, string>()
  const people = await resolvePersonLinks(deps.interactions, connection.tenantId, organizationId,
    [...new Set(matched.values())], 'skipMissing')
  const recurrence = event.recurrence?.find(line => /^RRULE:/i.test(line)) ?? event.recurrence?.[0]
  const conference = sanitizeConferenceData(event)
  const updatePatch: Record<string, unknown> = {
    title: event.title?.trim().slice(0, 500) || null,
    body: normalizeEventDescription(event.description)?.slice(0, 10000) ?? null,
    bodyFormat: 'text',
    scheduledAt: startDate.toISOString(),
    durationMinutes: computeDurationMinutes(startDate, endDate),
    allDay: event.allDay,
    timezone: event.timezone ?? null,
    location: event.location ? event.location.trim().slice(0, 500) : null,
    meetingUrl: conference.meetingUrl,
    meetingProvider: conference.meetingProvider,
    meetingDetails: conference.meetingDetails,
    recurrenceRule: recurrence?.replace(/^RRULE:/i, '') ?? null,
    recurrenceEnd: extractRecurrenceEnd(event.recurrence)?.toISOString() ?? null,
  }

  await executeInteractionUpdateWithWatermark(deps, {
    connection,
    interactionId,
    updatePatch: current => ({
      ...updatePatch,
      ...mergePersonLinks(current, people).patch,
      participants: reconcilePrimaryParticipants(current, connection.userId, event, link.attendeeEmailHashes),
    }),
    maxRetries: 1,
    expectedRow: row,
    fence,
  })

  await runHubReadCommittedTx(deps.em.fork(), async (trx) => {
    if (fence) await checkHubFence(trx, fence)
    await acquireInteractionLock(trx, interactionId)
    const persisted = await trx.findOne(CalendarEventLink, {
      id: link.id, deletedAt: null, interactionId, isPrimary: true,
      tenantId: connection.tenantId, organizationId, state: 'linked',
    })
    if (persisted) {
      persisted.managedPersonIds = [...new Set([...(persisted.managedPersonIds ?? []), ...people.map(person => person.id)])]
      persisted.isPrivate = false
      persisted.lastError = persisted.lastError === 'privacy_changed_kept' ? null : persisted.lastError
      persisted.externalStatus = event.status
      persisted.externalUpdatedAt = updatedAtDate
      persisted.externalVersion = event.version ?? null
      persisted.contentHash = contentHash
      persisted.attendeeEmailHashes = attendeeHashes
      persisted.htmlLink = sanitizeExternalHttpUrl(event.htmlLink ?? persisted.htmlLink)
      persisted.conferencePending = Boolean(event.conference?.pending)
      persisted.startsAt = startDate
      persisted.lastSeenAt = now
      persisted.lastSyncedAt = now
      if (crmEdited) persisted.lastConflictAt = now
      await trx.flush()
    }
  })

  return { action: 'updated_interaction', linkId: link.id, interactionId }
}

export async function executeInteractionUpdateWithWatermark(
  deps: Pick<ApplyEventDeps, 'em' | 'interactions' | 'commands'>,
  input: {
    connection: Pick<CalendarConnection, 'tenantId' | 'organizationId' | 'userId'>
    interactionId: string
    updatePatch: (row: InteractionSnapshotRow) => Record<string, unknown> | null
    expectedRow: InteractionSnapshotRow
    statusEdge?: 'cancelled' | 'live'
    fence?: HubFenceSpec
    maxRetries?: number
  },
): Promise<void> {
  const { connection, interactionId, fence } = input
  const organizationId = connection.organizationId!
  const maxRetries = input.maxRetries ?? 3
  let currentRow = input.expectedRow

  for (let attempt = 0; attempt < maxRetries; attempt += 1) {
    const updatePatch = input.updatePatch(currentRow)
    if (!updatePatch) return
    const expectedMs = (
      currentRow.updatedAt instanceof Date ? currentRow.updatedAt : new Date(currentRow.updatedAt)
    ).getTime()
    let writtenPendingHash: string | null = null

    try {
      await deps.commands.execute(
        input.statusEdge === 'cancelled' ? 'customers.interactions.cancel' : 'customers.interactions.update',
        {
          id: interactionId,
          ...(input.statusEdge === 'cancelled' ? {} : updatePatch),
          syncOrigin: 'calendar_sync',
        },
        {
          tenantId: connection.tenantId,
          organizationId,
          userId: connection.userId,
          syncOrigin: 'calendar_sync',
          beforeTransactionalWrite: async (txEm) => {
            await assertReadCommitted(txEm)
            if (fence) await checkHubFence(txEm, fence)
            await acquireInteractionLock(txEm, interactionId)

            const lockedRow = await deps.interactions.findById({
              interactionId,
              tenantId: connection.tenantId,
              organizationId,
              em: txEm,
            })
            if (!lockedRow || lockedRow.deletedAt) throw new CalendarHubConflictError()
            const lockedMs = (
              lockedRow.updatedAt instanceof Date ? lockedRow.updatedAt : new Date(lockedRow.updatedAt)
            ).getTime()
            if (lockedMs !== expectedMs) {
              throw new CalendarHubConflictError()
            }

            if (input.statusEdge) {
              const status = await txEm.findOne(CalendarInteractionStatus, {
                tenantId: connection.tenantId, organizationId, interactionId,
              })
              if (status?.statusPushPendingAt || (input.statusEdge === 'live' && (
                lockedRow.status !== 'canceled' || status?.statusBasis !== 'cancelled'
              ))) throw new CalendarHubConflictError()
              await upsertInteractionStatus(txEm, {
                tenantId: connection.tenantId, organizationId, interactionId,
                statusBasis: input.statusEdge, basisUserOwned: false,
                observedCanceled: input.statusEdge === 'cancelled',
              })
            }
            const primary = await txEm.findOne(CalendarEventLink, {
              tenantId: connection.tenantId,
              organizationId,
              interactionId,
              isPrimary: true,
              deletedAt: null,
            })
            if (primary) {
              const wasPristine = isEffectivelyPristine(
                lockedRow,
                primary,
                deps.interactions.toStoredSyncedFields,
              )
              const nextStored = deps.interactions.toStoredSyncedFields({
                ...lockedRow,
                ...updatePatch,
              })
              writtenPendingHash = computeSyncedFieldsHash(nextStored)
              primary.pendingWriteHash = writtenPendingHash
              primary.pendingWriteWasPristine = wasPristine
              await txEm.flush()
            }
          },
        },
      )

      if (writtenPendingHash) {
        const afterRow = await deps.interactions.findById({
          interactionId,
          tenantId: connection.tenantId,
          organizationId,
        })
        if (afterRow) {
          await runHubReadCommittedTx(deps.em.fork(), async (trx) => {
            if (fence) await checkHubFence(trx, fence)
            await acquireInteractionLock(trx, interactionId)
            const primary = await trx.findOne(CalendarEventLink, {
              tenantId: connection.tenantId,
              organizationId,
              interactionId,
              isPrimary: true,
              deletedAt: null,
            })
            if (primary && primary.pendingWriteHash === writtenPendingHash) {
              const afterHash = computeSyncedFieldsHash(
                deps.interactions.toStoredSyncedFields(afterRow as unknown as Record<string, unknown>),
              )
              if (afterHash === writtenPendingHash && primary.pendingWriteWasPristine === true) {
                primary.syncedInteractionUpdatedAt =
                  afterRow.updatedAt instanceof Date ? afterRow.updatedAt : new Date(afterRow.updatedAt)
              }
              primary.pendingWriteHash = null
              primary.pendingWriteWasPristine = null
              await trx.flush()
            }
          })
        }
      }
      return
    } catch (err) {
      if (err instanceof CalendarHubConflictError && attempt + 1 < maxRetries) {
        const refreshed = await deps.interactions.findById({
          interactionId,
          tenantId: connection.tenantId,
          organizationId,
        })
        if (!refreshed || refreshed.deletedAt) return
        currentRow = refreshed
        continue
      }
      throw err
    }
  }
}

async function applyCancellationEdge(
  deps: ApplyEventDeps,
  input: {
    connection: CalendarConnection
    link: CalendarEventLink
    row: InteractionSnapshotRow
    eventUpdatedAt: Date | null
    eventVersion: string | null
    isGone: boolean
    fromDeletedIds: boolean
    fence?: HubFenceSpec
    now: Date
  },
): Promise<ApplyEventOutcome> {
  const { connection, link, row, eventUpdatedAt, eventVersion, isGone, fromDeletedIds, fence, now } = input
  const organizationId = connection.organizationId!
  const interactionId = link.interactionId!
  const config = readCalendarSyncConfig()

  const pre = await runHubReadCommittedTx(deps.em.fork(), async (trx) => {
    if (fence) await checkHubFence(trx, fence)
    if (link.icalUid) await acquireMeetingLock(trx, organizationId, link.icalUid)
    await acquireInteractionLock(trx, interactionId)

    const persisted = await trx.findOne(CalendarEventLink, { id: link.id, deletedAt: null })
    if (!persisted) return { decision: 'noop' as const }

    const statusRow = await trx.findOne(CalendarInteractionStatus, {
      tenantId: connection.tenantId,
      organizationId,
      interactionId,
    })

    const siblings = await trx.find(CalendarEventLink, {
      tenantId: connection.tenantId,
      organizationId,
      interactionId,
      deletedAt: null,
      state: { $nin: ['unlinked', 'deleting'] },
    })

    const primary = siblings.find((l) => l.isPrimary) ?? null
    const isSeriesAttachedOccurrence =
      persisted.instanceKey !== '' &&
      siblings.some((s) => s.instanceKey === '' && s.placement === 'interaction')

    const pushPending = Boolean(statusRow?.statusPushPendingAt)
    const staleAgainstStatusPush =
      !isGone &&
      !fromDeletedIds &&
      Boolean(
        eventUpdatedAt &&
          statusRow?.lastStatusPushUpdatedAt &&
          statusRow.lastStatusPushProviderKey === connection.providerKey &&
          eventUpdatedAt.getTime() <= statusRow.lastStatusPushUpdatedAt.getTime(),
      )

    if (pushPending || staleAgainstStatusPush) {
      persisted.externalStatus = 'cancelled'
      persisted.contentHash = null
      if (!persisted.statusHeldAt) persisted.statusHeldAt = now
      if (!persisted.cancelledKeptSince) persisted.cancelledKeptSince = now
      if (eventUpdatedAt) persisted.externalUpdatedAt = eventUpdatedAt
      if (eventVersion) persisted.externalVersion = eventVersion
      await trx.flush()
      return { decision: 'held_record_only' as const }
    }

    const wasHeld = Boolean(persisted.statusHeldAt)
    persisted.statusHeldAt = null

    const alreadyCanceledInCrm = row.status === 'canceled'
    const previousExternalStatus = persisted.externalStatus
    const isFreshCancelEdge = previousExternalStatus !== 'cancelled' || wasHeld

    if (isSeriesAttachedOccurrence) {
      persisted.state = 'unlinked'
      persisted.unlinkReason = isGone ? 'sweep' : 'provider_cancelled'
      persisted.isPrimary = false
      persisted.externalStatus = null
      persisted.contentHash = null
      persisted.stateChangedAt = now
      await trx.flush()
      return { decision: 'unlinked_attendee' as const }
    }

    if (
      !isGone &&
      !persisted.isPrimary &&
      (alreadyCanceledInCrm || statusRow?.statusBasis === 'cancelled')
    ) {
      persisted.externalStatus = 'cancelled'
      persisted.contentHash = null
      if (!persisted.cancelledKeptSince) persisted.cancelledKeptSince = now
      persisted.recheckVersion += 1
      persisted.recheckFailedAt = null
      persisted.recheckAttempts = 0
      persisted.recheckNextAt = fromDeletedIds
        ? now
        : new Date(now.getTime() + config.cancelledRecheckDays * 24 * 60 * 60 * 1000)
      await trx.flush()
      return { decision: 'echo_record_only' as const }
    }

    const ownKeyLinks = siblings.filter((s) =>
      primary
        ? linkMatchesInteractionMeetingKey(s, { icalUid: primary.icalUid, instanceKey: primary.instanceKey })
        : s.instanceKey === persisted.instanceKey,
    )
    const everyOtherCancelled = ownKeyLinks
      .filter((s) => s.id !== persisted.id)
      .every((s) => s.externalStatus === 'cancelled')

    const qualifiesForCancel = persisted.isOrganizer || everyOtherCancelled

    if (isGone) {
      if (persisted.isPrimary) {
        await handoverPrimary(trx, persisted, siblings)
      }
      persisted.state = 'unlinked'
      persisted.unlinkReason = persisted.unlinkReason ?? 'sweep'
      persisted.isPrimary = false
      persisted.contentHash = null
      persisted.stateChangedAt = now
      await trx.flush()
      const shouldCancel = qualifiesForCancel && !alreadyCanceledInCrm && isFreshCancelEdge
      return { decision: shouldCancel ? ('gone_and_cancel' as const) : ('gone_unlink' as const) }
    }

    if (qualifiesForCancel) {
      persisted.externalStatus = 'cancelled'
      persisted.contentHash = null
      if (!persisted.cancelledKeptSince) persisted.cancelledKeptSince = now
      persisted.recheckVersion += 1
      persisted.recheckFailedAt = null
      persisted.recheckAttempts = 0
      persisted.recheckNextAt = fromDeletedIds
        ? now
        : new Date(now.getTime() + config.cancelledRecheckDays * 24 * 60 * 60 * 1000)
      if (eventUpdatedAt) persisted.externalUpdatedAt = eventUpdatedAt
      if (eventVersion) persisted.externalVersion = eventVersion

      if (alreadyCanceledInCrm) {
        if (persisted.isOrganizer && statusRow && statusRow.statusBasis !== 'cancelled') {
          statusRow.statusBasis = 'cancelled'
          statusRow.basisUserOwned = false
          statusRow.observedCanceled = true
          statusRow.updatedAt = now
        }
        await trx.flush()
        return { decision: 'echo_record_only' as const }
      }

      await trx.flush()
      return { decision: isFreshCancelEdge ? ('cancel_interaction' as const) : ('echo_record_only' as const) }
    }

    if (persisted.isPrimary) {
      await handoverPrimary(trx, persisted, siblings)
    }
    persisted.state = 'unlinked'
    persisted.unlinkReason = 'provider_cancelled'
    persisted.isPrimary = false
    persisted.externalStatus = null
    persisted.contentHash = null
    persisted.stateChangedAt = now
    await trx.flush()
    return { decision: 'unlinked_attendee' as const }
  })

  if (pre.decision === 'cancel_interaction' || pre.decision === 'gone_and_cancel') {
    await executeInteractionUpdateWithWatermark(deps, {
      connection, interactionId, expectedRow: row, fence, maxRetries: 1,
      statusEdge: 'cancelled', updatePatch: () => ({ status: 'canceled' }),
    })
    return {
      action: pre.decision === 'gone_and_cancel' ? 'gone_unlinked' : 'cancelled_interaction',
      linkId: link.id,
      interactionId,
    }
  }

  if (pre.decision === 'gone_unlink') {
    return { action: 'gone_unlinked', linkId: link.id, interactionId }
  }

  if (pre.decision === 'unlinked_attendee') {
    await executeInteractionUpdateWithWatermark(deps, {
      connection,
      interactionId,
      updatePatch: current => {
        const participants = (current.participants ?? []).filter(person => person.userId !== connection.userId)
        return participants.length === (current.participants?.length ?? 0) ? null : { participants }
      },
      expectedRow: row,
      fence,
    })
    return { action: 'unlinked_attendee', linkId: link.id, interactionId }
  }

  return { action: 'updated_interaction', linkId: link.id, interactionId }
}

async function applyRestoreEdge(
  deps: ApplyEventDeps,
  input: {
    connection: CalendarConnection
    link: CalendarEventLink
    row: InteractionSnapshotRow
    event: NormalizedCalendarEvent
    startDate: Date
    endDate: Date
    updatedAtDate: Date
    fence?: HubFenceSpec
    now: Date
  },
): Promise<ApplyEventOutcome | null> {
  const { connection, link, row, event, startDate, endDate, updatedAtDate, fence, now } = input
  const organizationId = connection.organizationId!
  const interactionId = link.interactionId!

  const check = await runHubReadCommittedTx(deps.em.fork(), async (trx) => {
    if (fence) await checkHubFence(trx, fence)
    await acquireInteractionLock(trx, interactionId)

    const statusRow = await trx.findOne(CalendarInteractionStatus, {
      tenantId: connection.tenantId,
      organizationId,
      interactionId,
    })

    if (statusRow?.statusPushPendingAt) return { restore: false as const }
    if (
      statusRow?.lastStatusPushUpdatedAt &&
      statusRow.lastStatusPushProviderKey === connection.providerKey &&
      updatedAtDate.getTime() <= statusRow.lastStatusPushUpdatedAt.getTime()
    ) {
      return { restore: false as const }
    }

    if (row.status !== 'canceled' || statusRow?.statusBasis !== 'cancelled') {
      return { restore: false as const }
    }

    if (statusRow.basisUserOwned && !link.isOrganizer && link.origin !== 'crm') {
      return { restore: false as const }
    }

    return { restore: true as const }
  })

  if (!check.restore) return null

  const ended = endDate.getTime() < now.getTime()
  const restoredStatus = ended ? 'done' : 'planned'

  await executeInteractionUpdateWithWatermark(deps, {
    connection, interactionId, expectedRow: row, fence, maxRetries: 1, statusEdge: 'live',
    updatePatch: () => ({
      status: restoredStatus,
      ...(restoredStatus === 'done' ? { occurredAt: startDate.toISOString() } : {}),
    }),
  })

  await runHubReadCommittedTx(deps.em.fork(), async (trx) => {
    if (fence) await checkHubFence(trx, fence)
    const persisted = await trx.findOne(CalendarEventLink, { id: link.id, deletedAt: null })
    if (persisted) {
      persisted.externalStatus = event.status
      persisted.cancelledKeptSince = null
      persisted.recheckNextAt = null
      persisted.statusHeldAt = null
      persisted.externalUpdatedAt = updatedAtDate
      persisted.externalVersion = event.version ?? null
      persisted.lastSeenAt = now
      await trx.flush()
    }
  })

  return { action: 'restored_interaction', linkId: link.id, interactionId }
}

async function applyMinimalCancelledEvent(
  deps: ApplyEventDeps,
  input: {
    connection: CalendarConnection
    event: MinimalCancelledEvent
    fromDeletedIds?: boolean
    fence?: HubFenceSpec
    now: Date
  },
): Promise<ApplyEventOutcome> {
  const { connection, event, fence, now } = input
  const organizationId = connection.organizationId!
  const existing = await deps.em.fork().findOne(CalendarEventLink, {
    connection: connection.id,
    externalEventId: event.externalId,
    deletedAt: null,
  })
  if (!existing || existing.state === 'unlinked' || existing.state === 'deleting') {
    return { action: 'skipped', linkId: existing?.id, skipReason: 'no_link' }
  }
  if (existing.placement === 'external') {
    await runHubReadCommittedTx(deps.em.fork(), async (trx) => {
      if (fence) await checkHubFence(trx, fence)
      const extRows = await findExternalEventsForLink(trx, existing)
      for (const ext of extRows) ext.deletedAt = now
      const link = await trx.findOne(CalendarEventLink, { id: existing.id, deletedAt: null })
      if (link) {
        link.externalStatus = 'cancelled'
        link.contentHash = null
        link.lastSeenAt = now
      }
      await trx.flush()
    })
    return { action: 'external_deleted', linkId: existing.id, interactionId: null }
  }
  if (existing.placement === 'interaction' && existing.interactionId) {
    const row = await deps.interactions.findById({
      interactionId: existing.interactionId,
      tenantId: connection.tenantId,
      organizationId,
      includeDeleted: true,
    })
    if (!row || row.deletedAt) {
      return { action: 'skipped', linkId: existing.id, skipReason: 'interaction_missing' }
    }
    return applyCancellationEdge(deps, {
      connection,
      link: existing,
      row,
      eventUpdatedAt: event.updatedAt ? parseIsoDate(event.updatedAt) : null,
      eventVersion: event.version ?? null,
      isGone: false,
      fromDeletedIds: input.fromDeletedIds ?? false,
      fence,
      now,
    })
  }
  return { action: 'skipped', linkId: existing.id, skipReason: 'skipped_placement' }
}

export async function applyGoneCopyRule(
  deps: ApplyEventDeps,
  input: {
    connection: CalendarConnection
    link: CalendarEventLink
    fence?: HubFenceSpec
  },
): Promise<ApplyEventOutcome> {
  const now = (deps.now ?? (() => new Date()))()
  const { connection, link, fence } = input
  const organizationId = connection.organizationId!

  if (link.state === 'unlinked' || link.state === 'deleting') {
    return { action: 'skipped', linkId: link.id, skipReason: link.state }
  }

  if (link.placement === 'external') {
    await runHubReadCommittedTx(deps.em.fork(), async (trx) => {
      if (fence) await checkHubFence(trx, fence)
      const persisted = await trx.findOne(CalendarEventLink, { id: link.id, deletedAt: null })
      if (persisted) {
        persisted.state = 'unlinked'
        persisted.unlinkReason = persisted.unlinkReason ?? 'sweep'
        persisted.isPrimary = false
        persisted.contentHash = null
        persisted.stateChangedAt = now
      }
      const extRows = await findExternalEventsForLink(trx, link)
      for (const ext of extRows) ext.deletedAt = now
      await trx.flush()
    })
    return { action: 'gone_unlinked', linkId: link.id, interactionId: null }
  }

  if (link.placement === 'interaction' && link.interactionId) {
    const row = await deps.interactions.findById({
      interactionId: link.interactionId,
      tenantId: connection.tenantId,
      organizationId,
      includeDeleted: true,
    })
    if (!row || row.deletedAt) {
      await runHubReadCommittedTx(deps.em.fork(), async (trx) => {
        if (fence) await checkHubFence(trx, fence)
        const persisted = await trx.findOne(CalendarEventLink, { id: link.id, deletedAt: null })
        if (persisted) {
          persisted.state = 'unlinked'
          persisted.unlinkReason = persisted.unlinkReason ?? 'sweep'
          persisted.isPrimary = false
          persisted.contentHash = null
          persisted.stateChangedAt = now
        }
        await trx.flush()
      })
      return { action: 'gone_unlinked', linkId: link.id, interactionId: link.interactionId }
    }

    return applyCancellationEdge(deps, {
      connection,
      link,
      row,
      eventUpdatedAt: null,
      eventVersion: null,
      isGone: true,
      fromDeletedIds: false,
      fence,
      now,
    })
  }

  return { action: 'skipped', linkId: link.id, skipReason: 'skipped_placement' }
}

async function handleMissingInteractionOnApply(
  deps: ApplyEventDeps,
  input: {
    connection: CalendarConnection
    link: CalendarEventLink
    event: NormalizedCalendarEvent
    isSoftDeleted: boolean
    contentHash: string
    attendeeHashes: string[]
    fence?: HubFenceSpec
    now: Date
  },
): Promise<ApplyEventOutcome> {
  const { connection, link, event, isSoftDeleted, contentHash, attendeeHashes, fence, now } = input
  const organizationId = connection.organizationId!
  const interactionId = link.interactionId!

  const outcome = await runHubReadCommittedTx(deps.em.fork(), async (trx) => {
    if (fence) await checkHubFence(trx, fence)
    if (link.icalUid) await acquireMeetingLock(trx, organizationId, link.icalUid)
    await acquireInteractionLock(trx, interactionId)

    const deletingSibling = await trx.findOne(CalendarEventLink, {
      tenantId: connection.tenantId,
      organizationId,
      interactionId,
      state: 'deleting',
      deletedAt: null,
    })
    if (deletingSibling) {
      return { skipped: true as const }
    }

    const persisted = await trx.findOne(CalendarEventLink, { id: link.id, deletedAt: null })
    if (!persisted) return { skipped: true as const }

    persisted.placement = 'external'
    persisted.state = 'linked'
    persisted.stateChangedAt = now
    persisted.interactionId = null
    persisted.isPrimary = false
    persisted.contentHash = contentHash
    persisted.attendeeEmailHashes = attendeeHashes
    persisted.autoPromoteSuppressedAt = now
    persisted.autoPromoteSuppressedHashes = [...attendeeHashes]
    if (isSoftDeleted) {
      persisted.detachedFromInteractionId = interactionId
      persisted.statusAtDetach = persisted.externalStatus ?? null
    } else {
      await clearOrphanInteractionStatus(trx, {
        tenantId: connection.tenantId,
        organizationId,
        interactionId,
      })
    }
    await trx.flush()
    await upsertExternalEventRow(trx, persisted, connection, event)
    return { skipped: false as const }
  })

  if (outcome.skipped) {
    return { action: 'skipped', linkId: link.id, skipReason: 'deleting_sibling' }
  }
  return { action: 'external_upserted', linkId: link.id, interactionId: null }
}
