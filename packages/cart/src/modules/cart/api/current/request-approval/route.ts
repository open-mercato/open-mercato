import { NextResponse } from 'next/server'
import { z } from 'zod'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import type { CommandBus } from '@open-mercato/shared/lib/commands'
import { enforceCommandOptimisticLock } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'

import { requestApprovalCommand } from '../../../commands/approval'
import type { CartRequestApprovalInput, CartRequestApprovalResult } from '../../../commands/approval'
import { cartRequestApprovalRequestSchema } from '../../../data/validators'
import {
  CART_RESOURCE_KIND,
  buildCommandContext,
  mapRouteErrorToResponse,
  notFoundCartResponse,
  readCartToken,
  resolveCurrentCart,
  resolveRouteContextOrError,
} from '../../../lib/currentCartRoute'
import { buildCartResponseEnvelope } from '../../../lib/cartView'
import { enforceCartRateLimit } from '../../../lib/rateLimit'

// §10 `POST /current/request-approval` -> `cart.approval.request` (§9a.4). An `Idempotency-Key`
// header is accepted and ignored, as on `current/promotions`: while a covering approval is pending
// the command returns it again, with no write and no event.
export const metadata = {
  POST: { requireAuth: false },
}

export async function POST(request: Request) {
  try {
    const container = await createRequestContainer()
    const token = readCartToken(request)

    const resolved = await resolveRouteContextOrError(request, container)
    if (!resolved.ok) return resolved.response

    const limited = await enforceCartRateLimit(container, request, 'mutate', token, resolved.routeContext.storeId)
    if (limited) return limited
    if (!token) return notFoundCartResponse()

    const commandBus = container.resolve('commandBus') as CommandBus
    const ctx = buildCommandContext(container, request, resolved.routeContext)
    const resolvedCart = await resolveCurrentCart(commandBus, ctx, resolved.routeContext, token)
    if (!resolvedCart) return notFoundCartResponse()
    const { cart } = resolvedCart

    const rawBody = (await readJsonSafe<Record<string, unknown>>(request, {})) ?? {}
    let body: z.infer<typeof cartRequestApprovalRequestSchema>
    try {
      body = cartRequestApprovalRequestSchema.parse(rawBody)
    } catch (err) {
      if (err instanceof z.ZodError) {
        return NextResponse.json({ error: '[internal] invalid request body', issues: err.issues }, { status: 400 })
      }
      throw err
    }

    const guarded = await runRouteMutationGuards({
      container,
      req: request,
      auth: {
        userId: resolved.routeContext.customerUserId ?? 'anonymous',
        tenantId: resolved.routeContext.tenantId,
        organizationId: resolved.routeContext.organizationId,
        userFeatures: [],
      },
      input: { resourceKind: CART_RESOURCE_KIND, resourceId: cart.id, operation: 'update', mutationPayload: body },
    })
    if (!guarded.ok) return guarded.response

    enforceCommandOptimisticLock({
      resourceKind: CART_RESOURCE_KIND,
      resourceId: cart.id,
      current: cart.updatedAt,
      request,
    })

    const commandInput: CartRequestApprovalInput = {
      cartId: cart.id,
      tenantId: resolved.routeContext.tenantId,
      organizationId: resolved.routeContext.organizationId,
      routeContext: resolved.routeContext,
    }
    await commandBus.execute<CartRequestApprovalInput, CartRequestApprovalResult>(requestApprovalCommand.id, {
      input: commandInput,
      ctx,
    })

    await guarded.runAfterSuccess()

    const responseBody = await buildCartResponseEnvelope({
      container,
      cartId: cart.id,
      tenantId: resolved.routeContext.tenantId,
      organizationId: resolved.routeContext.organizationId,
      versionBumpReason: 'mutation',
    })

    return NextResponse.json(responseBody)
  } catch (error) {
    return mapRouteErrorToResponse(error)
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Cart',
  summary: 'Request purchase approval for the current cart',
  methods: {
    POST: {
      summary: 'Request purchase approval',
      description:
        'Requests purchase approval for the current basket from the server-side goods gross (§9a.4). An identified buyer only. Idempotent while a covering approval is pending: the same approval comes back with no new event, so an `Idempotency-Key` header is accepted and ignored. A pending approval that no longer covers the basket is withdrawn and replaced. The response is the cart envelope; `cart.approval` carries the live approval and `cart.awaitingApprovalSince` the request time. Carries the standard optimistic-lock header (§8.1).',
      requestBody: { contentType: 'application/json', schema: cartRequestApprovalRequestSchema },
      responses: [{ status: 200, description: 'Approval requested, or the pending one returned; the cart envelope' }],
      errors: [
        { status: 400, description: 'Invalid request body: the body takes no field' },
        { status: 404, description: 'No `X-Cart-Token` header, the token does not resolve a basket, or the cart is identified and the request lacks that buyer\'s own customer session (cookie or Bearer customer JWT, §8.4)' },
        { status: 409, description: 'Optimistic-lock conflict; `approval_not_required` (under the threshold, or the current approval already qualifies); `approval_requires_identified_buyer` (guest basket); `approval_requires_company_buyer` (the buyer has no company, or the customer user is not linked to it); `cart_not_active` (merged, expired or converted)' },
        { status: 423, description: '`cart_locked`: the cart is locked for checkout' },
        { status: 429, description: 'Rate limited' },
        { status: 503, description: '`approval_service_unavailable` (customer_groups is not enabled), store context unavailable, or `cart_busy` after 15 seconds waiting for the cart lock. Retry the same request after Retry-After: 1 second.' },
      ],
    },
  },
}
