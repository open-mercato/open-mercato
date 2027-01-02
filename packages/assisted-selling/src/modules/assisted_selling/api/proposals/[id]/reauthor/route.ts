import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { assistedSellingProposalReauthorRequestSchema, assistedSellingProposalSnapshotSchema } from '../../../../data/validators'
import {
  parseProposalIdParam,
  resolveStaffCaller,
  respondWithStaffRouteError,
  type StaffRouteContext,
} from '../../../../lib/staffRoute'
import {
  ASSISTED_SELLING_PROPOSAL_AUTHOR_FEATURES,
  reauthorProposalCommand,
  resolveProposalForCaller,
  type AssistedSellingProposalReauthorInput,
  type AssistedSellingProposalReauthorResult,
} from '../../../../commands/proposals'
import { ASSISTED_SELLING_PROPOSAL_RESOURCE_KIND } from '../../../../commands/shared'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ASSISTED_SELLING_PROPOSAL_AUTHOR_FEATURES },
}

export async function POST(req: Request, routeCtx?: StaffRouteContext) {
  try {
    const caller = await resolveStaffCaller(req, routeCtx, await createRequestContainer())
    const proposalId = await parseProposalIdParam(routeCtx)
    const parsed = assistedSellingProposalReauthorRequestSchema.parse(await readJsonSafe<unknown>(req, {}))
    const scope = { tenantId: caller.tenantId, organizationIds: caller.organizationIds }
    const proposal = await resolveProposalForCaller(caller.container.resolve<EntityManager>('em').fork(), scope, proposalId)

    const guarded = await runRouteMutationGuards({
      container: caller.container,
      req,
      auth: { userId: caller.userId, tenantId: caller.tenantId, organizationId: proposal.organizationId },
      input: {
        resourceKind: ASSISTED_SELLING_PROPOSAL_RESOURCE_KIND,
        resourceId: proposal.id,
        operation: 'update',
        mutationPayload: { ...parsed },
      },
    })
    if (!guarded.ok) return guarded.response

    const body = guarded.modifiedPayload
      ? assistedSellingProposalReauthorRequestSchema.parse({ ...parsed, ...guarded.modifiedPayload })
      : parsed

    const ctx: CommandRuntimeContext = {
      container: caller.container,
      auth: caller.auth,
      organizationScope: null,
      selectedOrganizationId: proposal.organizationId,
      organizationIds: caller.organizationIds,
      request: req,
    }
    const commandBus = caller.container.resolve<CommandBus>('commandBus')
    const { result } = await commandBus.execute<AssistedSellingProposalReauthorInput, AssistedSellingProposalReauthorResult>(
      reauthorProposalCommand.id,
      {
        input: { ...scope, proposalId: proposal.id, idempotencyKey: body.idempotencyKey, note: body.note },
        ctx,
      },
    )

    await guarded.runAfterSuccess()

    const { proposalId: successorId, proposalCartId, messageId, expiresAt, rejectedLines, replayed } = result
    return NextResponse.json(
      { ok: true, result: { proposalId: successorId, proposalCartId, messageId, expiresAt, rejectedLines } },
      { status: replayed ? 200 : 201 },
    )
  } catch (err) {
    const interceptorRejection = getCommandInterceptorHttpRejection(err)
    if (interceptorRejection) {
      return NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status })
    }
    return respondWithStaffRouteError(err, 'assisted_selling.errors.unexpected', 'assisted_selling.proposal.reauthor')
  }
}

const errorSchema = z.object({ error: z.string(), code: z.string().optional() }).passthrough()

export const openApi: OpenApiRouteDoc = {
  tag: 'Assisted Selling',
  summary: 'Re-author a proposal',
  pathParams: z.object({ id: z.string().uuid() }),
  methods: {
    POST: {
      summary: 'Re-author a proposal',
      description:
        "Prices the old proposal's lines again for the buyer as a new proposal and links it as the successor. A live old proposal has its cart rejected first and becomes `superseded`; an ended one keeps its status. A repeated `idempotencyKey` with the same body answers 200 with the stored result.",
      requestBody: { contentType: 'application/json', schema: assistedSellingProposalReauthorRequestSchema },
      responses: [
        { status: 201, description: 'The successor was authored', schema: z.object({ ok: z.literal(true), result: assistedSellingProposalSnapshotSchema }) },
        { status: 200, description: 'Replay of an earlier request with the same key and body', schema: z.object({ ok: z.literal(true), result: assistedSellingProposalSnapshotSchema }) },
      ],
      errors: [
        { status: 400, description: 'invalid_proposal_id, an invalid body, or more lines than the store limit', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Missing assisted_selling.proposals.author or cart.proposals.author in the proposal organization, or an API key without a user', schema: errorSchema },
        { status: 404, description: "proposal_not_found (unknown, erased, on an erased conversation or outside the caller's organizations), or cart_not_found", schema: errorSchema },
        { status: 409, description: 'proposal_already_accepted, proposal_already_superseded, proposal_already_resolved, thread_closed, assisted_selling_unavailable, idempotency_key_mismatch, or cart_not_active', schema: errorSchema },
        { status: 422, description: 'proposal_empty (no line of the old proposal can be offered again) or organization_selection_invalid', schema: errorSchema },
        { status: 423, description: 'cart_locked: the basket is in checkout', schema: errorSchema },
        { status: 503, description: 'organization_scope_unavailable, cart_read_unavailable, or assortment_scope_unavailable', schema: errorSchema },
      ],
    },
  },
}
