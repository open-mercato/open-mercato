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
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import {
  assertExplicitBodyScopeMatches,
  buildCrudErrorResponse,
  buildScopedCommandContext,
  createScopeTranslate,
  normalizeScopeId,
  resolveAuthorizedSingleOrgScope,
} from '../../lib/authorizedOrgScope'
import { CalendarSyncSettings } from '../../data/entities'
import { calendarSyncSettingsUpdateSchema } from '../../data/validators'
import { DEFAULT_CALENDAR_SYNC_SETTINGS } from '../../commands/settings'
import { listCalendarProviderCatalog } from '../../lib/provider-catalog'
import '../../commands/settings'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['calendar_sync.configure'] },
  PUT: { requireAuth: true, requireFeatures: ['calendar_sync.configure'] },
}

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
    const { tenantId, organizationId } = await resolveAuthorizedSingleOrgScope({
      container,
      scope,
      auth,
      request: req,
      translate,
    })
    const em = (container.resolve('em') as EntityManager).fork()
    const row = await em.findOne(CalendarSyncSettings, {
      tenantId,
      organizationId,
      deletedAt: null,
    })

    const catalog = await listCalendarProviderCatalog({
      container,
      tenantId,
      organizationId,
      checkUserConnectPermission: false,
    })
    const providerStatuses = catalog.map((item) => ({
      providerKey: item.providerKey,
      suiteLabelKey: item.suiteLabelKey,
      labelKey: item.labelKey,
      integrationId: item.integrationId,
      configured: item.availability === 'ready',
    }))

    if (!row) {
      return NextResponse.json({
        ...DEFAULT_CALENDAR_SYNC_SETTINGS,
        updatedAt: null,
        providerStatuses,
      })
    }
    return NextResponse.json({
      id: row.id,
      autoCreateEnabled: row.autoCreateEnabled,
      autoCreateExcludedDomains: row.autoCreateExcludedDomains,
      autoCreateMaxAttendees: row.autoCreateMaxAttendees,
      updatedAt: row.updatedAt.toISOString(),
      providerStatuses,
    })
  } catch (err) {
    if (isCrudHttpError(err)) return buildCrudErrorResponse(err)
    reportCalendarRouteError(err, 'calendar_sync.loadSettingsFailed')
    return NextResponse.json({ error: translate('calendar_sync.errors.loadSettingsFailed', 'Failed to load calendar sync organization settings.') }, { status: 500 })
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
    const parsed = calendarSyncSettingsUpdateSchema.parse(rawBody)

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
        resourceKind: 'calendar_sync.settings',
        resourceId: organizationId,
        operation: 'update',
        mutationPayload: parsed as Record<string, unknown>,
      },
    })
    if (!guardResult.ok) {
      throw new CrudHttpError(guardResult.errorStatus, guardResult.errorBody)
    }

    const input = calendarSyncSettingsUpdateSchema.parse({ ...parsed, ...guardResult.modifiedPayload })
    const commandBus = container.resolve<CommandBus>('commandBus')
    const { result } = await commandBus.execute<
      typeof input,
      {
        id: string
        autoCreateEnabled: boolean
        autoCreateExcludedDomains: string[]
        autoCreateMaxAttendees: number
        updatedAt: string
        turnedAutoCreateOn: boolean
      }
    >('calendar_sync.settings.update', {
      input,
      ctx: scopedCtx,
    })

    await guardResult.runAfterSuccess()

    return NextResponse.json({
      id: result.id,
      autoCreateEnabled: result.autoCreateEnabled,
      autoCreateExcludedDomains: result.autoCreateExcludedDomains,
      autoCreateMaxAttendees: result.autoCreateMaxAttendees,
      updatedAt: result.updatedAt,
      resyncHint: result.turnedAutoCreateOn,
    })
  } catch (err) {
    const rejection = getCommandInterceptorHttpRejection(err)
    if (rejection) return NextResponse.json(rejection.body, { status: rejection.status })
    if (isCrudHttpError(err)) return buildCrudErrorResponse(err)
    if (err instanceof z.ZodError) {
      return NextResponse.json({ error: translate('calendar_sync.errors.validation', 'Validation failed'), details: err.issues }, { status: 400 })
    }
    reportCalendarRouteError(err, 'calendar_sync.saveSettingsFailed')
    return NextResponse.json({ error: translate('calendar_sync.errors.saveSettingsFailed', 'Failed to save calendar sync settings') }, { status: 500 })
  }
}

const settingsResponseSchema = z.object({
  id: z.string().uuid().optional(),
  autoCreateEnabled: z.boolean(),
  autoCreateExcludedDomains: z.array(z.string()),
  autoCreateMaxAttendees: z.number().int(),
  updatedAt: z.string().nullable(),
  resyncHint: z.boolean().optional(),
  providerStatuses: z.array(
    z.object({
      providerKey: z.string(),
      suiteLabelKey: z.string(),
      labelKey: z.string(),
      integrationId: z.string(),
      configured: z.boolean(),
    }),
  ).optional(),
})

export const openApi = {
  tags: ['Calendar Sync'],
  summary: 'Read and update organization calendar sync settings',
  methods: {
    GET: {
      summary: 'Get organization calendar sync settings',
      responses: [{ status: 200, description: 'Organization settings', schema: settingsResponseSchema }],
    },
    PUT: {
      summary: 'Update organization calendar sync settings',
      requestBody: { contentType: 'application/json', schema: calendarSyncSettingsUpdateSchema },
      responses: [{ status: 200, description: 'Updated organization settings', schema: settingsResponseSchema }],
    },
  },
}
