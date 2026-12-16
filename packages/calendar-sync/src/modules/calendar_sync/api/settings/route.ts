import { reportCalendarRouteError } from '../../lib/route-errors'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { calendarOrganizationId } from '../../lib/organization'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { getAuthFromRequest, type AuthContext } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { crudHttpErrorResponse } from '@open-mercato/shared/lib/crud/http-error-response'
import type { CommandBus } from '@open-mercato/shared/lib/commands'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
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
  try {
    const auth = context?.auth ?? await getAuthFromRequest(req)
    if (!auth?.tenantId || !auth.sub) {
      throw new CrudHttpError(401, { error: (await resolveTranslations()).t('calendar_sync.errors.unauthorized') })
    }
    const container = await createRequestContainer()
    const scope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
    const organizationId = calendarOrganizationId(scope, auth)
    if (!organizationId) {
      throw new CrudHttpError(400, { error: (await resolveTranslations()).t('calendar_sync.errors.organizationRequired') })
    }
    const em = (container.resolve('em') as EntityManager).fork()
    const row = await em.findOne(CalendarSyncSettings, {
      tenantId: auth.tenantId,
      organizationId,
      deletedAt: null,
    })

    const catalog = await listCalendarProviderCatalog({
      container,
      tenantId: auth.tenantId,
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
    if (isCrudHttpError(err)) return crudHttpErrorResponse(err)
    reportCalendarRouteError(err, 'calendar_sync.loadSettingsFailed')
    return NextResponse.json({ error: (await resolveTranslations()).t('calendar_sync.errors.loadSettingsFailed') }, { status: 500 })
  }
}

export async function PUT(req: Request, context?: { auth?: AuthContext }) {
  try {
    const auth = context?.auth ?? await getAuthFromRequest(req)
    if (!auth?.tenantId || !auth.sub) {
      throw new CrudHttpError(401, { error: (await resolveTranslations()).t('calendar_sync.errors.unauthorized') })
    }
    const parsed = calendarSyncSettingsUpdateSchema.parse(await req.json())
    const container = await createRequestContainer()
    const scope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
    const organizationId = calendarOrganizationId(scope, auth)
    if (!organizationId) {
      throw new CrudHttpError(400, { error: (await resolveTranslations()).t('calendar_sync.errors.organizationRequired') })
    }

    const guardResult = await runRouteMutationGuards({
      container,
      req,
      auth: {
        userId: auth.sub,
        tenantId: auth.tenantId,
        organizationId,
        organizationScope: scope,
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
      ctx: {
        container,
        auth,
        organizationScope: scope,
        selectedOrganizationId: organizationId,
        organizationIds: scope.filterIds ?? null,
        request: req,
      },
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
    if (isCrudHttpError(err)) return crudHttpErrorResponse(err)
    if (err instanceof z.ZodError) {
      return NextResponse.json({ error: (await resolveTranslations()).t('calendar_sync.errors.validation'), details: err.issues }, { status: 400 })
    }
    reportCalendarRouteError(err, 'calendar_sync.saveSettingsFailed')
    return NextResponse.json({ error: (await resolveTranslations()).t('calendar_sync.errors.saveSettingsFailed') }, { status: 500 })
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
