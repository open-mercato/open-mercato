import type { EntityManager } from '@mikro-orm/postgresql'
import { registerCommand, type CommandHandler, type CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { emitCrudSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import type { CrudEventsConfig, CrudIndexerConfig } from '@open-mercato/shared/lib/crud/types'
import type { ReportDefinition } from '@open-mercato/shared/modules/reports/dsl'
import { Report, ReportSnapshot } from '../data/entities'
import {
  SNAPSHOT_RETENTION_DEFAULT_DAYS,
  snapshotCreateSchema,
  snapshotDeleteSchema,
  snapshotUpdateSchema,
  type SnapshotCreateInput,
  type SnapshotDeleteInput,
  type SnapshotUpdateInput,
} from '../data/validators'
import { computeNextRunAt, parseCadence } from '../lib/schedule-cadence'
import { isReportsAdmin } from '../lib/folder-acl'
import { canRunReport } from '../lib/report-access'
import { isSnapshotableDefinition, isSnapshotDatasetId, readSnapshotMaxPerOrg } from '../lib/snapshots'
import type { ReportsAccess } from '../lib/access'
import { loadCommandAccess, requireTenant } from './shared'

export type SnapshotPolicyIssue = 'report_not_snapshotable' | 'snapshot_of_snapshot' | 'snapshot_limit_reached'

/**
 * What may be snapshotted: an aggregated report with a fixed column set
 * (grouped / chart / summary) over a registered dataset (a snapshot of a
 * snapshot dataset is refused), within the per-organization cap.
 */
export function evaluateSnapshotPolicy(
  report: Pick<Report, 'datasetId' | 'definitionJson'>,
  existingCount: number,
  maxPerOrg: number,
): SnapshotPolicyIssue | null {
  if (isSnapshotDatasetId(report.datasetId)) return 'snapshot_of_snapshot'
  const definition = report.definitionJson as ReportDefinition | null
  if (!definition || !isSnapshotableDefinition(definition)) return 'report_not_snapshotable'
  if (existingCount >= maxPerOrg) return 'snapshot_limit_reached'
  return null
}

const POLICY_ERRORS: Record<SnapshotPolicyIssue, { status: number; error: string; code: string }> = {
  report_not_snapshotable: {
    status: 400,
    error: 'Only grouped, chart and summary reports can be snapshotted',
    code: 'REPORT_SNAPSHOT_NOT_SUPPORTED',
  },
  snapshot_of_snapshot: {
    status: 400,
    error: 'A report over a snapshot dataset cannot be snapshotted',
    code: 'REPORT_SNAPSHOT_NOT_SUPPORTED',
  },
  snapshot_limit_reached: {
    status: 409,
    error: 'The organization reached its snapshot limit',
    code: 'REPORT_SNAPSHOT_LIMIT_REACHED',
  },
}

/** Owner or reports.admin may change a snapshot. */
export function canManageSnapshot(snapshot: Pick<ReportSnapshot, 'ownerUserId'>, access: Pick<ReportsAccess, 'userId' | 'userFeatures'>): boolean {
  return isReportsAdmin(access.userFeatures) || snapshot.ownerUserId === access.userId
}

const snapshotIndexer: CrudIndexerConfig<ReportSnapshot> = { entityType: 'reports:snapshot' }
const snapshotEvents: CrudEventsConfig<ReportSnapshot> = {
  module: 'reports',
  entity: 'snapshot',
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

async function assertCanSnapshot(em: EntityManager, access: ReportsAccess, report: Report): Promise<void> {
  if (!(await canRunReport(em, report, access))) {
    throw new CrudHttpError(403, { error: 'You cannot snapshot a report you cannot run', code: 'REPORT_FOLDER_FORBIDDEN' })
  }
}

async function sideEffects(ctx: CommandRuntimeContext, snapshot: ReportSnapshot, action: 'created' | 'updated' | 'deleted') {
  const dataEngine = ctx.container.resolve('dataEngine') as DataEngine
  await emitCrudSideEffects({
    dataEngine,
    action,
    entity: snapshot,
    identifiers: { id: snapshot.id, organizationId: snapshot.organizationId, tenantId: snapshot.tenantId },
    indexer: snapshotIndexer,
    events: snapshotEvents,
  })
}

const createSnapshotCommand: CommandHandler<SnapshotCreateInput, { snapshotId: string }> = {
  id: 'reports.snapshot.create',
  async execute(rawInput, ctx) {
    const input = snapshotCreateSchema.parse(rawInput)
    const { tenantId, organizationId } = requireTenant(ctx)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const report = await em.findOne(Report, { id: input.reportId, tenantId, organizationId, deletedAt: null } as Record<string, unknown>)
    if (!report) throw new CrudHttpError(404, { error: 'Report not found' })
    const access = await loadCommandAccess(ctx, em, tenantId, organizationId)
    await assertCanSnapshot(em, access, report)
    const existing = await em.count(ReportSnapshot, { tenantId, organizationId, deletedAt: null } as Record<string, unknown>)
    const issue = evaluateSnapshotPolicy(report, existing, readSnapshotMaxPerOrg())
    if (issue) {
      const { status, ...body } = POLICY_ERRORS[issue]
      throw new CrudHttpError(status, body)
    }
    const enabled = input.enabled ?? true
    const now = new Date()
    const snapshot = em.create(ReportSnapshot, {
      organizationId,
      tenantId,
      reportId: report.id,
      ownerUserId: access.userId,
      name: input.name,
      cadence: input.cadence,
      timezone: input.timezone,
      paramsJson: (input.params ?? {}) as unknown,
      retentionDays: input.retentionDays ?? SNAPSHOT_RETENTION_DEFAULT_DAYS,
      enabled,
      nextRunAt: enabled ? nextRunFor(input.cadence, input.timezone, now) : null,
      failureCount: 0,
      createdAt: now,
      updatedAt: now,
    })
    em.persist(snapshot)
    await em.flush()
    await sideEffects(ctx, snapshot, 'created')
    return { snapshotId: snapshot.id }
  },
  buildLog: ({ result }) => ({
    actionLabel: 'Create snapshot',
    resourceKind: 'reports.snapshot',
    resourceId: result.snapshotId,
  }),
}

const updateSnapshotCommand: CommandHandler<SnapshotUpdateInput, { snapshotId: string }> = {
  id: 'reports.snapshot.update',
  async execute(rawInput, ctx) {
    const input = snapshotUpdateSchema.parse(rawInput)
    const { tenantId, organizationId } = requireTenant(ctx)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const snapshot = await em.findOne(ReportSnapshot, { id: input.id, tenantId, organizationId, deletedAt: null } as Record<string, unknown>)
    if (!snapshot) throw new CrudHttpError(404, { error: 'Snapshot not found' })
    const access = await loadCommandAccess(ctx, em, tenantId, organizationId)
    if (!canManageSnapshot(snapshot, access)) throw new CrudHttpError(403, { error: 'Forbidden' })
    if (input.enabled === true || input.captureNow === true) {
      const report = await em.findOne(Report, { id: snapshot.reportId, tenantId, organizationId, deletedAt: null } as Record<string, unknown>)
      if (!report) throw new CrudHttpError(404, { error: 'Report not found' })
      await assertCanSnapshot(em, access, report)
    }

    let cadenceChanged = false
    if (input.name !== undefined) snapshot.name = input.name
    if (input.cadence !== undefined && input.cadence !== snapshot.cadence) {
      snapshot.cadence = input.cadence
      cadenceChanged = true
    }
    if (input.timezone !== undefined && input.timezone !== snapshot.timezone) {
      snapshot.timezone = input.timezone
      cadenceChanged = true
    }
    if (input.params !== undefined) snapshot.paramsJson = input.params
    if (input.retentionDays !== undefined) snapshot.retentionDays = input.retentionDays
    if (input.enabled !== undefined) {
      if (input.enabled && !snapshot.enabled) cadenceChanged = true
      snapshot.enabled = input.enabled
    }
    const now = new Date()
    if (cadenceChanged) {
      snapshot.nextRunAt = snapshot.enabled ? nextRunFor(snapshot.cadence, snapshot.timezone, now) : null
      snapshot.failureCount = 0
      snapshot.lastError = null
    }
    if (!snapshot.enabled) snapshot.nextRunAt = null
    if (input.captureNow === true) {
      if (!snapshot.enabled) throw new CrudHttpError(400, { error: 'Enable the snapshot before capturing it', code: 'REPORT_SNAPSHOT_DISABLED' })
      snapshot.nextRunAt = now
    }
    snapshot.updatedAt = now
    await em.flush()
    await sideEffects(ctx, snapshot, 'updated')
    return { snapshotId: snapshot.id }
  },
  buildLog: ({ result }) => ({
    actionLabel: 'Update snapshot',
    resourceKind: 'reports.snapshot',
    resourceId: result.snapshotId,
  }),
}

const deleteSnapshotCommand: CommandHandler<SnapshotDeleteInput, { snapshotId: string }> = {
  id: 'reports.snapshot.delete',
  async execute(rawInput, ctx) {
    const input = snapshotDeleteSchema.parse(rawInput)
    const { tenantId, organizationId } = requireTenant(ctx)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const snapshot = await em.findOne(ReportSnapshot, { id: input.id, tenantId, organizationId, deletedAt: null } as Record<string, unknown>)
    if (!snapshot) throw new CrudHttpError(404, { error: 'Snapshot not found' })
    const access = await loadCommandAccess(ctx, em, tenantId, organizationId)
    if (!canManageSnapshot(snapshot, access)) throw new CrudHttpError(403, { error: 'Forbidden' })
    snapshot.deletedAt = new Date()
    snapshot.enabled = false
    snapshot.nextRunAt = null
    await em.flush()
    await sideEffects(ctx, snapshot, 'deleted')
    return { snapshotId: snapshot.id }
  },
  buildLog: ({ result }) => ({
    actionLabel: 'Delete snapshot',
    resourceKind: 'reports.snapshot',
    resourceId: result.snapshotId,
  }),
}

registerCommand(createSnapshotCommand)
registerCommand(updateSnapshotCommand)
registerCommand(deleteSnapshotCommand)

export { createSnapshotCommand, updateSnapshotCommand, deleteSnapshotCommand }
