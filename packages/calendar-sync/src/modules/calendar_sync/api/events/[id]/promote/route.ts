import { NextResponse } from 'next/server'
import { z } from 'zod'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { runMutationGuards } from '@open-mercato/shared/lib/crud/mutation-guard-registry'
import type { CommandBus } from '@open-mercato/shared/lib/commands'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { calendarExternalEventPromoteSchema } from '../../../../data/validators'
import '../../../../commands/promote'

export const metadata = {
  POST: {
    requireAuth: true,
    requireFeatures: ['calendar_sync.view', 'customers.interactions.manage'],
  },
}

const paramsSchema = z.object({
  id: z.string().uuid(),
})

export async function POST(
  req: Request,
  context: { params: Promise<{ id: string }> | { id: string } },
) {
  const auth = await getAuthFromRequest(req)
  if (!auth?.sub || !auth.tenantId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const resolvedParams = await Promise.resolve(context.params)
  const parsedParams = paramsSchema.safeParse(resolvedParams)
  if (!parsedParams.success) {
    return NextResponse.json({ error: 'Invalid event id' }, { status: 400 })
  }

  let body: unknown = {}
  try {
    const text = await req.text()
    if (text.trim()) body = JSON.parse(text)
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
  }

  const parsedBody = calendarExternalEventPromoteSchema.safeParse({
    ...(body && typeof body === 'object' ? (body as Record<string, unknown>) : {}),
    externalEventId: parsedParams.data.id,
  })
  if (!parsedBody.success) {
    return NextResponse.json(
      { error: 'Validation failed', details: parsedBody.error.flatten() },
      { status: 400 },
    )
  }

  const container = await createRequestContainer()
  const scope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
  const organizationId = scope.selectedId ?? auth.orgId ?? null
  if (!organizationId) {
    return NextResponse.json({ error: 'Organization scope is required' }, { status: 400 })
  }

  const guardOutcome = await runMutationGuards({
    container,
    tenantId: auth.tenantId,
    organizationId,
    userId: auth.sub,
    resourceKind: 'calendar_sync.external_event',
    resourceId: parsedParams.data.id,
    operation: 'create',
    requestMethod: 'POST',
    requestHeaders: req.headers,
    mutationPayload: parsedBody.data as Record<string, unknown>,
  })
  if (!guardOutcome.ok) {
    return NextResponse.json(guardOutcome.body ?? { error: 'Blocked by mutation guard' }, {
      status: guardOutcome.status ?? 422,
    })
  }

  const commandBus = container.resolve<CommandBus>('commandBus')
  try {
    const { result } = await commandBus.execute<
      { externalEventId: string; entityId?: string; confirmSharePrivate?: boolean },
      { interactionId: string; created: boolean }
    >('calendar_sync.external_event.promote', {
      input: {
        externalEventId: parsedParams.data.id,
        entityId: parsedBody.data.entityId,
        confirmSharePrivate: parsedBody.data.confirmSharePrivate,
      },
      ctx: {
        container,
        auth,
        organizationScope: scope,
        selectedOrganizationId: organizationId,
        organizationIds: scope.filterIds ?? [organizationId],
        request: req,
      },
    })
    return NextResponse.json(result, { status: 200 })
  } catch (err) {
    if (err instanceof CrudHttpError) {
      return NextResponse.json(err.body, { status: err.status })
    }
    throw err
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Calendar Sync',
  summary: 'Promote an external calendar event to a CRM meeting interaction',
  methods: {
    POST: {
      summary: 'Promote an external calendar event',
      pathParams: paramsSchema,
      requestBody: { contentType: 'application/json', schema: calendarExternalEventPromoteSchema },
      responses: [
        {
          status: 200,
          description: 'Promoted interaction reference',
          schema: z.object({ interactionId: z.string().uuid(), created: z.boolean() }),
        },
        { status: 403, description: 'Event details are hidden' },
        { status: 409, description: 'Cannot promote (kind_not_promotable, confirmation_required, no_person)' },
      ],
    },
  },
}
