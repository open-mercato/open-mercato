import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { resolveSingleOrganizationIdOrDeny } from '@open-mercato/core/modules/directory/utils/organizationScopeFilter'
import { resolveDocumentLogoUrl } from '@open-mercato/core/modules/directory/lib/documentLogo'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { serializeOperationMetadata } from '@open-mercato/shared/lib/commands/operationMetadata'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { badRequest, CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  quoteCustomerSettingsSaveSchema,
  quoteCustomerSettingsUpdateSchema,
  quoteViewTrackingModeSchema,
} from '../../../data/validators'
import {
  QUOTE_CUSTOMER_SETTINGS_COMMAND_ID,
  QUOTE_CUSTOMER_SETTINGS_RESOURCE_KIND,
  type QuoteCustomerSettingsSaveResult,
} from '../../../commands/settings'
import { loadQuoteCustomerSettings, type EffectiveQuoteCustomerSettings } from '../../../lib/quoteViewTracking'
import { enqueueQuoteViewPurge, registerQuoteViewRetentionSchedule } from '../../../lib/quoteViewRetention'

const logger = createLogger('sales')

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['sales.settings.manage'] },
  PUT: { requireAuth: true, requireFeatures: ['sales.settings.manage'] },
}

type QuoteCustomerSettingsResponse = {
  trackingMode: 'off' | 'notice' | 'consent'
  retentionDays: number
  privacyPolicyUrl: string | null
  portalLinksEnabled: boolean
  updatedAt: string | null
  documentLogo: { qualifies: boolean }
}

type QuoteCustomerSettingsRouteContext = { auth?: AuthContext | null }

async function resolveContext(req: Request, routeContext: QuoteCustomerSettingsRouteContext | undefined) {
  const container = await createRequestContainer()
  const auth = routeContext?.auth ?? null
  const { translate } = await resolveTranslations()
  if (!auth || !auth.tenantId) {
    throw new CrudHttpError(401, { error: translate('sales.settings.errors.unauthorized', 'Unauthorized') })
  }
  const scope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
  const organizationId = resolveSingleOrganizationIdOrDeny(scope, auth) ?? null
  if (!organizationId) {
    throw badRequest(translate('sales.settings.errors.organization_required', 'Organization context is required'))
  }
  const ctx: CommandRuntimeContext = {
    container,
    auth,
    organizationScope: scope,
    selectedOrganizationId: organizationId,
    organizationIds: scope?.filterIds ?? (auth.orgId ? [auth.orgId] : null),
    request: req,
  }
  const em = container.resolve('em') as EntityManager
  return { ctx, em, translate, tenantId: auth.tenantId, organizationId }
}

async function documentLogoQualifies(em: EntityManager, tenantId: string, organizationId: string): Promise<boolean> {
  const logoUrl = await resolveDocumentLogoUrl(em, organizationId, { tenantId })
  return logoUrl !== null
}

function toResponseValues(
  settings: EffectiveQuoteCustomerSettings,
): Omit<QuoteCustomerSettingsResponse, 'documentLogo'> {
  return {
    trackingMode: settings.trackingMode,
    retentionDays: settings.retentionDays,
    privacyPolicyUrl: settings.privacyPolicyUrl,
    portalLinksEnabled: settings.portalLinksEnabled,
    updatedAt: settings.updatedAt ? settings.updatedAt.toISOString() : null,
  }
}

function translateValidationError(
  error: z.ZodError,
  translate: (key: string, fallback?: string) => string,
): CrudHttpError {
  const fieldErrors: Record<string, string> = {}
  for (const issue of error.issues) {
    const field = issue.path.map(String).join('.') || 'form'
    const message = issue.message.startsWith('sales.')
      ? translate(issue.message, translate('sales.settings.quoteCustomer.errors.invalid', 'Invalid value'))
      : translate('sales.settings.quoteCustomer.errors.invalid', 'Invalid value')
    if (!fieldErrors[field]) fieldErrors[field] = message
  }
  return new CrudHttpError(400, {
    error: translate('sales.settings.quoteCustomer.errors.validation', 'Please correct the highlighted fields.'),
    fieldErrors,
  })
}

export async function GET(req: Request, routeContext?: QuoteCustomerSettingsRouteContext) {
  try {
    const { em, tenantId, organizationId } = await resolveContext(req, routeContext)
    const settings = toResponseValues(await loadQuoteCustomerSettings(em, { tenantId, organizationId }))
    const body: QuoteCustomerSettingsResponse = {
      ...settings,
      documentLogo: { qualifies: await documentLogoQualifies(em, tenantId, organizationId) },
    }
    return NextResponse.json(body)
  } catch (err) {
    if (isCrudHttpError(err)) return NextResponse.json(err.body, { status: err.status, headers: err.headers })
    const { translate } = await resolveTranslations()
    logger.error('sales.settings.quote-customer.get failed', { err })
    getTelemetryRuntime()?.reportError(err, { module: 'sales', code: 'sales.quote_customer_settings_load_failed' })
    return NextResponse.json(
      { error: translate('sales.settings.quoteCustomer.errors.loadFailed', 'Failed to load quote customer settings') },
      { status: 500 },
    )
  }
}

export async function PUT(req: Request, routeContext?: QuoteCustomerSettingsRouteContext) {
  try {
    const { ctx, em, translate, tenantId, organizationId } = await resolveContext(req, routeContext)
    const payload = (await readJsonSafe<Record<string, unknown>>(req, {})) ?? {}
    const initial = quoteCustomerSettingsUpdateSchema.safeParse(payload)
    if (!initial.success) throw translateValidationError(initial.error, translate)
    let parsed = initial.data

    const guardResult = await runRouteMutationGuards({
      container: ctx.container,
      req,
      auth: { tenantId, organizationId, userId: ctx.auth!.sub },
      input: {
        resourceKind: 'sales.settings',
        resourceId: organizationId,
        operation: 'update',
        mutationPayload: parsed,
      },
    })
    if (!guardResult.ok) return guardResult.response
    if (guardResult.modifiedPayload) {
      const modified = quoteCustomerSettingsUpdateSchema.safeParse({ ...parsed, ...guardResult.modifiedPayload })
      if (!modified.success) throw translateValidationError(modified.error, translate)
      parsed = modified.data
    }

    const commandInput = quoteCustomerSettingsSaveSchema.parse({ ...parsed, tenantId, organizationId })
    const commandBus = ctx.container.resolve('commandBus') as CommandBus
    const { result, logEntry } = await commandBus.execute<typeof commandInput, QuoteCustomerSettingsSaveResult>(
      QUOTE_CUSTOMER_SETTINGS_COMMAND_ID,
      { input: commandInput, ctx },
    )

    await registerQuoteViewRetentionSchedule(ctx.container)
    try {
      await enqueueQuoteViewPurge({ tenantId, organizationId })
    } catch (enqueueError) {
      logger.warn('sales.quote_view.purge_enqueue_failed', { err: enqueueError, organizationId })
      getTelemetryRuntime()?.reportError(enqueueError, { module: 'sales', code: 'sales.quote_view_purge_enqueue_failed' })
    }
    try {
      await guardResult.runAfterSuccess()
    } catch (callbackError) {
      logger.warn('sales.settings.quote-customer.after_success_failed', { err: callbackError })
      getTelemetryRuntime()?.reportError(callbackError, { module: 'sales', code: 'sales.quote_customer_settings_after_success_failed' })
    }

    const saved = result ?? toResponseValues(await loadQuoteCustomerSettings(em, { tenantId, organizationId }))
    const body: QuoteCustomerSettingsResponse = {
      trackingMode: saved.trackingMode,
      retentionDays: saved.retentionDays,
      privacyPolicyUrl: saved.privacyPolicyUrl,
      portalLinksEnabled: saved.portalLinksEnabled,
      updatedAt: saved.updatedAt,
      documentLogo: { qualifies: await documentLogoQualifies(em, tenantId, organizationId) },
    }
    const jsonResponse = NextResponse.json(body)
    if (logEntry?.undoToken && logEntry?.id && logEntry?.commandId) {
      jsonResponse.headers.set(
        'x-om-operation',
        serializeOperationMetadata({
          id: logEntry.id,
          undoToken: logEntry.undoToken,
          commandId: logEntry.commandId,
          actionLabel: logEntry.actionLabel ?? null,
          resourceKind: logEntry.resourceKind ?? QUOTE_CUSTOMER_SETTINGS_RESOURCE_KIND,
          resourceId: logEntry.resourceId ?? organizationId,
          executedAt: logEntry.createdAt instanceof Date
            ? logEntry.createdAt.toISOString()
            : typeof logEntry.createdAt === 'string'
              ? logEntry.createdAt
              : new Date().toISOString(),
        }),
      )
    }
    return jsonResponse
  } catch (err) {
    if (isCrudHttpError(err)) return NextResponse.json(err.body, { status: err.status, headers: err.headers })
    const interceptorRejection = getCommandInterceptorHttpRejection(err)
    if (interceptorRejection) {
      return NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status })
    }
    const { translate } = await resolveTranslations()
    logger.error('sales.settings.quote-customer.put failed', { err })
    getTelemetryRuntime()?.reportError(err, { module: 'sales', code: 'sales.quote_customer_settings_save_failed' })
    return NextResponse.json(
      { error: translate('sales.settings.quoteCustomer.errors.saveFailed', 'Failed to save quote customer settings') },
      { status: 500 },
    )
  }
}

const settingsResponseSchema = z.object({
  trackingMode: quoteViewTrackingModeSchema,
  retentionDays: z.number().int(),
  privacyPolicyUrl: z.string().nullable(),
  portalLinksEnabled: z.boolean(),
  updatedAt: z.string().nullable(),
  documentLogo: z.object({ qualifies: z.boolean() }),
})

const errorSchema = z.object({
  error: z.string(),
  fieldErrors: z.record(z.string(), z.string()).optional(),
})

export const openApi: OpenApiRouteDoc = {
  tag: 'Sales',
  summary: 'Quote customer experience settings',
  methods: {
    GET: {
      summary: 'Get quote view tracking and quote customer settings',
      responses: [
        { status: 200, description: 'Current settings (defaults when none saved)', schema: settingsResponseSchema },
        { status: 400, description: 'No concrete organization selected', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Forbidden', schema: errorSchema },
        { status: 500, description: 'The settings could not be loaded', schema: errorSchema },
      ],
    },
    PUT: {
      summary: 'Update quote view tracking and quote customer settings',
      description:
        'Changing trackingMode, retentionDays or privacyPolicyUrl additionally requires sales.quote_views.manage. Supports optimistic locking.',
      requestBody: { contentType: 'application/json', schema: quoteCustomerSettingsUpdateSchema },
      responses: [
        { status: 200, description: 'Saved settings', schema: settingsResponseSchema },
        { status: 400, description: 'Invalid payload or no concrete organization selected', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Forbidden, or changing tracking fields without sales.quote_views.manage', schema: errorSchema },
        { status: 409, description: 'The settings changed since they were loaded', schema: errorSchema },
        { status: 500, description: 'The settings could not be saved', schema: errorSchema },
      ],
    },
  },
}
