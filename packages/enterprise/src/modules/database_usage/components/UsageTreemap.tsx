"use client"

import * as React from 'react'
import { EmptyState } from '@open-mercato/ui/primitives/empty-state'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import {
  formatBytesDecimal,
  formatEstimatedRowsDecimal,
  formatSharePercent,
  parseDecimalBigInt,
  resolveModuleChartColor,
} from './formatters'
import type { DatabaseUsageMetric, DatabaseUsageTreemapTileDto } from './types'

export interface UsageTreemapProps {
  tiles: DatabaseUsageTreemapTileDto[]
  metric: DatabaseUsageMetric
  activeModuleId: string
  orderedModuleIds: readonly string[]
  onSelectEntity: (entityId: string, trigger: HTMLElement | null) => void
  onSelectModule: (moduleId: string) => void
  onInspectOther: () => void
}

interface WeightedNode<T> {
  item: T
  weight: number
}

interface ModuleCluster {
  moduleId: string
  moduleLabel: string
  weight: number
  tiles: DatabaseUsageTreemapTileDto[]
  isOther: boolean
}

function toSafeWeight(raw: string): number {
  const big = parseDecimalBigInt(raw)
  if (big === null || big <= 0n) return 0
  const numeric = Number(big)
  return Number.isFinite(numeric) && numeric > 0 ? numeric : 0
}

function splitBinary<T>(items: WeightedNode<T>[]): [WeightedNode<T>[], WeightedNode<T>[]] {
  const total = items.reduce((sum, entry) => sum + entry.weight, 0)
  const target = total / 2
  let acc = 0
  let splitIdx = 1
  for (let i = 0; i < items.length - 1; i += 1) {
    acc += items[i].weight
    splitIdx = i + 1
    if (acc >= target) break
  }
  return [items.slice(0, splitIdx), items.slice(splitIdx)]
}

function BinarySplit<T>({
  nodes,
  horizontal,
  renderLeaf,
  gapClass = 'gap-1',
}: {
  nodes: WeightedNode<T>[]
  horizontal: boolean
  renderLeaf: (item: T, shareRatio: number) => React.ReactNode
  gapClass?: string
}) {
  if (nodes.length === 0) return null
  if (nodes.length === 1) {
    return <div className="flex min-h-0 min-w-0 flex-1">{renderLeaf(nodes[0].item, 1)}</div>
  }
  const [left, right] = splitBinary(nodes)
  const leftWeight = left.reduce((sum, entry) => sum + entry.weight, 0)
  const rightWeight = right.reduce((sum, entry) => sum + entry.weight, 0)
  const safeLeft = Math.max(1, leftWeight)
  const safeRight = Math.max(1, rightWeight)

  return (
    <div
      className={`flex min-h-0 min-w-0 flex-1 ${horizontal ? 'flex-row' : 'flex-col'} ${gapClass}`}
    >
      <div className="flex min-h-0 min-w-0" style={{ flex: safeLeft }}>
        <BinarySplit
          nodes={left}
          horizontal={!horizontal}
          renderLeaf={renderLeaf}
          gapClass={gapClass}
        />
      </div>
      <div className="flex min-h-0 min-w-0" style={{ flex: safeRight }}>
        <BinarySplit
          nodes={right}
          horizontal={!horizontal}
          renderLeaf={renderLeaf}
          gapClass={gapClass}
        />
      </div>
    </div>
  )
}

export default function UsageTreemap({
  tiles,
  metric,
  activeModuleId,
  orderedModuleIds,
  onSelectEntity,
  onSelectModule,
  onInspectOther,
}: UsageTreemapProps) {
  const t = useT()
  const locale = useLocale()
  const containerRef = React.useRef<HTMLDivElement | null>(null)
  const [containerWidth, setContainerWidth] = React.useState(800)

  React.useEffect(() => {
    const node = containerRef.current
    if (!node || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect?.width
      if (typeof width === 'number' && width > 0) {
        setContainerWidth(width)
      }
    })
    observer.observe(node)
    return () => observer.disconnect()
  }, [])

  const clusters = React.useMemo<WeightedNode<ModuleCluster>[]>(() => {
    const map = new Map<string, ModuleCluster>()
    for (const tile of tiles) {
      const weight = toSafeWeight(tile.value)
      if (weight <= 0) continue
      let cluster = map.get(tile.moduleId)
      if (!cluster) {
        cluster = {
          moduleId: tile.moduleId,
          moduleLabel: tile.isOther ? t('database_usage.treemap.other', 'Other') : tile.moduleLabel,
          weight: 0,
          tiles: [],
          isOther: Boolean(tile.isOther),
        }
        map.set(tile.moduleId, cluster)
      }
      cluster.weight += weight
      cluster.tiles.push(tile)
    }
    return Array.from(map.values())
      .sort((a, b) => b.weight - a.weight)
      .map((cluster) => ({ item: cluster, weight: cluster.weight }))
  }, [tiles, t])

  const formatMetric = React.useCallback(
    (tile: DatabaseUsageTreemapTileDto) =>
      metric === 'size'
        ? formatBytesDecimal(tile.totalBytes, locale)
        : formatEstimatedRowsDecimal(tile.estimatedRows, locale),
    [locale, metric],
  )

  if (clusters.length === 0) {
    return (
      <EmptyState
        title={t('database_usage.treemap.emptyTitle', 'No measurable relations for this metric')}
        description={t(
          'database_usage.treemap.emptyDescription',
          'Zero-value and unknown-estimate entities remain listed in the ranking table below.',
        )}
      />
    )
  }

  const isCompact = containerWidth < 560

  return (
    <div ref={containerRef} className="flex flex-col gap-3">
      <div
        role="region"
        aria-label={t('database_usage.treemap.ariaLabel', 'Database usage treemap')}
        className="flex h-80 min-w-0 w-full gap-1 overflow-hidden rounded-lg border border-border bg-muted/30 p-1.5"
      >
        <BinarySplit
          nodes={clusters}
          horizontal={!isCompact}
          gapClass="gap-1"
          renderLeaf={(cluster) => {
            const color = resolveModuleChartColor(cluster.moduleId, orderedModuleIds)
            const tileNodes: WeightedNode<DatabaseUsageTreemapTileDto>[] = cluster.tiles.map((tile) => ({
              item: tile,
              weight: Math.max(1, toSafeWeight(tile.value)),
            }))
            return (
              <div
                className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-md border bg-card p-1"
                style={{ borderColor: color }}
                data-module-cluster={cluster.moduleId}
              >
                <button
                  type="button"
                  onClick={() => {
                    if (cluster.isOther) {
                      onInspectOther()
                    } else if (activeModuleId !== cluster.moduleId) {
                      onSelectModule(cluster.moduleId)
                    }
                  }}
                  className="mb-1 flex min-h-6 w-full items-center gap-1.5 truncate rounded px-1.5 py-0.5 text-left text-xs font-semibold text-foreground hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  title={cluster.moduleLabel}
                >
                  <span
                    aria-hidden="true"
                    className="inline-block h-2.5 w-2.5 shrink-0 rounded-sm"
                    style={{ backgroundColor: color }}
                  />
                  <span className="truncate">{cluster.moduleLabel}</span>
                </button>
                <div className="flex min-h-0 min-w-0 flex-1">
                  <BinarySplit
                    nodes={tileNodes}
                    horizontal={tileNodes.length > 2}
                    gapClass="gap-0.5"
                    renderLeaf={(tile) => {
                      const metricText = formatMetric(tile)
                      const shareText = formatSharePercent(tile.sharePercent, locale)
                      const isTiny = tile.sharePercent < 3
                      const label = tile.isOther
                        ? t('database_usage.treemap.otherTile', 'Other ({count})', {
                            count: tile.groupedCount ?? 0,
                          })
                        : tile.label
                      return (
                        <button
                          type="button"
                          data-treemap-tile={tile.id}
                          onClick={(event) => {
                            if (tile.isOther || !tile.entityId) {
                              onInspectOther()
                            } else {
                              onSelectEntity(tile.entityId, event.currentTarget)
                            }
                          }}
                          aria-label={`${label}, ${cluster.moduleLabel}, ${metricText} (${shareText})`}
                          title={`${label} — ${metricText} (${shareText})`}
                          className="group relative flex min-h-0 min-w-0 flex-1 flex-col items-start justify-end overflow-hidden rounded border border-border/60 p-1.5 text-left transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          style={{
                            backgroundColor: `color-mix(in srgb, ${color} 22%, var(--card))`,
                          }}
                        >
                          <span className="max-w-full truncate text-xs font-medium text-foreground">
                            {label}
                          </span>
                          {!isTiny ? (
                            <span className="max-w-full truncate text-xs text-muted-foreground tabular-nums">
                              {metricText} · {shareText}
                            </span>
                          ) : null}
                        </button>
                      )
                    }}
                  />
                </div>
              </div>
            )
          }}
        />
      </div>

      <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
        {clusters.slice(0, 10).map(({ item }) => (
          <span key={item.moduleId} className="inline-flex items-center gap-1.5">
            <span
              aria-hidden="true"
              className="inline-block h-2.5 w-2.5 rounded-sm"
              style={{ backgroundColor: resolveModuleChartColor(item.moduleId, orderedModuleIds) }}
            />
            <span>{item.moduleLabel}</span>
          </span>
        ))}
      </div>
    </div>
  )
}
