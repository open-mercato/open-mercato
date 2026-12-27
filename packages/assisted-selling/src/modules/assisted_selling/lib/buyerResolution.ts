import type { EffectiveAssortmentScope } from '@open-mercato/shared/lib/catalog-visibility'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { tryResolve, type SoftResolver } from '@open-mercato/shared/lib/di/tryResolve'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { CartProposalBuyerContextLike } from './cartProposalCommands'

const logger = createLogger('assisted_selling').child({ component: 'buyer_resolution' })

/**
 * Duck types of SPEC-029's `storeContextService.resolveForBuyer` (spec §6.0, D-R5-22). This module
 * does not depend on `ecommerce`; an absent service or method means authoring is unavailable.
 */
export type AssistedSellingResolveForBuyerInput = {
  tenantId: string
  organizationId: string
  storeId?: string | null
  customerUserId?: string | null
  customerId?: string | null
}

export type AssistedSellingResolveForBuyerResult = {
  tenantId: string
  organizationId: string
  storeId: string | null
  customerId: string | null
  customerIds: string[]
  customerUserId: string | null
  customerGroupIds: string[]
  priceKindId: string | null
  taxMode: 'net' | 'gross' | null
  currencyCode: string | null
  buyerDigest: string
  assortmentScope?: EffectiveAssortmentScope
}

export type AssistedSellingStoreContextServiceLike = {
  resolveForBuyer?(input: AssistedSellingResolveForBuyerInput): Promise<AssistedSellingResolveForBuyerResult>
}

export type AssistedSellingTargetBuyer = {
  customerId: string | null
  customerUserId: string | null
}

export type AssistedSellingTargetScope = {
  tenantId: string
  organizationId: string
  storeId: string
}

export function resolveStoreContextService(container: SoftResolver): AssistedSellingStoreContextServiceLike | null {
  return tryResolve<AssistedSellingStoreContextServiceLike>(container, 'storeContextService') ?? null
}

export function assortmentScopeUnavailable(): CrudHttpError {
  return new CrudHttpError(503, {
    error: 'assisted_selling.errors.assortment_scope_unavailable',
    code: 'assortment_scope_unavailable',
  })
}

/**
 * The target buyer resolved on the server (spec §6.3 step 2): the basket's `customerUserId` alone
 * when it has one, else its `customerId`, never both (D-R5-SF2), always with the thread's store.
 * Fails closed: no service, no method, a failing call or no `assortmentScope` answers `503`.
 */
export async function resolveTargetBuyerContext(
  container: SoftResolver,
  scope: AssistedSellingTargetScope,
  buyer: AssistedSellingTargetBuyer,
): Promise<CartProposalBuyerContextLike> {
  const service = resolveStoreContextService(container)
  if (!service?.resolveForBuyer) throw assortmentScopeUnavailable()
  const identity = buyer.customerUserId ? { customerUserId: buyer.customerUserId } : { customerId: buyer.customerId ?? null }
  let resolved: AssistedSellingResolveForBuyerResult
  try {
    resolved = await service.resolveForBuyer({ tenantId: scope.tenantId, organizationId: scope.organizationId, storeId: scope.storeId, ...identity })
  } catch (error) {
    logger.warn('resolveForBuyer refused or failed; authoring is unavailable', { storeId: scope.storeId, err: error })
    getTelemetryRuntime()?.reportError(error, { module: 'assisted_selling', code: 'assisted_selling.buyer_resolution_failed' })
    throw assortmentScopeUnavailable()
  }
  if (!resolved || resolved.assortmentScope === undefined) throw assortmentScopeUnavailable()
  return {
    customerId: resolved.customerId ?? null,
    customerIds: resolved.customerIds,
    customerGroupIds: resolved.customerGroupIds,
    priceKindId: resolved.priceKindId ?? null,
    taxMode: resolved.taxMode ?? null,
    currencyCode: resolved.currencyCode ?? null,
    buyerDigest: resolved.buyerDigest,
    assortmentScope: resolved.assortmentScope,
  }
}
