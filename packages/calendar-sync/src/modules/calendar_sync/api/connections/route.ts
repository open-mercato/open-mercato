import { reportCalendarRouteError } from '../../lib/route-errors'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { getAuthFromRequest, type AuthContext } from '@open-mercato/shared/lib/auth/server'
import { isSuperAdminAuth } from '@open-mercato/shared/lib/auth/superAdmin'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { CommandBus } from '@open-mercato/shared/lib/commands'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { isAutomaticSyncAvailable } from '@open-mercato/core/modules/communication_channels/lib/automatic-sync'
import type { IntegrationLogService } from '@open-mercato/core/modules/integrations/lib/log-service'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import {
  assertExplicitBodyScopeMatches,
  buildCrudErrorResponse,
  buildScopedCommandContext,
  createScopeTranslate,
  normalizeScopeId,
  resolveAuthorizedMultiOrgScope,
  resolveAuthorizedSingleOrgScope,
  throwIfSelectionRejected,
} from '../../lib/authorizedOrgScope'
import { readConnectionCounts } from '../../lib/connection-counts'
import { CalendarConnection } from '../../data/entities'
import { calendarConnectionUpdateSchema } from '../../data/validators'
import { readChannelRowsByIds } from '../../lib/channel-reader'
import { getCalendarProviderAdapter } from '../../lib/provider'
import { isCalendarProviderAvailable } from '../../lib/provider-catalog'
import '../../commands/connection'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['calendar_sync.connect'] },
  PUT: { requireAuth: true, requireFeatures: ['calendar_sync.connect'] },
}

const listQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(50),
  scope: z.literal('organization').optional(),
})

export async function GET(req: Request, context?: { auth?: AuthContext }) {
  const translate = createScopeTranslate(await resolveTranslations())
  try {
    const auth = context?.auth ?? await getAuthFromRequest(req)
    const userId = normalizeScopeId(auth?.sub)
    if (!auth || !userId || (!isSuperAdminAuth(auth) && !normalizeScopeId(auth.tenantId))) {
      throw new CrudHttpError(401, { error: translate('calendar_sync.errors.unauthorized', 'Unauthorized') })
    }
    const container = await createRequestContainer()
    const scope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
    throwIfSelectionRejected(scope, req, translate)
    const url = new URL(req.url)
    const query = listQuerySchema.parse(Object.fromEntries(url.searchParams))

    let tenantId: string
    let selectedOrganizationId: string | null
    let organizationIds: string[] | null

    if (query.scope === 'organization') {
      const resolved = await resolveAuthorizedSingleOrgScope({
        container,
        scope,
        auth,
        request: req,
        translate,
      })
      tenantId = resolved.tenantId
      selectedOrganizationId = resolved.organizationId
      organizationIds = [resolved.organizationId]
    } else {
      const resolved = resolveAuthorizedMultiOrgScope({
        scope,
        auth,
        request: req,
        translate,
        emptyScopeBehavior: 'empty',
      })
      if (resolved.isEmpty) {
        return NextResponse.json({
          items: [],
          total: 0,
          page: query.page,
          pageSize: query.pageSize,
          selectedOrganizationId: null,
          automaticSyncAvailable: isAutomaticSyncAvailable(container as never),
        })
      }
      tenantId = resolved.tenantId
      selectedOrganizationId = resolved.selectedOrganizationId
      organizationIds = resolved.organizationIds
    }

    const em = (container.resolve('em') as EntityManager).fork()

    const where: Record<string, unknown> = {
      tenantId,
      userId,
      deletedAt: null,
    }
    if (organizationIds !== null) {
      where.organizationId = { $in: organizationIds }
    } else {
      where.organizationId = { $ne: null }
    }

    const [connections, total] = await em.findAndCount(
      CalendarConnection,
      where,
      {
        orderBy: { createdAt: 'ASC' },
        limit: query.pageSize,
        offset: (query.page - 1) * query.pageSize,
      },
    )

    const channels = await readChannelRowsByIds(
      em,
      connections.map((c) => c.channelId),
      tenantId,
    )

    let logService: IntegrationLogService | undefined
    try {
      logService = container.resolve<IntegrationLogService>('integrationLogService')
    } catch {
      logService = undefined
    }

    const counts = await readConnectionCounts(em, logService, tenantId, connections)
    const availabilityCache = new Map<string, boolean>()
    const items = await Promise.all(connections.map(async (conn) => {
      const adapter = getCalendarProviderAdapter(conn.providerKey)
      const channel = channels.get(conn.channelId)
      const notificationsActive = channel?.channelState?.pushStatus === 'active'
      const availKey = `${conn.providerKey}:${conn.organizationId ?? ''}`
      let providerAvailable = availabilityCache.get(availKey)
      if (providerAvailable === undefined) {
        providerAvailable = await isCalendarProviderAvailable(container, conn.providerKey, {
          tenantId,
          organizationId: conn.organizationId ?? selectedOrganizationId ?? null,
          organizationIds: organizationIds ?? undefined,
        })
        availabilityCache.set(availKey, providerAvailable)
      }
      const providerLabelKey = adapter?.labelKey ?? `calendar_sync.providers.${conn.providerKey}`
      return {
        id: conn.id,
        channelId: conn.channelId,
        providerKey: conn.providerKey,
        providerLabelKey,
        providerSuiteLabelKey: adapter?.suiteLabelKey ?? providerLabelKey,
        providerIcon: adapter?.icon ?? null,
        conference: adapter?.capabilities.conference ?? null,
        providerAvailable,
        accountIdentifier: channel?.externalIdentifier ?? null,
        channelUpdatedAt: channel?.updatedAt?.toISOString?.() ?? null,
        externalCalendarId: conn.externalCalendarId,
        status: conn.status,
        shareEventDetails: conn.shareEventDetails,
        importInteractionType: conn.importInteractionType,
        pushDefaultEnabled: conn.pushDefaultEnabled,
        notifyAttendeesDefault: conn.notifyAttendeesDefault,
        lastFullSyncAt: conn.lastFullSyncAt?.toISOString() ?? null,
        lastIncrementalSyncAt: conn.lastIncrementalSyncAt?.toISOString() ?? null,
        lastError: conn.lastError ?? null,
        notificationsActive,
        inboundFailuresSinceFullSync: counts.failures.get(conn.id) ?? 0,
        privacyChangedKeptCount: counts.privacy.get(conn.id) ?? 0,
        updatedAt: conn.settingsUpdatedAt.toISOString(),
      }
    }))

    return NextResponse.json({
      items,
      total,
      page: query.page,
      pageSize: query.pageSize,
      selectedOrganizationId,
      automaticSyncAvailable: isAutomaticSyncAvailable(container as never),
    })
  } catch (err) {
    if (isCrudHttpError(err)) return buildCrudErrorResponse(err)
    if (err instanceof z.ZodError) {
      return NextResponse.json({ error: translate('calendar_sync.errors.validation', 'Validation failed'), details: err.issues }, { status: 400 })
    }
    reportCalendarRouteError(err, 'calendar_sync.loadConnectionsFailed')
    return NextResponse.json({ error: translate('calendar_sync.errors.loadConnectionsFailed', 'Failed to load calendar sync connections.') }, { status: 500 })
  }
}

export async function PUT(req: Request, context?: { auth?: AuthContext }) {
  const translate = createScopeTranslate(await resolveTranslations())
  try {
    const auth = context?.auth ?? await getAuthFromRequest(req)
    const userId = normalizeScopeId(auth?.sub)
    if (!auth || !userId || (!isSuperAdminAuth(auth) && !normalizeScopeId(auth.tenantId))) {
      throw new CrudHttpError(401, { error: translate('calendar_sync.errors.unauthorized', 'Unauthorized') })
    }
    let rawBody: unknown
    try {
      rawBody = await req.json()
    } catch {
      throw new CrudHttpError(400, { error: translate('calendar_sync.errors.invalidBody', 'Invalid JSON body') })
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
    assertExplicitBodyScopeMatches(rawBody, { organizationId, tenantId }, translate)
    const parsed = calendarConnectionUpdateSchema.parse(rawBody)

    const em = (container.resolve('em') as EntityManager).fork()
    const owned = await em.findOne(CalendarConnection, {
      id: parsed.id, tenantId, organizationId, userId, deletedAt: null,
    }, { fields: ['id'] })
    if (!owned) throw new CrudHttpError(404, { error: translate('calendar_sync.errors.connectionNotFound', 'Calendar connection not found') })

    const scopedCtx = buildScopedCommandContext({ container, resolved, request: req })
    const guardResult = await runRouteMutationGuards({
      container,
      req,
      auth: {
        userId,
        tenantId,
        organizationId,
        organizationScope: scopedCtx.organizationScope,
      },
      input: {
        resourceKind: 'calendar_sync.connection',
        resourceId: parsed.id,
        operation: 'update',
        mutationPayload: parsed as Record<string, unknown>,
      },
    })
    if (!guardResult.ok) {
      throw new CrudHttpError(guardResult.errorStatus, guardResult.errorBody)
    }

    const input = calendarConnectionUpdateSchema.parse({ ...parsed, ...guardResult.modifiedPayload, id: parsed.id })
    const commandBus = container.resolve<CommandBus>('commandBus')
    const { result } = await commandBus.execute<
      typeof input,
      { id: string; updatedAt: string }
    >('calendar_sync.connection.update', {
      input,
      ctx: scopedCtx,
    })

    await guardResult.runAfterSuccess()

    return NextResponse.json({ ok: true, id: result.id, updatedAt: result.updatedAt })
  } catch (err) {
    const rejection = getCommandInterceptorHttpRejection(err)
    if (rejection) return NextResponse.json(rejection.body, { status: rejection.status })
    if (isCrudHttpError(err)) return buildCrudErrorResponse(err)
    if (err instanceof z.ZodError) {
      return NextResponse.json({ error: translate('calendar_sync.errors.validation', 'Validation failed'), details: err.issues }, { status: 400 })
    }
    reportCalendarRouteError(err, 'calendar_sync.saveConnectionFailed')
    return NextResponse.json({ error: translate('calendar_sync.errors.saveConnectionFailed', 'Failed to save connection settings') }, { status: 500 })
  }
}

const connectionItemSchema = z.object({
  id: z.string().uuid(),
  channelId: z.string().uuid(),
  providerKey: z.string(),
  providerLabelKey: z.string(),
  providerSuiteLabelKey: z.string().optional(),
  conference: z.object({ key: z.string(), labelKey: z.string() }).nullable(),
  providerIcon: z.string().nullable().optional(),
  providerAvailable: z.boolean().optional(),
  accountIdentifier: z.string().nullable().optional(),
  channelUpdatedAt: z.string().nullable().optional(),
  externalCalendarId: z.string(),
  status: z.enum(['active', 'paused', 'error', 'requires_reauth']),
  shareEventDetails: z.boolean(),
  importInteractionType: z.string(),
  pushDefaultEnabled: z.boolean(),
  notifyAttendeesDefault: z.boolean(),
  lastFullSyncAt: z.string().nullable(),
  lastIncrementalSyncAt: z.string().nullable(),
  lastError: z.string().nullable(),
  notificationsActive: z.boolean(),
  inboundFailuresSinceFullSync: z.number().int(),
  privacyChangedKeptCount: z.number().int(),
  updatedAt: z.string(),
})

export const openApi = {
  tags: ['Calendar Sync'],
  summary: 'List and update the caller calendar sync connections',
  methods: {
    GET: {
      summary: 'List caller calendar connections',
      query: listQuerySchema,
      responses: [
        {
          status: 200,
          description: 'Caller calendar connections',
          schema: z.object({
            items: z.array(connectionItemSchema),
            total: z.number().int(),
            page: z.number().int(),
            pageSize: z.number().int(),
            automaticSyncAvailable: z.boolean(),
          }),
        },
      ],
    },
    PUT: {
      summary: 'Update caller calendar connection settings',
      requestBody: { contentType: 'application/json', schema: calendarConnectionUpdateSchema },
      responses: [
        {
          status: 200,
          description: 'Updated connection settings',
          schema: z.object({ ok: z.boolean(), id: z.string().uuid(), updatedAt: z.string() }),
        },
      ],
    },
  },
}
