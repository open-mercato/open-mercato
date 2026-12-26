import { asScopedService, defineProcessDiRegistrar } from '@open-mercato/shared/lib/di/process-registrar'
import { relationOptionAccessKey, type RelationOptionAccess } from '@open-mercato/shared/lib/query/relationOptionAccess'
import type { EntityManager } from '@mikro-orm/postgresql'
import { asValue } from 'awilix'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { createGenericOptimisticLockReader } from '@open-mercato/shared/lib/crud/optimistic-lock'
import { registerOptimisticLockReaders } from '@open-mercato/shared/lib/crud/optimistic-lock-store'
import { StaffLeaveRequest, StaffTimeEntry, StaffTimeProject, StaffTimeReport, StaffTimeTask, StaffTimeEntrySegment } from './data/entities'
import {
  resolveAvailabilityWriteAccess,
  type AvailabilityAccessContext,
  type AvailabilityWriteAccess,
} from './lib/availabilityAccess'
import {
  resolveProjectAccess,
  type ProjectAccess,
  type ProjectAccessContext,
} from './lib/time-tracking/access'
import {
  resolveTimeRoundingStrategy,
  roundMinutes,
  type RoundingSettings,
  type TimeRoundingStrategy,
} from './lib/time-tracking/rounding'
import {
  resolveTimeRate,
  type TimeRateContext,
} from './lib/time-tracking/cost'
import {
  resolveBillability,
  type BillabilityContext,
} from './lib/time-tracking/billability'
import {
  resolveTimesheetCapacity,
  resolveTimesheetCapacityAsync,
  type CapacityContext,
  type CapacityDateRange,
  type CapacityResult,
  type ResolvedCapacity,
} from './lib/time-tracking/capacity'
import {
  evaluateOverlapPolicies,
  type Overlap,
  type OverlapDecision,
  type OverlapPolicyContext,
} from './lib/time-tracking/overlap'
import {
  deriveProjectCode,
  type ProjectCodeContext,
} from './lib/time-tracking/projectCode'
import type { ScopedResolverContext } from './lib/time-tracking/registries/scope'
import { createStaffPrivacyHandler } from './lib/privacy'

registerOptimisticLockReaders({
  'staff.timesheets.time_entry': createGenericOptimisticLockReader({ entity: StaffTimeEntry }),
  'staff.timesheets.time_project': createGenericOptimisticLockReader({ entity: StaffTimeProject }),
  'staff.timesheets.time_report': createGenericOptimisticLockReader({ entity: StaffTimeReport }),
  'staff.timesheets.time_task': createGenericOptimisticLockReader({ entity: StaffTimeTask }),
  'staff.timesheets.time_entry_segment': createGenericOptimisticLockReader({ entity: StaffTimeEntrySegment }),
  'staff.leave_request': createGenericOptimisticLockReader({ entity: StaffLeaveRequest }),
})

export type AvailabilityAccessResolver = {
  resolveAvailabilityWriteAccess(
    ctx: AvailabilityAccessContext,
  ): Promise<AvailabilityWriteAccess>
}

export type TimeTrackingAccessResolver = {
  resolveProjectAccess(ctx: ProjectAccessContext): Promise<ProjectAccess>
}

/**
 * EP-32…EP-41 keep their registries in plain module scope so the browser bundle
 * can reach them (four of the strategies back client previews that cannot
 * resolve DI). These DI keys are the SERVER entry point to the same registries:
 * they exist so an app can replace a resolver wholesale through `entry.overrides`
 * DI without patching the module, and so server code follows the "never `new` a
 * resolver" rule. Resolving one and calling the module function are equivalent.
 */
export type TimeRoundingResolver = {
  resolveStrategy(ctx?: ScopedResolverContext | null): TimeRoundingStrategy
  roundMinutes(raw: number, settings: RoundingSettings, ctx?: ScopedResolverContext | null): number
}

export type TimeRateResolverService = {
  resolveRate(ctx: TimeRateContext): number | null
}

export type BillabilityResolverService = {
  resolveBillability(ctx: BillabilityContext): boolean
}

export type TimeCapacityResolver = {
  /** @deprecated Synchronous; never consults a provider's `resolveAsync`. Use `resolveCapacityAsync`. */
  resolveCapacity(
    staffMemberId: string | null,
    dateRange: CapacityDateRange,
    ctx: CapacityContext,
  ): CapacityResult
  resolveCapacityAsync?(
    staffMemberId: string | null,
    dateRange: CapacityDateRange,
    ctx: CapacityContext,
  ): Promise<ResolvedCapacity>
}

export type OverlapPolicyResolver = {
  evaluate(spans: readonly Overlap[], ctx: OverlapPolicyContext): OverlapDecision
}

export type ProjectCodeResolver = {
  generate(name: string, taken: Set<string>, ctx?: ProjectCodeContext | null): string
}

const timeEntryRelationAccess: RelationOptionAccess = async ({ auth, container, tenantId, organizationId }) => {
  const { scopeTimeEntryList } = await import('./api/interceptors')
  const scoped = await scopeTimeEntryList(undefined, {
    userId: auth.sub,
    tenantId,
    organizationId,
    container,
    em: container.resolve<EntityManager>('em'),
  })
  if (!scoped.ok) return null
  const { buildScopedTimeEntryListFilters } = await import('./api/timesheets/time-entries/route')
  return {
    filters: await buildScopedTimeEntryListFilters({ page: 1, pageSize: 50, staffMemberId: scoped.query?.staffMemberId }, {
      auth: { ...auth, tenantId, orgId: organizationId },
      container,
      organizationScope: null,
      selectedOrganizationId: organizationId,
      organizationIds: [organizationId],
    }),
  }
}

export function register(container: AppContainer) {
  const resolver: AvailabilityAccessResolver = { resolveAvailabilityWriteAccess }
  const timeTrackingResolver: TimeTrackingAccessResolver = { resolveProjectAccess }
  const timeRoundingResolver: TimeRoundingResolver = {
    resolveStrategy: resolveTimeRoundingStrategy,
    roundMinutes,
  }
  const timeRateResolver: TimeRateResolverService = { resolveRate: resolveTimeRate }
  const timeBillabilityResolver: BillabilityResolverService = { resolveBillability }
  const timeCapacityResolver: TimeCapacityResolver = {
    resolveCapacity: resolveTimesheetCapacity,
    resolveCapacityAsync: resolveTimesheetCapacityAsync,
  }
  const timeOverlapPolicyResolver: OverlapPolicyResolver = { evaluate: evaluateOverlapPolicies }
  const timeProjectCodeResolver: ProjectCodeResolver = {
    generate: (name, taken, ctx) => deriveProjectCode(name, taken, ctx ?? undefined),
  }
  container.register({
    [relationOptionAccessKey('staff:staff_time_entry')]: asValue(timeEntryRelationAccess),
    availabilityAccessResolver: asValue(resolver),
    timeTrackingAccessResolver: asValue(timeTrackingResolver),
    timeRoundingResolver: asValue(timeRoundingResolver),
    timeRateResolver: asValue(timeRateResolver),
    timeBillabilityResolver: asValue(timeBillabilityResolver),
    timeCapacityResolver: asValue(timeCapacityResolver),
    timeOverlapPolicyResolver: asValue(timeOverlapPolicyResolver),
    timeProjectCodeResolver: asValue(timeProjectCodeResolver),
    staffPrivacyHandler: asScopedService((scope) =>
      createStaffPrivacyHandler(scope.resolve<EntityManager>('em')),
    ),
  })
}

defineProcessDiRegistrar(register)
