import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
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
  type ScopeTranslateFn,
} from '../../../../lib/authorizedOrgScope'
import { CalendarConnection, CalendarEventLink } from '../../../../data/entities'
import { calendarEventLinkUpdateSchema } from '../../../../data/validators'
import { getCalendarProviderAdapter } from '../../../../lib/provider/registry'
import '../../../../commands/event-link'

export const metadata = {
  GET: {
    requireAuth: true,
    requireFeatures: ['calendar_sync.connect', 'customers.interactions.view'],
  },
  PUT: {
    requireAuth: true,
    requireFeatures: ['calendar_sync.connect', 'customers.interactions.manage'],
  },
}

const paramsSchema = z.object({
  interactionId: z.string().uuid(),
})

type CustomerInteractionAccessService = {
  describeForUser(input: {
    interactionId: string
    userId: string
    tenantId: string
    organizationId: string
  }): Promise<{ visible: boolean; baseKind: string | null }>
}

async function authorizeInteractionAccess(
  container: { resolve: <T = unknown>(name: string, opts?: { allowUnregistered?: boolean }) => T },
  input: { interactionId: string; userId: string; tenantId: string; organizationId: string },
  translate: ScopeTranslateFn,
): Promise<NextResponse | null> {
  const access = container.resolve<CustomerInteractionAccessService>('customerInteractionAccess', {
    allowUnregistered: true,
  })
  if (!access) return null

  const described = await access.describeForUser(input)
  if (!described.visible) {
    return NextResponse.json({ error: translate('calendar_sync.errors.interactionNotFound', 'Interaction not found') }, { status: 404 })
  }
  if (described.baseKind !== 'meeting' && described.baseKind !== 'event') {
    return NextResponse.json(
      { error: translate('calendar_sync.errors.kindNotSyncable', 'Only meetings and events can sync to a calendar'), code: 'kind_not_syncable' },
      { status: 409 },
    )
  }
  return null
}

export async function GET(
  req: Request,
  context: { auth?: AuthContext; params: Promise<{ interactionId: string }> | { interactionId: string } },
) {
  const translate = createScopeTranslate(await resolveTranslations())
  try {
    const auth = context?.auth ?? await getAuthFromRequest(req)
    const userId = normalizeScopeId(auth?.sub)
    if (!auth || !userId || (!isSuperAdminAuth(auth) && !normalizeScopeId(auth.tenantId))) {
      throw new CrudHttpError(401, { error: translate('calendar_sync.errors.unauthorized', 'Unauthorized') })
    }

    const container = await createRequestContainer()
    const scope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
    const { tenantId, organizationId } = await resolveAuthorizedSingleOrgScope({
      container,
      scope,
      auth,
      request: req,
      translate,
    })

    const resolvedParams = await Promise.resolve(context.params)
    const parsedParams = paramsSchema.safeParse(resolvedParams)
    if (!parsedParams.success) {
      return NextResponse.json({ error: translate('calendar_sync.errors.invalidInteraction', 'Invalid interaction id') }, { status: 400 })
    }

    const denial = await authorizeInteractionAccess(
      container,
      {
        interactionId: parsedParams.data.interactionId,
        userId,
        tenantId,
        organizationId,
      },
      translate,
    )
    if (denial) return denial

    const em = (container.resolve('em') as EntityManager).fork()
    const userConnections = await em.find(CalendarConnection, {
      tenantId,
      organizationId,
      userId,
      deletedAt: null,
    })

    const links = await em.find(
      CalendarEventLink,
      {
        tenantId,
        organizationId,
        interactionId: parsedParams.data.interactionId,
        deletedAt: null,
        state: { $ne: 'unlinked' },
      },
      { populate: ['connection'] },
    )

    const primary = links.find((l) => l.isPrimary) ?? links.find((l) => l.connection.userId === userId) ?? null
    const defaultConn = userConnections.find((c) => c.status === 'active') ?? userConnections[0] ?? null

    return NextResponse.json({
      connections: userConnections
        .filter((c) => c.status === 'active')
        .map((c) => {
          const adapter = getCalendarProviderAdapter(c.providerKey)
          return {
            id: c.id,
            providerKey: c.providerKey,
            providerLabelKey: adapter?.labelKey ?? `calendar_sync.providers.${c.providerKey}`,
            conference: adapter?.capabilities.conference ?? null,
          }
        }),
      link: primary
        ? {
            id: primary.id,
            connectionId: primary.connection.id,
            origin: primary.origin,
            isPrimary: primary.isPrimary,
            isOrganizer: primary.isOrganizer,
            pushEnabled: primary.pushEnabled,
            conferenceRequested: primary.conferenceRequested,
            conferencePending: primary.conferencePending,
            notifyAttendees: primary.notifyAttendees,
            htmlLink: primary.htmlLink ?? null,
            lastError: primary.lastError ?? null,
            updatedAt: primary.intentUpdatedAt.toISOString(),
          }
        : null,
      defaults: defaultConn
        ? {
            connectionId: defaultConn.id,
            pushDefaultEnabled: defaultConn.pushDefaultEnabled,
            notifyAttendeesDefault: defaultConn.notifyAttendeesDefault,
          }
        : null,
    })
  } catch (err) {
    if (isCrudHttpError(err)) return buildCrudErrorResponse(err)
    throw err
  }
}

export async function PUT(
  req: Request,
  context: { auth?: AuthContext; params: Promise<{ interactionId: string }> | { interactionId: string } },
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
      return NextResponse.json({ error: translate('calendar_sync.errors.invalidInteraction', 'Invalid interaction id') }, { status: 400 })
    }

    let body: unknown
    try {
      body = await req.json()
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

    const parsedBody = calendarEventLinkUpdateSchema.safeParse(body)
    if (!parsedBody.success) {
      return NextResponse.json(
        { error: translate('calendar_sync.errors.validation', 'Validation failed'), details: parsedBody.error.flatten() },
        { status: 400 },
      )
    }

    const denial = await authorizeInteractionAccess(
      container,
      {
        interactionId: parsedParams.data.interactionId,
        userId,
        tenantId,
        organizationId,
      },
      translate,
    )
    if (denial) return denial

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
        resourceKind: 'calendar_sync.event_link',
        resourceId: parsedParams.data.interactionId,
        operation: 'update',
        mutationPayload: { ...parsedBody.data, interactionId: parsedParams.data.interactionId },
      },
    })
    if (!guardOutcome.ok) {
      return guardOutcome.response
    }

    const guardedBody = calendarEventLinkUpdateSchema.safeParse({
      ...parsedBody.data,
      ...guardOutcome.modifiedPayload,
      interactionId: parsedParams.data.interactionId,
    })
    if (!guardedBody.success) {
      return NextResponse.json(
        { error: translate('calendar_sync.errors.validation', 'Validation failed'), details: guardedBody.error.flatten() },
        { status: 400 },
      )
    }

    const input = {
      ...guardedBody.data,
      pushEnabled: parsedBody.data.pushEnabled && guardedBody.data.pushEnabled,
      notifyAttendees: guardedBody.data.notifyAttendees === true
        ? parsedBody.data.notifyAttendees
        : guardedBody.data.notifyAttendees,
    }
    const commandBus = container.resolve<CommandBus>('commandBus')
    const { result } = await commandBus.execute('calendar_sync.event_link.update', {
      input,
      ctx: scopedCtx,
    })
    await guardOutcome.runAfterSuccess()
    return NextResponse.json(result, { status: 200 })
  } catch (err) {
    const rejection = getCommandInterceptorHttpRejection(err)
    if (rejection) return NextResponse.json(rejection.body, { status: rejection.status })
    if (isCrudHttpError(err)) return buildCrudErrorResponse(err)
    throw err
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Calendar Sync',
  summary: 'Read or update calendar sync link intent for a CRM interaction',
  methods: {
    GET: {
      summary: 'Get calendar sync link state and available connections for an interaction',
      pathParams: paramsSchema,
      responses: [
        { status: 200, description: 'Link state and available connections', schema: z.record(z.string(), z.unknown()) },
        { status: 404, description: 'Interaction not found or not visible' },
        { status: 409, description: 'Interaction kind is not syncable' },
      ],
    },
    PUT: {
      summary: 'Update calendar sync push intent for an interaction',
      pathParams: paramsSchema,
      requestBody: { contentType: 'application/json', schema: calendarEventLinkUpdateSchema },
      responses: [
        { status: 200, description: 'Updated link state', schema: z.record(z.string(), z.unknown()) },
        { status: 404, description: 'Interaction not found or not visible' },
        { status: 409, description: 'Conflict or precondition failed' },
      ],
    },
  },
}
