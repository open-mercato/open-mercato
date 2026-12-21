import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { PlannerAvailabilityRule } from '@open-mercato/core/modules/planner/data/entities'
import type { PlannerAvailabilityService } from '@open-mercato/core/modules/planner/services/plannerAvailabilityService'
import { ResourcesResource } from '@open-mercato/core/modules/resources/data/entities'
import { StaffLeaveRequest, StaffTeamMember } from '../data/entities'
import { AVAILABILITY_WINDOW_DAY_MS, buildStaffAvailabilityWindows } from './availabilityWindows'

export const CALENDAR_BUSY_READER_DI_KEY = 'customerInteractionReader'

export const staffFreeSlotBusyKinds = ['appointment', 'unavailable', 'leave', 'tentative'] as const
export type StaffFreeSlotBusyKind = typeof staffFreeSlotBusyKinds[number]

export type FreeSlotPeriod = { start: number; end: number }
export type FreeSlotBlocker = FreeSlotPeriod & { kind: StaffFreeSlotBusyKind; source: 'staff' | 'resource' }

/**
 * Structural slice of the customers-owned `customerInteractionReader` DI service.
 * Declared locally so staff never imports customers: when the customers module is
 * absent the reader is unregistered and calendar appointments are simply not checked.
 */
type CalendarBusyReader = {
  listBusyIntervals: (
    em: EntityManager,
    scope: { tenantId: string; organizationIds: string[] | null },
    query: {
      from: Date
      to: Date
      userIds?: readonly string[]
      resourceIds?: readonly string[]
      excludeInteractionIds?: readonly string[]
    },
  ) => Promise<Array<{ start: Date; end: Date }>>
}

function isCalendarBusyReader(value: unknown): value is CalendarBusyReader {
  return !!value && typeof value === 'object' && typeof (value as { listBusyIntervals?: unknown }).listBusyIntervals === 'function'
}

function mergePeriods(periods: readonly FreeSlotPeriod[]): FreeSlotPeriod[] {
  const sorted = periods
    .filter((period) => period.end > period.start)
    .map((period) => ({ start: period.start, end: period.end }))
    .sort((left, right) => left.start - right.start || left.end - right.end)
  const merged: FreeSlotPeriod[] = []
  for (const period of sorted) {
    const previous = merged.at(-1)
    if (previous && period.start <= previous.end) previous.end = Math.max(previous.end, period.end)
    else merged.push(period)
  }
  return merged
}

/**
 * Cuts `[range.start, range.end)` into consecutive `slotMinutes` slots whose starts sit on
 * a `stepMinutes` grid anchored at `range.start`, keeping only slots that overlap no blocker
 * and do not start before `notBefore`.
 */
export function computeFreeSlots(input: {
  range: FreeSlotPeriod
  blockers: readonly FreeSlotPeriod[]
  slotMinutes: number
  stepMinutes?: number
  notBefore?: number | null
  limit: number
}): { slots: FreeSlotPeriod[]; truncated: boolean } {
  const slotMs = input.slotMinutes * 60_000
  const stepMs = (input.stepMinutes ?? input.slotMinutes) * 60_000
  const busy = mergePeriods(input.blockers)
  const slots: FreeSlotPeriod[] = []
  if (slotMs <= 0 || stepMs <= 0) return { slots, truncated: false }
  let cursor = input.range.start
  if (input.notBefore != null && input.notBefore > cursor) {
    cursor += Math.ceil((input.notBefore - cursor) / stepMs) * stepMs
  }
  let busyIndex = 0
  while (cursor + slotMs <= input.range.end) {
    const slotEnd = cursor + slotMs
    while (busyIndex < busy.length && busy[busyIndex].end <= cursor) busyIndex += 1
    const blocker = busy[busyIndex]
    if (blocker && blocker.start < slotEnd) {
      const resume = blocker.end
      cursor = input.range.start + Math.ceil((resume - input.range.start) / stepMs) * stepMs
      continue
    }
    if (slots.length >= input.limit) return { slots, truncated: true }
    slots.push({ start: cursor, end: slotEnd })
    cursor += stepMs
  }
  return { slots, truncated: false }
}

type LoadBlockersInput = {
  container: AwilixContainer
  em: EntityManager
  tenantId: string
  organizationId: string
  busyOrganizationIds: string[] | null
  userId: string
  resourceId?: string | null
  from: Date
  to: Date
  excludeInteractionIds?: readonly string[]
}

export type LoadedFreeSlotBlockers = {
  blockers: FreeSlotBlocker[]
  hasStaffProfile: boolean
  hasWorkingHours: boolean
  calendarChecked: boolean
  resourceFound: boolean
}

async function loadScheduleRules(
  em: EntityManager,
  scope: { tenantId: string; organizationId: string },
  subjectType: 'member' | 'resource',
  subjectIds: string[],
  ruleSetIds: string[],
) {
  if (!subjectIds.length && !ruleSetIds.length) return []
  return findWithDecryption(em, PlannerAvailabilityRule, {
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    deletedAt: null,
    $or: [
      ...(subjectIds.length ? [{ subjectType, subjectId: { $in: subjectIds } }] : []),
      ...(ruleSetIds.length ? [{ subjectType: 'ruleset' as const, subjectId: { $in: ruleSetIds } }] : []),
    ],
  }, { fields: ['id', 'organizationId', 'tenantId', 'subjectType', 'subjectId', 'kind', 'timezone', 'rrule', 'exdates',
    'note', 'unavailabilityReasonEntryId', 'unavailabilityReasonValue'] }, scope)
}

function toBlockers(
  windows: ReturnType<typeof buildStaffAvailabilityWindows>,
  source: FreeSlotBlocker['source'],
): FreeSlotBlocker[] {
  return windows.map((window) => ({ start: window.start, end: window.end, kind: window.kind, source }))
}

/**
 * Loads everything that makes a staff member (and optionally a resource) unavailable in a
 * range: planner availability rules and rule sets (outside working hours, explicit
 * unavailability), approved and pending leave, and — when the customers module is present —
 * open calendar interactions they own, attend, or are linked to.
 */
export async function loadFreeSlotBlockers(input: LoadBlockersInput): Promise<LoadedFreeSlotBlockers> {
  const scope = { tenantId: input.tenantId, organizationId: input.organizationId }
  const range = { start: input.from, end: input.to }
  const planner = input.container.resolve<PlannerAvailabilityService>('plannerAvailabilityService')
  const blockers: FreeSlotBlocker[] = []

  const members = await findWithDecryption(input.em, StaffTeamMember, {
    ...scope,
    deletedAt: null,
    userId: input.userId,
    isActive: true,
  }, { fields: ['id', 'organizationId', 'tenantId', 'userId', 'availabilityRuleSetId'] }, scope)
  const memberIds = members.map((member) => member.id)
  const memberRuleSetIds = Array.from(new Set(members.flatMap((member) => member.availabilityRuleSetId ? [member.availabilityRuleSetId] : [])))
  let hasWorkingHours = false
  if (members.length) {
    const [rules, leaves] = await Promise.all([
      loadScheduleRules(input.em, scope, 'member', memberIds, memberRuleSetIds),
      findWithDecryption(input.em, StaffLeaveRequest, {
        ...scope,
        deletedAt: null,
        member: { $in: memberIds },
        status: { $in: ['approved', 'pending'] },
        startDate: { $lte: new Date(input.to.getTime() + AVAILABILITY_WINDOW_DAY_MS) },
        endDate: { $gte: new Date(input.from.getTime() - 2 * AVAILABILITY_WINDOW_DAY_MS) },
      }, { fields: ['id', 'organizationId', 'tenantId', 'member', 'status', 'startDate', 'endDate', 'timezone',
        'note', 'unavailabilityReasonEntryId', 'unavailabilityReasonValue'] }, scope),
    ])
    for (const member of members) {
      const memberRules = rules.filter((rule) => rule.subjectType === 'member' && rule.subjectId === member.id)
      const ruleSetRules = member.availabilityRuleSetId
        ? rules.filter((rule) => rule.subjectType === 'ruleset' && rule.subjectId === member.availabilityRuleSetId)
        : null
      if (memberRules.some((rule) => rule.kind === 'availability') || (ruleSetRules?.length ?? 0) > 0) hasWorkingHours = true
      const memberLeaves = leaves.filter((leave) => (typeof leave.member === 'string' ? leave.member : leave.member.id) === member.id)
      blockers.push(...toBlockers(buildStaffAvailabilityWindows({
        planner,
        range,
        ruleSetRules,
        memberRules,
        leaveRequests: memberLeaves,
        canReadPlannerReasons: false,
        canReadLeaveReasons: false,
      }), 'staff'))
    }
  }

  let resourceFound = false
  if (input.resourceId) {
    const resource = await findOneWithDecryption(input.em, ResourcesResource, {
      ...scope,
      id: input.resourceId,
      deletedAt: null,
      isActive: true,
    }, { fields: ['id', 'organizationId', 'tenantId', 'availabilityRuleSetId'] }, scope)
    if (resource) {
      resourceFound = true
      const ruleSetIds = resource.availabilityRuleSetId ? [resource.availabilityRuleSetId] : []
      const rules = await loadScheduleRules(input.em, scope, 'resource', [resource.id], ruleSetIds)
      blockers.push(...toBlockers(buildStaffAvailabilityWindows({
        planner,
        range,
        ruleSetRules: resource.availabilityRuleSetId
          ? rules.filter((rule) => rule.subjectType === 'ruleset' && rule.subjectId === resource.availabilityRuleSetId)
          : null,
        memberRules: rules.filter((rule) => rule.subjectType === 'resource' && rule.subjectId === resource.id),
        leaveRequests: [],
        canReadPlannerReasons: false,
        canReadLeaveReasons: false,
      }), 'resource'))
    }
  }

  const reader = tryResolve<unknown>(input.container, CALENDAR_BUSY_READER_DI_KEY)
  const calendarChecked = isCalendarBusyReader(reader)
  if (isCalendarBusyReader(reader)) {
    const busy = await reader.listBusyIntervals(input.em, {
      tenantId: input.tenantId,
      organizationIds: input.busyOrganizationIds,
    }, {
      from: input.from,
      to: input.to,
      userIds: [input.userId],
      resourceIds: resourceFound && input.resourceId ? [input.resourceId] : [],
      excludeInteractionIds: input.excludeInteractionIds ?? [],
    })
    for (const interval of busy) {
      blockers.push({
        start: Math.max(interval.start.getTime(), input.from.getTime()),
        end: Math.min(interval.end.getTime(), input.to.getTime()),
        kind: 'appointment',
        source: 'staff',
      })
    }
  }

  return {
    blockers: blockers.filter((blocker) => blocker.end > blocker.start)
      .sort((left, right) => left.start - right.start || left.end - right.end),
    hasStaffProfile: members.length > 0,
    hasWorkingHours,
    calendarChecked,
    resourceFound,
  }
}
