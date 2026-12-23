import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { AssistedSellingProposal } from '../../../../data/entities'
import { findOpenThreadByBuyerCart } from '../../../../commands/threads'
import {
  mapAssistedSellingBuyerRouteError,
  readAssistedSellingCartToken,
  resolveIdentifiedBuyerBasket,
  threadNotFoundResponse,
  unknownCartResponse,
} from '../../../../lib/buyerIdentity'
import {
  ASSISTED_SELLING_EVENTS_CLOCK_SKEW_MS,
  assistedSellingEventsQuerySchema,
  decodeAssistedSellingEventsCursor,
  encodeAssistedSellingEventsCursor,
  ifNoneMatchNamesCursor,
} from '../../../../lib/eventsCursor'
import { enforceAssistedSellingBuyerRateLimit } from '../../../../lib/rateLimit'

export const metadata = {
  GET: { requireAuth: false },
}

/**
 * Spec §6.2 `GET /thread/events`: a signal only. The `304` path reads the thread row and
 * nothing else; the `200` carries the cursor and the ids of proposals that changed.
 */
export async function GET(request: Request) {
  try {
    const container = await createRequestContainer()
    const token = readAssistedSellingCartToken(request)
    const limited = await enforceAssistedSellingBuyerRateLimit(container, request, 'events', token)
    if (limited) return limited
    if (!token) return unknownCartResponse()
    const basket = await resolveIdentifiedBuyerBasket(container, request, token)
    if (!basket) return unknownCartResponse()

    const searchParams = new URL(request.url).searchParams
    const { since } = assistedSellingEventsQuerySchema.parse({ since: searchParams.get('since') ?? undefined })
    const sinceInstant = since === undefined ? null : decodeAssistedSellingEventsCursor(since)

    // Read a fresh conversation snapshot without reusing request-level managed entities.
    const em = container.resolve<EntityManager>('em').fork()
    const scope = { tenantId: basket.tenantId, organizationId: basket.organizationId }
    const thread = await findOpenThreadByBuyerCart(em, scope, basket.id)
    if (!thread) return threadNotFoundResponse()

    const cursor = encodeAssistedSellingEventsCursor(thread.updatedAt)
    const headers = { ETag: `"${cursor}"`, 'Cache-Control': 'private, no-cache' }
    if (since === cursor || ifNoneMatchNamesCursor(request.headers.get('if-none-match'), cursor)) {
      return new NextResponse(null, { status: 304, headers })
    }

    const proposals = await findWithDecryption(
      em,
      AssistedSellingProposal,
      {
        ...scope,
        threadId: thread.id,
        deletedAt: null,
        ...(sinceInstant ? { updatedAt: { $gt: new Date(sinceInstant.getTime() - ASSISTED_SELLING_EVENTS_CLOCK_SKEW_MS) } } : {}),
      },
      { fields: ['id', 'updatedAt'], orderBy: { updatedAt: 'ASC', id: 'ASC' } },
      scope,
    )

    return NextResponse.json(
      { cursor, changed: true, threadUpdatedAt: thread.updatedAt.toISOString(), proposalIds: proposals.map((proposal) => proposal.id) },
      { headers },
    )
  } catch (error) {
    return mapAssistedSellingBuyerRouteError(error)
  }
}

const errorSchema = z.object({ error: z.string(), code: z.string().optional() }).passthrough()

export const openApi: OpenApiRouteDoc = {
  tag: 'Assisted Selling',
  summary: 'Change signal for the basket conversation',
  methods: {
    GET: {
      summary: 'Poll for a change, with ETag and 304',
      description:
        'Signal only: never a message body, line, price or name. The cursor is opaque; send it back as If-None-Match or since. A match answers 304 with no body. proposalIds lists proposals updated after since minus 120 s of clock skew, or all of them without since.',
      headers: z.object({
        'X-Cart-Token': z.string().describe('The basket cart token (header only, never a cookie)'),
        'If-None-Match': z.string().optional().describe('The ETag of the previous answer; weak tags and lists are accepted'),
      }),
      query: assistedSellingEventsQuerySchema,
      responses: [
        {
          status: 200,
          description: 'The thread changed since the cursor, or no cursor was sent',
          schema: z.object({
            cursor: z.string(),
            changed: z.literal(true),
            threadUpdatedAt: z.string(),
            proposalIds: z.array(z.string().uuid()),
          }),
        },
        { status: 304, description: 'Nothing changed since the cursor; no body' },
      ],
      errors: [
        { status: 400, description: 'since is not a cursor this endpoint issued', schema: errorSchema },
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
