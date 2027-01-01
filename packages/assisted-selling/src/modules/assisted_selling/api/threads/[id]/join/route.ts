import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { assistedSellingThreadJoinRequestSchema } from '../../../../data/validators'
import {
  parseThreadIdParam,
  resolveStaffCaller,
  respondWithStaffRouteError,
  type StaffRouteContext,
} from '../../../../lib/staffRoute'
import {
  ASSISTED_SELLING_THREAD_PARTICIPATE_FEATURES,
  joinThreadCommand,
  resolveThreadForCaller,
  type AssistedSellingThreadActionInput,
  type AssistedSellingThreadJoinResult,
} from '../../../../commands/threads'
import { ASSISTED_SELLING_THREAD_RESOURCE_KIND } from '../../../../commands/shared'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ASSISTED_SELLING_THREAD_PARTICIPATE_FEATURES },
}

export async function POST(req: Request, routeCtx?: StaffRouteContext) {
  try {
    const caller = await resolveStaffCaller(req, routeCtx, await createRequestContainer())
    const threadId = await parseThreadIdParam(routeCtx)
    const parsed = assistedSellingThreadJoinRequestSchema.parse(await readJsonSafe<unknown>(req, {}))
    const scope = { tenantId: caller.tenantId, organizationIds: caller.organizationIds }
    const thread = await resolveThreadForCaller(caller.container.resolve<EntityManager>('em').fork(), scope, threadId)

    const guarded = await runRouteMutationGuards({
      container: caller.container,
      req,
      auth: { userId: caller.userId, tenantId: caller.tenantId, organizationId: thread.organizationId },
      input: {
        resourceKind: ASSISTED_SELLING_THREAD_RESOURCE_KIND,
        resourceId: thread.id,
        operation: 'update',
        mutationPayload: { ...parsed },
      },
    })
    if (!guarded.ok) return guarded.response

    const body = guarded.modifiedPayload
      ? assistedSellingThreadJoinRequestSchema.parse({ ...parsed, ...guarded.modifiedPayload })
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
    const { result } = await commandBus.execute<AssistedSellingThreadActionInput, AssistedSellingThreadJoinResult>(
      joinThreadCommand.id,
      {
        input: {
          ...scope,
          threadId: thread.id,
        },
        ctx,
      },
    )

    await guarded.runAfterSuccess()

    return NextResponse.json({ ok: true, result }, { status: 200 })
  } catch (err) {
    const interceptorRejection = getCommandInterceptorHttpRejection(err)
    if (interceptorRejection) {
      return NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status })
    }
    return respondWithStaffRouteError(err, 'assisted_selling.errors.unexpected', 'assisted_selling.thread.join')
  }
}

const errorSchema = z.object({ error: z.string(), code: z.string().optional() }).passthrough()

export const openApi: OpenApiRouteDoc = {
  tag: 'Assisted Selling',
  summary: 'Join a selling conversation',
  pathParams: z.object({ id: z.string().uuid() }),
  methods: {
    POST: {
      summary: 'Join a selling conversation',
      description:
        "Adds the caller as a rep participant, visible to the buyer at once (§8.3). Requires the store's live mode to be `rep`. A repeated or concurrent join answers `alreadyJoined: true` with the one participant row. The first rep to join an unassigned thread becomes its assignee.",
      requestBody: { contentType: 'application/json', schema: assistedSellingThreadJoinRequestSchema },
      responses: [
        {
          status: 200,
          description: 'Join a selling conversation: result',
          schema: z.object({
            ok: z.literal(true),
            result: z.object({
        threadId: z.string().uuid(),
        participantId: z.string().uuid(),
        alreadyJoined: z.boolean(),
        assignedActorId: z.string().uuid().nullable(),
      }),
          }),
        },
      ],
      errors: [
        { status: 400, description: 'invalid_thread_id, or a non-empty body', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Missing assisted_selling.threads.participate in the thread organization', schema: errorSchema },
        { status: 404, description: "thread_not_found: unknown, erased or outside the caller's organizations", schema: errorSchema },
        { status: 409, description: 'thread_closed, or assisted_selling_unavailable under mode off', schema: errorSchema },
        { status: 422, description: 'organization_selection_invalid', schema: errorSchema },
        { status: 503, description: 'organization_scope_unavailable', schema: errorSchema },
      ],
    },
  },
}
