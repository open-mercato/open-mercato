import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { AssistedSellingMessage, AssistedSellingParticipant, AssistedSellingProposal } from '../../../data/entities'
import {
  ASSISTED_SELLING_BUYER_THREAD_MESSAGE_LIMIT,
  assistedSellingBuyerThreadOpenRequestSchema,
} from '../../../data/validators'
import {
  openThreadAsBuyerCommand,
  type AssistedSellingThreadOpenAsBuyerInput,
  type AssistedSellingThreadOpenAsBuyerResult,
} from '../../../commands/buyerThread'
import { ASSISTED_SELLING_THREAD_RESOURCE_KIND } from '../../../commands/shared'
import { findOpenThreadByBuyerCart } from '../../../commands/threads'
import {
  mapAssistedSellingBuyerRouteError,
  readAssistedSellingCartToken,
  resolveIdentifiedBuyerBasket,
  threadNotFoundResponse,
  unknownCartResponse,
} from '../../../lib/buyerIdentity'
import { loadActiveStaffUserIds, resolveParticipantDisplayLabel } from '../../../lib/participants'
import { enforceAssistedSellingBuyerRateLimit } from '../../../lib/rateLimit'

export const metadata = {
  GET: { requireAuth: false },
  POST: { requireAuth: false },
}

function toIso(value: Date | null | undefined): string | null {
  return value ? value.toISOString() : null
}

/**
 * Spec §6.2 `GET /thread` (D-AS5-1): the basket's open thread, every participant (R3: a rep's
 * presence is never suppressed) with its role label and no actor id, the newest 100 messages
 * oldest first, and the proposal ids.
 */
export async function GET(request: Request) {
  try {
    const container = await createRequestContainer()
    const token = readAssistedSellingCartToken(request)
    const limited = await enforceAssistedSellingBuyerRateLimit(container, request, 'read', token)
    if (limited) return limited
    if (!token) return unknownCartResponse()
    const basket = await resolveIdentifiedBuyerBasket(container, request, token)
    if (!basket) return unknownCartResponse()

    const em = container.resolve<EntityManager>('em').fork()
    const scope = { tenantId: basket.tenantId, organizationId: basket.organizationId }
    const thread = await findOpenThreadByBuyerCart(em, scope, basket.id)
    if (!thread) return threadNotFoundResponse()

    const where = { ...scope, threadId: thread.id, deletedAt: null }
    const participants = await findWithDecryption(em, AssistedSellingParticipant, where, { orderBy: { joinedAt: 'ASC', id: 'ASC' } }, scope)
    const newestMessages = await findWithDecryption(
      em,
      AssistedSellingMessage,
      where,
      { orderBy: { sentAt: 'DESC', id: 'DESC' }, limit: ASSISTED_SELLING_BUYER_THREAD_MESSAGE_LIMIT + 1 },
      scope,
    )
    const proposals = await findWithDecryption(em, AssistedSellingProposal, where, { fields: ['id'], orderBy: { publishedAt: 'ASC', id: 'ASC' } }, scope)
    const activeStaff = await loadActiveStaffUserIds(
      em,
      thread.tenantId,
      participants.filter((participant) => participant.actorType !== 'buyer').map((participant) => participant.actorId),
    )
    const { translate } = await resolveTranslations()
    const messagesTruncated = newestMessages.length > ASSISTED_SELLING_BUYER_THREAD_MESSAGE_LIMIT
    const messages = newestMessages.slice(0, ASSISTED_SELLING_BUYER_THREAD_MESSAGE_LIMIT).reverse()

    return NextResponse.json(
      {
        thread: {
          id: thread.id,
          status: thread.status,
          modeSnapshot: thread.modeSnapshot,
          lastActivityAt: toIso(thread.lastActivityAt),
          createdAt: toIso(thread.createdAt),
          updatedAt: toIso(thread.updatedAt),
        },
        participants: participants.map((participant) => ({
          id: participant.id,
          actorType: participant.actorType,
          displayName: participant.displayName ?? null,
          displayLabel: resolveParticipantDisplayLabel(participant, activeStaff, translate),
          joinedAt: toIso(participant.joinedAt),
          leftAt: toIso(participant.leftAt ?? null),
        })),
        messages: messages.map((message) => ({
          id: message.id,
          participantId: message.participantId ?? null,
          body: message.body,
          bodyFormat: message.bodyFormat,
          proposalId: message.proposalId ?? null,
          sentAt: toIso(message.sentAt),
        })),
        messagesTruncated,
        proposalIds: proposals.map((proposal) => proposal.id),
      },
      { headers: { 'Cache-Control': 'private, no-store' } },
    )
  } catch (error) {
    return mapAssistedSellingBuyerRouteError(error)
  }
}

/**
 * Spec §6.2 `POST /thread`: `201` for a new thread, `200` with `alreadyOpen: true` for the open
 * one. Mutation guards run with `userFeatures: []`, so a customer user id never reaches staff
 * RBAC; the command runs with `auth: null`.
 */
export async function POST(request: Request) {
  try {
    const container = await createRequestContainer()
    const token = readAssistedSellingCartToken(request)
    const limited = await enforceAssistedSellingBuyerRateLimit(container, request, 'open', token)
    if (limited) return limited
    if (!token) return unknownCartResponse()
    const basket = await resolveIdentifiedBuyerBasket(container, request, token)
    if (!basket) return unknownCartResponse()

    const parsed = assistedSellingBuyerThreadOpenRequestSchema.parse((await readJsonSafe<unknown>(request, {})) ?? {})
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
        resourceId: null,
        operation: 'create',
        mutationPayload: { ...parsed },
      },
    })
    if (!guarded.ok) return guarded.response
    if (guarded.modifiedPayload) assistedSellingBuyerThreadOpenRequestSchema.parse({ ...parsed, ...guarded.modifiedPayload })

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
    const { result } = await commandBus.execute<AssistedSellingThreadOpenAsBuyerInput, AssistedSellingThreadOpenAsBuyerResult>(
      openThreadAsBuyerCommand.id,
      {
        input: {
          tenantId: basket.tenantId,
          organizationId: basket.organizationId,
          storeId: basket.storeId,
          buyerCartId: basket.id,
          basketStatus: basket.status,
          customerId: basket.customerId ?? null,
          customerUserId: basket.customerUserId ?? null,
        },
        ctx,
      },
    )
    await guarded.runAfterSuccess()

    return NextResponse.json(
      { ok: true, result },
      { status: result.alreadyOpen ? 200 : 201, headers: { 'Cache-Control': 'no-store' } },
    )
  } catch (error) {
    const interceptorRejection = getCommandInterceptorHttpRejection(error)
    if (interceptorRejection) {
      return NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status, headers: { 'Cache-Control': 'no-store' } })
    }
    return mapAssistedSellingBuyerRouteError(error)
  }
}

const cartTokenHeader = z.object({ 'X-Cart-Token': z.string().describe('The basket cart token (header only, never a cookie)') })

const errorSchema = z.object({ error: z.string(), code: z.string().optional() }).passthrough()

const buyerThreadResponseSchema = z.object({
  thread: z.object({
    id: z.string().uuid(),
    status: z.enum(['open', 'closed']),
    modeSnapshot: z.string(),
    lastActivityAt: z.string(),
    createdAt: z.string(),
    updatedAt: z.string(),
  }),
  participants: z.array(
    z.object({
      id: z.string().uuid(),
      actorType: z.enum(['buyer', 'rep', 'ai_agent']),
      displayName: z.string().nullable(),
      displayLabel: z.string(),
      joinedAt: z.string(),
      leftAt: z.string().nullable(),
    }),
  ),
  messages: z.array(
    z.object({
      id: z.string().uuid(),
      participantId: z.string().uuid().nullable(),
      body: z.string(),
      bodyFormat: z.literal('text'),
      proposalId: z.string().uuid().nullable(),
      sentAt: z.string(),
    }),
  ),
  messagesTruncated: z.boolean(),
  proposalIds: z.array(z.string().uuid()),
})

const buyerThreadOpenResponseSchema = z.object({
  ok: z.literal(true),
  result: z.object({ threadId: z.string().uuid(), status: z.string(), alreadyOpen: z.boolean() }),
})

const unknownCartDescription =
  'cart_not_found: no or unknown X-Cart-Token, another tenant or store, or an identified basket without its customer session'

const sharedErrors = [
  { status: 429, description: 'Rate limited (per IP and per token), with Retry-After', schema: errorSchema },
  { status: 503, description: 'rate_limiter_unavailable: no rate limiter, or the limiter failed', schema: errorSchema },
]

export const openApi: OpenApiRouteDoc = {
  tag: 'Assisted Selling',
  summary: 'Buyer selling conversation for the current basket',
  methods: {
    GET: {
      summary: 'Read the open conversation for the basket',
      description:
        'Bound to the X-Cart-Token header; an identified basket also needs its customer session (cookie or Bearer). Returns every participant with a role label and no actor id, the newest 100 messages oldest first with messagesTruncated, and the proposal ids.',
      headers: cartTokenHeader,
      responses: [{ status: 200, description: 'The open conversation', schema: buyerThreadResponseSchema }],
      errors: [
        { status: 404, description: `${unknownCartDescription}; thread_not_found: the basket has no open conversation`, schema: errorSchema },
        ...sharedErrors,
      ],
    },
    POST: {
      summary: 'Open a conversation about the basket',
      description: 'Creates nothing when the basket already has an open conversation. Needs an active basket and the store mode rep.',
      headers: cartTokenHeader,
      requestBody: { contentType: 'application/json', schema: assistedSellingBuyerThreadOpenRequestSchema },
      responses: [
        { status: 201, description: 'A new conversation was opened', schema: buyerThreadOpenResponseSchema },
        { status: 200, description: 'The open conversation, alreadyOpen: true', schema: buyerThreadOpenResponseSchema },
      ],
      errors: [
        { status: 400, description: 'Invalid body (only an empty object is accepted)', schema: errorSchema },
        { status: 404, description: unknownCartDescription, schema: errorSchema },
        ...sharedErrors,
        { status: 409, description: 'assisted_selling_unavailable under mode off, or cart_not_active for a basket that is not active', schema: errorSchema },
      ],
    },
  },
}
