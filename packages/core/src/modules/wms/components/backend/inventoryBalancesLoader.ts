import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { getCurrentOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/organizationEvents'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'

export const INVENTORY_BALANCES_PAGE_SIZE = 100
export const INVENTORY_BALANCES_MAX_PAGES = 1000

type PagedResponse<T> = {
  items: T[]
  total?: number
}

type BalanceRowKey = {
  id: string
  updated_at?: string | null
}

export type LoadAllInventoryBalancesResult<T> =
  | { ok: true; items: T[] }
  | { ok: false; aborted?: boolean }

export type LoadAllInventoryBalancesOptions = {
  signal?: AbortSignal
}

function updatedAtMs(row: BalanceRowKey): number {
  const ms = row.updated_at ? Date.parse(row.updated_at) : Number.NaN
  return Number.isNaN(ms) ? 0 : ms
}

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true
  return error instanceof Error && error.name === 'AbortError'
}

export async function loadInventoryPages<T>(
  endpoint: '/api/wms/inventory/balances' | '/api/wms/locations' | '/api/wms/warehouses',
  filters: Record<string, string>,
  options?: LoadAllInventoryBalancesOptions & { sortField?: 'code' | 'name' },
): Promise<LoadAllInventoryBalancesResult<T>> {
  const signal = options?.signal
  const startScopeVersion = getCurrentOrganizationScopeVersion()
  const isCancelled = () => Boolean(signal?.aborted) || getCurrentOrganizationScopeVersion() !== startScopeVersion
  const items: T[] = []
  for (let page = 1; page <= INVENTORY_BALANCES_MAX_PAGES; page += 1) {
    if (isCancelled()) return { ok: false, aborted: true }
    const params = new URLSearchParams({
      ...filters,
      page: String(page),
      pageSize: String(INVENTORY_BALANCES_PAGE_SIZE),
      sortField: options?.sortField ?? 'createdAt',
      sortDir: 'asc',
    })
    let abortedDuringCall = false
    const call = await apiCall<PagedResponse<T>>(
      `${endpoint}?${params.toString()}`,
      signal ? { signal } : undefined,
    ).catch((err: unknown) => {
      if (isAbortError(err, signal) || getCurrentOrganizationScopeVersion() !== startScopeVersion) {
        abortedDuringCall = true
        return null
      }
      reportTelemetryError(err, { module: 'wms', code: 'wms.inventory_page_load_failed' })
      return null
    })
    if (abortedDuringCall || isCancelled()) return { ok: false, aborted: true }
    if (!call?.ok || !Array.isArray(call.result?.items)) return { ok: false }
    const batch = call.result.items
    items.push(...batch)
    if (batch.length < INVENTORY_BALANCES_PAGE_SIZE) {
      if ((call.result.total ?? 0) > items.length) return { ok: false }
      return { ok: true, items }
    }
  }
  return { ok: false }
}

/**
 * Load every balance row matching `filters`, for exports that must not stop at the first page.
 * Walks by immutable `createdAt` so rows updated mid-walk are neither skipped nor repeated, then
 * returns them newest-updated first like the detail pages. Short-page termination only —
 * `total`/`totalPages` can be capped (OM_LIST_COUNT_CAP); past the page cap it fails instead of truncating.
 */
export async function loadAllInventoryBalances<T extends BalanceRowKey>(
  filters: Record<string, string>,
  options?: LoadAllInventoryBalancesOptions,
): Promise<LoadAllInventoryBalancesResult<T>> {
  const result = await loadInventoryPages<T>('/api/wms/inventory/balances', filters, options)
  if (!result.ok) return result
  const byId = new Map<string, T>()
  for (const row of result.items) {
    if (!row?.id) return { ok: false }
    byId.set(row.id, row)
  }
  const items = Array.from(byId.values()).sort(
    (left, right) => updatedAtMs(right) - updatedAtMs(left) || left.id.localeCompare(right.id),
  )
  return { ok: true, items }
}

export async function loadDetailBalances<T extends BalanceRowKey>(filters: Record<string, string>, signal: AbortSignal) {
  const result = await loadAllInventoryBalances<T>(filters, { signal })
  if (!result.ok) throw new Error('[internal] Failed to load all inventory balances.')
  return { items: result.items, total: result.items.length }
}
