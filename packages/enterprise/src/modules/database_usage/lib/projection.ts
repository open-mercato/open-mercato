import {
  DATABASE_USAGE_TREEMAP_MAX_TILES,
  type DatabaseUsageEntitySnapshot,
  type DatabaseUsageMetric,
  type DatabaseUsageOverviewResponse,
  type DatabaseUsageSnapshot,
  type DatabaseUsageSnapshotFreshness,
  type DatabaseUsageTreemapTile,
} from './types'

function parseMetricBigInt(entity: DatabaseUsageEntitySnapshot, metric: DatabaseUsageMetric): bigint | null {
  const raw = metric === 'size' ? entity.totalBytes : entity.estimatedRows
  if (raw === null || raw === undefined) return null
  try {
    return BigInt(raw)
  } catch {
    return null
  }
}

export function compareEntitiesByMetric(
  left: DatabaseUsageEntitySnapshot,
  right: DatabaseUsageEntitySnapshot,
  metric: DatabaseUsageMetric,
): number {
  const leftVal = parseMetricBigInt(left, metric)
  const rightVal = parseMetricBigInt(right, metric)

  if (leftVal !== null && rightVal !== null) {
    if (leftVal !== rightVal) return rightVal > leftVal ? 1 : -1
  } else if (leftVal !== null) {
    return -1
  } else if (rightVal !== null) {
    return 1
  }

  // Deterministic tie-breakers: secondary metric descending, then label/module/id ascending.
  const secondaryMetric: DatabaseUsageMetric = metric === 'size' ? 'records' : 'size'
  const leftSecondary = parseMetricBigInt(left, secondaryMetric)
  const rightSecondary = parseMetricBigInt(right, secondaryMetric)
  if (leftSecondary !== null && rightSecondary !== null && leftSecondary !== rightSecondary) {
    return rightSecondary > leftSecondary ? 1 : -1
  }

  const byName = left.displayLabel.localeCompare(right.displayLabel)
  if (byName !== 0) return byName
  const byModule = left.moduleId.localeCompare(right.moduleId)
  if (byModule !== 0) return byModule
  return left.id.localeCompare(right.id)
}

function computeSharePercent(value: bigint | null, total: bigint): number | null {
  if (value === null || total <= 0n) return null
  // Scale by 10_000 to preserve 2 decimal places without overflowing safe integers for large byte sizes.
  const scaled = (value * 10000n) / total
  return Number(scaled) / 100
}

function matchesFilter(
  entity: DatabaseUsageEntitySnapshot,
  moduleFilter: string,
  normalizedQuery: string,
): boolean {
  if (moduleFilter && entity.moduleId !== moduleFilter) {
    return false
  }
  if (!normalizedQuery) return true
  return (
    entity.displayLabel.toLowerCase().includes(normalizedQuery)
    || entity.entityName.toLowerCase().includes(normalizedQuery)
    || entity.moduleLabel.toLowerCase().includes(normalizedQuery)
    || entity.moduleId.toLowerCase().includes(normalizedQuery)
    || entity.tableName.toLowerCase().includes(normalizedQuery)
    || entity.qualifiedName.toLowerCase().includes(normalizedQuery)
    || entity.aliases.some((alias) => alias.toLowerCase().includes(normalizedQuery))
  )
}

export function projectDatabaseUsageOverview(params: {
  snapshot: DatabaseUsageSnapshot
  freshness: DatabaseUsageSnapshotFreshness
  ageSeconds: number
  metric: DatabaseUsageMetric
  q: string
  module: string
  page: number
  pageSize: number
  maxTiles?: number
}): DatabaseUsageOverviewResponse {
  const {
    snapshot,
    freshness,
    ageSeconds,
    metric,
    q,
    module: moduleFilter,
    page,
    pageSize,
    maxTiles = DATABASE_USAGE_TREEMAP_MAX_TILES,
  } = params

  const normalizedQuery = q.trim().toLowerCase()
  const filtered = snapshot.entities
    .filter((entity) => matchesFilter(entity, moduleFilter, normalizedQuery))
    .sort((left, right) => compareEntitiesByMetric(left, right, metric))

  let measuredTotal = 0n
  for (const entity of filtered) {
    const val = parseMetricBigInt(entity, metric)
    if (val !== null && val > 0n) {
      measuredTotal += val
    }
  }

  // Build treemap tiles: only positive measured values enter the treemap; cap at maxTiles (60),
  // rolling overflow into one "Other" tile when needed.
  const positiveEntities = filtered.filter((entity) => {
    const val = parseMetricBigInt(entity, metric)
    return val !== null && val > 0n
  })

  const tiles: DatabaseUsageTreemapTile[] = []
  if (positiveEntities.length <= maxTiles) {
    for (const entity of positiveEntities) {
      const val = parseMetricBigInt(entity, metric) ?? 0n
      tiles.push({
        id: entity.id,
        entityId: entity.id,
        moduleId: entity.moduleId,
        moduleLabel: entity.moduleLabel,
        label: entity.displayLabel,
        value: val.toString(),
        sharePercent: computeSharePercent(val, measuredTotal) ?? 0,
        totalBytes: entity.totalBytes,
        estimatedRows: entity.estimatedRows,
        estimateQuality: entity.estimateQuality,
      })
    }
  } else {
    const keepCount = Math.max(1, maxTiles - 1)
    const visible = positiveEntities.slice(0, keepCount)
    const overflow = positiveEntities.slice(keepCount)

    for (const entity of visible) {
      const val = parseMetricBigInt(entity, metric) ?? 0n
      tiles.push({
        id: entity.id,
        entityId: entity.id,
        moduleId: entity.moduleId,
        moduleLabel: entity.moduleLabel,
        label: entity.displayLabel,
        value: val.toString(),
        sharePercent: computeSharePercent(val, measuredTotal) ?? 0,
        totalBytes: entity.totalBytes,
        estimatedRows: entity.estimatedRows,
        estimateQuality: entity.estimateQuality,
      })
    }

    let otherValue = 0n
    let otherBytes = 0n
    let otherRows = 0n
    let hasOtherRows = false
    for (const entity of overflow) {
      otherValue += parseMetricBigInt(entity, metric) ?? 0n
      if (entity.totalBytes !== null) otherBytes += BigInt(entity.totalBytes)
      if (entity.estimatedRows !== null) {
        otherRows += BigInt(entity.estimatedRows)
        hasOtherRows = true
      }
    }

    tiles.push({
      id: '__other__',
      entityId: null,
      moduleId: '__other__',
      moduleLabel: 'Other',
      label: 'Other',
      value: otherValue.toString(),
      sharePercent: computeSharePercent(otherValue, measuredTotal) ?? 0,
      totalBytes: otherBytes.toString(),
      estimatedRows: hasOtherRows ? otherRows.toString() : null,
      estimateQuality: hasOtherRows ? 'partial' : 'unknown',
      isOther: true,
      groupedCount: overflow.length,
    })
  }

  const total = filtered.length
  const totalPages = Math.max(1, Math.ceil(total / pageSize))
  const safePage = Math.min(Math.max(1, page), totalPages)
  const startIndex = (safePage - 1) * pageSize
  const pageItems = filtered.slice(startIndex, startIndex + pageSize).map((entity) => ({
    ...entity,
    sharePercent: computeSharePercent(parseMetricBigInt(entity, metric), measuredTotal),
  }))

  return {
    collectedAt: snapshot.collectedAt,
    freshness,
    ageSeconds,
    metric,
    databaseBytes: snapshot.databaseBytes,
    trackedBytes: snapshot.trackedBytes,
    trackedEstimatedRows: snapshot.trackedEstimatedRows,
    trackedEstimateQuality: snapshot.trackedEstimateQuality,
    coverage: snapshot.coverage,
    modules: snapshot.modules,
    treemap: {
      metric,
      measuredTotal: measuredTotal.toString(),
      maxTiles,
      tiles,
    },
    pagination: {
      page: safePage,
      pageSize,
      total,
      totalPages,
    },
    items: pageItems,
  }
}
