import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { CrudHttpError, badRequest, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import {
  enforceCommandOptimisticLockWithGuards,
  readOptimisticLockExpected,
} from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { TranslateWithFallbackFn } from '@open-mercato/shared/lib/i18n/translate'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import type { CartRepriceInput, CartRepriceResult } from '../../../../commands/cart'
import type { Cart } from '../../../../data/entities'
import { cartAdminRepriceRequestSchema } from '../../../../data/validators'
import { buildCartResponseEnvelope } from '../../../../lib/cartView'
import type { CartViewWarning } from '../../../../lib/cartView'
import { CART_RESOURCE_KIND, mapRouteErrorToResponse } from '../../../../lib/currentCartRoute'
import { assertCartNotLocked } from '../../../../lib/lockGuard'
import type { ResolvedCartRouteContext } from '../../../../lib/routeContext'
import { hasStoredBuyer, refreshStoredBuyerIdentity } from '../../../../lib/storedBuyerRefresh'
import type { StoredBuyerRefreshResult } from '../../../../lib/storedBuyerRefresh'
import { resolveCartWarningMessage } from '../../../../lib/warningMessages'
import { adminCartNotFound, findAdminCart, resolveAdminCartAccess } from '../../../../lib/adminCartRoute'
import type { AdminCartAccess } from '../../../../lib/adminCartRoute'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['cart.carts.manage'] },
}

const paramsSchema = z.object({ id: z.string().uuid() })

const CART_REPRICE_COMMAND_ID = 'cart.reprice'

type RouteContext = { params: Promise<{ id: string }> | { id: string } }

const REFRESH_ERROR_MESSAGES: Record<string, { key: string; fallback: string }> = {
  buyer_resolution_unavailable: {
    key: 'cart.admin.errors.buyerResolutionUnavailable',
    fallback: "The buyer's identity cannot be resolved right now, so this cart cannot be re-priced.",
  },
  store_misconfigured: {
    key: 'cart.admin.errors.storeMisconfigured',
    fallback: "The cart's store is misconfigured, so this cart cannot be re-priced.",
  },
  cart_buyer_unresolvable: {
    key: 'cart.admin.errors.buyerUnresolvable',
    fallback: "The cart's buyer no longer resolves. Relink the buyer or recreate the cart.",
  },
}

/** §6a.4: a cart with a buyer, and every storefront cart (for its current scope), refreshes its identity. */
function adminRepriceNeedsRefresh(cart: Pick<Cart, 'channel' | 'customerId' | 'customerUserId'>): boolean {
  return cart.channel === 'storefront' || hasStoredBuyer(cart)
}

async function refreshIdentity(container: AwilixContainer, cart: Cart, translate: TranslateWithFallbackFn): Promise<StoredBuyerRefreshResult> {
  if (!adminRepriceNeedsRefresh(cart)) return { status: 'unavailable' }
  try {
    return await refreshStoredBuyerIdentity(container, cart, 'admin_reprice')
  } catch (error) {
    const code = isCrudHttpError(error) && typeof error.body.code === 'string' ? error.body.code : null
    const message = code ? REFRESH_ERROR_MESSAGES[code] : undefined
    if (!message || !isCrudHttpError(error)) throw error
    throw new CrudHttpError(error.status, { error: translate(message.key, message.fallback), code })
  }
}

/**
 * The re-price input (§10.2): the refreshed buyer digest, customer ids, groups and price kind only,
 * never `customerUserId` (§8.4), `taxMode` or `currencyCode`. A scope only for a `storefront`
 * cart (I7).
 */
function buildAdminRepriceInput(cart: Cart, refresh: StoredBuyerRefreshResult): CartRepriceInput {
  const input: CartRepriceInput = {
    cartId: cart.id,
    tenantId: cart.tenantId,
    organizationId: cart.organizationId,
    trigger: 'admin_reprice',
  }
  if (refresh.status !== 'refreshed') return input
  const { fields } = refresh
  input.buyerDigest = fields.buyerDigest
  input.customerId = fields.customerId
  input.customerIds = fields.customerIds
  input.customerGroupIds = fields.customerGroupIds
  input.priceKindId = fields.priceKindId
  if (cart.channel === 'storefront' && cart.storeId && refresh.assortmentScope !== undefined) {
    const routeContext: ResolvedCartRouteContext = {
      tenantId: cart.tenantId,
      organizationId: cart.organizationId,
      storeId: cart.storeId,
      channel: 'storefront',
      assortmentScope: refresh.assortmentScope,
      buyerDigest: fields.buyerDigest,
      customerId: fields.customerId ?? null,
      customerIds: fields.customerIds ?? [],
      customerGroupIds: fields.customerGroupIds,
      customerUserId: cart.customerUserId ?? null,
      currencyCode: cart.currencyCode,
      locale: cart.locale,
      taxMode: cart.taxMode,
      salesChannelId: cart.salesChannelId ?? null,
      priceKindId: fields.priceKindId ?? null,
    }
    input.routeContext = routeContext
  }
  return input
}

async function staleVersionResponse(container: AwilixContainer, cart: Cart, error: CrudHttpError): Promise<NextResponse> {
  const envelope = await buildCartResponseEnvelope({
    container,
    cartId: cart.id,
    tenantId: cart.tenantId,
    organizationId: cart.organizationId,
  })
  return NextResponse.json({ ...error.body, cart: envelope.cart }, { status: error.status })
}

async function enforceVersion(container: AwilixContainer, cart: Cart, req: Request): Promise<NextResponse | null> {
  try {
    await enforceCommandOptimisticLockWithGuards(container, {
      resourceKind: CART_RESOURCE_KIND,
      resourceId: cart.id,
      current: cart.updatedAt,
      request: req,
    })
    return null
  } catch (error) {
    if (isCrudHttpError(error) && error.status === 409) return staleVersionResponse(container, cart, error)
    throw error
  }
}

function buildCommandContext(container: AwilixContainer, access: AdminCartAccess, cart: Cart, req: Request): CommandRuntimeContext {
  return {
    container,
    auth: access.auth,
    organizationScope: access.scope,
    selectedOrganizationId: cart.organizationId,
    organizationIds: access.organizationIds,
    request: req,
  }
}

/**
 * `POST /api/cart/carts/:id/reprice` (§10.2, trigger 7). Re-prices an `active` or `abandoned`
 * basket without reactivating it. The optimistic-lock header is required; a stale one answers
 * `409` with the current cart. The stored buyer's identity is refreshed before the command
 * (§6a.4 admin row), so a refusal writes nothing.
 */
export async function POST(req: Request, context: RouteContext) {
  const { translate } = await resolveTranslations()
  try {
    const params = paramsSchema.safeParse(await context.params)
    if (!params.success) throw adminCartNotFound(translate)

    const container = await createRequestContainer()
    const access = await resolveAdminCartAccess(req, container, translate)
    const em = (container.resolve('em') as EntityManager).fork()
    const cart = await findAdminCart(em, access, params.data.id, 'basket')
    if (!cart) throw adminCartNotFound(translate)

    assertCartNotLocked(cart)
    if (cart.status !== 'active' && cart.status !== 'abandoned') {
      throw new CrudHttpError(409, {
        error: translate('cart.admin.errors.cartNotActive', 'Only an active or abandoned cart can be re-priced.'),
        code: 'cart_not_active',
        status: cart.status,
      })
    }

    const rawBody = await readJsonSafe<unknown>(req, {})
    const body = cartAdminRepriceRequestSchema.safeParse(rawBody ?? {})
    if (!body.success) throw badRequest(translate('cart.admin.errors.invalidInput', 'The request body must be empty.'))

    if (!readOptimisticLockExpected(req)) {
      throw badRequest(
        translate('cart.admin.errors.optimisticLockRequired', 'The expected version header is required for this action.'),
      )
    }
    const stale = await enforceVersion(container, cart, req)
    if (stale) return stale

    const guarded = await runRouteMutationGuards({
      container,
      req,
      auth: { userId: access.auth.sub, tenantId: cart.tenantId, organizationId: cart.organizationId },
      input: { resourceKind: CART_RESOURCE_KIND, resourceId: cart.id, operation: 'update', mutationPayload: body.data },
    })
    if (!guarded.ok) return guarded.response

    const refresh = await refreshIdentity(container, cart, translate)
    const commandBus = container.resolve('commandBus') as CommandBus
    const { result } = await commandBus.execute<CartRepriceInput, CartRepriceResult>(CART_REPRICE_COMMAND_ID, {
      input: buildAdminRepriceInput(cart, refresh),
      ctx: buildCommandContext(container, access, cart, req),
    })
    await guarded.runAfterSuccess()

    const warnings: CartViewWarning[] | undefined = result.warnings?.map((warning) =>
      warning.code === 'product_unavailable'
        ? { code: warning.code, message: resolveCartWarningMessage('product_unavailable', translate) }
        : { code: warning.code, message: resolveCartWarningMessage('promotion_no_longer_valid', translate) },
    )
    const envelope = await buildCartResponseEnvelope({
      container,
      cartId: cart.id,
      tenantId: cart.tenantId,
      organizationId: cart.organizationId,
      priceChanges: result.priceChanges,
      versionBumpReason: 'repricing',
      warnings,
    })
    return NextResponse.json(envelope)
  } catch (err) {
    return mapRouteErrorToResponse(err)
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Cart',
  summary: 'Admin forced re-price',
  pathParams: paramsSchema,
  methods: {
    POST: {
      summary: 'Force a whole-cart re-price (trigger 7)',
      description:
        'Re-prices an active or abandoned basket (§10.2) without reactivating it or moving its last activity. Requires the optimistic-lock header. The buyer identity is refreshed from the cart’s stored identity first; only a storefront cart gets its buyer’s current assortment scope.',
      requestBody: { contentType: 'application/json', schema: cartAdminRepriceRequestSchema },
      responses: [{ status: 200, description: 'The re-priced cart envelope with versionBumpReason "repricing"' }],
      errors: [
        { status: 400, description: 'The optimistic-lock header is missing, or the body is not empty' },
        { status: 403, description: 'Missing cart.carts.manage' },
        { status: 404, description: 'Unknown cart, a cart of another organization, or a proposal cart' },
        { status: 409, description: 'Stale version (the current cart is embedded), cart_not_active, or cart_buyer_unresolvable' },
        { status: 423, description: 'The cart is locked for checkout' },
        { status: 503, description: 'buyer_resolution_unavailable, store_misconfigured, or cart_busy (with Retry-After)' },
      ],
    },
  },
}
