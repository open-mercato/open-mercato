import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { assistedSellingMessagePostRequestSchema } from '../../../../data/validators'
import {
  parseThreadIdParam,
  resolveStaffCaller,
  respondWithStaffRouteError,
  type StaffRouteContext,
} from '../../../../lib/staffRoute'
import {
  ASSISTED_SELLING_MESSAGE_POST_FEATURES,
  postMessageCommand,
  type AssistedSellingMessagePostInput,
  type AssistedSellingMessagePostResult,
} from '../../../../commands/messages'
import { resolveThreadForCaller } from '../../../../commands/threads'
import { ASSISTED_SELLING_THREAD_RESOURCE_KIND } from '../../../../commands/shared'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ASSISTED_SELLING_MESSAGE_POST_FEATURES },
}

export async function POST(req: Request, routeCtx?: StaffRouteContext) {
  try {
    const caller = await resolveStaffCaller(req, routeCtx, await createRequestContainer())
    const threadId = await parseThreadIdParam(routeCtx)
    const parsed = assistedSellingMessagePostRequestSchema.parse(await readJsonSafe<unknown>(req, {}))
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
      ? assistedSellingMessagePostRequestSchema.parse({ ...parsed, ...guarded.modifiedPayload })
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
    const { result } = await commandBus.execute<AssistedSellingMessagePostInput, AssistedSellingMessagePostResult>(
      postMessageCommand.id,
      {
        input: {
          ...scope,
          threadId: thread.id,
          body: body.body,
        },
        ctx,
      },
    )

    await guarded.runAfterSuccess()

    return NextResponse.json({ ok: true, result }, { status: 201 })
  } catch (err) {
    const interceptorRejection = getCommandInterceptorHttpRejection(err)
    if (interceptorRejection) {
      return NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status })
    }
    return respondWithStaffRouteError(err, 'assisted_selling.errors.unexpected', 'assisted_selling.message.post')
  }
}

const errorSchema = z.object({ error: z.string(), code: z.string().optional() }).passthrough()

export const openApi: OpenApiRouteDoc = {
  tag: 'Assisted Selling',
  summary: 'Post a staff message',
  pathParams: z.object({ id: z.string().uuid() }),
  methods: {
    POST: {
      summary: 'Post a staff message',
      description:
        "Plain text only (`bodyFormat: text`), 1 to 2000 characters after trimming; a longer body answers 400 with a `too_big` issue. A rep who has not joined, or has left, is joined first under the live-mode check (`joined: true`); a joined rep posts whatever the mode is.",
      requestBody: { contentType: 'application/json', schema: assistedSellingMessagePostRequestSchema },
      responses: [
        {
          status: 201,
          description: 'Post a staff message: result',
          schema: z.object({
            ok: z.literal(true),
            result: z.object({
        threadId: z.string().uuid(),
        messageId: z.string().uuid(),
        participantId: z.string().uuid(),
        joined: z.boolean(),
      }),
          }),
        },
      ],
      errors: [
        { status: 400, description: 'invalid_thread_id, or an invalid body (markdown, empty, longer than 2000 characters)', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Missing assisted_selling.messages.post in the thread organization', schema: errorSchema },
        { status: 404, description: "thread_not_found: unknown, erased or outside the caller's organizations", schema: errorSchema },
        { status: 409, description: 'thread_closed, or assisted_selling_unavailable for a rep who has not joined under mode off', schema: errorSchema },
        { status: 422, description: 'organization_selection_invalid', schema: errorSchema },
        { status: 503, description: 'organization_scope_unavailable', schema: errorSchema },
      ],
    },
  },
}
