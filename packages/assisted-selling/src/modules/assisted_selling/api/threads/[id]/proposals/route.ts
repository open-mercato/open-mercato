import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { assistedSellingProposalAuthorRequestSchema, assistedSellingProposalSnapshotSchema } from '../../../../data/validators'
import {
  parseThreadIdParam,
  resolveStaffCaller,
  respondWithStaffRouteError,
  type StaffRouteContext,
} from '../../../../lib/staffRoute'
import {
  ASSISTED_SELLING_PROPOSAL_AUTHOR_FEATURES,
  authorProposalCommand,
  type AssistedSellingProposalAuthorInput,
  type AssistedSellingProposalAuthorResult,
} from '../../../../commands/proposals'
import { resolveThreadForCaller } from '../../../../commands/threads'
import { ASSISTED_SELLING_THREAD_RESOURCE_KIND } from '../../../../commands/shared'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ASSISTED_SELLING_PROPOSAL_AUTHOR_FEATURES },
}

export async function POST(req: Request, routeCtx?: StaffRouteContext) {
  try {
    const caller = await resolveStaffCaller(req, routeCtx, await createRequestContainer())
    const threadId = await parseThreadIdParam(routeCtx)
    const parsed = assistedSellingProposalAuthorRequestSchema.parse(await readJsonSafe<unknown>(req, {}))
    const scope = { tenantId: caller.tenantId, organizationIds: caller.organizationIds }
    const thread = await resolveThreadForCaller(caller.container.resolve<EntityManager>('em').fork(), scope, threadId)

    const guarded = await runRouteMutationGuards({
      container: caller.container,
      req,
      auth: { userId: caller.userId, tenantId: caller.tenantId, organizationId: thread.organizationId },
      input: {
        resourceKind: ASSISTED_SELLING_THREAD_RESOURCE_KIND,
        resourceId: thread.id,
        operation: 'create',
        mutationPayload: { ...parsed },
      },
    })
    if (!guarded.ok) return guarded.response

    const body = guarded.modifiedPayload
      ? assistedSellingProposalAuthorRequestSchema.parse({ ...parsed, ...guarded.modifiedPayload })
      : parsed

    const ctx: CommandRuntimeContext = {
      container: caller.container,
      auth: caller.auth,
      organizationScope: null,
      selectedOrganizationId: thread.organizationId,
      organizationIds: caller.organizationIds,
      request: req,
    }
    const commandBus = caller.container.resolve<CommandBus>('commandBus')
    const { result } = await commandBus.execute<AssistedSellingProposalAuthorInput, AssistedSellingProposalAuthorResult>(
      authorProposalCommand.id,
      {
        input: {
          ...scope,
          threadId: thread.id,
          lines: body.lines,
          note: body.note,
          idempotencyKey: body.idempotencyKey,
        },
        ctx,
      },
    )

    await guarded.runAfterSuccess()

    const { replayed, ...snapshot } = result
    return NextResponse.json({ ok: true, result: snapshot }, { status: replayed ? 200 : 201 })
  } catch (err) {
    const interceptorRejection = getCommandInterceptorHttpRejection(err)
    if (interceptorRejection) {
      return NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status })
    }
    return respondWithStaffRouteError(err, 'assisted_selling.errors.unexpected', 'assisted_selling.proposal.author')
  }
}

const errorSchema = z.object({ error: z.string(), code: z.string().optional() }).passthrough()

export const openApi: OpenApiRouteDoc = {
  tag: 'Assisted Selling',
  summary: 'Author a proposal',
  pathParams: z.object({ id: z.string().uuid() }),
  methods: {
    POST: {
      summary: 'Author a proposal',
      description:
        "Prices the lines for the thread's buyer (resolved on the server through `storeContextService.resolveForBuyer`) into a new proposal cart, and posts the note as the proposal's message. The rep joins first when not joined. A repeated `idempotencyKey` with the same body answers 200 with the stored result; with another body, 409.",
      requestBody: { contentType: 'application/json', schema: assistedSellingProposalAuthorRequestSchema },
      responses: [
        { status: 201, description: 'The proposal was authored', schema: z.object({ ok: z.literal(true), result: assistedSellingProposalSnapshotSchema }) },
        { status: 200, description: 'Replay of an earlier request with the same key and body', schema: z.object({ ok: z.literal(true), result: assistedSellingProposalSnapshotSchema }) },
      ],
      errors: [
        { status: 400, description: 'invalid_thread_id, or an invalid body (unknown keys, 0 or more than the store limit of lines, a quantity that is not a positive decimal)', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Missing assisted_selling.proposals.author or cart.proposals.author in the thread organization, or an API key without a user', schema: errorSchema },
        { status: 404, description: "thread_not_found (unknown, erased or outside the caller's organizations), or cart_not_found", schema: errorSchema },
        { status: 409, description: 'thread_closed, assisted_selling_unavailable, idempotency_key_mismatch, or cart_not_active with the basket status', schema: errorSchema },
        { status: 422, description: 'proposal_empty (every line was rejected; rejectedLines lists why) or organization_selection_invalid', schema: errorSchema },
        { status: 423, description: 'cart_locked: the basket is in checkout; checkoutSessionId names the session', schema: errorSchema },
        { status: 503, description: 'organization_scope_unavailable, cart_read_unavailable, or assortment_scope_unavailable', schema: errorSchema },
      ],
    },
  },
}
