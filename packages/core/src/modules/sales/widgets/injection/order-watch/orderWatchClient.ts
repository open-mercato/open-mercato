import type { PerspectivesIndexResponse } from '@open-mercato/shared/modules/perspectives/types'
import { apiCallOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { isClientModuleEnabled } from '@open-mercato/ui/backend/modules/isClientModuleEnabled'
import { compareOrderWatch, type WatchedOrder } from '@open-mercato/core/modules/dashboards/lib/orderWatch'

export const WATCH_API = '/api/sales/dashboard/order-watch'
export const WATCH_NAME = 'paid-orders-awaiting-shipment'

type RecordsResult = { scopeKey: string; records: WatchedOrder[] }

export async function loadOrderWatch(isBrief: boolean, overrideHours: number | null, signal: AbortSignal) {
  if (isClientModuleEnabled('perspectives') === false) return null
  const readRecords = async (query: string) => {
    const call = await apiCallOrThrow<RecordsResult>(WATCH_API + '?' + query, { signal, cache: 'no-store' })
    if (!call.result) throw new Error('[internal] Missing watched records')
    return call.result
  }
  const { scopeKey } = await readRecords('scopeOnly=1')
  const tableId = 'dashboards.order-watch.' + scopeKey
  const endpoint = '/api/perspectives/' + tableId
  const prefs = await apiCallOrThrow<PerspectivesIndexResponse>(endpoint, { signal, cache: 'no-store' })
  if (!prefs.result) throw new Error('[internal] Missing watch preferences')
  const saved = prefs.result.perspectives.find((row) => row.name === WATCH_NAME) ?? null
  if (isBrief && !saved) return null
  const baseline = saved?.settings.recordWatch
  const hours = overrideHours ?? baseline?.hours ?? 48
  const readScoped = async (query: string) => {
    const result = await readRecords(query)
    if (scopeKey !== result.scopeKey) throw new Error('[internal] Organization scope changed')
    return result.records
  }
  const records = await readScoped('hours=' + hours)
  const changes = compareOrderWatch(baseline?.hours === hours ? baseline.reviewedIds : [], records)
  const exited: WatchedOrder[] = []
  for (let offset = 0; offset < changes.exitedIds.length; offset += 100) {
    exited.push(...await readScoped('ids=' + changes.exitedIds.slice(offset, offset + 100).join(',')))
  }
  return { saved, tableId, endpoint, hours, records, added: changes.added, still: changes.still, exited }
}

export type OrderWatchReview = NonNullable<Awaited<ReturnType<typeof loadOrderWatch>>>
