import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { InventoryBalance } from '../data/entities'
import { emitWmsEvent } from '../events'
import {
  ensureOrganizationScope,
  ensureTenantScope,
  getAvailableQuantity,
  loadEffectiveProfileForVariant,
  type Scope,
} from '../commands/shared'
import { evaluateLowStock, isBalanceLocationReservable, isLotEligible } from './inventoryPolicy'

const logger = createLogger('wms').child({ component: 'inventory-actions' })

async function listBalancesForVariant(
  em: EntityManager,
  ctx: CommandRuntimeContext,
  catalogVariantId: string,
  scope: Scope,
) {
  const balances = await findWithDecryption(
    em,
    InventoryBalance,
    {
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      catalogVariantId,
      deletedAt: null,
    },
    { populate: ['lot', 'location'] },
    scope,
  )
  const now = new Date()
  const reservable: InventoryBalance[] = []
  for (const balance of balances) {
    ensureTenantScope(ctx, balance.tenantId)
    ensureOrganizationScope(ctx, balance.organizationId)
    // Mirror the availability sales/reservations rely on — staging/dock
    // locations and ineligible lots are not counted as available stock.
    if (!isBalanceLocationReservable(balance)) continue
    const lot = balance.lot
    if (!isLotEligible(!lot || typeof lot === 'string' ? null : lot, now)) continue
    reservable.push(balance)
  }
  return reservable
}

async function emitLowStockEventIfNeeded(
  em: EntityManager,
  ctx: CommandRuntimeContext,
  scope: Scope,
  catalogVariantId: string,
) {
  const profile = await loadEffectiveProfileForVariant(em, ctx, catalogVariantId, scope)
  if (!profile) return

  const balances = await listBalancesForVariant(em, ctx, catalogVariantId, scope)
  const availableQuantity = balances.reduce((total, balance) => total + getAvailableQuantity(balance), 0)
  const lowStock = evaluateLowStock(profile, availableQuantity)
  if (!lowStock) return

  await emitWmsEvent('wms.inventory.low_stock', {
    id: catalogVariantId,
    catalogVariantId,
    availableQuantity: lowStock.availableQuantity,
    reorderPoint: lowStock.reorderPoint,
    safetyStock: lowStock.safetyStock,
    state: lowStock.state,
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
  })
}

export async function emitLowStockEventSafely(
  em: EntityManager,
  ctx: CommandRuntimeContext,
  scope: Scope,
  catalogVariantId: string,
): Promise<void> {
  try {
    await emitLowStockEventIfNeeded(em, ctx, scope, catalogVariantId)
  } catch (err) {
    logger.warn('low-stock check failed', {
      catalogVariantId,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      err,
    })
    getTelemetryRuntime()?.reportError(err, { module: 'wms', code: 'wms.low_stock_check_failed' })
  }
}

