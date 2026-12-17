import type { EntityManager } from '@mikro-orm/postgresql'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { ReportFolder, ReportFolderShare } from '../data/entities'
import type { Dataset, FilterExpr, ReportDefinition } from '@open-mercato/shared/modules/reports/dsl'
import type { FolderAclContext, ReportFolderRecord, ReportFolderShareRecord } from '../lib/folder-acl'
import { buildFolderAclContext, resolveAccessForUser, type ReportsAccess } from '../lib/access'
import { loadDataset, type DatasetScope } from '../lib/datasets-registry'
import { canRunReport, loadScopedReport } from '../lib/report-access'
import { assertKnownFieldRefs, FieldAclDeniedError, validateDefinitionAgainstAcl } from '../lib/field-redact'
import { AuthoringError, assertAuthoringValid } from '../lib/authoring'
import { resolveCrossFilters } from '../lib/execute'
import { UnsupportedFilterError } from '../lib/query-translator'
import { findMeasure } from '../lib/dashboard-tiles'
import { readParameterDefs } from '../lib/embed-spots'

export function requireTenant(ctx: CommandRuntimeContext): { tenantId: string; organizationId: string; userId: string } {
  const tenantId = ctx.auth?.tenantId
  const organizationId = ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null
  const userId = ctx.auth?.sub ?? null
  if (!tenantId) throw new CrudHttpError(401, { error: 'Tenant scope required' })
  if (!organizationId) throw new CrudHttpError(400, { error: 'Organization scope required' })
  if (!userId) throw new CrudHttpError(401, { error: 'User scope required' })
  // An org-restricted caller (ACL `organizations`) must not write into an
  // organization outside the visible set, e.g. the JWT home org fallback.
  const allowedIds = ctx.organizationScope?.allowedIds
  if (Array.isArray(allowedIds) && !allowedIds.includes(organizationId)) {
    throw new CrudHttpError(403, { error: 'This organization is not visible to you', code: 'organization_forbidden' })
  }
  return { tenantId, organizationId, userId }
}

export async function loadFolderRecord(
  em: EntityManager,
  folderId: string,
  tenantId: string,
  organizationId: string,
): Promise<ReportFolderRecord | null> {
  const folder = await em.findOne(ReportFolder, {
    id: folderId,
    tenantId,
    organizationId,
    deletedAt: null,
  } as Record<string, unknown>)
  if (!folder) return null
  return {
    id: folder.id,
    kind: folder.kind,
    ownerUserId: folder.ownerUserId ?? null,
    organizationId: folder.organizationId,
    tenantId: folder.tenantId,
  }
}

export async function loadFolderShares(
  em: EntityManager,
  folderId: string,
): Promise<ReportFolderShareRecord[]> {
  const shares = await em.find(ReportFolderShare, { folderId } as Record<string, unknown>)
  return shares.map((s) => ({
    id: s.id,
    folderId: s.folderId,
    principalType: s.principalType,
    principalId: s.principalId,
    permission: s.permission,
  }))
}

export async function loadAclContext(
  ctx: CommandRuntimeContext,
  em: EntityManager,
  folderId: string,
  tenantId: string,
  organizationId: string,
): Promise<{ folder: ReportFolderRecord; acl: FolderAclContext; access: ReportsAccess }> {
  const folder = await loadFolderRecord(em, folderId, tenantId, organizationId)
  if (!folder) throw new CrudHttpError(404, { error: 'Folder not found' })
  const shares = await loadFolderShares(em, folderId)
  const access = await loadCommandAccess(ctx, em, tenantId, organizationId)
  return { folder, acl: buildFolderAclContext(access, shares), access }
}

/**
 * Live ACL + role ids of the command's actor. Never trusts JWT `features` /
 * `roles` claims: role shares store role UUIDs and grants can change after
 * the token was issued.
 */
export async function loadCommandAccess(
  ctx: CommandRuntimeContext,
  em: EntityManager,
  tenantId: string,
  organizationId: string,
): Promise<ReportsAccess> {
  const userId = ctx.auth?.sub
  if (!userId) throw new CrudHttpError(401, { error: 'User scope required' })
  return resolveAccessForUser(ctx.container, em, userId, { tenantId, organizationId })
}

export function readTileReportIds(layout: unknown): string[] {
  const tiles = (layout as { tiles?: Array<{ reportId?: unknown }> } | null | undefined)?.tiles ?? []
  return Array.from(
    new Set(tiles.map((tile) => tile.reportId).filter((id): id is string => typeof id === 'string' && id.length > 0)),
  )
}

/**
 * Dashboard save guard: every tile must reference a report the author can
 * view right now (folder ACL), so a dashboard can never surface a report
 * its author could not open. Unknown ids are rejected the same way. On
 * update only tiles added by this save are checked, so a co-editor is not
 * blocked by tiles someone else placed (those stay ACL-checked at run time).
 */
export async function assertTileReportsViewable(
  ctx: CommandRuntimeContext,
  em: EntityManager,
  layout: unknown,
  scope: { tenantId: string; organizationId: string },
  previousLayout?: unknown,
): Promise<void> {
  const existing = new Set(readTileReportIds(previousLayout))
  const reportIds = readTileReportIds(layout).filter((id) => !existing.has(id))
  if (!reportIds.length) return
  const access = await loadCommandAccess(ctx, em, scope.tenantId, scope.organizationId)
  const denied: string[] = []
  for (const reportId of reportIds) {
    const report = await loadScopedReport(em, reportId, scope)
    if (!report || !(await canRunReport(em, report, access))) denied.push(reportId)
  }
  if (denied.length) {
    throw new CrudHttpError(403, { error: 'Forbidden — tile report not viewable', code: 'tile_report_forbidden', reportIds: denied })
  }
}

/**
 * Save-time field-ACL enforcement (point 2 of the three-point contract):
 * the saving user must be able to see the dataset and every field the
 * definition references.
 */
export async function assertDefinitionSavable(
  datasetId: string,
  definition: ReportDefinition,
  userFeatures: ReadonlySet<string>,
  scope?: DatasetScope,
): Promise<void> {
  const dataset = await loadDataset(datasetId, userFeatures, scope)
  if (!dataset) throw new CrudHttpError(400, { error: 'Dataset not found or not visible', code: 'REPORT_DATASET_NOT_FOUND' })
  try {
    const joinedDatasets: Record<string, Dataset> = {}
    for (const join of dataset.joins ?? []) {
      const target = await loadDataset(join.dataset, userFeatures)
      if (target) joinedDatasets[join.dataset] = target
    }
    // Same order as every executor entry (`assertRunnable` in lib/execute.ts):
    // authoring checks first, then the field ACL.
    assertAuthoringValid(definition, dataset, joinedDatasets)
    assertKnownFieldRefs(definition, dataset, joinedDatasets)
    validateDefinitionAgainstAcl(definition, dataset, userFeatures)
    await resolveCrossFilters({ definition, dataset, userFeatures })
  } catch (err) {
    if (err instanceof FieldAclDeniedError) {
      throw new CrudHttpError(403, { error: 'The report references fields you may not see', code: err.code, fields: err.fields })
    }
    if (err instanceof AuthoringError) {
      throw new CrudHttpError(400, { error: err.message, code: err.code, reason: err.reason, path: err.path })
    }
    if (err instanceof UnsupportedFilterError) {
      throw new CrudHttpError(400, { error: err.message, code: err.code })
    }
    throw err
  }
}

/**
 * Record-list tiles (dashboards v2) read a dataset directly: on save, the
 * author must see the dataset and every column / filter field of each
 * record-list tile (field ACL), like a report definition.
 */
export async function assertRecordListTilesVisible(
  ctx: CommandRuntimeContext,
  em: EntityManager,
  layout: unknown,
  scope: { tenantId: string; organizationId: string },
): Promise<void> {
  const tiles = ((layout as { tiles?: Array<{ id?: string; kind?: string; recordList?: { datasetId: string; columns: string[]; filters?: unknown[]; sort?: Array<{ field: string; dir: 'asc' | 'desc' }> } }> } | null)?.tiles ?? [])
    .filter((tile) => tile.kind === 'record_list' && tile.recordList)
  if (!tiles.length) return
  const access = await loadCommandAccess(ctx, em, scope.tenantId, scope.organizationId)
  for (const tile of tiles) {
    const config = tile.recordList!
    const dataset = await loadDataset(config.datasetId, access.userFeatures, { em, access })
    if (!dataset) throw new CrudHttpError(403, { error: 'Forbidden — dataset not visible', code: 'tile_dataset_forbidden', tileId: tile.id })
    const definition = { type: 'flat_list', fields: config.columns, filters: config.filters ?? [], sort: config.sort ?? [] } as ReportDefinition
    try {
      validateDefinitionAgainstAcl(definition, dataset, access.userFeatures)
    } catch (err) {
      if (err instanceof FieldAclDeniedError) {
        throw new CrudHttpError(403, { error: 'Forbidden — field not visible', code: err.code, fields: err.fields, tileId: tile.id })
      }
      throw err
    }
    // A record list reads dataset fields directly: an undeclared column, filter or sort field can never run.
    const declared = new Set(dataset.fields.map((field) => field.key))
    const referenced = [...config.columns, ...collectFilterFields((config.filters ?? []) as FilterExpr[]), ...(config.sort ?? []).map((entry) => entry.field)]
    const unknown = Array.from(new Set(referenced.filter((field) => !declared.has(field))))
    if (unknown.length) {
      throw new CrudHttpError(400, { error: 'The record list references fields the dataset does not have', code: 'tile_field_unknown', fields: unknown, tileId: tile.id })
    }
  }
}

function collectFilterFields(filters: readonly FilterExpr[], into: string[] = []): string[] {
  for (const filter of filters) {
    if (filter.kind === 'group') collectFilterFields(filter.children, into)
    else into.push(filter.field)
  }
  return into
}

function collectParameterKeys(filters: readonly FilterExpr[], into: string[] = []): string[] {
  for (const filter of filters) {
    if (filter.kind === 'group') collectParameterKeys(filter.children, into)
    else if (filter.kind === 'parameter') into.push(filter.parameter)
  }
  return into
}

type LayoutTile = {
  id?: string
  kind?: string
  reportId?: string
  metric?: { measure?: string }
  gauge?: { measure?: string }
  recordList?: { filters?: unknown[] }
}

function layoutTiles(layout: unknown): LayoutTile[] {
  const tiles = (layout as { tiles?: unknown } | null | undefined)?.tiles
  return Array.isArray(tiles) ? (tiles as LayoutTile[]) : []
}

/**
 * Record-list `parameter` filters bind against the dashboard's parameters
 * (they have no report of their own): an undeclared parameter can never be
 * bound, and the runner refuses it rather than widening the list.
 */
export function assertRecordListParametersDeclared(layout: unknown, parameters: unknown): void {
  const declared = new Set(readParameterDefs(parameters).map((def) => def.key))
  for (const tile of layoutTiles(layout)) {
    if (tile.kind !== 'record_list' || !tile.recordList) continue
    const missing = Array.from(new Set(collectParameterKeys((tile.recordList.filters ?? []) as FilterExpr[]).filter((key) => !declared.has(key))))
    if (missing.length) {
      throw new CrudHttpError(400, { error: 'The record list filters on parameters the dashboard does not declare', code: 'tile_parameter_unbound', parameters: missing, tileId: tile.id })
    }
  }
}

/**
 * Metric and gauge tiles read one measure of their report: the alias must be
 * one of the report's measures. Only new or changed (report, measure) pairs
 * are checked, so a later report edit does not block unrelated layout saves.
 */
export async function assertMeasureTilesValid(
  em: EntityManager,
  layout: unknown,
  scope: { tenantId: string; organizationId: string },
  previousLayout?: unknown,
): Promise<void> {
  const pairKey = (tile: LayoutTile) => `${tile.reportId ?? ''}\u0000${tile.kind === 'metric' ? tile.metric?.measure ?? '' : tile.gauge?.measure ?? ''}`
  const isMeasureTile = (tile: LayoutTile) => tile.kind === 'metric' || tile.kind === 'gauge'
  const existing = new Set(layoutTiles(previousLayout).filter(isMeasureTile).map(pairKey))
  const reports = new Map<string, ReportDefinition | null>()
  const invalid: string[] = []
  for (const tile of layoutTiles(layout)) {
    if (!isMeasureTile(tile) || !tile.reportId || existing.has(pairKey(tile))) continue
    const alias = tile.kind === 'metric' ? tile.metric?.measure : tile.gauge?.measure
    if (!alias) continue
    if (!reports.has(tile.reportId)) {
      const report = await loadScopedReport(em, tile.reportId, scope)
      reports.set(tile.reportId, report ? (report.definitionJson as ReportDefinition) : null)
    }
    const definition = reports.get(tile.reportId)
    if (definition && !findMeasure(definition, alias)) invalid.push(tile.id ?? '')
  }
  if (invalid.length) {
    throw new CrudHttpError(400, { error: 'The tile measure is not part of its report', code: 'tile_measure_not_found', tileIds: invalid })
  }
}
