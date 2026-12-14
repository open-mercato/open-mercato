import type {
  DatabaseUsageEntityDetailResponse,
  DatabaseUsageOverviewResponse,
} from './types'

export const DATABASE_USAGE_TOOL_DEFAULT_PAGE_SIZE = 25

export function projectDatabaseUsageSummary(overview: DatabaseUsageOverviewResponse) {
  return {
    collectedAt: overview.collectedAt,
    freshness: overview.freshness,
    ageSeconds: overview.ageSeconds,
    databaseBytes: overview.databaseBytes,
    trackedBytes: overview.trackedBytes,
    trackedEstimatedRows: overview.trackedEstimatedRows,
    trackedEstimateQuality: overview.trackedEstimateQuality,
    coverage: overview.coverage,
    modules: overview.modules,
  }
}

export function projectDatabaseUsageEntityList(overview: DatabaseUsageOverviewResponse) {
  return {
    collectedAt: overview.collectedAt,
    freshness: overview.freshness,
    ageSeconds: overview.ageSeconds,
    metric: overview.metric,
    pagination: overview.pagination,
    items: overview.items.map((item) => ({
      id: item.id,
      moduleId: item.moduleId,
      entityName: item.entityName,
      displayLabel: item.displayLabel,
      qualifiedName: item.qualifiedName,
      totalBytes: item.totalBytes,
      tableBytes: item.tableBytes,
      indexBytes: item.indexBytes,
      estimatedRows: item.estimatedRows,
      estimateQuality: item.estimateQuality,
      sharePercent: item.sharePercent,
      missingRelation: item.missingRelation,
    })),
  }
}

export function projectDatabaseUsageEntityDetail(detail: DatabaseUsageEntityDetailResponse) {
  return {
    collectedAt: detail.collectedAt,
    freshness: detail.freshness,
    ageSeconds: detail.ageSeconds,
    coverage: detail.coverage,
    entity: detail.entity,
    retention: detail.retention,
  }
}
