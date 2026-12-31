import {
  buildManifestBase,
  formatAnchorDate,
  seedRecordId,
} from '@open-mercato/shared/lib/perfSeed'
import type {
  StaffLeaveRequestStatus,
  StaffTimeProjectStatus,
  StaffTimeReportStatus,
} from '@open-mercato/core/modules/staff/data/entities'
import {
  planTask,
  planTeamMember,
  planTimeEntry,
  planTimeReport,
} from './generator'
import {
  FIRST_NAMES,
  LAST_NAME_HEADS,
  LEAVE_REQUEST_STATUSES,
  NO_MATCH_TERMS,
  STAFF_PERF_SUITE,
  UNIQUE_SURNAME_PREFIX,
} from './profile'
import type {
  StaffGeneratorContext,
  StaffManifestCounts,
  StaffPerfManifest,
} from './types'

export type StaffSearchTerm = { term: string; expected: number }

export type StaffPerfCatalog = {
  version: 1
  suite: typeof STAFF_PERF_SUITE
  profile: string
  tier: string
  seed: number
  anchor: string
  scale: number
  tenantId: string
  organizationId: string
  teams: string[]
  roles: string[]
  tags: string[]
  owners: string[]
  projects: {
    all: string[]
    hot: string[]
    byStatus: Record<StaffTimeProjectStatus, string[]>
  }
  members: {
    all: string[]
    hot: string[]
    active: string[]
    inactive: string[]
    linkedToUsers: string[]
  }
  leaveRequests: {
    byStatus: Record<StaffLeaveRequestStatus, string[]>
  }
  tasks: {
    all: string[]
    recent: string[]
    bySource: { internal: string[]; portal: string[] }
  }
  supportTickets: {
    all: string[]
    byCategory: Record<string, string[]>
  }
  timeEntries: {
    recent: string[]
    billable: string[]
    nonBillable: string[]
    locked: string[]
  }
  timeReports: {
    byStatus: Record<StaffTimeReportStatus, string[]>
  }
  dictionaries: {
    activityTypes: string[]
    addressTypes: string[]
    supportCategories: string[]
  }
  searchTerms: {
    unique: StaffSearchTerm[]
    prefix: StaffSearchTerm[]
    common: StaffSearchTerm[]
    noMatch: StaffSearchTerm[]
  }
}

const UNIQUE_TERM_LIMIT = 40
const PREFIX_TERM_LIMIT = 10
const COMMON_FIRST_NAME_LIMIT = 12
const COMMON_LAST_NAME_LIMIT = 6

function pushCapped<T>(target: T[], value: T, cap: number): void {
  if (target.length < cap) target.push(value)
}

function increment(map: Map<string, number>, key: string): void {
  map.set(key, (map.get(key) ?? 0) + 1)
}

function topEntries(map: Map<string, number>, limit: number): StaffSearchTerm[] {
  return Array.from(map.entries())
    .sort((left, right) => right[1] - left[1] || (left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0))
    .slice(0, limit)
    .map(([term, expected]) => ({ term, expected }))
}

function prefixCollidesWithFirstNames(prefix: string): boolean {
  const lowered = prefix.toLowerCase()
  if (UNIQUE_SURNAME_PREFIX.toLowerCase().startsWith(lowered) || lowered.startsWith(UNIQUE_SURNAME_PREFIX.toLowerCase())) {
    return true
  }
  return FIRST_NAMES.some((name) => name.toLowerCase().startsWith(lowered))
}

export function buildStaffManifest(
  ctx: StaffGeneratorContext,
  counts: StaffManifestCounts,
  timing: { startedAt: string; finishedAt: Date },
): StaffPerfManifest {
  return buildManifestBase({
    suite: STAFF_PERF_SUITE,
    profile: ctx.profile.id,
    tier: ctx.tier,
    seed: ctx.seed,
    anchor: formatAnchorDate(ctx.anchor),
    scale: ctx.scale,
    scope: ctx.scope,
    counts,
    startedAt: timing.startedAt,
    finishedAt: timing.finishedAt,
  })
}

export function buildStaffCatalog(ctx: StaffGeneratorContext): StaffPerfCatalog {
  const cap = ctx.profile.catalogCap
  const projectsByStatus: Record<StaffTimeProjectStatus, string[]> = {
    active: [],
    on_hold: [],
    completed: [],
  }
  const allProjects: string[] = []
  const hotProjects: string[] = []
  for (const project of ctx.refs.projects) {
    pushCapped(allProjects, project.id, cap)
    pushCapped(hotProjects, project.id, ctx.profile.hotSetProjects)
    pushCapped(projectsByStatus[project.status], project.id, cap)
  }

  const membersAll: string[] = []
  const membersHot: string[] = []
  const membersActive: string[] = []
  const membersInactive: string[] = []
  const membersLinked: string[] = []
  const leaveByStatus: Record<StaffLeaveRequestStatus, string[]> = {
    pending: [],
    approved: [],
    rejected: [],
  }
  const firstNameCounts = new Map<string, number>()
  const lastNameCounts = new Map<string, number>()
  const uniqueTerms: StaffSearchTerm[] = []

  for (let memberIndex = 0; memberIndex < ctx.memberCount; memberIndex += 1) {
    const plan = planTeamMember(ctx, memberIndex)
    pushCapped(membersAll, plan.id, cap)
    pushCapped(membersHot, plan.id, ctx.profile.hotSetMembers)
    if (plan.isActive) pushCapped(membersActive, plan.id, cap)
    else pushCapped(membersInactive, plan.id, cap)
    if (plan.userId) pushCapped(membersLinked, plan.id, cap)

    increment(firstNameCounts, plan.firstName)
    if (plan.uniqueSurname) {
      pushCapped(uniqueTerms, { term: plan.lastName, expected: 1 }, UNIQUE_TERM_LIMIT)
    } else {
      increment(lastNameCounts, plan.lastName)
    }

    for (let leaveOrdinal = 0; leaveOrdinal < plan.leaveCount; leaveOrdinal += 1) {
      const status = LEAVE_REQUEST_STATUSES[(memberIndex + leaveOrdinal) % LEAVE_REQUEST_STATUSES.length]
      const leaveId = seedRecordId(ctx.namespace, 'leave-request', memberIndex, leaveOrdinal)
      pushCapped(leaveByStatus[status], leaveId, cap)
    }
  }

  const tasksAll: string[] = []
  const tasksRecent: string[] = []
  const tasksInternal: string[] = []
  const tasksPortal: string[] = []
  const ticketsAll: string[] = []
  const ticketsByCategory: Record<string, string[]> = {}
  for (const category of ctx.refs.dictionaries.supportCategories) {
    ticketsByCategory[category.value] = []
  }

  for (let taskIndex = 0; taskIndex < ctx.taskCount; taskIndex += 1) {
    const plan = planTask(ctx, taskIndex)
    pushCapped(tasksAll, plan.id, cap)
    if (plan.source === 'internal') pushCapped(tasksInternal, plan.id, cap)
    else pushCapped(tasksPortal, plan.id, cap)

    if (plan.supportTicketId) {
      pushCapped(ticketsAll, plan.supportTicketId, cap)
      const category = ctx.refs.dictionaries.supportCategories[plan.categoryIndex]
      if (category) {
        ticketsByCategory[category.value] ??= []
        pushCapped(ticketsByCategory[category.value], plan.supportTicketId, cap)
      }
    }
  }
  for (let taskIndex = Math.max(0, ctx.taskCount - Math.min(cap, ctx.taskCount)); taskIndex < ctx.taskCount; taskIndex += 1) {
    pushCapped(tasksRecent, seedRecordId(ctx.namespace, 'task', taskIndex), cap)
  }

  const entriesRecent: string[] = []
  const entriesBillable: string[] = []
  const entriesNonBillable: string[] = []
  const entriesLocked: string[] = []
  for (let entryIndex = 0; entryIndex < ctx.entryCount; entryIndex += 1) {
    const plan = planTimeEntry(ctx, entryIndex)
    if (plan.isBillable) pushCapped(entriesBillable, plan.id, cap)
    else pushCapped(entriesNonBillable, plan.id, cap)
    if (plan.lockedReportId) pushCapped(entriesLocked, plan.id, cap)
    if (entryIndex >= ctx.entryCount - Math.min(cap, ctx.entryCount)) {
      pushCapped(entriesRecent, plan.id, cap)
    }
  }

  const reportsByStatus: Record<StaffTimeReportStatus, string[]> = {
    draft: [],
    closed: [],
  }
  for (let reportIndex = 0; reportIndex < ctx.reportCount; reportIndex += 1) {
    const plan = planTimeReport(ctx, reportIndex)
    pushCapped(reportsByStatus[plan.status], plan.id, cap)
  }

  const prefixTerms: StaffSearchTerm[] = []
  for (const head of LAST_NAME_HEADS) {
    if (prefixTerms.length >= PREFIX_TERM_LIMIT) break
    if (prefixCollidesWithFirstNames(head)) continue
    const lowered = head.toLowerCase()
    let expected = 0
    for (const [lastName, count] of lastNameCounts) {
      if (lastName.toLowerCase().startsWith(lowered)) expected += count
    }
    if (expected > 0) {
      prefixTerms.push({ term: head, expected })
    }
  }

  return {
    version: 1,
    suite: STAFF_PERF_SUITE,
    profile: ctx.profile.id,
    tier: ctx.tier,
    seed: ctx.seed,
    anchor: formatAnchorDate(ctx.anchor),
    scale: ctx.scale,
    tenantId: ctx.scope.tenantId,
    organizationId: ctx.scope.organizationId,
    teams: ctx.refs.teams.slice(0, cap).map((team) => team.id),
    roles: ctx.refs.roles.slice(0, cap).map((role) => role.id),
    tags: ctx.refs.tags.slice(0, cap).map((tag) => tag.id),
    owners: ctx.refs.owners.slice(0, cap),
    projects: {
      all: allProjects,
      hot: hotProjects,
      byStatus: projectsByStatus,
    },
    members: {
      all: membersAll,
      hot: membersHot,
      active: membersActive,
      inactive: membersInactive,
      linkedToUsers: membersLinked,
    },
    leaveRequests: {
      byStatus: leaveByStatus,
    },
    tasks: {
      all: tasksAll,
      recent: tasksRecent,
      bySource: { internal: tasksInternal, portal: tasksPortal },
    },
    supportTickets: {
      all: ticketsAll,
      byCategory: ticketsByCategory,
    },
    timeEntries: {
      recent: entriesRecent,
      billable: entriesBillable,
      nonBillable: entriesNonBillable,
      locked: entriesLocked,
    },
    timeReports: {
      byStatus: reportsByStatus,
    },
    dictionaries: {
      activityTypes: ctx.refs.dictionaries.activityTypes.map((entry) => entry.value),
      addressTypes: ctx.refs.dictionaries.addressTypes.map((entry) => entry.value),
      supportCategories: ctx.refs.dictionaries.supportCategories.map((entry) => entry.value),
    },
    searchTerms: {
      unique: uniqueTerms,
      prefix: prefixTerms,
      common: [
        ...topEntries(firstNameCounts, COMMON_FIRST_NAME_LIMIT),
        ...topEntries(lastNameCounts, COMMON_LAST_NAME_LIMIT),
      ],
      noMatch: NO_MATCH_TERMS.map((term) => ({ term, expected: 0 })),
    },
  }
}
