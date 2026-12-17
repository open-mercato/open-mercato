import type { Dataset, ReportDefinition } from '@open-mercato/shared/modules/reports/dsl'
import { ReportSnapshot } from '../data/entities'
import { hasReportFeature } from './feature-access'
import { loadDataset, type DatasetScope } from './datasets-registry'
import { canRunReport, loadScopedReport } from './report-access'
import { buildSnapshotDataset, isSnapshotableDefinition, isSnapshotDatasetId, parseSnapshotDatasetId } from './snapshots'

const SNAPSHOT_LIST_LIMIT = 200

async function datasetForSnapshot(snapshot: ReportSnapshot, userFeatures: ReadonlySet<string>, scope: DatasetScope): Promise<Dataset | undefined> {
  const report = await loadScopedReport(scope.em, snapshot.reportId, { tenantId: scope.access.tenantId, organizationId: scope.access.organizationId })
  if (!report || isSnapshotDatasetId(report.datasetId)) return undefined
  if (!(await canRunReport(scope.em, report, scope.access))) return undefined
  const definition = report.definitionJson as ReportDefinition
  if (!definition || !isSnapshotableDefinition(definition)) return undefined
  const sourceDataset = await loadDataset(report.datasetId, userFeatures)
  if (!sourceDataset) return undefined
  return buildSnapshotDataset({ snapshotId: snapshot.id, name: snapshot.name, definition, sourceDataset })
}

/**
 * Resolve a snapshot dataset for the caller. It inherits the source report's
 * folder ACL (the caller must be able to run the report), the source
 * dataset's `requiredFeatures`, and the field ACL of each stored column.
 */
export async function resolveSnapshotDataset(datasetId: string, userFeatures: ReadonlySet<string>, scope: DatasetScope): Promise<Dataset | undefined> {
  const snapshotId = parseSnapshotDatasetId(datasetId)
  if (!snapshotId || !hasReportFeature(userFeatures, 'reports.view')) return undefined
  const snapshot = await scope.em.findOne(ReportSnapshot, {
    id: snapshotId,
    tenantId: scope.access.tenantId,
    organizationId: scope.access.organizationId,
    deletedAt: null,
  } as Record<string, unknown>)
  if (!snapshot) return undefined
  return datasetForSnapshot(snapshot, userFeatures, scope)
}

/** Snapshot datasets of the organization the caller may use. */
export async function listSnapshotDatasets(userFeatures: ReadonlySet<string>, scope: DatasetScope): Promise<Dataset[]> {
  if (!hasReportFeature(userFeatures, 'reports.view')) return []
  const snapshots = await scope.em.find(
    ReportSnapshot,
    { tenantId: scope.access.tenantId, organizationId: scope.access.organizationId, deletedAt: null } as Record<string, unknown>,
    { orderBy: { name: 'ASC' }, limit: SNAPSHOT_LIST_LIMIT },
  )
  const out: Dataset[] = []
  for (const snapshot of snapshots) {
    const dataset = await datasetForSnapshot(snapshot, userFeatures, scope)
    if (dataset) out.push(dataset)
  }
  return out
}
