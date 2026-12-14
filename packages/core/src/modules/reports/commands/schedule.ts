import type { EntityManager } from '@mikro-orm/postgresql'
import { registerCommand, type CommandHandler } from '@open-mercato/shared/lib/commands'
import { emitCrudSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import type { CrudEventsConfig, CrudIndexerConfig } from '@open-mercato/shared/lib/crud/types'
import { Report, ReportSchedule } from '../data/entities'
import {
  scheduleCreateSchema,
  scheduleDeleteSchema,
  scheduleUpdateSchema,
  type ScheduleCreateInput,
  type ScheduleDeleteInput,
  type ScheduleUpdateInput,
} from '../data/validators'
import { parseCadence, computeNextRunAt } from '../lib/schedule-cadence'
import { isReportsAdmin } from '../lib/folder-acl'
import { hasReportFeature } from '../lib/feature-access'
import { resolveScheduleRecipients } from '../lib/recipients'
import { canRunReport } from '../lib/report-access'
import { resolveAccessForUser, type ReportsAccess } from '../lib/access'
import { loadCommandAccess, requireTenant } from './shared'
import { validateAlertCondition } from '../lib/alert-condition'
import type { AlertCondition } from '../data/validators'
import type { ReportDefinition } from '@open-mercato/shared/modules/reports/dsl'
import { createRowUndo, rawInputId } from './row-undo'

/** A condition must reference an output measure of an aggregated (non-pivot) report. */
function assertConditionValid(condition: AlertCondition | null | undefined, report: Report): void {
  if (!condition) return
  const issue = validateAlertCondition(condition, report.definitionJson as ReportDefinition)
  if (issue === 'report_not_aggregated') {
    throw new CrudHttpError(400, { error: 'Alert conditions need a grouped, chart or summary report', code: 'REPORT_ALERT_NOT_SUPPORTED' })
  }
  if (issue === 'unknown_measure') {
    throw new CrudHttpError(400, { error: `Unknown measure '${condition.measure}' for this report`, code: 'REPORT_ALERT_UNKNOWN_MEASURE' })
  }
}

type RecipientLike = { type: string }

export type ScheduleRunAsValue = 'recipient' | 'owner'

export type SchedulePolicyIssue =
  | 'export_feature_required'
  | 'run_as_owner_requires_admin'
  | 'external_recipients_require_run_as_owner'

/**
 * Policy for who may deliver what (spec F-A3, F-A5 / decision D8):
 * - scheduling delivers files, so it requires `reports.export`;
 * - `runAs: 'owner'` mails the owner's view to every recipient, so only
 *   `reports.admin` may choose it;
 * - external email addresses (no user of the organization) have no ACL of
 *   their own, so they are allowed only on an admin's `runAs: 'owner'`
 *   schedule. Callers pass only the truly external recipients here.
 */
export function evaluateSchedulePolicy(
  userFeatures: ReadonlySet<string>,
  runAs: ScheduleRunAsValue,
  recipients: readonly RecipientLike[] | undefined,
): SchedulePolicyIssue | null {
  if (!hasReportFeature(userFeatures, 'reports.export')) return 'export_feature_required'
  const admin = isReportsAdmin(userFeatures)
  if (runAs === 'owner' && !admin) return 'run_as_owner_requires_admin'
  if (recipients?.some((r) => r.type === 'email') && (runAs !== 'owner' || !admin)) {
    return 'external_recipients_require_run_as_owner'
  }
  return null
}

async function assertScheduleAllowed(
  em: EntityManager,
  access: ReportsAccess,
  report: Report,
  recipients: readonly RecipientLike[] | undefined,
  runAs: ScheduleRunAsValue,
): Promise<void> {
  if (!(await canRunReport(em, report, access))) {
    throw new CrudHttpError(403, { error: 'You cannot schedule a report you cannot run', code: 'REPORT_FOLDER_FORBIDDEN' })
  }
  const resolved = recipients?.some((r) => r.type === 'email')
    ? await resolveScheduleRecipients(em, recipients, { tenantId: access.tenantId, organizationId: access.organizationId })
    : null
  const externalOnly: RecipientLike[] = (resolved?.externalEmails ?? []).map(() => ({ type: 'email' }))
  const issue = evaluateSchedulePolicy(access.userFeatures, runAs, externalOnly)
  if (issue === 'export_feature_required') {
    throw new CrudHttpError(403, { error: 'Scheduling requires the reports.export feature', code: 'REPORT_EXPORT_FORBIDDEN' })
  }
  if (issue === 'run_as_owner_requires_admin') {
    throw new CrudHttpError(403, {
      error: 'Only reports administrators can send a schedule as its owner',
      code: 'REPORT_SCHEDULE_RUN_AS_OWNER_FORBIDDEN',
    })
  }
  if (issue === 'external_recipients_require_run_as_owner') {
    throw new CrudHttpError(403, {
      error: 'External email recipients require a reports administrator and "send as owner"',
      code: 'REPORT_SCHEDULE_EXTERNAL_RECIPIENT_FORBIDDEN',
    })
  }
}

type Resolver = { resolve: <T = unknown>(name: string) => T }

/**
 * Enabling runs the schedule as its OWNER (worker), so the owner, not the
 * caller (e.g. an admin re-enabling it), must still be able to run the
 * report; otherwise the schedule would only fail and be disabled again.
 * Fails with 422 and a stable code.
 */
export async function assertOwnerCanRunOnEnable(
  container: Resolver,
  em: EntityManager,
  schedule: Pick<ReportSchedule, 'ownerUserId'>,
  report: Report | null,
  callerAccess: ReportsAccess,
  runAs: ScheduleRunAsValue,
): Promise<void> {
  if (!report) {
    throw new CrudHttpError(422, { error: 'The report of this schedule was deleted', code: 'REPORT_SCHEDULE_REPORT_MISSING' })
  }
  const ownerUserId = schedule.ownerUserId ?? report.ownerUserId ?? null
  if (!ownerUserId) {
    throw new CrudHttpError(422, { error: 'The schedule has no owner', code: 'REPORT_SCHEDULE_OWNER_MISSING' })
  }
  const ownerAccess = ownerUserId === callerAccess.userId
    ? callerAccess
    : await resolveAccessForUser(container, em, ownerUserId, { tenantId: callerAccess.tenantId, organizationId: callerAccess.organizationId })
  if (!(await canRunReport(em, report, ownerAccess))) {
    throw new CrudHttpError(422, {
      error: 'The schedule owner can no longer run this report; give them access to it before enabling the schedule',
      code: 'REPORT_SCHEDULE_OWNER_CANNOT_RUN',
    })
  }
  if (runAs === 'owner' && !isReportsAdmin(ownerAccess.userFeatures)) {
    throw new CrudHttpError(422, {
      error: 'The schedule owner is no longer a reports administrator, required by "Send as owner"',
      code: 'REPORT_SCHEDULE_OWNER_NOT_ADMIN',
    })
  }
}

/** Owner, or report owner for legacy rows, or reports.admin may change a schedule. */
function canManageSchedule(schedule: ReportSchedule, report: Report | null, access: ReportsAccess): boolean {
  if (isReportsAdmin(access.userFeatures)) return true
  const owner = schedule.ownerUserId ?? report?.ownerUserId ?? null
  return owner === access.userId
}

const scheduleIndexer: CrudIndexerConfig<ReportSchedule> = { entityType: 'reports:schedule' }
const scheduleEvents: CrudEventsConfig<ReportSchedule> = {
  module: 'reports',
  entity: 'schedule',
  persistent: true,
  buildPayload: (ctx) => ({
    id: ctx.identifiers.id,
    organizationId: ctx.identifiers.organizationId,
    tenantId: ctx.identifiers.tenantId,
  }),
}

function nextRunFor(cadenceRaw: string, timezone: string, now: Date): Date | null {
  const parsed = parseCadence(cadenceRaw)
  if (!parsed) return null
  return computeNextRunAt(parsed, now, timezone)
}


const scheduleUndo = createRowUndo({
  entity: ReportSchedule,
  resourceKind: 'reports.schedule',
  indexer: scheduleIndexer,
  events: scheduleEvents,
})

const createScheduleCommand: CommandHandler<ScheduleCreateInput, { scheduleId: string }> = {
  id: 'reports.schedule.create',
  async execute(rawInput, ctx) {
    const input = scheduleCreateSchema.parse(rawInput)
    const { tenantId, organizationId } = requireTenant(ctx)
    const em = (ctx.container.resolve('em') as EntityManager).fork()

    const report = await em.findOne(Report, {
      id: input.reportId,
      tenantId,
      organizationId,
      deletedAt: null,
    } as Record<string, unknown>)
    if (!report) throw new CrudHttpError(404, { error: 'Report not found' })
    const access = await loadCommandAccess(ctx, em, tenantId, organizationId)
    const runAs: ScheduleRunAsValue = input.runAs ?? 'recipient'
    await assertScheduleAllowed(em, access, report, input.recipients, runAs)
    assertConditionValid(input.condition, report)

    const schedule = em.create(ReportSchedule, {
      organizationId,
      tenantId,
      ownerUserId: access.userId,
      reportId: input.reportId,
      name: input.name,
      cadence: input.cadence,
      timezone: input.timezone,
      recipientsJson: input.recipients as unknown,
      paramsJson: (input.params ?? {}) as unknown,
      formatsJson: (input.formats ?? ['csv']) as unknown,
      exportDetails: input.exportDetails === true,
      runAs,
      enabled: input.enabled ?? true,
      conditionJson: input.condition ?? null,
      failureCount: 0,
      nextRunAt: nextRunFor(input.cadence, input.timezone, new Date()) ?? undefined,
      createdAt: new Date(),
      updatedAt: new Date(),
    })
    em.persist(schedule)
    await em.flush()

    const dataEngine = ctx.container.resolve('dataEngine') as DataEngine
    await emitCrudSideEffects({
      dataEngine,
      action: 'created',
      entity: schedule,
      identifiers: { id: schedule.id, organizationId, tenantId },
      indexer: scheduleIndexer,
      events: scheduleEvents,
    })
    return { scheduleId: schedule.id }
  },
  ...scheduleUndo.forCreate('Create schedule', (result: { scheduleId: string }) => result.scheduleId),
}

const updateScheduleCommand: CommandHandler<ScheduleUpdateInput, { scheduleId: string }> = {
  id: 'reports.schedule.update',
  async execute(rawInput, ctx) {
    const input = scheduleUpdateSchema.parse(rawInput)
    const { tenantId, organizationId } = requireTenant(ctx)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const schedule = await em.findOne(ReportSchedule, {
      id: input.id,
      tenantId,
      organizationId,
      deletedAt: null,
    } as Record<string, unknown>)
    if (!schedule) throw new CrudHttpError(404, { error: 'Schedule not found' })
    const report = await em.findOne(Report, {
      id: schedule.reportId,
      tenantId,
      organizationId,
      deletedAt: null,
    } as Record<string, unknown>)
    const access = await loadCommandAccess(ctx, em, tenantId, organizationId)
    if (!canManageSchedule(schedule, report, access)) throw new CrudHttpError(403, { error: 'Forbidden' })
    const nextRunAs: ScheduleRunAsValue = input.runAs ?? schedule.runAs ?? 'recipient'
    if (report && (input.recipients !== undefined || input.enabled === true || input.runAs !== undefined)) {
      await assertScheduleAllowed(
        em,
        access,
        report,
        input.recipients ?? (schedule.recipientsJson as RecipientLike[]),
        nextRunAs,
      )
    }
    if (input.enabled === true) {
      await assertOwnerCanRunOnEnable(ctx.container, em, schedule, report, access, nextRunAs)
    }

    let cadenceChanged = false
    if (input.name !== undefined) schedule.name = input.name
    if (input.cadence !== undefined && input.cadence !== schedule.cadence) {
      schedule.cadence = input.cadence
      cadenceChanged = true
    }
    if (input.timezone !== undefined && input.timezone !== schedule.timezone) {
      schedule.timezone = input.timezone
      cadenceChanged = true
    }
    if (input.recipients !== undefined) schedule.recipientsJson = input.recipients
    if (input.params !== undefined) schedule.paramsJson = input.params
    if (input.formats !== undefined) schedule.formatsJson = input.formats
    if (input.exportDetails !== undefined) schedule.exportDetails = input.exportDetails
    if (input.runAs !== undefined) schedule.runAs = input.runAs
    if (input.condition !== undefined) {
      if (input.condition && report) assertConditionValid(input.condition, report)
      if (JSON.stringify(input.condition ?? null) !== JSON.stringify(schedule.conditionJson ?? null)) schedule.lastConditionValue = null
      schedule.conditionJson = input.condition ?? null
    }
    if (input.enabled !== undefined) {
      schedule.enabled = input.enabled
      if (input.enabled && schedule.nextRunAt == null) cadenceChanged = true
    }
    if (cadenceChanged) {
      schedule.nextRunAt = schedule.enabled ? nextRunFor(schedule.cadence, schedule.timezone, new Date()) : null
      schedule.failureCount = 0
    }
    schedule.updatedAt = new Date()
    await em.flush()

    const dataEngine = ctx.container.resolve('dataEngine') as DataEngine
    await emitCrudSideEffects({
      dataEngine,
      action: 'updated',
      entity: schedule,
      identifiers: { id: schedule.id, organizationId, tenantId },
      indexer: scheduleIndexer,
      events: scheduleEvents,
    })
    return { scheduleId: schedule.id }
  },
  ...scheduleUndo.forChange('Update schedule', rawInputId, (result: { scheduleId: string }) => result.scheduleId),
}

const deleteScheduleCommand: CommandHandler<ScheduleDeleteInput, { scheduleId: string }> = {
  id: 'reports.schedule.delete',
  async execute(rawInput, ctx) {
    const input = scheduleDeleteSchema.parse(rawInput)
    const { tenantId, organizationId } = requireTenant(ctx)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const schedule = await em.findOne(ReportSchedule, {
      id: input.id,
      tenantId,
      organizationId,
      deletedAt: null,
    } as Record<string, unknown>)
    if (!schedule) throw new CrudHttpError(404, { error: 'Schedule not found' })
    const report = await em.findOne(Report, {
      id: schedule.reportId,
      tenantId,
      organizationId,
    } as Record<string, unknown>)
    const access = await loadCommandAccess(ctx, em, tenantId, organizationId)
    if (!canManageSchedule(schedule, report, access)) throw new CrudHttpError(403, { error: 'Forbidden' })

    schedule.deletedAt = new Date()
    schedule.enabled = false
    schedule.nextRunAt = null
    await em.flush()

    const dataEngine = ctx.container.resolve('dataEngine') as DataEngine
    await emitCrudSideEffects({
      dataEngine,
      action: 'deleted',
      entity: schedule,
      identifiers: { id: schedule.id, organizationId, tenantId },
      indexer: scheduleIndexer,
      events: scheduleEvents,
    })
    return { scheduleId: schedule.id }
  },
  ...scheduleUndo.forChange('Delete schedule', rawInputId, (result: { scheduleId: string }) => result.scheduleId),
}

registerCommand(createScheduleCommand)
registerCommand(updateScheduleCommand)
registerCommand(deleteScheduleCommand)

export { createScheduleCommand, updateScheduleCommand, deleteScheduleCommand }
