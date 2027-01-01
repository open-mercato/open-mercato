import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { assistedSellingThreadLeaveRequestSchema } from '../../../../data/validators'
import {
  parseThreadIdParam,
  resolveStaffCaller,
  respondWithStaffRouteError,
  type StaffRouteContext,
} from '../../../../lib/staffRoute'
import {
  ASSISTED_SELLING_THREAD_PARTICIPATE_FEATURES,
  leaveThreadCommand,
  resolveThreadForCaller,
  type AssistedSellingThreadActionInput,
  type AssistedSellingThreadLeaveResult,
} from '../../../../commands/threads'
import { ASSISTED_SELLING_THREAD_RESOURCE_KIND } from '../../../../commands/shared'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ASSISTED_SELLING_THREAD_PARTICIPATE_FEATURES },
}

export async function POST(req: Request, routeCtx?: StaffRouteContext) {
  try {
    const caller = await resolveStaffCaller(req, routeCtx, await createRequestContainer())
    const threadId = await parseThreadIdParam(routeCtx)
    const parsed = assistedSellingThreadLeaveRequestSchema.parse(await readJsonSafe<unknown>(req, {}))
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
      ? assistedSellingThreadLeaveRequestSchema.parse({ ...parsed, ...guarded.modifiedPayload })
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
    const { result } = await commandBus.execute<AssistedSellingThreadActionInput, AssistedSellingThreadLeaveResult>(
      leaveThreadCommand.id,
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
    return respondWithStaffRouteError(err, 'assisted_selling.errors.unexpected', 'assisted_selling.thread.leave')
  }
}

const errorSchema = z.object({ error: z.string(), code: z.string().optional() }).passthrough()

export const openApi: OpenApiRouteDoc = {
  tag: 'Assisted Selling',
  summary: 'Leave a selling conversation',
  pathParams: z.object({ id: z.string().uuid() }),
  methods: {
    POST: {
      summary: 'Leave a selling conversation',
      description:
        "Sets `leftAt` on the caller participant and moves the thread `updatedAt`. A caller who is not a joined participant answers `alreadyLeft: true`. Allowed on a closed thread; the assignee is unchanged.",
      requestBody: { contentType: 'application/json', schema: assistedSellingThreadLeaveRequestSchema },
      responses: [
        {
          status: 200,
          description: 'Leave a selling conversation: result',
          schema: z.object({
            ok: z.literal(true),
            result: z.object({ threadId: z.string().uuid(), alreadyLeft: z.boolean() }),
          }),
        },
      ],
      errors: [
        { status: 400, description: 'invalid_thread_id, or a non-empty body', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Missing assisted_selling.threads.participate in the thread organization', schema: errorSchema },
        { status: 404, description: "thread_not_found: unknown, erased or outside the caller's organizations", schema: errorSchema },
        { status: 422, description: 'organization_selection_invalid', schema: errorSchema },
        { status: 503, description: 'organization_scope_unavailable', schema: errorSchema },
      ],
    },
  },
}
