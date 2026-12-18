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
import { checkoutSessionCreateSchema } from '../../data/validators'
import { CHECKOUT_CART_TOKEN_HEADER, readCheckoutCartRef } from '../../lib/cartCheckoutView'
import { buildBuyerCommandContext, checkoutSessionRateLimitMessage } from '../../lib/currentSessionWrite'
import { checkoutSessionCreateRateLimitConfig, enforceCheckoutRateLimit } from '../../lib/rateLimiter'
import { checkoutSessionNotFoundResponse, toCheckoutSessionErrorResponse } from '../../lib/sessionRouteErrors'
import { toCheckoutSessionView } from '../../lib/sessionView'
import { checkoutTag } from '../openapi'
import { buyerWriteErrorDocs, checkoutSessionViewDocSchema } from './openapi'

const MAX_CART_TOKEN_LENGTH = 512

export const metadata = {
  path: '/checkout/sessions',
  POST: { requireAuth: false },
}

function readCartToken(request: Request): string | null {
  const value = request.headers.get(CHECKOUT_CART_TOKEN_HEADER)?.trim()
  if (!value || value.length > MAX_CART_TOKEN_LENGTH) return null
  return value
}

/** §9.0 buyer-initiated create: `X-Cart-Token` names the cart; the token is returned only here (C4). */
export async function POST(req: Request) {
  try {
    const container = await createRequestContainer()
    const limited = await enforceCheckoutRateLimit({
      req,
      container,
      config: checkoutSessionCreateRateLimitConfig,
      namespace: 'checkout-session-create',
      errorMessage: await checkoutSessionRateLimitMessage(),
      posture: 'fail-closed',
    })
    if (limited) return limited

    const body = checkoutSessionCreateSchema.parse(await readJsonSafe<unknown>(req, {}))
    const cartToken = readCartToken(req)
    if (!cartToken) return checkoutSessionNotFoundResponse()
    const cart = await readCheckoutCartRef(container, cartToken)
    if (!cart) return checkoutSessionNotFoundResponse()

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
    return toCheckoutSessionErrorResponse(error)
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: checkoutTag,
  summary: 'Checkout sessions',
  methods: {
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
        { status: 422, description: 'No sales channel resolves for the cart (sales_channel_unresolved)' },
        { status: 423, description: 'The cart is locked by another checkout (cart_locked)' },
      ]),
    },
  },
}
