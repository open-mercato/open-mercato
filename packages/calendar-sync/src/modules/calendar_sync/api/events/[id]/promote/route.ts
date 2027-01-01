import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { calendarOrganizationId } from '../../../../lib/organization'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import { getAuthFromRequest, type AuthContext } from '@open-mercato/shared/lib/auth/server'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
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
  context: { auth?: AuthContext; params: Promise<{ id: string }> | { id: string } },
) {
  const auth = context?.auth ?? await getAuthFromRequest(req)
  if (!auth?.sub || !auth.tenantId) {
    return NextResponse.json({ error: (await resolveTranslations()).t('calendar_sync.errors.unauthorized') }, { status: 401 })
  }

  const resolvedParams = await Promise.resolve(context.params)
  const parsedParams = paramsSchema.safeParse(resolvedParams)
  if (!parsedParams.success) {
    return NextResponse.json({ error: (await resolveTranslations()).t('calendar_sync.errors.invalidEvent') }, { status: 400 })
  }

  let body: unknown = {}
  try {
    const text = await req.text()
    if (text.trim()) body = JSON.parse(text)
  } catch {
    return NextResponse.json({ error: (await resolveTranslations()).t('calendar_sync.errors.invalidBody') }, { status: 400 })
  }

  const input: Record<string, unknown> = body && typeof body === 'object' ? { ...body } : {}
  // Older clients sent confirmPrivate. This flag never granted permission to share.
  // Only confirmSharePrivate is an explicit opt-in.
  if (typeof input.confirmPrivate === 'boolean') delete input.confirmPrivate
  const parsedBody = calendarExternalEventPromoteSchema.safeParse({
    ...input,
    externalEventId: parsedParams.data.id,
  })
  if (!parsedBody.success) {
    return NextResponse.json(
      { error: (await resolveTranslations()).t('calendar_sync.errors.validation'), details: parsedBody.error.flatten() },
      { status: 400 },
    )
  }

  const container = await createRequestContainer()
  const scope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
  const organizationId = calendarOrganizationId(scope, auth)
  if (!organizationId) {
    return NextResponse.json({ error: (await resolveTranslations()).t('calendar_sync.errors.organizationRequired') }, { status: 400 })
  }

  const guardOutcome = await runRouteMutationGuards({
    container,
    req,
    auth: {
      userId: auth.sub,
      tenantId: auth.tenantId,
      organizationId,
      organizationScope: scope,
    },
    input: {
      resourceKind: 'calendar_sync.external_event',
      resourceId: parsedParams.data.id,
      operation: 'create',
      mutationPayload: parsedBody.data as Record<string, unknown>,
    },
  })
  if (!guardOutcome.ok) {
    return guardOutcome.response
  }

  const guardedBody = calendarExternalEventPromoteSchema.safeParse({
    ...parsedBody.data,
    ...guardOutcome.modifiedPayload,
    externalEventId: parsedParams.data.id,
  })
  if (!guardedBody.success) {
    return NextResponse.json(
      { error: (await resolveTranslations()).t('calendar_sync.errors.validation'), details: guardedBody.error.flatten() },
      { status: 400 },
    )
  }

  const commandBus = container.resolve<CommandBus>('commandBus')
  try {
    const { result } = await commandBus.execute<
      { externalEventId: string; entityId?: string; confirmSharePrivate?: boolean },
      { interactionId: string; created: boolean }
    >('calendar_sync.external_event.promote', {
      input: {
        ...guardedBody.data,
        confirmSharePrivate: guardedBody.data.confirmSharePrivate === true
          ? parsedBody.data.confirmSharePrivate
          : guardedBody.data.confirmSharePrivate,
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
    await guardOutcome.runAfterSuccess()
    return NextResponse.json({ interactionId: result.interactionId, created: result.created }, { status: 200 })
  } catch (err) {
    const rejection = getCommandInterceptorHttpRejection(err)
    if (rejection) return NextResponse.json(rejection.body, { status: rejection.status })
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
        { status: 403, description: 'Calendar event is hidden' },
        { status: 409, description: 'Cannot promote (kind_not_promotable, confirmation_required, no_person)' },
      ],
    },
  },
}
