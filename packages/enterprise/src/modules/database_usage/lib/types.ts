import { z } from 'zod'

export const DATABASE_USAGE_SHARED_MODULE_ID = '__shared__'
export const DATABASE_USAGE_TREEMAP_MAX_TILES = 60
export const DATABASE_USAGE_MAX_PAGE_SIZE = 100
export const DATABASE_USAGE_DEFAULT_PAGE_SIZE = 50
export const DATABASE_USAGE_DEFAULT_PHYSICAL_NODE_CAP = 2000
export const DATABASE_USAGE_DEFAULT_STATEMENT_TIMEOUT_MS = 2000
export const DATABASE_USAGE_DEFAULT_LOCK_TIMEOUT_MS = 500
export const DATABASE_USAGE_FRESH_TTL_MS = 5 * 60 * 1000
export const DATABASE_USAGE_STALE_MAX_AGE_MS = 30 * 60 * 1000
export const DATABASE_USAGE_REFRESH_COOLDOWN_MS = 60 * 1000

export type DatabaseUsageMetric = 'size' | 'records'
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

export interface DatabaseUsageEntitySnapshot {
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
}

export interface DatabaseUsageCoverage {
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

export interface DatabaseUsageSnapshot {
  version: 1
  deploymentId: string
  inventoryFingerprint: string
  collectedAt: string
  databaseBytes: string
  trackedBytes: string
  trackedEstimatedRows: string | null
  trackedEstimateQuality: DatabaseUsageEstimateQuality
  coverage: DatabaseUsageCoverage
  entities: DatabaseUsageEntitySnapshot[]
  modules: Array<{
    id: string
    label: string
    entityCount: number
    totalBytes: string
    estimatedRows: string | null
    estimateQuality: DatabaseUsageEstimateQuality
  }>
}

export interface DatabaseUsageTreemapTile {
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

export interface DatabaseUsageOverviewResponse {
  collectedAt: string
  freshness: DatabaseUsageSnapshotFreshness
  ageSeconds: number
  metric: DatabaseUsageMetric
  databaseBytes: string
  trackedBytes: string
  trackedEstimatedRows: string | null
  trackedEstimateQuality: DatabaseUsageEstimateQuality
  coverage: DatabaseUsageCoverage
  modules: Array<{
    id: string
    label: string
    entityCount: number
    totalBytes: string
    estimatedRows: string | null
    estimateQuality: DatabaseUsageEstimateQuality
  }>
  treemap: {
    metric: DatabaseUsageMetric
    measuredTotal: string
    maxTiles: number
    tiles: DatabaseUsageTreemapTile[]
  }
  pagination: {
    page: number
    pageSize: number
    total: number
    totalPages: number
  }
  items: Array<DatabaseUsageEntitySnapshot & { sharePercent: number | null }>
}

export interface DatabaseUsageEntityDetailResponse {
  collectedAt: string
  freshness: DatabaseUsageSnapshotFreshness
  ageSeconds: number
  coverage: DatabaseUsageCoverage
  entity: DatabaseUsageEntitySnapshot
  retention: DatabaseUsageRetentionPolicyDto
}

export interface DatabaseUsageRefreshResponse {
  collectedAt: string
  freshness: DatabaseUsageSnapshotFreshness
  ageSeconds: number
  coalesced: boolean
  coverage: DatabaseUsageCoverage
  databaseBytes: string
  trackedBytes: string
  trackedEstimatedRows: string | null
  cooldownSeconds: number
}

export const overviewQuerySchema = z.object({
  metric: z.enum(['size', 'records']).default('size'),
  q: z.string().trim().max(120).optional().default(''),
  module: z.string().trim().max(80).optional().default(''),
  page: z.coerce.number().int().min(1).max(10000).default(1),
  pageSize: z.coerce.number().int().min(1).max(DATABASE_USAGE_MAX_PAGE_SIZE).default(DATABASE_USAGE_DEFAULT_PAGE_SIZE),
})

export const entityIdParamSchema = z
  .string()
  .trim()
  .regex(/^ent_[a-f0-9]{24}$/, 'Invalid entity identifier')

export const refreshBodySchema = z.object({}).strict()
