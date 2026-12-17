import type { EntityManager } from '@mikro-orm/postgresql'
import { registerCommand, type CommandHandler } from '@open-mercato/shared/lib/commands'
import { emitCrudSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import type { CrudEventsConfig, CrudIndexerConfig } from '@open-mercato/shared/lib/crud/types'
import type { ReportDefinition } from '@open-mercato/shared/modules/reports/dsl'
import { Report } from '../data/entities'
import {
  reportCreateSchema,
  reportDuplicateSchema,
  reportDeleteSchema,
  reportMoveSchema,
  reportUpdateSchema,
  reportMaterializationUpdateSchema,
  type ReportMaterializationUpdateInput,
  type ReportCreateInput,
  type ReportDeleteInput,
  type ReportDuplicateInput,
  type ReportMoveInput,
  type ReportUpdateInput,
} from '../data/validators'
import { canEditFolder, resolveArtifactPermission } from '../lib/folder-acl'
import {
  buildReportInvalidationTags,
  invalidateReportCache,
  resolveReportsCache,
} from '../lib/result-cache'
import { assertDefinitionSavable, loadAclContext, loadCommandAccess, requireTenant } from './shared'
import { canRunReport, loadScopedReport } from '../lib/report-access'
import {
  configureReportMaterialization,
  invalidateReportMaterializations,
  MaterializationLimitError,
  MaterializationUnsupportedError,
  parseMaterializationPolicy,
} from '../lib/materialize'
import { loadDataset } from '../lib/datasets-registry'
import { getMaterializeRefreshQueue, type MaterializeRefreshJob } from '../lib/queues'
import { hasFeature } from '@open-mercato/shared/security/features'
import { createRowUndo, rawInputId } from './row-undo'

async function enqueueMaterializationRefresh(job: MaterializeRefreshJob): Promise<void> {
  try {
    await getMaterializeRefreshQueue().enqueue(job)
  } catch {
    // The scheduler tick picks due rows up anyway.
  }
}

async function invalidateCacheForReport(
  container: { resolve: <T>(name: string) => T },
  report: Report,
): Promise<void> {
  const cache = resolveReportsCache(container)
  if (!cache) return
  const tags = buildReportInvalidationTags({
    tenantId: report.tenantId,
    reportId: report.id,
    datasetId: report.datasetId,
  })
  await invalidateReportCache(cache, tags)
}

const reportIndexer: CrudIndexerConfig<Report> = {
  entityType: 'reports:report',
}
const reportEvents: CrudEventsConfig<Report> = {
  module: 'reports',
  entity: 'report',
  persistent: true,
  buildPayload: (ctx) => ({
    id: ctx.identifiers.id,
    organizationId: ctx.identifiers.organizationId,
    tenantId: ctx.identifiers.tenantId,
  }),
}


const reportUndo = createRowUndo({
  entity: Report,
  resourceKind: 'reports.report',
  indexer: reportIndexer,
  events: reportEvents,
  afterRestore: (ctx, row) => invalidateCacheForReport(ctx.container, row),
})

const createReportCommand: CommandHandler<ReportCreateInput, { reportId: string }> = {
  id: 'reports.report.create',
  async execute(rawInput, ctx) {
    const input = reportCreateSchema.parse(rawInput)
    const { tenantId, organizationId, userId } = requireTenant(ctx)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const { folder, acl, access } = await loadAclContext(ctx, em, input.folderId, tenantId, organizationId)
    if (!canEditFolder(folder, acl)) {
      throw new CrudHttpError(403, { error: 'Forbidden' })
    }
    await assertDefinitionSavable(input.datasetId, input.definition as ReportDefinition, acl.userFeatures, { em, access })
    const report = em.create(Report, {
      organizationId,
      tenantId,
      folderId: input.folderId,
      ownerUserId: userId,
      name: input.name,
      description: input.description ?? null,
      type: input.type,
      datasetId: input.datasetId,
      definitionJson: input.definition,
      parametersJson: input.parameters ?? [],
      version: 1,
      createdAt: new Date(),
      updatedAt: new Date(),
    })
    em.persist(report)
    await em.flush()

    const dataEngine = ctx.container.resolve('dataEngine') as DataEngine
    await emitCrudSideEffects({
      dataEngine,
      action: 'created',
      entity: report,
      identifiers: { id: report.id, organizationId, tenantId },
      indexer: reportIndexer,
      events: reportEvents,
    })
    return { reportId: report.id }
  },
  ...reportUndo.forCreate('Create report', (result: { reportId: string }) => result.reportId),
}

const updateReportCommand: CommandHandler<ReportUpdateInput, { reportId: string }> = {
  id: 'reports.report.update',
  async execute(rawInput, ctx) {
    const input = reportUpdateSchema.parse(rawInput)
    const { tenantId, organizationId, userId } = requireTenant(ctx)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const report = await em.findOne(Report, {
      id: input.id,
      tenantId,
      organizationId,
      deletedAt: null,
    } as Record<string, unknown>)
    if (!report) throw new CrudHttpError(404, { error: 'Report not found' })

    // Optimistic locking: if the caller supplies version, it must match.
    if (input.version !== undefined && report.version !== input.version) {
      throw new CrudHttpError(409, { error: 'Conflict — reload and retry' })
    }

    const { folder, acl, access } = await loadAclContext(ctx, em, report.folderId, tenantId, organizationId)
    const perm = resolveArtifactPermission({
      folder,
      artifactOwnerUserId: report.ownerUserId,
      ctx: acl,
    })
    if (perm !== 'edit') throw new CrudHttpError(403, { error: 'Forbidden' })
    if (input.definition !== undefined) {
      await assertDefinitionSavable(report.datasetId, input.definition as ReportDefinition, acl.userFeatures, { em, access })
    }

    if (input.name !== undefined) report.name = input.name
    if (input.description !== undefined) report.description = input.description ?? null
    if (input.definition !== undefined) {
      report.definitionJson = input.definition
      // The builder switches type by changing the definition; the column follows it.
      report.type = input.definition.type
    }
    if (input.parameters !== undefined) report.parametersJson = input.parameters
    if (input.cacheTtlSeconds !== undefined) report.cacheTtlSeconds = input.cacheTtlSeconds
    const shapeChanged = input.definition !== undefined || input.parameters !== undefined
    if (input.folderId !== undefined && input.folderId !== report.folderId) {
      // moving folders requires edit on the destination folder
      const dest = await loadAclContext(ctx, em, input.folderId, tenantId, organizationId)
      if (!canEditFolder(dest.folder, dest.acl)) {
        throw new CrudHttpError(403, { error: 'Forbidden — destination folder' })
      }
      report.folderId = input.folderId
    }
    report.version = report.version + 1
    report.updatedAt = new Date()
    void userId
    await em.flush()

    const dataEngine = ctx.container.resolve('dataEngine') as DataEngine
    await emitCrudSideEffects({
      dataEngine,
      action: 'updated',
      entity: report,
      identifiers: { id: report.id, organizationId, tenantId },
      indexer: reportIndexer,
      events: reportEvents,
    })
    await invalidateCacheForReport(ctx.container, report)
    if (shapeChanged && report.materializationJson) {
      await invalidateReportMaterializations(em, report)
      await enqueueMaterializationRefresh({ tenantId, organizationId, reportId: report.id })
    }
    return { reportId: report.id }
  },
  ...reportUndo.forChange('Update report', rawInputId, (result: { reportId: string }) => result.reportId),
}

const deleteReportCommand: CommandHandler<ReportDeleteInput, { reportId: string }> = {
  id: 'reports.report.delete',
  async execute(rawInput, ctx) {
    const input = reportDeleteSchema.parse(rawInput)
    const { tenantId, organizationId } = requireTenant(ctx)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const report = await em.findOne(Report, {
      id: input.id,
      tenantId,
      organizationId,
      deletedAt: null,
    } as Record<string, unknown>)
    if (!report) throw new CrudHttpError(404, { error: 'Report not found' })

    const { folder, acl } = await loadAclContext(ctx, em, report.folderId, tenantId, organizationId)
    const perm = resolveArtifactPermission({
      folder,
      artifactOwnerUserId: report.ownerUserId,
      ctx: acl,
    })
    if (perm !== 'edit') throw new CrudHttpError(403, { error: 'Forbidden' })

    report.deletedAt = new Date()
    await em.flush()

    const dataEngine = ctx.container.resolve('dataEngine') as DataEngine
    await emitCrudSideEffects({
      dataEngine,
      action: 'deleted',
      entity: report,
      identifiers: { id: report.id, organizationId, tenantId },
      indexer: reportIndexer,
      events: reportEvents,
    })
    await invalidateCacheForReport(ctx.container, report)
    return { reportId: report.id }
  },
  ...reportUndo.forChange('Delete report', rawInputId, (result: { reportId: string }) => result.reportId),
}

const moveReportCommand: CommandHandler<ReportMoveInput, { reportId: string }> = {
  id: 'reports.report.move',
  async execute(rawInput, ctx) {
    const input = reportMoveSchema.parse(rawInput)
    const { tenantId, organizationId } = requireTenant(ctx)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const report = await em.findOne(Report, {
      id: input.id,
      tenantId,
      organizationId,
      deletedAt: null,
    } as Record<string, unknown>)
    if (!report) throw new CrudHttpError(404, { error: 'Report not found' })

    const src = await loadAclContext(ctx, em, report.folderId, tenantId, organizationId)
    const srcPerm = resolveArtifactPermission({
      folder: src.folder,
      artifactOwnerUserId: report.ownerUserId,
      ctx: src.acl,
    })
    if (srcPerm !== 'edit') throw new CrudHttpError(403, { error: 'Forbidden — source folder' })

    if (input.folderId !== report.folderId) {
      const dest = await loadAclContext(ctx, em, input.folderId, tenantId, organizationId)
      if (!canEditFolder(dest.folder, dest.acl)) {
        throw new CrudHttpError(403, { error: 'Forbidden — destination folder' })
      }
      report.folderId = input.folderId
      report.version = report.version + 1
      report.updatedAt = new Date()
      await em.flush()
    }

    const dataEngine = ctx.container.resolve('dataEngine') as DataEngine
    await emitCrudSideEffects({
      dataEngine,
      action: 'updated',
      entity: report,
      identifiers: { id: report.id, organizationId, tenantId },
      indexer: reportIndexer,
      events: reportEvents,
    })
    await invalidateCacheForReport(ctx.container, report)
    return { reportId: report.id }
  },
  ...reportUndo.forChange('Move report', rawInputId, (result: { reportId: string }) => result.reportId),
}

/**
 * Copy a report the caller can view into a folder they can edit ("Save
 * as…", Duplicate). Copies the description, dataset, definition (column
 * formats included) and parameters; `definition` / `parameters` in the
 * input replace the source's (the builder's unsaved draft). Never copies
 * schedules, snapshots, embeds, materialization, cache settings or shares:
 * the copy is a new report owned by the caller. Undo deletes the copy.
 */
const duplicateReportCommand: CommandHandler<ReportDuplicateInput, { reportId: string }> = {
  id: 'reports.report.duplicate',
  async execute(rawInput, ctx) {
    const input = reportDuplicateSchema.parse(rawInput)
    const { tenantId, organizationId } = requireTenant(ctx)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const source = await loadScopedReport(em, input.id, { tenantId, organizationId })
    if (!source) throw new CrudHttpError(404, { error: 'Report not found' })
    const access = await loadCommandAccess(ctx, em, tenantId, organizationId)
    if (!(await canRunReport(em, source, access))) throw new CrudHttpError(403, { error: 'Forbidden — source report' })
    const definition = input.definition ?? source.definitionJson
    const definitionType = (definition as { type?: unknown } | null)?.type
    const createInput = reportCreateSchema.safeParse({
      folderId: input.folderId,
      name: input.name,
      description: source.description ?? null,
      type: typeof definitionType === 'string' ? definitionType : source.type,
      datasetId: source.datasetId,
      definition,
      parameters: input.parameters ?? (Array.isArray(source.parametersJson) ? source.parametersJson : []),
    })
    if (!createInput.success) {
      throw new CrudHttpError(400, {
        error: 'The report definition cannot be copied',
        issues: createInput.error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })),
      })
    }
    return createReportCommand.execute(createInput.data, ctx)
  },
  ...reportUndo.forCreate('Duplicate report', (result: { reportId: string }) => result.reportId),
}

const updateMaterializationCommand: CommandHandler<ReportMaterializationUpdateInput, { reportId: string; materializationIds: string[] }> = {
  id: 'reports.report.materialization.update',
  async execute(rawInput, ctx) {
    const input = reportMaterializationUpdateSchema.parse(rawInput)
    const { tenantId, organizationId, userId } = requireTenant(ctx)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const report = await em.findOne(Report, { id: input.id, tenantId, organizationId, deletedAt: null } as Record<string, unknown>)
    if (!report) throw new CrudHttpError(404, { error: 'Report not found' })
    const { folder, acl, access } = await loadAclContext(ctx, em, report.folderId, tenantId, organizationId)
    const perm = resolveArtifactPermission({ folder, artifactOwnerUserId: report.ownerUserId, ctx: acl })
    if (perm !== 'edit') throw new CrudHttpError(403, { error: 'Forbidden' })
    if (!hasFeature([...acl.userFeatures], 'reports.materialize')) throw new CrudHttpError(403, { error: 'Forbidden' })
    const policy = input.policy ? parseMaterializationPolicy(input.policy) : null
    if (input.policy && !policy) throw new CrudHttpError(400, { error: 'Invalid materialisation policy' })
    const dataset = await loadDataset(report.datasetId, acl.userFeatures, { em, access })
    if (!dataset) throw new CrudHttpError(404, { error: 'Dataset not found' })
    let materializationIds: string[]
    try {
      materializationIds = await configureReportMaterialization({
        em,
        report,
        dataset,
        policy,
        access: { userId, tenantId, organizationId, userFeatures: acl.userFeatures, roleIds: acl.roleIds },
      })
    } catch (err) {
      if (err instanceof MaterializationLimitError || err instanceof MaterializationUnsupportedError) {
        throw new CrudHttpError(err.status, { error: err.message, code: err.code })
      }
      throw err
    }
    for (const materializationId of materializationIds) {
      await enqueueMaterializationRefresh({ tenantId, organizationId, materializationId })
    }
    return { reportId: report.id, materializationIds }
  },
  buildLog: ({ result }) => ({
    actionLabel: 'Update report materialisation',
    resourceKind: 'reports.report',
    resourceId: result.reportId,
  }),
}

registerCommand(createReportCommand)
registerCommand(duplicateReportCommand)
registerCommand(updateMaterializationCommand)
registerCommand(updateReportCommand)
registerCommand(deleteReportCommand)
registerCommand(moveReportCommand)

export { createReportCommand, duplicateReportCommand, updateReportCommand, deleteReportCommand, moveReportCommand, updateMaterializationCommand, enqueueMaterializationRefresh }
