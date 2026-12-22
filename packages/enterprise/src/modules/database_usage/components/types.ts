export type DatabaseUsageMetric = 'size' | 'records'
export type DatabaseUsageViewMode = 'treemap' | 'table'
export type DatabaseUsageSnapshotFreshness = 'fresh' | 'stale'
export type DatabaseUsageCoverageStatus = 'complete' | 'partial'
export type DatabaseUsageEstimateQuality = 'live_stats' | 'catalog_fallback' | 'partial' | 'unknown'
export type DatabaseUsageRetentionStatus = 'active' | 'disabled' | 'unsupported' | 'unavailable'

export interface DatabaseUsageRetentionPolicyDto {
  status: DatabaseUsageRetentionStatus
  moduleId: string
  canonicalEntityId: string
  triggerKind: 'write_triggered' | 'scheduled_worker' | 'manual_only' | 'none' | 'unknown'
  policySourceKey: string
  summaryKey: string
  summaryParams?: Record<string, string | number | boolean>
  guidanceKeys: string[]
  operatorRoute?: string | null
  documentationSlug?: string | null
  effectiveRules?: Array<{
    labelKey: string
    valueKey: string
    valueParams?: Record<string, string | number | boolean>
  }>
}

export interface DatabaseUsageEntityRow {
  id: string
  canonicalId: string
  entityName: string
  displayLabel: string
  moduleId: string
  moduleLabel: string
  ownerClaims: string[]
  aliases: string[]
  schemaName: string
  tableName: string
  qualifiedName: string
  oid: number | null
  isPartitioned: boolean
  partitionCount: number
  tableBytes: string | null
  indexBytes: string | null
  totalBytes: string | null
  estimatedRows: string | null
  estimateQuality: DatabaseUsageEstimateQuality
  missingRelation: boolean
  source: 'app' | 'package' | 'mixed' | 'inferred'
  sharePercent?: number | null
}

export interface DatabaseUsageCoverageDto {
  status: DatabaseUsageCoverageStatus
  enabledModuleCount: number
  attributedEntityCount: number
  physicalNodeCount: number
  physicalNodeCap: number
  truncatedAtCap: boolean
  missingRelationCount: number
  ambiguousOwnershipCount: number
  unsupportedRelationCount: number
  unknownEstimateCount: number
  rollingOwnershipFallback: boolean
}

export interface DatabaseUsageModuleSummaryDto {
  id: string
  label: string
  entityCount: number
  totalBytes: string
  estimatedRows: string | null
  estimateQuality: DatabaseUsageEstimateQuality
}

export interface DatabaseUsageTreemapTileDto {
  id: string
  entityId: string | null
  moduleId: string
  moduleLabel: string
  label: string
  value: string
  sharePercent: number
  totalBytes: string | null
  estimatedRows: string | null
  estimateQuality: DatabaseUsageEstimateQuality
  isOther?: boolean
  groupedCount?: number
}

export interface DatabaseUsageOverviewDto {
  collectedAt: string
  freshness: DatabaseUsageSnapshotFreshness
  ageSeconds: number
  metric: DatabaseUsageMetric
  databaseBytes: string
  trackedBytes: string
  trackedEstimatedRows: string | null
  trackedEstimateQuality: DatabaseUsageEstimateQuality
  coverage: DatabaseUsageCoverageDto
  modules: DatabaseUsageModuleSummaryDto[]
  treemap: {
    metric: DatabaseUsageMetric
    measuredTotal: string
    maxTiles: number
    tiles: DatabaseUsageTreemapTileDto[]
  }
  pagination: {
    page: number
    pageSize: number
    total: number
    totalPages: number
  }
  items: DatabaseUsageEntityRow[]
}

export interface DatabaseUsageEntityDetailDto {
  collectedAt: string
  freshness: DatabaseUsageSnapshotFreshness
  ageSeconds: number
  coverage: DatabaseUsageCoverageDto
  entity: DatabaseUsageEntityRow
  retention: DatabaseUsageRetentionPolicyDto
}

export interface DatabaseUsageRefreshDto {
  collectedAt: string
  freshness: DatabaseUsageSnapshotFreshness
  ageSeconds: number
  coalesced: boolean
  coverage: DatabaseUsageCoverageDto
  databaseBytes: string
  trackedBytes: string
  trackedEstimatedRows: string | null
  cooldownSeconds: number
}
