import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { readOptimisticLockExpected } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { assistedSellingThreadAssignRequestSchema } from '../../../../data/validators'
import {
  parseThreadIdParam,
  resolveStaffCaller,
  respondWithStaffRouteError,
  type StaffRouteContext,
} from '../../../../lib/staffRoute'
import {
  ASSISTED_SELLING_THREAD_PARTICIPATE_FEATURES,
  assignThreadCommand,
  resolveThreadForCaller,
  type AssistedSellingThreadAssignInput,
  type AssistedSellingThreadAssignResult,
} from '../../../../commands/threads'
import { ASSISTED_SELLING_THREAD_RESOURCE_KIND } from '../../../../commands/shared'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ASSISTED_SELLING_THREAD_PARTICIPATE_FEATURES },
}

export async function POST(req: Request, routeCtx?: StaffRouteContext) {
  try {
    const caller = await resolveStaffCaller(req, routeCtx, await createRequestContainer())
    const threadId = await parseThreadIdParam(routeCtx)
    const parsed = assistedSellingThreadAssignRequestSchema.parse(await readJsonSafe<unknown>(req, {}))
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
      ? assistedSellingThreadAssignRequestSchema.parse({ ...parsed, ...guarded.modifiedPayload })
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
    const { result } = await commandBus.execute<AssistedSellingThreadAssignInput, AssistedSellingThreadAssignResult>(
      assignThreadCommand.id,
      {
        input: {
          ...scope,
          threadId: thread.id,
          actorId: body.actorId,
          updatedAt: body.updatedAt ?? readOptimisticLockExpected(req) ?? undefined,
        },
        ctx,
      },
    )

    await guarded.runAfterSuccess()

    return NextResponse.json(
      { ok: true, result: { threadId: result.threadId, assignedActorId: result.assignedActorId, updatedAt: result.updatedAt } },
      { status: 200 },
    )
  } catch (err) {
    const interceptorRejection = getCommandInterceptorHttpRejection(err)
    if (interceptorRejection) {
      return NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status })
    }
    return respondWithStaffRouteError(err, 'assisted_selling.errors.unexpected', 'assisted_selling.thread.assign')
  }
}

const errorSchema = z.object({ error: z.string(), code: z.string().optional() }).passthrough()

export const openApi: OpenApiRouteDoc = {
  tag: 'Assisted Selling',
  summary: 'Assign a selling conversation',
  pathParams: z.object({ id: z.string().uuid() }),
  methods: {
    POST: {
      summary: 'Assign a selling conversation',
      description:
        "Sets `assigned_actor_id`, optimistic-locked on the thread `updatedAt`. The version is required: `updatedAt` in the body or the optimistic-lock header. `actorId` omitted assigns the caller; another user must be a live staff user of the tenant holding assisted_selling.threads.participate in the thread organization. Allowed on a closed thread.",
      requestBody: { contentType: 'application/json', schema: assistedSellingThreadAssignRequestSchema },
      responses: [
        {
          status: 200,
          description: 'Assign a selling conversation: result',
          schema: z.object({
            ok: z.literal(true),
            result: z.object({ threadId: z.string().uuid(), assignedActorId: z.string().uuid(), updatedAt: z.string() }),
          }),
        },
      ],
      errors: [
        { status: 400, description: 'invalid_thread_id, version_required, invalid_assignee or an invalid body', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Missing assisted_selling.threads.participate in the thread organization', schema: errorSchema },
        { status: 404, description: "thread_not_found: unknown, erased or outside the caller's organizations", schema: errorSchema },
        { status: 409, description: 'The thread changed since the given version', schema: errorSchema },
        { status: 422, description: 'organization_selection_invalid', schema: errorSchema },
        { status: 503, description: 'organization_scope_unavailable', schema: errorSchema },
      ],
    },
  },
}
