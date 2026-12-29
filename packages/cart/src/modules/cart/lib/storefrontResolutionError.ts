import type { StorefrontResolutionError } from '@open-mercato/ecommerce/modules/ecommerce/lib/storeContext'

const STOREFRONT_RESOLUTION_ERROR_MARKER = Symbol.for('@open-mercato/ecommerce/StorefrontResolutionError')

export type { StorefrontResolutionError }

/**
 * Recognises a refusal thrown by `storeContextService` (`resolve`, `resolveForBuyer`) by its
 * cross-bundle marker, so `cart` imports no value from `ecommerce/lib` (cart spec §6a.4).
 */
export function isStorefrontResolutionError(error: unknown): error is StorefrontResolutionError {
  return typeof error === 'object' && error !== null
    && (error as Record<symbol, unknown>)[STOREFRONT_RESOLUTION_ERROR_MARKER] === true
}
