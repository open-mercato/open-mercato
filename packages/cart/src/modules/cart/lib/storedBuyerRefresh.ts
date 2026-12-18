import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import type { SoftResolver } from '@open-mercato/shared/lib/di/tryResolve'
import { createLogger } from '@open-mercato/shared/lib/logger'
import type {
  ResolveForBuyerInput,
  ResolveForBuyerResult,
  StoreContextService,
} from '@open-mercato/ecommerce/modules/ecommerce/lib/storeContextService'
import type { Cart, CartTaxMode } from '../data/entities'
import { isStorefrontResolutionError } from './storefrontResolutionError'
import type { StorefrontResolutionError } from './storefrontResolutionError'

const logger = createLogger('cart')

/**
 * §6a.4 "Absence and refusal, per cart caller" (rev 10.5 — D-R5-CA19): the callers that refresh
 * a stored cart's buyer identity through `storeContextService.resolveForBuyer`. Each caller maps a
 * refusal to its own answer in `REFUSAL_ANSWERS`.
 */
export type StoredBuyerRefreshCaller = 'lock' | 'admin_reprice'

export type StoredBuyerIdentityFields = Pick<
  Cart,
  'customerId' | 'customerIds' | 'customerUserId' | 'customerGroupIds' | 'priceKindId' | 'taxMode' | 'buyerDigest'
>

/**
 * `unavailable`: `storeContextService` is not registered, so the caller keeps the stored identity.
 * `refreshed`: the fields to write on the cart, plus the `assortmentScope` the service returned.
 * Only the admin re-price applies that scope, and only to a `storefront` cart (I7); the lock never
 * applies it (§6a.4 exemption).
 */
export type StoredBuyerRefreshResult =
  | { status: 'unavailable' }
  | { status: 'refreshed'; fields: StoredBuyerIdentityFields; assortmentScope?: ResolveForBuyerResult['assortmentScope'] }

type StoredBuyerCart = Pick<
  Cart,
  'id' | 'tenantId' | 'organizationId' | 'storeId' | 'customerId' | 'customerUserId' | 'taxMode'
>

function cartBuyerUnresolvable(): CrudHttpError {
  return new CrudHttpError(409, { error: '[internal] cart_buyer_unresolvable', code: 'cart_buyer_unresolvable' })
}

function storeMisconfigured(): CrudHttpError {
  return new CrudHttpError(503, { error: '[internal] store_misconfigured', code: 'store_misconfigured' })
}

const REFUSAL_ANSWERS: Record<StoredBuyerRefreshCaller, (refusal: StorefrontResolutionError) => CrudHttpError> = {
  lock: () => cartBuyerUnresolvable(),
  admin_reprice: (refusal) => (refusal.code === 'store_misconfigured' ? storeMisconfigured() : cartBuyerUnresolvable()),
}

export function buyerResolutionUnavailable(): CrudHttpError {
  return new CrudHttpError(503, {
    error: '[internal] buyer_resolution_unavailable',
    code: 'buyer_resolution_unavailable',
  })
}

export function hasStoredBuyer(cart: Pick<Cart, 'customerId' | 'customerUserId'>): boolean {
  return Boolean(cart.customerUserId || cart.customerId)
}

/** D-R5-SF2: `customerUserId` alone when the cart has one, else its `customerId`; `storeId` only when set. */
export function buildStoredBuyerRefreshInput(cart: StoredBuyerCart): ResolveForBuyerInput {
  return {
    tenantId: cart.tenantId,
    organizationId: cart.organizationId,
    ...(cart.storeId ? { storeId: cart.storeId } : {}),
    ...(cart.customerUserId ? { customerUserId: cart.customerUserId } : { customerId: cart.customerId ?? null }),
  }
}

/**
 * Refreshes a stored buyer's identity: a non-storefront cart at a fresh lock, any cart that needs it
 * at the admin re-price. Not registered → `unavailable`;
 * registered without `resolveForBuyer` → `503 buyer_resolution_unavailable`; a refusal (recognised by
 * the `StorefrontResolutionError` marker) → the caller's answer, logged as a warning with the cart id.
 * Any other error propagates. Writes nothing.
 */
export async function refreshStoredBuyerIdentity(
  container: SoftResolver,
  cart: StoredBuyerCart,
  caller: StoredBuyerRefreshCaller,
): Promise<StoredBuyerRefreshResult> {
  const storeContextService = tryResolve<StoreContextService>(container, 'storeContextService')
  if (!storeContextService) return { status: 'unavailable' }
  if (typeof storeContextService.resolveForBuyer !== 'function') throw buyerResolutionUnavailable()
  try {
    const resolved = await storeContextService.resolveForBuyer(buildStoredBuyerRefreshInput(cart))
    const taxMode: CartTaxMode = resolved.taxMode ?? cart.taxMode
    return {
      status: 'refreshed',
      fields: {
        customerId: resolved.customerId,
        customerIds: resolved.customerIds,
        customerUserId: resolved.customerUserId,
        customerGroupIds: resolved.customerGroupIds,
        priceKindId: resolved.priceKindId,
        taxMode,
        buyerDigest: resolved.buyerDigest,
      },
      ...(resolved.assortmentScope !== undefined ? { assortmentScope: resolved.assortmentScope } : {}),
    }
  } catch (error) {
    if (!isStorefrontResolutionError(error)) throw error
    logger.warn('cart stored buyer refresh refused', {
      cartId: cart.id,
      tenantId: cart.tenantId,
      organizationId: cart.organizationId,
      caller,
      code: error.code,
    })
    throw REFUSAL_ANSWERS[caller](error)
  }
}

export function applyStoredBuyerIdentity(cart: Cart, fields: StoredBuyerIdentityFields): void {
  cart.customerId = fields.customerId
  cart.customerIds = fields.customerIds
  cart.customerUserId = fields.customerUserId
  cart.customerGroupIds = fields.customerGroupIds
  cart.priceKindId = fields.priceKindId
  cart.taxMode = fields.taxMode
  cart.buyerDigest = fields.buyerDigest
}
