import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import { isCrudHttpError, translateCrudErrorBody } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { hasEnabledModulesRegistry, isModuleEnabled } from '@open-mercato/shared/security/enabledModulesRegistry'
import { resolveCartService, type AssistedSellingResolvedBasket } from './cartAccess'

export const ASSISTED_SELLING_CART_TOKEN_HEADER = 'X-Cart-Token'

const STOREFRONT_RESOLUTION_ERROR_MARKER = Symbol.for('@open-mercato/ecommerce/StorefrontResolutionError')

const NO_STORE = { 'Cache-Control': 'no-store' }

const logger = createLogger('assisted_selling').child({ component: 'storefront-api' })

export type TrustedStorefrontScope = { tenantId: string; organizationId: string; storeId: string }

export type AssistedSellingBuyerBasket = AssistedSellingResolvedBasket & { storeId: string }

type StorefrontScopeResolver = {
  resolve?(request: Request): Promise<{
    tenantId?: string | null
    organizationId?: string | null
    store?: { id?: string | null } | null
  } | null>
}

/** Spec §6.2 (S8): the token is the `X-Cart-Token` header only; a cookie of that name is ignored. */
export function readAssistedSellingCartToken(request: Request): string | null {
  const trimmed = request.headers.get(ASSISTED_SELLING_CART_TOKEN_HEADER)?.trim()
  return trimmed ? trimmed : null
}

function isStorefrontResolutionError(error: unknown): boolean {
  return typeof error === 'object' && error !== null
    && (error as Record<symbol, unknown>)[STOREFRONT_RESOLUTION_ERROR_MARKER] === true
}

function resolveStoreContextService(container: AppContainer): StorefrontScopeResolver | null {
  return tryResolve<StorefrontScopeResolver>(container, 'storeContextService') ?? null
}

/**
 * The storefront scope comes from the request host through `storeContextService.resolve`, never
 * from the token (§6.2 rev 6.3). An absent `ecommerce`, a storefront refusal and an incomplete
 * context answer `null` (the unknown-cart `404`); any other failure propagates.
 */
export async function resolveTrustedStorefrontScope(
  container: AppContainer,
  request: Request,
): Promise<TrustedStorefrontScope | null> {
  const service = resolveStoreContextService(container)
  if (typeof service?.resolve !== 'function') return null
  let context: Awaited<ReturnType<NonNullable<StorefrontScopeResolver['resolve']>>>
  try {
    context = await service.resolve(request)
  } catch (error) {
    if (isStorefrontResolutionError(error)) return null
    throw error
  }
  const tenantId = context?.tenantId
  const organizationId = context?.organizationId
  const storeId = context?.store?.id
  if (!tenantId || !organizationId || !storeId) return null
  return { tenantId, organizationId, storeId }
}

/** The customer user id of the request's own customer session, or `null` (D-R5-21). */
export async function resolveCustomerSessionUserId(request: Request): Promise<string | null> {
  if (hasEnabledModulesRegistry() && !isModuleEnabled('customer_accounts')) return null
  const { getCustomerAuthFromRequest } = await import('@open-mercato/core/modules/customer_accounts/lib/customerAuth')
  const auth = await getCustomerAuthFromRequest(request)
  return auth?.sub ?? null
}

/**
 * Spec §6.2, D-R5-13, D-R5-21: resolves the token to its basket within the host scope, then
 * requires the matching customer session for an identified basket. Every credential failure is
 * `null`, which the routes answer with the one unknown-cart `404`, before any thread read.
 */
export async function resolveIdentifiedBuyerBasket(
  container: AppContainer,
  request: Request,
  token: string,
): Promise<AssistedSellingBuyerBasket | null> {
  const scope = await resolveTrustedStorefrontScope(container, request)
  if (!scope) return null
  const cartService = resolveCartService(container)
  if (!cartService?.resolveBasketByToken) return null
  const basket = await cartService.resolveBasketByToken({ token, ...scope })
  if (!basket) return null
  if (
    basket.tenantId !== scope.tenantId ||
    basket.organizationId !== scope.organizationId ||
    basket.storeId !== scope.storeId
  ) {
    return null
  }
  if (basket.customerUserId) {
    const sessionUserId = await resolveCustomerSessionUserId(request)
    if (sessionUserId !== basket.customerUserId) return null
  }
  return { ...basket, storeId: scope.storeId }
}

/** The one body for every credential failure: no header, unknown or foreign token, identity mismatch. */
export async function unknownCartResponse(): Promise<NextResponse> {
  const { translate } = await resolveTranslations()
  return NextResponse.json(
    { error: translate('assisted_selling.errors.cart_not_found', 'Basket not found.'), code: 'cart_not_found' },
    { status: 404, headers: NO_STORE },
  )
}

export async function threadNotFoundResponse(): Promise<NextResponse> {
  const { translate } = await resolveTranslations()
  return NextResponse.json(
    { error: translate('assisted_selling.errors.thread_not_found', 'Selling conversation not found.'), code: 'thread_not_found' },
    { status: 404, headers: NO_STORE },
  )
}

export async function mapAssistedSellingBuyerRouteError(error: unknown): Promise<NextResponse> {
  const { translate } = await resolveTranslations()
  if (isCrudHttpError(error)) {
    return NextResponse.json(translateCrudErrorBody(error.body, translate), { status: error.status, headers: NO_STORE })
  }
  const interceptorRejection = getCommandInterceptorHttpRejection(error)
  if (interceptorRejection) {
    return NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status, headers: NO_STORE })
  }
  if (error instanceof z.ZodError) {
    return NextResponse.json(
      { error: translate('assisted_selling.errors.invalidInput', 'Invalid input'), issues: error.issues },
      { status: 400, headers: NO_STORE },
    )
  }
  logger.error('assisted_selling buyer route failed', { err: error })
  getTelemetryRuntime()?.reportError(error, { module: 'assisted_selling', code: 'assisted_selling.buyer_route_failed' })
  return NextResponse.json(
    { error: translate('assisted_selling.errors.unexpected', 'Something went wrong. Try again.') },
    { status: 500, headers: NO_STORE },
  )
}
