import {
  PublicRequestBodyTooLargeError,
  publicRequestBodyTooLargeErrorSchema,
  readPublicRequestText,
} from '@open-mercato/shared/lib/http/publicRequestBody'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { CommandBus } from '@open-mercato/shared/lib/commands'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi/types'
import {
  CHECKOUT_SESSION_RESOURCE_KIND,
  createSessionCommand,
  type CheckoutSessionCreateCommandInput,
  type CheckoutSessionCreateResult,
} from '../../commands/session'
import { findAndCountWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CheckoutSession } from '../../data/entities'
import { checkoutSessionCreateSchema, checkoutSessionListQuerySchema } from '../../data/validators'
import { CHECKOUT_CART_TOKEN_HEADER, readCheckoutCartRef } from '../../lib/cartCheckoutView'
import { buildBuyerCommandContext, checkoutSessionRateLimitMessage } from '../../lib/currentSessionWrite'
import { resolveRequestStoreScope } from '../../lib/cartSessionConsistency'
import {
  buildCheckoutCartScopedRateLimitKey,
  checkoutSessionCreateRateLimitConfig,
  enforceCheckoutRateLimit,
} from '../../lib/rateLimiter'
import { checkoutSessionNotFoundResponse, toCheckoutSessionErrorResponse } from '../../lib/sessionRouteErrors'
import { toCheckoutSessionView } from '../../lib/sessionView'
import { requireAdminContext, userHasCheckoutFeature } from '../helpers'
import { checkoutTag } from '../openapi'
import {
  buyerWriteErrorDocs,
  checkoutSessionErrorDocSchema,
  checkoutSessionListDocSchema,
  checkoutSessionViewDocSchema,
} from './openapi'

const MAX_CART_TOKEN_LENGTH = 512

export const metadata = {
  path: '/checkout/sessions',
  GET: { requireAuth: true, requireFeatures: ['checkout.sessions.view'] },
  POST: { requireAuth: false },
}

const CREATE_NAMESPACE = 'checkout-session-create'

function readCartToken(request: Request): string | null {
  const value = request.headers.get(CHECKOUT_CART_TOKEN_HEADER)?.trim()
  if (!value || value.length > MAX_CART_TOKEN_LENGTH) return null
  return value
}

/** §9.0 Admin list: the caller's organization only, newest first; PII only with `checkout.viewPii`. */
export async function GET(req: Request) {
  try {
    const { auth, container, em } = await requireAdminContext(req)
    const canViewPii = await userHasCheckoutFeature(container, auth, 'checkout.viewPii')
    const url = new URL(req.url)
    const query = checkoutSessionListQuerySchema.parse(Object.fromEntries(url.searchParams))
    const scope = { tenantId: auth.tenantId, organizationId: auth.orgId }
    const [items, total] = await findAndCountWithDecryption(
      em,
      CheckoutSession,
      { ...scope, deletedAt: null, ...(query.status ? { status: query.status } : {}) },
      { orderBy: { createdAt: 'desc', id: 'desc' }, offset: (query.page - 1) * query.pageSize, limit: query.pageSize },
      scope,
    )
    return NextResponse.json({
      items: items.map((item) => toCheckoutSessionView(item, { includePii: canViewPii })),
      total,
      page: query.page,
      pageSize: query.pageSize,
      totalPages: Math.max(1, Math.ceil(total / query.pageSize)),
      canViewPii,
    })
  } catch (error) {
    return toCheckoutSessionErrorResponse(error)
  }
}

/** §9.0 buyer-initiated create: `X-Cart-Token` names the cart; the token is returned only here (C4). */
export async function POST(req: Request) {
  try {
    const container = await createRequestContainer()
    const cartToken = readCartToken(req)
    const limited = await enforceCheckoutRateLimit({
      req,
      container,
      config: checkoutSessionCreateRateLimitConfig,
      namespace: CREATE_NAMESPACE,
      errorMessage: await checkoutSessionRateLimitMessage(),
      posture: 'fail-closed',
      noClientIpKey: cartToken ? buildCheckoutCartScopedRateLimitKey(CREATE_NAMESPACE, cartToken) : undefined,
    })
    if (limited) return limited

    const body = checkoutSessionCreateSchema.parse(await readJsonSafe<unknown>(await readPublicRequestText(req), {}))
    if (body.source !== 'cart' || !cartToken) return checkoutSessionNotFoundResponse()
    const cart = await readCheckoutCartRef(container, cartToken)
    if (!cart) return checkoutSessionNotFoundResponse()
    const storeScope = await resolveRequestStoreScope(container, req)
    if (storeScope && (storeScope.tenantId !== cart.tenantId || storeScope.organizationId !== cart.organizationId)) {
      return checkoutSessionNotFoundResponse()
    }

    const guarded = await runRouteMutationGuards({
      container,
      req,
      auth: { userId: 'anonymous', tenantId: cart.tenantId, organizationId: cart.organizationId, userFeatures: [] },
      input: { resourceKind: CHECKOUT_SESSION_RESOURCE_KIND, resourceId: null, operation: 'create', mutationPayload: body },
    })
    if (!guarded.ok) return guarded.response

    const commandBus = container.resolve('commandBus') as CommandBus
    const { result } = await commandBus.execute<CheckoutSessionCreateCommandInput, CheckoutSessionCreateResult>(
      createSessionCommand.id,
      {
        input: { source: body.source, cartId: cart.cartId, tenantId: cart.tenantId, organizationId: cart.organizationId, request: req },
        ctx: buildBuyerCommandContext(container, req, cart),
      },
    )
    await guarded.runAfterSuccess(result.session.id)
    return NextResponse.json(
      { token: result.token, session: toCheckoutSessionView(result.session, { includePii: true }) },
      { status: 201 },
    )
  } catch (error) {
    if (error instanceof PublicRequestBodyTooLargeError) return NextResponse.json({ error: 'payload_too_large' }, { status: 413 })
    return toCheckoutSessionErrorResponse(error)
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: checkoutTag,
  summary: 'Checkout sessions',
  methods: {
    GET: {
      summary: 'List checkout sessions',
      description: 'Staff list for the selected organization, newest first. Contact and address fields are null without `checkout.viewPii`.',
      query: checkoutSessionListQuerySchema,
      responses: [{ status: 200, description: 'A page of sessions', schema: checkoutSessionListDocSchema }],
      errors: [
        { status: 400, description: 'Invalid query (invalid_request)', schema: checkoutSessionErrorDocSchema },
        { status: 401, description: 'Not signed in' },
        { status: 403, description: 'Missing checkout.sessions.view' },
      ],
    },
    POST: {
      summary: 'Create a checkout session from a cart token',
      description: 'Requires `X-Cart-Token`, and the buyer\'s customer session for an identified cart. Returns the plaintext session token once.',
      headers: z.object({ 'X-Cart-Token': z.string() }),
      requestBody: { schema: checkoutSessionCreateSchema },
      responses: [
        {
          status: 201,
          description: 'Session created',
          schema: z.object({ token: z.string(), session: checkoutSessionViewDocSchema }),
        },
      ],
      errors: buyerWriteErrorDocs([
        { status: 413, description: 'Request body exceeds 1 MiB', schema: publicRequestBodyTooLargeErrorSchema },
        { status: 422, description: 'No sales channel resolves for the cart (sales_channel_unresolved)' },
        { status: 423, description: 'The cart is locked by another checkout (cart_locked)' },
      ]),
    },
  },
}
