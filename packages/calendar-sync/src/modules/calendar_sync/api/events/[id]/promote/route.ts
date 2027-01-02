import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import { getAuthFromRequest, type AuthContext } from '@open-mercato/shared/lib/auth/server'
import { isSuperAdminAuth } from '@open-mercato/shared/lib/auth/superAdmin'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import type { CommandBus } from '@open-mercato/shared/lib/commands'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import {
  assertExplicitBodyScopeMatches,
  buildCrudErrorResponse,
  buildScopedCommandContext,
  createScopeTranslate,
  normalizeScopeId,
  resolveAuthorizedSingleOrgScope,
} from '../../../../lib/authorizedOrgScope'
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
  const translate = createScopeTranslate(await resolveTranslations())
  try {
    const auth = context?.auth ?? await getAuthFromRequest(req)
    const userId = normalizeScopeId(auth?.sub)
    if (!auth || !userId || (!isSuperAdminAuth(auth) && !normalizeScopeId(auth.tenantId))) {
      throw new CrudHttpError(401, { error: translate('calendar_sync.errors.unauthorized', 'Unauthorized') })
    }

    const resolvedParams = await Promise.resolve(context.params)
    const parsedParams = paramsSchema.safeParse(resolvedParams)
    if (!parsedParams.success) {
      return NextResponse.json({ error: translate('calendar_sync.errors.invalidEvent', 'Invalid event id') }, { status: 400 })
    }

    let body: unknown = {}
    try {
      const text = await req.text()
      if (text.trim()) {
        const parsedJson = JSON.parse(text)
        if (!parsedJson || typeof parsedJson !== 'object' || Array.isArray(parsedJson)) {
          return NextResponse.json({ error: translate('calendar_sync.errors.invalidBody', 'Invalid JSON body') }, { status: 400 })
        }
        body = parsedJson
      }
    } catch {
      return NextResponse.json({ error: translate('calendar_sync.errors.invalidBody', 'Invalid JSON body') }, { status: 400 })
    }

    const container = await createRequestContainer()
    const scope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
    const resolved = await resolveAuthorizedSingleOrgScope({
      container,
      scope,
      auth,
      request: req,
      translate,
    })
    const { tenantId, organizationId } = resolved
    assertExplicitBodyScopeMatches(body, { organizationId, tenantId }, translate)

    const parsedBody = calendarExternalEventPromoteSchema.safeParse({
      ...(body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {}),
      externalEventId: parsedParams.data.id,
    })
    if (!parsedBody.success) {
      return NextResponse.json(
        { error: translate('calendar_sync.errors.validation', 'Validation failed'), details: parsedBody.error.flatten() },
        { status: 400 },
      )
    }

    const scopedCtx = buildScopedCommandContext({ container, resolved, request: req })
    const guardOutcome = await runRouteMutationGuards({
      container,
      req,
      auth: {
        userId,
        tenantId,
        organizationId,
        organizationScope: scopedCtx.organizationScope,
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
        { error: translate('calendar_sync.errors.validation', 'Validation failed'), details: guardedBody.error.flatten() },
        { status: 400 },
      )
    }

    const commandBus = container.resolve<CommandBus>('commandBus')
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
      ctx: scopedCtx,
    })
    await guardOutcome.runAfterSuccess()
    return NextResponse.json({ interactionId: result.interactionId, created: result.created }, { status: 200 })
  } catch (err) {
    const rejection = getCommandInterceptorHttpRejection(err)
    if (rejection) return NextResponse.json(rejection.body, { status: rejection.status })
    if (isCrudHttpError(err)) return buildCrudErrorResponse(err)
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
