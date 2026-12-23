import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { assistedSellingBuyerMessagePostRequestSchema } from '../../../../data/validators'
import {
  postMessageAsBuyerCommand,
  type AssistedSellingMessagePostAsBuyerInput,
  type AssistedSellingMessagePostAsBuyerResult,
} from '../../../../commands/buyerThread'
import { ASSISTED_SELLING_THREAD_RESOURCE_KIND } from '../../../../commands/shared'
import { findOpenThreadByBuyerCart } from '../../../../commands/threads'
import {
  mapAssistedSellingBuyerRouteError,
  readAssistedSellingCartToken,
  resolveIdentifiedBuyerBasket,
  threadNotFoundResponse,
  unknownCartResponse,
} from '../../../../lib/buyerIdentity'
import { enforceAssistedSellingBuyerRateLimit } from '../../../../lib/rateLimit'

export const metadata = {
  POST: { requireAuth: false },
}

/**
 * Spec §6.2 `POST /thread/messages`: the buyer posts on the basket's open thread, under any
 * mode (§8.4). The limit runs before the body is read; the guards see the open thread.
 */
export async function POST(request: Request) {
  try {
    const container = await createRequestContainer()
    const token = readAssistedSellingCartToken(request)
    const limited = await enforceAssistedSellingBuyerRateLimit(container, request, 'message', token)
    if (limited) return limited
    if (!token) return unknownCartResponse()
    const basket = await resolveIdentifiedBuyerBasket(container, request, token)
    if (!basket) return unknownCartResponse()

    const scope = { tenantId: basket.tenantId, organizationId: basket.organizationId }
    const thread = await findOpenThreadByBuyerCart(container.resolve<EntityManager>('em').fork(), scope, basket.id)
    if (!thread) return threadNotFoundResponse()

    const parsed = assistedSellingBuyerMessagePostRequestSchema.parse(await readJsonSafe<unknown>(request, {}))
    const guarded = await runRouteMutationGuards({
      container,
      req: request,
      auth: {
        userId: basket.customerUserId ?? 'anonymous',
        tenantId: basket.tenantId,
        organizationId: basket.organizationId,
        userFeatures: [],
      },
      input: {
        resourceKind: ASSISTED_SELLING_THREAD_RESOURCE_KIND,
        resourceId: thread.id,
        operation: 'create',
        mutationPayload: { ...parsed },
      },
    })
    if (!guarded.ok) return guarded.response
    const body = guarded.modifiedPayload
      ? assistedSellingBuyerMessagePostRequestSchema.parse({ ...parsed, ...guarded.modifiedPayload })
      : parsed

    const ctx: CommandRuntimeContext = {
      container,
      auth: null,
      tenantId: basket.tenantId,
      organizationScope: null,
      selectedOrganizationId: basket.organizationId,
      organizationIds: null,
      request,
    }
    const commandBus = container.resolve<CommandBus>('commandBus')
    const { result } = await commandBus.execute<AssistedSellingMessagePostAsBuyerInput, AssistedSellingMessagePostAsBuyerResult>(
      postMessageAsBuyerCommand.id,
      {
        input: {
          tenantId: basket.tenantId,
          organizationId: basket.organizationId,
          buyerCartId: basket.id,
          customerUserId: basket.customerUserId ?? null,
          body: body.body,
        },
        ctx,
      },
    )
    await guarded.runAfterSuccess()

    return NextResponse.json({ ok: true, result }, { status: 201, headers: { 'Cache-Control': 'no-store' } })
  } catch (error) {
    const interceptorRejection = getCommandInterceptorHttpRejection(error)
    if (interceptorRejection) {
      return NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status, headers: { 'Cache-Control': 'no-store' } })
    }
    return mapAssistedSellingBuyerRouteError(error)
  }
}

const errorSchema = z.object({ error: z.string(), code: z.string().optional() }).passthrough()

export const openApi: OpenApiRouteDoc = {
  tag: 'Assisted Selling',
  summary: 'Buyer message on the basket conversation',
  methods: {
    POST: {
      summary: 'Post a buyer message',
      description:
        'Bound to the X-Cart-Token header; an identified basket also needs its customer session. Posts on the open conversation of the basket under any store mode. Plain text only.',
      headers: z.object({ 'X-Cart-Token': z.string().describe('The basket cart token (header only, never a cookie)') }),
      requestBody: { contentType: 'application/json', schema: assistedSellingBuyerMessagePostRequestSchema },
      responses: [
        {
          status: 201,
          description: 'The message was posted',
          schema: z.object({
            ok: z.literal(true),
            result: z.object({ threadId: z.string().uuid(), messageId: z.string().uuid(), participantId: z.string().uuid() }),
          }),
        },
      ],
      errors: [
        { status: 400, description: 'Invalid body: empty, too long, or a bodyFormat other than text', schema: errorSchema },
        {
          status: 404,
          description: 'cart_not_found for an unusable credential; thread_not_found when the basket has no open conversation',
          schema: errorSchema,
        },
        { status: 429, description: 'Rate limited (per IP and per token), with Retry-After', schema: errorSchema },
        { status: 503, description: 'rate_limiter_unavailable: no rate limiter, or the limiter failed', schema: errorSchema },
      ],
    },
  },
}
