import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { organizationEventScope } from '@open-mercato/shared/lib/events/organization-scope'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { emitWmsEvent } from '../events'
import { InventoryBalance, ProductInventoryProfile } from '../data/entities'
import { evaluateLowStock, isBalanceLocationReservable, isLotEligible } from './inventoryPolicy'
import {
  ensureOrganizationScope,
  ensureTenantScope,
  getAvailableQuantity,
  loadProfileForVariant,
  type Scope,
} from '../commands/shared'

const logger = createLogger('wms').child({ component: 'inventory-actions' })

export async function loadScopedCatalogProductId(
  em: EntityManager,
  catalogVariantId: string,
  scope: Scope,
): Promise<string | null> {
  const sql = `select product_id from catalog_product_variants
     where id = ? and organization_id = ? and tenant_id = ? and deleted_at is null
     limit 1`
  const params = [catalogVariantId, scope.organizationId, scope.tenantId]
  const rows = typeof em.execute === 'function'
    ? await em.execute<Array<{ product_id: string }>>(sql, params)
    : await em.getConnection().execute<Array<{ product_id: string }>>(sql, params)
  return rows[0]?.product_id ?? null
}

async function loadEffectiveProfileForVariant(
  em: EntityManager,
  ctx: CommandRuntimeContext,
  catalogVariantId: string,
  scope: Scope,
) {
  const variantProfile = await loadProfileForVariant(em, ctx, catalogVariantId, scope)
  if (variantProfile) return variantProfile
  const catalogProductId = await loadScopedCatalogProductId(em, catalogVariantId, scope)
  if (!catalogProductId) return null
  const productProfile = await findOneWithDecryption(
    em,
    ProductInventoryProfile,
    {
      catalogProductId,
      catalogVariantId: null,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
    },
    undefined,
    scope,
  )
  if (!productProfile) return null
  ensureTenantScope(ctx, productProfile.tenantId)
  ensureOrganizationScope(ctx, productProfile.organizationId)
  return productProfile
}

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
    if (!isLotEligible(typeof balance.lot === 'string' ? null : balance.lot ?? null, now)) continue
    reservable.push(balance)
  }
  return reservable
}

export async function emitLowStockEventIfNeeded(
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
  }, organizationEventScope(scope))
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
