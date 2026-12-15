import { CART_QUANTITY_ERROR_KEY } from './quantity'
import { NextResponse } from 'next/server'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'

import type { StorefrontResolutionError } from '@open-mercato/ecommerce/modules/ecommerce/lib/storeContext'

import { getCartCommand } from '../commands/cart'
import type { CartGetByTokenInput, CartSummary } from '../commands/cart'
import { Cart } from '../data/entities'
import type { CartPriceChange } from './reprice'
import { resolveCustomerSessionUserId } from './customerSession'
import { isCartLineMutationLockTimeoutError } from './lineMutationLock'
import { isCartStoreContextUnavailableError, resolveCartRouteContext } from './routeContext'
import type { ResolveCartRouteContextOptions, ResolvedCartRouteContext } from './routeContext'
import { hashCartToken } from './token'

// Step 4.7 — shared plumbing for the four `/api/cart/current/*` route files
// (`current/route.ts`, `current/lines/route.ts`, `current/lines/[lineId]/route.ts`,
// `current/lines/bulk/route.ts`). Kept here rather than duplicated per file because
// every one of them needs the identical: resolve-the-store-context-at-the-edge
// step (§6a.1a), the `X-Cart-Token` header read (§8.3/§10, never a path segment or
// query string), the token→cart lookup via `cart.get`, and the same CrudHttpError /
// interceptor-rejection → HTTP mapping.

/**
 * §8.1's literal resourceKind for every cart mutation's optimistic-lock AND
 * mutation-guard call — the lock helper's own `resourceKind` input, paired with
 * `resourceId: cart.id`, `current: cart.updatedAt` and `request: ctx.request`. Used
 * for line-level mutations too — a `CartLine` has its own `updated_at`, but the lock
 * token this module's concurrency contract tracks is the CART aggregate's, per
 * §8.1's own text (which names `cart.cart` for every mutating command, not a
 * per-sub-resource kind).
 */
export const CART_RESOURCE_KIND = 'cart.cart'

/** §8.3/§10: the ONLY place a cart token travels — never a path segment, never a query string. */
export const CART_TOKEN_HEADER = 'X-Cart-Token'

export function readCartToken(request: Request): string | null {
  const value = request.headers.get(CART_TOKEN_HEADER)
  const trimmed = value?.trim()
  return trimmed ? trimmed : null
}

export type ResolvedContextResult =
  | { ok: true; routeContext: ResolvedCartRouteContext }
  | { ok: false; response: NextResponse }

/**
 * Wraps `resolveCartRouteContext` (Step 4.3) and maps
 * `CartStoreContextUnavailableError` to a `503` — per that error's own doc comment
 * ("the route layer must map this to a 503") and this step's explicit brief.
 *
 * (Step 7.3) Accepts an optional `opts`, forwarded verbatim to
 * `resolveCartRouteContext` — D-R4-22's "lock and merge routes resolve the buyer context
 * fresh (`{ fresh: true }`)". Every pre-existing caller omits it and is unaffected
 * (`undefined` forwards to the same default `resolveCartRouteContext` already had).
 */
export async function resolveRouteContextOrError(
  request: Request,
  container: AppContainer,
  opts?: ResolveCartRouteContextOptions,
): Promise<ResolvedContextResult> {
  try {
    const routeContext = await resolveCartRouteContext(request, container, opts)
    return { ok: true, routeContext }
  } catch (error) {
    if (isCartStoreContextUnavailableError(error)) {
      const { translate } = await resolveTranslations()
      return {
        ok: false,
        response: NextResponse.json(
          {
            error: translate(
              'cart.errors.store_context_unavailable',
              'Cart is unavailable for this store right now',
            ),
            code: 'cart_store_context_unavailable',
          },
          { status: 503 },
        ),
      }
    }
    throw error
  }
}

/**
 * Builds the `CommandRuntimeContext` every `/current/*` command call shares.
 * `auth` stays `null` — the storefront caller is anonymous, or a buyer with no
 * staff identity at all (`ResolvedCartRouteContext.customerUserId` is where an
 * identified buyer's identity already lives); this mirrors `cart.create`'s own
 * documented "Pattern C" assumption (`commands/cart.ts`). Tenant/organization scope
 * for the commands' own `ensureTenantScope`/`ensureOrganizationScope` defense-in-depth
 * checks comes from `selectedOrganizationId`, which the resolved store context
 * already pins — not from an (absent) staff `auth` scope.
 */
export function buildCommandContext(
  container: AppContainer,
  request: Request,
  routeContext: ResolvedCartRouteContext,
): CommandRuntimeContext {
  return {
    container,
    auth: null,
    tenantId: routeContext.tenantId,
    organizationScope: null,
    selectedOrganizationId: routeContext.organizationId,
    organizationIds: null,
    request,
  }
}

/**
 * (Step 5.1) `resolveCurrentCart`'s result. `priceChanges` is always an array (possibly
 * empty); `versionBumpReason` is set exactly when §5.2 triggers 2-4 fired and `cart.get`
 * ran `cart.reprice` internally for this call — see `commands/cart.ts`'s `getCartCommand`.
 */
export type ResolvedCurrentCart = {
  cart: CartSummary
  priceChanges: CartPriceChange[]
  versionBumpReason?: 'repricing'
}

/**
 * §8.4 (D-R5-21): the stored `customerUserId` of the basket the token names, read on a forked
 * entity manager without dispatching any command. `cart.get` cannot be asked instead: its
 * trigger 2 rewrites `customerUserId` to whoever presented the token (X1). `undefined` when the
 * token resolves no `kind = 'basket'` cart in this tenant and organization.
 */
async function peekCartCustomerUserId(
  container: AppContainer,
  scope: { tenantId: string; organizationId: string },
  token: string,
): Promise<string | null | undefined> {
  const em = (container.resolve('em') as EntityManager).fork()
  const cart = await findOneWithDecryption(
    em,
    Cart,
    { tokenHash: hashCartToken(token), tenantId: scope.tenantId, organizationId: scope.organizationId, kind: 'basket' as const },
    { fields: ['id', 'customerUserId'] },
    scope,
  )
  if (!cart) return undefined
  return cart.customerUserId ?? null
}

/**
 * Resolves the "current" cart addressed by the presented `X-Cart-Token`, scoped to
 * the resolved store's tenant/organization (§8.3: `kind = 'basket'` only, via
 * `cart.get`). Returns `null` when the token does not resolve — a wrong token, a
 * cross-tenant token and a real `kind = 'proposal'` cart all collapse to the same
 * `null` here, matching `cart.get`'s own no-enumeration-oracle contract.
 *
 * (Step 5.1) Always supplies `freshContext: routeContext` — every one of the four
 * `/current/*` routes that calls this helper has already resolved a `StoreContext` at the
 * route edge, so `cart.get` always has a fresh buyer context to compare against, not only
 * on the literal `GET /current` route: "per-request BuyerContext digest comparison (also
 * on GET)" (PLAN.md Step 5.1) is implemented once, here, for every caller.
 *
 * §8.4 (D-R5-21): an identified basket (`customerUserId` set) resolves only for the request
 * that carries that buyer's own customer session; any other request gets `null`, the same
 * outcome as an unknown token. The check reads the stored owner before `cart.get` runs, so a
 * refused request re-prices, re-identifies and stamps nothing, and it runs before every
 * route's idempotency lookup. A guest basket stays token-only.
 */
export async function resolveCurrentCart(
  commandBus: CommandBus,
  ctx: CommandRuntimeContext,
  routeContext: ResolvedCartRouteContext,
  token: string,
): Promise<ResolvedCurrentCart | null> {
  const scope = { tenantId: routeContext.tenantId, organizationId: routeContext.organizationId }
  const ownerCustomerUserId = await peekCartCustomerUserId(ctx.container, scope, token)
  if (ownerCustomerUserId === undefined) return null
  if (ownerCustomerUserId !== null) {
    const sessionCustomerUserId = await resolveCustomerSessionUserId(ctx.request)
    if (sessionCustomerUserId !== ownerCustomerUserId) return null
  }

  const input: CartGetByTokenInput = {
    tenantId: routeContext.tenantId,
    organizationId: routeContext.organizationId,
    token,
    freshContext: routeContext,
  }
  const { result } = await commandBus.execute<CartGetByTokenInput, Awaited<ReturnType<typeof getCartCommand.execute>>>(
    getCartCommand.id,
    { input, ctx },
  )
  if (!result.found) return null
  return {
    cart: result.cart,
    priceChanges: result.priceChanges ?? [],
    versionBumpReason: result.versionBumpReason,
  }
}

export function notFoundCartResponse(): NextResponse {
  return NextResponse.json({ error: '[internal] cart not found' }, { status: 404 })
}

const logger = createLogger('cart').child({ component: 'api' })

function isStorefrontResolutionError(error: unknown): error is StorefrontResolutionError {
  return typeof error === 'object' && error !== null
    && (error as Record<symbol, unknown>)[Symbol.for('@open-mercato/ecommerce/StorefrontResolutionError')] === true
}

/**
 * Standard catch-block mapping for every `/current/*` route: a thrown
 * `CrudHttpError` (badRequest/notFound/conflict from a command, or the standardized
 * optimistic-lock/idempotency-mismatch 409/422) echoes its own status/body; a
 * command-interceptor rejection (none exist for `cart` yet, but the mapping is the
 * same one `promotions/api/[id]/tree/route.ts` uses for an identical custom
 * command-backed route) echoes its own status/body; anything else is an
 * unexpected 500, logged and reported.
 */
export async function mapRouteErrorToResponse(error: unknown): Promise<NextResponse> {
  if (isStorefrontResolutionError(error)) {
    return NextResponse.json({ error: error.code }, { status: error.status, headers: { 'Cache-Control': 'no-store' } })
  }
  if (isCartLineMutationLockTimeoutError(error)) {
    const { translate } = await resolveTranslations()
    return NextResponse.json(
      { error: translate('cart.errors.busy', 'Cart is busy. Please try again.'), code: 'cart_busy' },
      { status: 503, headers: { 'Retry-After': '1', 'Cache-Control': 'no-store' } },
    )
  }
  if (isCrudHttpError(error)) {
    if (error.body.code === 'cart_quantity_invalid') {
      const { translate } = await resolveTranslations()
      return NextResponse.json({ ...error.body, error: translate(CART_QUANTITY_ERROR_KEY) }, { status: error.status })
    }
    return NextResponse.json(error.body, { status: error.status })
  }
  const interceptorRejection = getCommandInterceptorHttpRejection(error)
  if (interceptorRejection) return NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status })
  logger.error('cart api route failed', { err: error })
  getTelemetryRuntime()?.reportError(error, { module: 'cart', code: 'cart.api_route_failed' })
  const { translate } = await resolveTranslations()
  return NextResponse.json({ error: translate('cart.errors.unexpected', 'Unexpected error') }, { status: 500 })
}
