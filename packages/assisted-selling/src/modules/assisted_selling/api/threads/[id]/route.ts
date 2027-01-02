import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import {
  AssistedSellingMessage,
  AssistedSellingParticipant,
  AssistedSellingProposal,
  type AssistedSellingThread,
} from '../../../data/entities'
import { resolveThreadForCaller } from '../../../commands/threads'
import {
  resolveCartService,
  type AssistedSellingCartServiceLike,
  type AssistedSellingProposalCartPricedLine,
} from '../../../lib/cartAccess'
import { loadActiveStaffUserIds, resolveParticipantDisplayLabel, resolveStaffNames } from '../../../lib/participants'
import {
  parseThreadIdParam,
  resolveCustomerNames,
  resolveStaffCaller,
  respondWithStaffRouteError,
  type StaffRouteContext,
} from '../../../lib/staffRoute'

const logger = createLogger('assisted_selling').child({ component: 'api' })

export const ASSISTED_SELLING_THREAD_DETAIL_FEATURES = ['assisted_selling.threads.view', 'cart.proposals.view']

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ASSISTED_SELLING_THREAD_DETAIL_FEATURES },
}

type ThreadScope = { tenantId: string; organizationId: string }

type PricedLines = {
  currencyCode: string | null
  lines: AssistedSellingProposalCartPricedLine[]
  linesAvailable: boolean
}

const LINES_UNAVAILABLE: PricedLines = { currencyCode: null, lines: [], linesAvailable: false }

function toIso(value: Date | null | undefined): string | null {
  return value ? value.toISOString() : null
}

/**
 * Spec §6.0, §7.2: the proposal cart's priced lines, read back unchanged (S22). A missing
 * cart read, a purged cart (`null`) or a failing read renders the proposal without lines.
 */
async function readPricedLines(
  cartService: AssistedSellingCartServiceLike | null,
  proposal: AssistedSellingProposal,
): Promise<PricedLines> {
  if (!cartService?.getProposalCartPricedLines) return LINES_UNAVAILABLE
  try {
    const detail = await cartService.getProposalCartPricedLines({
      tenantId: proposal.tenantId,
      organizationId: proposal.organizationId,
      proposalCartId: proposal.proposalCartId,
    })
    if (!detail) return LINES_UNAVAILABLE
    return { currencyCode: detail.currencyCode, lines: detail.lines, linesAvailable: true }
  } catch (err) {
    logger.warn('assisted_selling.threads.detail priced lines failed', { proposalId: proposal.id, err })
    getTelemetryRuntime()?.reportError(err, { module: 'assisted_selling', code: 'assisted_selling.threads.detail.priced_lines_failed' })
    return LINES_UNAVAILABLE
  }
}

async function requireDetailFeatures(rbac: RbacService | null, userId: string, scope: ThreadScope): Promise<void> {
  const granted = !!rbac && (await rbac.userHasAllFeatures(userId, ASSISTED_SELLING_THREAD_DETAIL_FEATURES, scope))
  if (!granted) throw new CrudHttpError(403, { error: 'assisted_selling.errors.forbidden', code: 'forbidden' })
}

function childWhere(thread: AssistedSellingThread) {
  return { tenantId: thread.tenantId, organizationId: thread.organizationId, threadId: thread.id, deletedAt: null }
}

export async function GET(req: Request, routeCtx?: StaffRouteContext) {
  try {
    const caller = await resolveStaffCaller(req, routeCtx, await createRequestContainer())
    const threadId = await parseThreadIdParam(routeCtx)
    const em = caller.container.resolve<EntityManager>('em').fork()
    const thread = await resolveThreadForCaller(em, { tenantId: caller.tenantId, organizationIds: caller.organizationIds }, threadId)
    const scope: ThreadScope = { tenantId: thread.tenantId, organizationId: thread.organizationId }
    await requireDetailFeatures(caller.container.resolve<RbacService | null>('rbacService'), caller.userId, scope)

    const participants = await findWithDecryption(em, AssistedSellingParticipant, childWhere(thread), { orderBy: { joinedAt: 'ASC', id: 'ASC' } }, scope)
    const messages = await findWithDecryption(em, AssistedSellingMessage, childWhere(thread), { orderBy: { sentAt: 'ASC', id: 'ASC' } }, scope)
    const proposalRows = await findWithDecryption(em, AssistedSellingProposal, childWhere(thread), { orderBy: { publishedAt: 'ASC', id: 'ASC' } }, scope)

    const staffActorIds = participants.filter((row) => row.actorType !== 'buyer').map((row) => row.actorId)
    const [activeStaff, assigneeNames, customerNames] = await Promise.all([
      loadActiveStaffUserIds(em, thread.tenantId, staffActorIds),
      resolveStaffNames(em, scope, [thread.assignedActorId]),
      resolveCustomerNames(caller.container, em, thread.tenantId, thread.organizationId, thread.customerId ? [thread.customerId] : [], [thread.organizationId]),
    ])
    const cartService = resolveCartService(caller.container)
    const pricedLines = await Promise.all(proposalRows.map((proposal) => readPricedLines(cartService, proposal)))
    const { translate } = await resolveTranslations()

    return NextResponse.json({
      thread: {
        id: thread.id,
        organizationId: thread.organizationId,
        storeId: thread.storeId,
        buyerCartId: thread.buyerCartId,
        customerId: thread.customerId ?? null,
        customerName: thread.customerId ? customerNames.get(thread.customerId) ?? null : null,
        customerUserId: thread.customerUserId ?? null,
        status: thread.status,
        modeSnapshot: thread.modeSnapshot,
        assignedActorId: thread.assignedActorId ?? null,
        assignedActorName: thread.assignedActorId ? assigneeNames.get(thread.assignedActorId) ?? null : null,
        liveProposalCount: thread.liveProposalCount,
        lastActivityAt: toIso(thread.lastActivityAt),
        closedAt: toIso(thread.closedAt ?? null),
        createdAt: toIso(thread.createdAt),
        updatedAt: toIso(thread.updatedAt),
      },
      participants: participants.map((participant) => ({
        id: participant.id,
        actorType: participant.actorType,
        actorId: participant.actorId ?? null,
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
      proposals: proposalRows.map((proposal, index) => ({
        id: proposal.id,
        proposalCartId: proposal.proposalCartId,
        targetCartId: proposal.targetCartId,
        authoredByActorType: proposal.authoredByActorType,
        authoredByActorId: proposal.authoredByActorId,
        status: proposal.status,
        publishedAt: toIso(proposal.publishedAt),
        expiresAt: toIso(proposal.expiresAt),
        resolvedAt: toIso(proposal.resolvedAt ?? null),
        supersededByProposalId: proposal.supersededByProposalId ?? null,
        mergeLogId: proposal.mergeLogId ?? null,
        updatedAt: toIso(proposal.updatedAt),
        ...pricedLines[index],
      })),
    })
  } catch (err) {
    return respondWithStaffRouteError(err, 'assisted_selling.errors.detail_failed', 'assisted_selling.threads.detail')
  }
}

const errorSchema = z.object({ error: z.string(), code: z.string().optional() }).passthrough()

const threadSchema = z.object({
  id: z.string().uuid(),
  organizationId: z.string().uuid(),
  storeId: z.string().uuid(),
  buyerCartId: z.string().uuid(),
  customerId: z.string().uuid().nullable(),
  customerName: z.string().nullable(),
  customerUserId: z.string().uuid().nullable(),
  status: z.enum(['open', 'closed']),
  modeSnapshot: z.string(),
  assignedActorId: z.string().uuid().nullable(),
  assignedActorName: z.string().nullable(),
  liveProposalCount: z.number(),
  lastActivityAt: z.string(),
  closedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
})

const participantSchema = z.object({
  id: z.string().uuid(),
  actorType: z.enum(['buyer', 'rep', 'ai_agent']),
  actorId: z.string().uuid().nullable(),
  displayName: z.string().nullable(),
  displayLabel: z.string(),
  joinedAt: z.string(),
  leftAt: z.string().nullable(),
})

const messageSchema = z.object({
  id: z.string().uuid(),
  participantId: z.string().uuid().nullable(),
  body: z.string(),
  bodyFormat: z.literal('text'),
  proposalId: z.string().uuid().nullable(),
  sentAt: z.string(),
})

const proposalLineSchema = z.object({
  id: z.string().uuid(),
  productId: z.string().uuid(),
  variantId: z.string().uuid().nullable(),
  sku: z.string().nullable(),
  name: z.string(),
  quantity: z.string(),
  unitPriceNet: z.string().nullable(),
  unitPriceGross: z.string().nullable(),
  taxRate: z.string().nullable(),
  priceKindId: z.string().uuid().nullable(),
  priceRowId: z.string().uuid().nullable(),
  lineTotals: z.record(z.string(), z.unknown()),
})

const proposalSchema = z.object({
  id: z.string().uuid(),
  proposalCartId: z.string().uuid(),
  targetCartId: z.string().uuid(),
  authoredByActorType: z.enum(['rep', 'ai_agent']),
  authoredByActorId: z.string().uuid(),
  status: z.enum(['published', 'accepted', 'rejected', 'withdrawn', 'expired', 'superseded']),
  publishedAt: z.string().nullable(),
  expiresAt: z.string().nullable(),
  resolvedAt: z.string().nullable(),
  supersededByProposalId: z.string().uuid().nullable(),
  mergeLogId: z.string().uuid().nullable(),
  updatedAt: z.string(),
  currencyCode: z.string().nullable(),
  lines: z.array(proposalLineSchema),
  linesAvailable: z.boolean(),
})

export const openApi: OpenApiRouteDoc = {
  tag: 'Assisted Selling',
  summary: 'Selling conversation detail',
  pathParams: z.object({ id: z.string().uuid() }),
  methods: {
    GET: {
      summary: 'Thread with participants, messages and priced proposals',
      description:
        "Requires assisted_selling.threads.view and cart.proposals.view in the thread's organization: proposal lines carry the buyer's resolved unit prices and their price_row_id provenance, read back from the proposal cart unchanged. Each participant carries the stored displayName (nullable) and a displayLabel that is never empty. A proposal whose cart read is absent, purged or failing carries `lines: []` and `linesAvailable: false`. Each proposal carries its updatedAt for the withdraw lock.",
      responses: [
        {
          status: 200,
          description: 'The thread with its participants, messages and proposals',
          schema: z.object({
            thread: threadSchema,
            participants: z.array(participantSchema),
            messages: z.array(messageSchema),
            proposals: z.array(proposalSchema),
          }),
        },
      ],
      errors: [
        { status: 400, description: 'invalid_thread_id', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: "Missing assisted_selling.threads.view or cart.proposals.view in the thread's organization", schema: errorSchema },
        { status: 404, description: "thread_not_found: unknown, erased or outside the caller's organizations", schema: errorSchema },
        { status: 422, description: 'organization_selection_invalid', schema: errorSchema },
        { status: 503, description: 'organization_scope_unavailable', schema: errorSchema },
      ],
    },
  },
}
