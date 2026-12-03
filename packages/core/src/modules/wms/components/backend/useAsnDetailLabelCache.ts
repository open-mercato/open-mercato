'use client'

import * as React from 'react'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { ForbiddenError } from '@open-mercato/ui/backend/utils/api'
import { mergeLabelCacheEntries } from './wmsLookupLoaders'
import {
  resolveCatalogVariantLabel,
  resolveLocationLabel,
  resolveWarehouseLabel,
} from './inventoryMutationLoaders'

type LabelLine = {
  catalog_variant_id?: string | null
  target_staging_location_id?: string | null
}

export function useAsnDetailLabelCache(input: {
  warehouseId?: string | null
  lines: LabelLine[]
  linesUpdatedAt?: number
}): Record<string, string> {
  const [labelCache, setLabelCache] = React.useState<Record<string, string>>({})
  const resolvedIdsRef = React.useRef(new Set<string>())
  const mountedRef = React.useRef(true)
  const { warehouseId, lines, linesUpdatedAt } = input

  React.useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  React.useEffect(() => {
    const resolvers = new Map<string, typeof resolveCatalogVariantLabel>()
    if (warehouseId) resolvers.set(warehouseId, resolveWarehouseLabel)
    for (const line of lines) {
      if (line.catalog_variant_id) resolvers.set(line.catalog_variant_id, resolveCatalogVariantLabel)
      if (line.target_staging_location_id) resolvers.set(line.target_staging_location_id, resolveLocationLabel)
    }
    const missing = [...resolvers].filter(([id]) => !resolvedIdsRef.current.has(id))
    if (missing.length === 0) return
    for (const [id] of missing) resolvedIdsRef.current.add(id)
    void Promise.allSettled(missing.map(async ([id, resolve]) => resolve(id, { throwOnFailure: true }))).then((results) => {
      if (!mountedRef.current) return
      const entries: Array<{ value: string; label: string }> = []
      results.forEach((result, index) => {
        const [id] = missing[index]
        if (result.status === 'fulfilled') {
          if (result.value) entries.push({ value: id, label: result.value })
        } else if (!(result.reason instanceof ForbiddenError)) {
          reportTelemetryError(result.reason, { module: 'wms', code: 'wms.asn_label_lookup_failed' })
          // Leave transient failures eligible for a retry on the next receiving-line refetch.
          resolvedIdsRef.current.delete(id)
        }
      })
      if (entries.length > 0) setLabelCache((prev) => mergeLabelCacheEntries(prev, entries))
    })
  }, [warehouseId, lines, linesUpdatedAt])

  return labelCache
}
