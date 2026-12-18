'use client'

import * as React from 'react'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { ForbiddenError } from '@open-mercato/ui/backend/utils/api'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { mergeLabelCacheEntries } from './wmsLookupLoaders'
import {
  resolveCatalogVariantLabel,
  resolveLocationLabel,
  resolveWarehouseLabel,
} from './inventoryMutationLoaders'

/** API max pageSize (AGENTS.md); ASN detail loops until short page. */
export const ASN_RECEIVING_LINES_PAGE_SIZE = 100

export type AsnReceivingLineRow = {
  id: string
  asn_id?: string | null
  catalog_variant_id?: string | null
  expected_qty?: string | number | null
  received_qty?: string | number | null
  lot_number?: string | null
  serial_numbers?: string[] | null
  qc_status?: string | null
  target_staging_location_id?: string | null
  rejection_reason?: string | null
  updated_at?: string | null
}

type PagedResponse<T> = {
  items: T[]
  total: number
  totalPages: number
}

export type LoadAllAsnReceivingLinesResult =
  | { ok: true; items: AsnReceivingLineRow[] }
  | { ok: false; response: Response }

type FetchPage = (
  page: number,
  pageSize: number,
) => Promise<{
  ok: boolean
  response: Response
  result?: PagedResponse<AsnReceivingLineRow> | null
}>

/**
 * Load every receiving line for an ASN detail console.
 * Short-page termination only — never use `totalPages` (OM_LIST_COUNT_CAP).
 */
export async function loadAllAsnReceivingLines(
  asnId: string,
  options?: {
    pageSize?: number
    fetchPage?: FetchPage
  },
): Promise<LoadAllAsnReceivingLinesResult> {
  const pageSize = Math.min(
    Math.max(1, options?.pageSize ?? ASN_RECEIVING_LINES_PAGE_SIZE),
    ASN_RECEIVING_LINES_PAGE_SIZE,
  )
  const fetchPage: FetchPage =
    options?.fetchPage ??
    (async (page, size) => {
      const call = await apiCall<PagedResponse<AsnReceivingLineRow>>(
        `/api/wms/receiving-lines?asnId=${encodeURIComponent(asnId)}&page=${page}&pageSize=${size}`,
      )
      return {
        ok: call.ok,
        response: call.response,
        result: call.result ?? null,
      }
    })

  const items: AsnReceivingLineRow[] = []
  let page = 1
  // Short-page termination: `totalPages` derives from `total`, which is a
  // display value that can be capped (OM_LIST_COUNT_CAP) — never a loop bound.
  for (;;) {
    const call = await fetchPage(page, pageSize)
    if (!call.ok) {
      return { ok: false, response: call.response }
    }
    const batch = call.result?.items ?? []
    items.push(...batch)
    if (batch.length < pageSize) break
    page += 1
  }

  return { ok: true, items }
}

export function useAsnDetailLabelCache(input: {
  warehouseId?: string | null
  lines: Pick<AsnReceivingLineRow, 'catalog_variant_id' | 'target_staging_location_id'>[]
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
