import type { EntityManager } from '@mikro-orm/postgresql'
import { registerCommand, type CommandHandler } from '@open-mercato/shared/lib/commands'
import { emitCrudSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import type { CrudEventsConfig, CrudIndexerConfig } from '@open-mercato/shared/lib/crud/types'
import { ReportDashboard } from '../data/entities'
import {
  dashboardCreateSchema,
  dashboardDeleteSchema,
  dashboardDuplicateSchema,
  dashboardMoveSchema,
  dashboardRunAsSchema,
  dashboardUpdateSchema,
  type DashboardCreateInput,
  type DashboardDeleteInput,
  type DashboardDuplicateInput,
  type DashboardMoveInput,
  type DashboardRunAsInput,
  type DashboardUpdateInput,
} from '../data/validators'
import { canEditFolder, resolveArtifactPermission } from '../lib/folder-acl'
import { canRunReport, canViewDashboard, loadScopedDashboard, loadScopedReport } from '../lib/report-access'
import { decideRunAsChange, loadRunAsCandidate, readRunAsDashboardsPerTenant } from '../lib/dashboard-run-as'
import { emitReportsEvent } from '../events'
import {
  assertMeasureTilesValid,
  assertRecordListParametersDeclared,
  assertRecordListTilesVisible,
  assertTileReportsViewable,
  loadAclContext,
  loadCommandAccess,
  requireTenant,
} from './shared'
import { createRowUndo, rawInputId } from './row-undo'

const dashboardIndexer: CrudIndexerConfig<ReportDashboard> = {
  entityType: 'reports:dashboard',
}
const dashboardEvents: CrudEventsConfig<ReportDashboard> = {
  module: 'reports',
  entity: 'dashboard',
  persistent: true,
  buildPayload: (ctx) => ({
    id: ctx.identifiers.id,
    organizationId: ctx.identifiers.organizationId,
    tenantId: ctx.identifiers.tenantId,
  }),
}


const dashboardUndo = createRowUndo({
  entity: ReportDashboard,
  resourceKind: 'reports.dashboard',
  indexer: dashboardIndexer,
  events: dashboardEvents,
})

const createDashboardCommand: CommandHandler<DashboardCreateInput, { dashboardId: string }> = {
  id: 'reports.dashboard.create',
  async execute(rawInput, ctx) {
    const input = dashboardCreateSchema.parse(rawInput)
    const { tenantId, organizationId, userId } = requireTenant(ctx)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const { folder, acl } = await loadAclContext(ctx, em, input.folderId, tenantId, organizationId)
    if (!canEditFolder(folder, acl)) {
      throw new CrudHttpError(403, { error: 'Forbidden' })
    }
    await assertTileReportsViewable(ctx, em, input.layout, { tenantId, organizationId })
    await assertRecordListTilesVisible(ctx, em, input.layout, { tenantId, organizationId })
    assertRecordListParametersDeclared(input.layout, input.parameters ?? [])
    await assertMeasureTilesValid(em, input.layout, { tenantId, organizationId })
    const dashboard = em.create(ReportDashboard, {
      organizationId,
      tenantId,
      folderId: input.folderId,
      ownerUserId: userId,
      name: input.name,
      description: input.description ?? null,
      layoutJson: input.layout,
      parametersJson: input.parameters ?? [],
      filtersJson: input.filters ?? null,
      refreshIntervalMinutes: input.refreshIntervalMinutes ?? null,
      runAsMode: 'viewer',
      allowViewAs: false,
      version: 1,
      createdAt: new Date(),
      updatedAt: new Date(),
    })
    em.persist(dashboard)
    await em.flush()

    const dataEngine = ctx.container.resolve('dataEngine') as DataEngine
    await emitCrudSideEffects({
      dataEngine,
      action: 'created',
      entity: dashboard,
      identifiers: { id: dashboard.id, organizationId, tenantId },
      indexer: dashboardIndexer,
      events: dashboardEvents,
    })
    return { dashboardId: dashboard.id }
  },
  ...dashboardUndo.forCreate('Create dashboard', (result: { dashboardId: string }) => result.dashboardId),
}

/**
 * Copy a dashboard the caller can view into a folder they can edit: layout
 * and tiles, parameters, filters and auto-refresh. The copy runs as each
 * viewer (run-as and view-as are not copied) and has no embeds or shares;
 * tiles are re-checked as on create. Undo deletes the copy.
 */
const duplicateDashboardCommand: CommandHandler<DashboardDuplicateInput, { dashboardId: string }> = {
  id: 'reports.dashboard.duplicate',
  async execute(rawInput, ctx) {
    const input = dashboardDuplicateSchema.parse(rawInput)
    const { tenantId, organizationId } = requireTenant(ctx)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const source = await loadScopedDashboard(em, input.id, { tenantId, organizationId })
    if (!source) throw new CrudHttpError(404, { error: 'Dashboard not found' })
    const access = await loadCommandAccess(ctx, em, tenantId, organizationId)
    if (!(await canViewDashboard(em, source, access))) throw new CrudHttpError(403, { error: 'Forbidden — source dashboard' })
    const createInput = dashboardCreateSchema.safeParse({
      folderId: input.folderId,
      name: input.name,
      description: source.description ?? null,
      layout: source.layoutJson,
      parameters: Array.isArray(source.parametersJson) ? source.parametersJson : [],
      ...(source.filtersJson ? { filters: source.filtersJson } : {}),
      ...(source.refreshIntervalMinutes ? { refreshIntervalMinutes: source.refreshIntervalMinutes } : {}),
    })
    if (!createInput.success) {
      throw new CrudHttpError(400, {
        error: 'The dashboard cannot be copied',
        issues: createInput.error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })),
      })
    }
    return createDashboardCommand.execute(createInput.data, ctx)
  },
  ...dashboardUndo.forCreate('Duplicate dashboard', (result: { dashboardId: string }) => result.dashboardId),
}

const updateDashboardCommand: CommandHandler<DashboardUpdateInput, { dashboardId: string }> = {
  id: 'reports.dashboard.update',
  async execute(rawInput, ctx) {
    const input = dashboardUpdateSchema.parse(rawInput)
    const { tenantId, organizationId } = requireTenant(ctx)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const dashboard = await em.findOne(ReportDashboard, {
      id: input.id,
      tenantId,
      organizationId,
      deletedAt: null,
    } as Record<string, unknown>)
    if (!dashboard) throw new CrudHttpError(404, { error: 'Dashboard not found' })

    if (input.version !== undefined && dashboard.version !== input.version) {
      throw new CrudHttpError(409, { error: 'Conflict — reload and retry' })
    }

    const { folder, acl } = await loadAclContext(ctx, em, dashboard.folderId, tenantId, organizationId)
    const perm = resolveArtifactPermission({
      folder,
      artifactOwnerUserId: dashboard.ownerUserId,
      ctx: acl,
    })
    if (perm !== 'edit') throw new CrudHttpError(403, { error: 'Forbidden' })
    if (input.layout !== undefined) {
      await assertTileReportsViewable(ctx, em, input.layout, { tenantId, organizationId }, dashboard.layoutJson)
      await assertRecordListTilesVisible(ctx, em, input.layout, { tenantId, organizationId })
      await assertMeasureTilesValid(em, input.layout, { tenantId, organizationId }, dashboard.layoutJson)
    }
    if (input.layout !== undefined || input.parameters !== undefined) {
      assertRecordListParametersDeclared(input.layout ?? dashboard.layoutJson, input.parameters ?? dashboard.parametersJson)
    }

    if (input.name !== undefined) dashboard.name = input.name
    if (input.description !== undefined) dashboard.description = input.description ?? null
    if (input.layout !== undefined) dashboard.layoutJson = input.layout
    if (input.parameters !== undefined) dashboard.parametersJson = input.parameters
    if (input.filters !== undefined) dashboard.filtersJson = input.filters
    if (input.refreshIntervalMinutes !== undefined) dashboard.refreshIntervalMinutes = input.refreshIntervalMinutes
    if (input.folderId !== undefined && input.folderId !== dashboard.folderId) {
      const dest = await loadAclContext(ctx, em, input.folderId, tenantId, organizationId)
      if (!canEditFolder(dest.folder, dest.acl)) {
        throw new CrudHttpError(403, { error: 'Forbidden — destination folder' })
      }
      dashboard.folderId = input.folderId
    }
    dashboard.version = dashboard.version + 1
    dashboard.updatedAt = new Date()
    await em.flush()

    const dataEngine = ctx.container.resolve('dataEngine') as DataEngine
    await emitCrudSideEffects({
      dataEngine,
      action: 'updated',
      entity: dashboard,
      identifiers: { id: dashboard.id, organizationId, tenantId },
      indexer: dashboardIndexer,
      events: dashboardEvents,
    })
    return { dashboardId: dashboard.id }
  },
  ...dashboardUndo.forChange('Update dashboard', rawInputId, (result: { dashboardId: string }) => result.dashboardId),
}

const deleteDashboardCommand: CommandHandler<DashboardDeleteInput, { dashboardId: string }> = {
  id: 'reports.dashboard.delete',
  async execute(rawInput, ctx) {
    const input = dashboardDeleteSchema.parse(rawInput)
    const { tenantId, organizationId } = requireTenant(ctx)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const dashboard = await em.findOne(ReportDashboard, {
      id: input.id,
      tenantId,
      organizationId,
      deletedAt: null,
    } as Record<string, unknown>)
    if (!dashboard) throw new CrudHttpError(404, { error: 'Dashboard not found' })

    const { folder, acl } = await loadAclContext(ctx, em, dashboard.folderId, tenantId, organizationId)
    const perm = resolveArtifactPermission({
      folder,
      artifactOwnerUserId: dashboard.ownerUserId,
      ctx: acl,
    })
    if (perm !== 'edit') throw new CrudHttpError(403, { error: 'Forbidden' })

    dashboard.deletedAt = new Date()
    await em.flush()

    const dataEngine = ctx.container.resolve('dataEngine') as DataEngine
    await emitCrudSideEffects({
      dataEngine,
      action: 'deleted',
      entity: dashboard,
      identifiers: { id: dashboard.id, organizationId, tenantId },
      indexer: dashboardIndexer,
      events: dashboardEvents,
    })
    return { dashboardId: dashboard.id }
  },
  ...dashboardUndo.forChange('Delete dashboard', rawInputId, (result: { dashboardId: string }) => result.dashboardId),
}

const moveDashboardCommand: CommandHandler<DashboardMoveInput, { dashboardId: string }> = {
  id: 'reports.dashboard.move',
  async execute(rawInput, ctx) {
    const input = dashboardMoveSchema.parse(rawInput)
    const { tenantId, organizationId } = requireTenant(ctx)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const dashboard = await em.findOne(ReportDashboard, {
      id: input.id,
      tenantId,
      organizationId,
      deletedAt: null,
    } as Record<string, unknown>)
    if (!dashboard) throw new CrudHttpError(404, { error: 'Dashboard not found' })

    const src = await loadAclContext(ctx, em, dashboard.folderId, tenantId, organizationId)
    const srcPerm = resolveArtifactPermission({
      folder: src.folder,
      artifactOwnerUserId: dashboard.ownerUserId,
      ctx: src.acl,
    })
    if (srcPerm !== 'edit') throw new CrudHttpError(403, { error: 'Forbidden — source folder' })

    if (input.folderId !== dashboard.folderId) {
      const dest = await loadAclContext(ctx, em, input.folderId, tenantId, organizationId)
      if (!canEditFolder(dest.folder, dest.acl)) {
        throw new CrudHttpError(403, { error: 'Forbidden — destination folder' })
      }
      dashboard.folderId = input.folderId
      dashboard.version = dashboard.version + 1
      dashboard.updatedAt = new Date()
      await em.flush()
    }

    const dataEngine = ctx.container.resolve('dataEngine') as DataEngine
    await emitCrudSideEffects({
      dataEngine,
      action: 'updated',
      entity: dashboard,
      identifiers: { id: dashboard.id, organizationId, tenantId },
      indexer: dashboardIndexer,
      events: dashboardEvents,
    })
    return { dashboardId: dashboard.id }
  },
  ...dashboardUndo.forChange('Move dashboard', rawInputId, (result: { dashboardId: string }) => result.dashboardId),
}

type RunAsSnapshot = { runAsMode: 'viewer' | 'specified_user'; runAsUserId: string | null; allowViewAs: boolean }
type RunAsResult = { dashboardId: string; tenantId: string; organizationId: string; before: RunAsSnapshot; after: RunAsSnapshot; changed: boolean }

/**
 * Set a dashboard's identity (spec 5 §7, D6). Requires edit permission on the
 * dashboard plus `reports.dashboard.run_as`; the run-as user must be active in
 * the tenant/organization; the setter must be able to view every tile report.
 * Audited (action log with before/after) and emits `reports.dashboard.run_as_changed`.
 */
const setDashboardRunAsCommand: CommandHandler<DashboardRunAsInput, RunAsResult> = {
  id: 'reports.dashboard.set_run_as',
  async execute(rawInput, ctx) {
    const input = dashboardRunAsSchema.parse(rawInput)
    const { tenantId, organizationId, userId } = requireTenant(ctx)
    const scope = { tenantId, organizationId }
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const dashboard = await em.findOne(ReportDashboard, { id: input.id, tenantId, organizationId, deletedAt: null } as Record<string, unknown>)
    if (!dashboard) throw new CrudHttpError(404, { error: 'Dashboard not found' })
    const { folder, acl } = await loadAclContext(ctx, em, dashboard.folderId, tenantId, organizationId)
    if (resolveArtifactPermission({ folder, artifactOwnerUserId: dashboard.ownerUserId, ctx: acl }) !== 'edit') {
      throw new CrudHttpError(403, { error: 'Forbidden' })
    }
    const access = await loadCommandAccess(ctx, em, tenantId, organizationId)
    const next: RunAsSnapshot = input.mode === 'viewer'
      ? { runAsMode: 'viewer', runAsUserId: null, allowViewAs: false }
      : { runAsMode: 'specified_user', runAsUserId: input.runAsUserId ?? null, allowViewAs: input.allowViewAs === true }
    const candidate = next.runAsUserId ? await loadRunAsCandidate(em, next.runAsUserId, scope) : null
    const forbiddenTileIds: string[] = []
    if (next.runAsMode === 'specified_user') {
      const tiles = ((dashboard.layoutJson as { tiles?: Array<{ id?: unknown; reportId?: unknown }> } | null)?.tiles ?? [])
      for (const tile of tiles) {
        if (typeof tile.reportId !== 'string') continue
        const report = await loadScopedReport(em, tile.reportId, scope)
        if (!report || !(await canRunReport(em, report, access))) forbiddenTileIds.push(String(tile.id))
      }
    }
    const otherRunAsDashboards = next.runAsMode === 'specified_user'
      ? await em.count(ReportDashboard, { tenantId, runAsMode: 'specified_user', deletedAt: null, id: { $ne: dashboard.id } } as Record<string, unknown>)
      : 0
    const decision = decideRunAsChange({
      setterFeatures: access.userFeatures,
      next,
      runAsUserValid: Boolean(candidate),
      forbiddenTileIds,
      otherRunAsDashboards,
      limit: readRunAsDashboardsPerTenant(),
    })
    if (!decision.ok) {
      const status = decision.code === 'run_as_feature_required' || decision.code === 'run_as_tile_forbidden' ? 403 : decision.code === 'run_as_limit_reached' ? 409 : 400
      throw new CrudHttpError(status, { error: decision.code, code: decision.code, ...(decision.tileIds ? { tileIds: decision.tileIds } : {}) })
    }
    const before: RunAsSnapshot = { runAsMode: dashboard.runAsMode, runAsUserId: dashboard.runAsUserId ?? null, allowViewAs: dashboard.allowViewAs }
    const changed = before.runAsMode !== next.runAsMode || before.runAsUserId !== next.runAsUserId || before.allowViewAs !== next.allowViewAs
    if (changed) {
      dashboard.runAsMode = next.runAsMode
      dashboard.runAsUserId = next.runAsUserId
      dashboard.allowViewAs = next.allowViewAs
      dashboard.version = dashboard.version + 1
      dashboard.updatedAt = new Date()
      await em.flush()
      await emitReportsEvent('reports.dashboard.run_as_changed', {
        id: dashboard.id,
        dashboardId: dashboard.id,
        changedByUserId: userId,
        before,
        after: next,
        tenantId,
        organizationId,
      }, { persistent: true })
    }
    return { dashboardId: dashboard.id, tenantId, organizationId, before, after: next, changed }
  },
  buildLog: ({ result }) => ({
    actionLabel: 'Change dashboard run-as identity',
    resourceKind: 'reports.dashboard',
    resourceId: result.dashboardId,
    tenantId: result.tenantId,
    organizationId: result.organizationId,
    snapshotBefore: result.before,
    snapshotAfter: result.after,
  }),
}

registerCommand(createDashboardCommand)
registerCommand(duplicateDashboardCommand)
registerCommand(updateDashboardCommand)
registerCommand(deleteDashboardCommand)
registerCommand(moveDashboardCommand)
registerCommand(setDashboardRunAsCommand)

export {
  duplicateDashboardCommand,
  createDashboardCommand,
  updateDashboardCommand,
  deleteDashboardCommand,
  moveDashboardCommand,
  setDashboardRunAsCommand,
}
