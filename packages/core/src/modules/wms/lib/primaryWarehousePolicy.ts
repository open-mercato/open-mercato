import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { Warehouse } from '../data/entities'

type Scope = {
  tenantId: string
  organizationId: string
}

export type WarehouseAvailability = {
  warehouseId: string
  available: number
}

export async function resolvePrimaryWarehouseId(
  em: EntityManager,
  scope: Scope,
): Promise<string | null> {
  const warehouse = await findOneWithDecryption(
    em,
    Warehouse,
    {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      isPrimary: true,
      isActive: true,
      deletedAt: null,
    },
    undefined,
    scope,
  )
  return warehouse?.id ?? null
}

export type PrimaryWarehouseAddress = {
  addressLine1: string
  city: string
  postalCode: string
  country: string
}

export type WmsWarehouseLookupService = {
  getPrimaryWarehouseAddress(scope: Scope): Promise<PrimaryWarehouseAddress | null>
}

function readAddressField(value: string | null | undefined): string | null {
  const trimmed = typeof value === 'string' ? value.trim() : ''
  return trimmed.length > 0 ? trimmed : null
}

export async function getPrimaryWarehouseAddress(
  em: EntityManager,
  scope: Scope,
): Promise<PrimaryWarehouseAddress | null> {
  const warehouse = await findOneWithDecryption(
    em,
    Warehouse,
    {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      isPrimary: true,
      isActive: true,
      deletedAt: null,
    },
    undefined,
    scope,
  )
  if (!warehouse) return null
  const addressLine1 = readAddressField(warehouse.addressLine1)
  const city = readAddressField(warehouse.city)
  const postalCode = readAddressField(warehouse.postalCode)
  const country = readAddressField(warehouse.country)
  if (!addressLine1 || !city || !postalCode || !country) return null
  return { addressLine1, city, postalCode, country }
}

export function createWmsWarehouseLookupService(em: EntityManager): WmsWarehouseLookupService {
  return {
    getPrimaryWarehouseAddress: (scope) => getPrimaryWarehouseAddress(em, scope),
  }
}

export function sortWarehouseAvailabilityForReservation(
  warehouses: WarehouseAvailability[],
  primaryWarehouseId: string | null,
): WarehouseAvailability[] {
  return [...warehouses].sort((left, right) => {
    if (primaryWarehouseId) {
      const leftPrimary = left.warehouseId === primaryWarehouseId ? 1 : 0
      const rightPrimary = right.warehouseId === primaryWarehouseId ? 1 : 0
      if (leftPrimary !== rightPrimary) return rightPrimary - leftPrimary
    }
    return right.available - left.available
  })
}
