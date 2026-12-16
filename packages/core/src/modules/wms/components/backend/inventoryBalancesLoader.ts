import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'

export const INVENTORY_BALANCES_PAGE_SIZE = 100
export const INVENTORY_BALANCES_MAX_PAGES = 1000

type PagedResponse<T> = {
  items: T[]
}

type BalanceRowKey = {
  id: string
  updated_at?: string | null
}

export type LoadAllInventoryBalancesResult<T> =
  | { ok: true; items: T[] }
  | { ok: false }

function updatedAtMs(row: BalanceRowKey): number {
  const ms = row.updated_at ? Date.parse(row.updated_at) : Number.NaN
  return Number.isNaN(ms) ? 0 : ms
}

/**
 * Load every balance row matching `filters`, for exports that must not stop at the first page.
 * Walks by immutable `createdAt` so rows updated mid-walk are neither skipped nor repeated, then
 * returns them newest-updated first like the detail pages. Short-page termination only —
 * `total`/`totalPages` can be capped (OM_LIST_COUNT_CAP); past the page cap it fails instead of truncating.
 */
export async function loadAllInventoryBalances<T extends BalanceRowKey>(
  filters: Record<string, string>,
): Promise<LoadAllInventoryBalancesResult<T>> {
  const byId = new Map<string, T>()
  for (let page = 1; page <= INVENTORY_BALANCES_MAX_PAGES; page += 1) {
    const params = new URLSearchParams({
      ...filters,
      page: String(page),
      pageSize: String(INVENTORY_BALANCES_PAGE_SIZE),
      sortField: 'createdAt',
      sortDir: 'asc',
    })
    const call = await apiCall<PagedResponse<T>>(`/api/wms/inventory/balances?${params.toString()}`).catch((err: unknown) => {
      reportTelemetryError(err, { module: 'wms', code: 'wms.inventory_balances_export_load_failed' })
      return null
    })
    if (!call?.ok) return { ok: false }
    const batch = call.result?.items ?? []
    for (const row of batch) byId.set(row.id, row)
    if (batch.length < INVENTORY_BALANCES_PAGE_SIZE) {
      const items = Array.from(byId.values()).sort(
        (left, right) => updatedAtMs(right) - updatedAtMs(left) || left.id.localeCompare(right.id),
      )
      return { ok: true, items }
    }
  }
  return { ok: false }
}
