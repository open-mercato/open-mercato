import type { EntityManager } from '@mikro-orm/postgresql'
import { sql } from 'kysely'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { expandOccurrencesWithLimit } from '@open-mercato/core/helpers/calendar/recurrence'
import { projectCalendarInteractionTiming } from '@open-mercato/core/helpers/calendar/interactionTiming'
import { CustomerInteraction } from '../../data/entities'
import { TERMINAL_INTERACTION_STATUS_LIST } from '../interactionStatus'
import { resolveKyselyClient } from '../kysely'

export const BUSY_INTERVAL_MAX_RANGE_DAYS = 93
export const BUSY_INTERVAL_MAX_CANDIDATES = 2000
const DAY_MS = 24 * 60 * 60 * 1000
const NON_CALENDAR_INTERACTION_TYPES = ['email']
const RESOURCE_LINK_TYPE = 'resource'

export type BusyIntervalScope = { tenantId: string; organizationIds: string[] | null }

export type BusyIntervalQuery = {
  from: Date
  to: Date
  userIds?: readonly string[]
  resourceIds?: readonly string[]
  excludeInteractionIds?: readonly string[]
}

/**
 * Time occupancy of a calendar interaction. Deliberately carries no title, body,
 * subject or participant identity: free/busy answers "when", never "what" or "with whom".
 */
export type BusyInterval = {
  interactionId: string
  organizationId: string
  start: Date
  end: Date
  allDay: boolean
  userIds: string[]
  resourceIds: string[]
}

type BusyCandidate = {
  id: string
  organizationId: string
  status: string
  interactionType: string
  scheduledAt?: Date | null
  occurredAt?: Date | null
  durationMinutes?: number | null
  timezone?: string | null
  allDay?: boolean | null
  recurrenceRule?: string | null
  recurrenceEnd?: Date | null
  ownerUserId?: string | null
  participants?: Array<{ userId?: string | null }> | null
  linkedEntities?: Array<{ id?: string | null; type?: string | null }> | null
}

type BusyCandidateDb = {
  customer_interactions: {
    id: string
    tenant_id: string
    organization_id: string
    status: string
    interaction_type: string
    scheduled_at: Date | string | null
    occurred_at: Date | string | null
    duration_minutes: number | null
    recurrence_rule: string | null
    deleted_at: Date | string | null
  }
}

function isoOrNull(value: Date | null | undefined): string | null {
  if (!value) return null
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? null : date.toISOString()
}

function matchedUserIds(candidate: BusyCandidate, userIds: ReadonlySet<string>): string[] {
  const matched = new Set<string>()
  if (candidate.ownerUserId && userIds.has(candidate.ownerUserId)) matched.add(candidate.ownerUserId)
  for (const participant of candidate.participants ?? []) {
    const userId = participant?.userId
    if (typeof userId === 'string' && userIds.has(userId)) matched.add(userId)
  }
  return [...matched]
}

function matchedResourceIds(candidate: BusyCandidate, resourceIds: ReadonlySet<string>): string[] {
  const matched = new Set<string>()
  for (const link of candidate.linkedEntities ?? []) {
    if (link?.type === RESOURCE_LINK_TYPE && typeof link.id === 'string' && resourceIds.has(link.id)) matched.add(link.id)
  }
  return [...matched]
}

/**
 * Projects already-loaded interactions onto the busy intervals that overlap
 * `[from, to)`, expanding recurring series. Pure so it can be unit tested.
 */
export function projectBusyIntervals(candidates: readonly BusyCandidate[], query: BusyIntervalQuery): BusyInterval[] {
  const userIds = new Set(query.userIds ?? [])
  const resourceIds = new Set(query.resourceIds ?? [])
  const excluded = new Set(query.excludeInteractionIds ?? [])
  const intervals: BusyInterval[] = []
  for (const candidate of candidates) {
    if (excluded.has(candidate.id)) continue
    if (TERMINAL_INTERACTION_STATUS_LIST.includes(candidate.status)) continue
    if (NON_CALENDAR_INTERACTION_TYPES.includes(candidate.interactionType)) continue
    const users = matchedUserIds(candidate, userIds)
    const resources = matchedResourceIds(candidate, resourceIds)
    if (users.length === 0 && resources.length === 0) continue
    const timing = projectCalendarInteractionTiming({
      id: candidate.id,
      interactionType: candidate.interactionType,
      status: candidate.status,
      scheduledAt: isoOrNull(candidate.scheduledAt),
      occurredAt: isoOrNull(candidate.occurredAt),
      durationMinutes: candidate.durationMinutes ?? null,
      timezone: candidate.timezone ?? null,
      allDay: candidate.allDay ?? null,
    })
    if (!timing) continue
    const occurrences = expandOccurrencesWithLimit({
      id: candidate.id,
      start: timing.start,
      end: timing.end,
      allDay: timing.allDay,
      raw: {
        recurrenceRule: candidate.recurrenceRule ?? null,
        recurrenceEnd: isoOrNull(candidate.recurrenceEnd),
        timezone: candidate.timezone ?? null,
      },
    }, { from: query.from, to: query.to }).items
    for (const occurrence of occurrences) {
      if (occurrence.end.getTime() <= query.from.getTime() || occurrence.start.getTime() >= query.to.getTime()) continue
      intervals.push({
        interactionId: candidate.id,
        organizationId: candidate.organizationId,
        start: occurrence.start,
        end: occurrence.end,
        allDay: occurrence.allDay,
        userIds: users,
        resourceIds: resources,
      })
    }
  }
  return intervals.sort((left, right) => left.start.getTime() - right.start.getTime() || left.end.getTime() - right.end.getTime())
}

/**
 * Lists the open (non-terminal) scheduled interactions that keep the given users
 * (owner or participant) or resources (linked entity) busy within `[from, to)`.
 *
 * Free/busy is answered without the viewer's record-visibility filters on purpose:
 * a private meeting still occupies its owner's time, and only times are returned.
 * Tenant and organization scoping is always enforced.
 */
export async function listInteractionBusyIntervals(
  em: EntityManager,
  scope: BusyIntervalScope,
  query: BusyIntervalQuery,
): Promise<BusyInterval[]> {
  if (!(query.from instanceof Date) || !(query.to instanceof Date)) return []
  if (Number.isNaN(query.from.getTime()) || Number.isNaN(query.to.getTime())) return []
  if (query.to.getTime() <= query.from.getTime()) return []
  if (query.to.getTime() - query.from.getTime() > BUSY_INTERVAL_MAX_RANGE_DAYS * DAY_MS) {
    throw new Error('[internal] Busy interval range exceeds the supported maximum')
  }
  if (!query.userIds?.length && !query.resourceIds?.length) return []
  if (scope.organizationIds && scope.organizationIds.length === 0) return []
  const db = resolveKyselyClient<BusyCandidateDb>(em)
  if (!db) throw new Error('[internal] listInteractionBusyIntervals requires an entity manager with a Kysely client')

  const fromIso = new Date(query.from.getTime() - DAY_MS).toISOString()
  const toIso = new Date(query.to.getTime() + DAY_MS).toISOString()
  let idQuery = db
    .selectFrom('customer_interactions')
    .select(['id'])
    .where('tenant_id', '=', scope.tenantId)
    .where('deleted_at', 'is', null)
    .where('status', 'not in', [...TERMINAL_INTERACTION_STATUS_LIST])
    .where('interaction_type', 'not in', NON_CALENDAR_INTERACTION_TYPES)
    .where(sql<boolean>`coalesce(occurred_at, scheduled_at) is not null`)
    .where(sql<boolean>`coalesce(occurred_at, scheduled_at) < ${toIso}`)
    .where((eb) => eb.or([
      eb('recurrence_rule', 'is not', null),
      sql<boolean>`coalesce(occurred_at, scheduled_at) + make_interval(mins => coalesce(duration_minutes, 30)) > ${fromIso}`,
    ]))
  if (scope.organizationIds) idQuery = idQuery.where('organization_id', 'in', scope.organizationIds)
  const rows = await idQuery.limit(BUSY_INTERVAL_MAX_CANDIDATES).execute()
  if (!rows.length) return []

  const candidates = await findWithDecryption(
    em,
    CustomerInteraction,
    {
      id: { $in: rows.map((row) => row.id) },
      tenantId: scope.tenantId,
      deletedAt: null,
      ...(scope.organizationIds ? { organizationId: { $in: scope.organizationIds } } : {}),
    },
    undefined,
    { tenantId: scope.tenantId, organizationId: scope.organizationIds?.length === 1 ? scope.organizationIds[0] : null },
  )
  return projectBusyIntervals(candidates as unknown as BusyCandidate[], query)
}
