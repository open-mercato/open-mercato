"use client"

import * as React from 'react'
import { useQuery } from '@tanstack/react-query'
import { getCurrentOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/organizationEvents'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { isBalanceReservable } from '../../lib/inventoryPolicy'
import { INVENTORY_BALANCES_PAGE_SIZE, loadInventoryPages } from './inventoryBalancesLoader'

type WarehouseOption = {
  id: string
  name?: string | null
  code?: string | null
  is_active?: boolean | null
}

type Balance = {
  warehouse_id?: string | null
  location_id?: string | null
  location_type?: string | null
  lot_id?: string | null
}

type Lot = {
  id: string
  lot_number?: string | null
  expires_at?: string | null
  status?: string | null
}

export function useDetailWarehouses(queryPrefix: string, warehouseId?: string) {
  const warehousesQuery = useQuery({
    queryKey: [queryPrefix, 'warehouses', warehouseId],
    enabled: warehouseId !== '',
    queryFn: async ({ signal }) => {
      const result = await loadInventoryPages<WarehouseOption>(
        '/api/wms/warehouses',
        warehouseId ? { ids: warehouseId } : {},
        { signal, sortField: 'name' },
      )
      if (!result.ok) throw new Error('[internal] Failed to load inventory warehouses.')
      return result.items
    },
  })
  const activeWarehouseIds = React.useMemo(
    () => new Set(warehousesQuery.data?.filter((warehouse) => warehouse.is_active !== false).map((warehouse) => warehouse.id)),
    [warehousesQuery.data],
  )
  return { warehousesQuery, activeWarehouseIds }
}

export function useDetailLots(queryPrefix: string, balances?: Balance[]) {
  const ids = React.useMemo(
    () => Array.from(new Set(balances?.flatMap((row) => row.lot_id ? [row.lot_id] : [])))
      .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0)),
    [balances],
  )
  return useQuery({
    queryKey: [queryPrefix, 'lots', ids],
    enabled: ids.length > 0,
    queryFn: async ({ signal }) => {
      const scopeVersion = getCurrentOrganizationScopeVersion()
      const lots: Lot[] = []
      for (let offset = 0; offset < ids.length; offset += INVENTORY_BALANCES_PAGE_SIZE) {
        const batch = ids.slice(offset, offset + INVENTORY_BALANCES_PAGE_SIZE)
        const params = new URLSearchParams({ ids: batch.join(','), page: '1', pageSize: String(batch.length) })
        const call = await apiCall<{ items: Lot[] }>(`/api/wms/lots?${params}`, { signal })
        if (signal.aborted || getCurrentOrganizationScopeVersion() !== scopeVersion || !call.ok || !Array.isArray(call.result?.items)) {
          throw new Error('[internal] Failed to load inventory lots.')
        }
        lots.push(...call.result.items)
      }
      return lots
    },
  })
}

export function isDetailBalanceReservable(
  row: Balance,
  lot: Lot | null | undefined,
  nowMs: number,
  activeWarehouseIds?: ReadonlySet<string>,
): boolean {
  if (row.location_id && !row.location_type) return false
  if (row.lot_id && !lot) return false
  const expiresAt = lot?.expires_at ? new Date(lot.expires_at) : null
  if (expiresAt && Number.isNaN(expiresAt.getTime())) return false
  return isBalanceReservable({
    warehouse: { isActive: activeWarehouseIds?.has(row.warehouse_id ?? '') },
    location: { type: row.location_type },
    lot: lot ? { status: lot.status === 'available' ? 'available' : null, expiresAt } : null,
  }, new Date(nowMs))
}

export const UNAVAILABLE_BALANCE_STATUS = {
  variant: 'neutral',
  labelKey: 'wms.backend.inventory.balances.status.unavailable',
  labelFallback: 'Unavailable',
} as const
