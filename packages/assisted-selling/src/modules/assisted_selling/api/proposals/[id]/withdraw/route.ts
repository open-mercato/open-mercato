import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { assistedSellingProposalWithdrawRequestSchema } from '../../../../data/validators'
import {
  parseProposalIdParam,
  resolveStaffCaller,
  respondWithStaffRouteError,
  type StaffRouteContext,
} from '../../../../lib/staffRoute'
import {
  ASSISTED_SELLING_PROPOSAL_AUTHOR_FEATURES,
  resolveProposalForCaller,
  withdrawProposalCommand,
  type AssistedSellingProposalWithdrawInput,
  type AssistedSellingProposalWithdrawResult,
} from '../../../../commands/proposals'
import { ASSISTED_SELLING_PROPOSAL_RESOURCE_KIND } from '../../../../commands/shared'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ASSISTED_SELLING_PROPOSAL_AUTHOR_FEATURES },
}

export async function POST(req: Request, routeCtx?: StaffRouteContext) {
  try {
    const caller = await resolveStaffCaller(req, routeCtx, await createRequestContainer())
    const proposalId = await parseProposalIdParam(routeCtx)
    const parsed = assistedSellingProposalWithdrawRequestSchema.parse(await readJsonSafe<unknown>(req, {}))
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
      ? assistedSellingProposalWithdrawRequestSchema.parse({ ...parsed, ...guarded.modifiedPayload })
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
    const { result } = await commandBus.execute<AssistedSellingProposalWithdrawInput, AssistedSellingProposalWithdrawResult>(
      withdrawProposalCommand.id,
      {
        input: { ...scope, proposalId: proposal.id, ...(body.updatedAt ? { updatedAt: body.updatedAt } : {}) },
        ctx,
      },
    )

    await guarded.runAfterSuccess()

    return NextResponse.json({
      ok: true,
      result: { proposalId: result.proposalId, status: result.status, updatedAt: result.updatedAt },
    })
  } catch (err) {
    const interceptorRejection = getCommandInterceptorHttpRejection(err)
    if (interceptorRejection) {
      return NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status })
    }
    return respondWithStaffRouteError(err, 'assisted_selling.errors.unexpected', 'assisted_selling.proposal.withdraw')
  }
}

const errorSchema = z.object({ error: z.string(), code: z.string().optional() }).passthrough()

export const openApi: OpenApiRouteDoc = {
  tag: 'Assisted Selling',
  summary: 'Withdraw a proposal',
  pathParams: z.object({ id: z.string().uuid() }),
  methods: {
    POST: {
      summary: 'Withdraw a proposal',
      description:
        'Rejects the proposal cart first, then marks the proposal `withdrawn`. Only a `published` proposal can be withdrawn; it can be withdrawn on a closed conversation too. `updatedAt` (body or optimistic-lock header) is optional; a stale one answers 409.',
      requestBody: { contentType: 'application/json', schema: assistedSellingProposalWithdrawRequestSchema },
      responses: [
        {
          status: 200,
          description: 'The proposal was withdrawn',
          schema: z.object({
            ok: z.literal(true),
            result: z.object({ proposalId: z.string().uuid(), status: z.literal('withdrawn'), updatedAt: z.string() }),
          }),
        },
      ],
      errors: [
        { status: 400, description: 'invalid_proposal_id, or an invalid body', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Missing assisted_selling.proposals.author or cart.proposals.author in the proposal organization, or an API key without a user', schema: errorSchema },
        { status: 404, description: "proposal_not_found (unknown, erased or outside the caller's organizations), or cart_not_found", schema: errorSchema },
        { status: 409, description: 'proposal_not_live with the current status, proposal_already_resolved with the cart status, or a stale updatedAt', schema: errorSchema },
        { status: 422, description: 'organization_selection_invalid', schema: errorSchema },
        { status: 503, description: 'organization_scope_unavailable', schema: errorSchema },
      ],
    },
  },
}
