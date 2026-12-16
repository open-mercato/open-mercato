import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest, type AuthContext } from '@open-mercato/shared/lib/auth/server'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { serializeOperationMetadata } from '@open-mercato/shared/lib/commands/operationMetadata'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { resolveSingleOrganizationIdOrDeny } from '@open-mercato/core/modules/directory/utils/organizationScopeFilter'
import { loadSalesSettings } from '../../../commands/settings'
import { recurringSettingsSchema, type RecurringSettingsSaveInput } from '../../../data/validators'

const logger = createLogger('sales')

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['sales.settings.manage'] },
  PUT: { requireAuth: true, requireFeatures: ['sales.settings.manage'] },
}

type HandlerContext = { auth?: AuthContext | null }

async function resolveContext(req: Request, handlerContext: HandlerContext | undefined) {
  const { translate } = await resolveTranslations()
  const auth = handlerContext?.auth ?? (await getAuthFromRequest(req))
  if (!auth?.tenantId || !auth.sub) {
    throw new CrudHttpError(401, { error: translate('sales.settings.errors.unauthorized', 'Unauthorized') })
  }
  const container = await createRequestContainer()
  const organizationScope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
  if (organizationScope.selectionRejected) {
    throw new CrudHttpError(403, { error: translate('sales.documents.errors.forbidden', 'Forbidden') })
  }
  const organizationId = resolveSingleOrganizationIdOrDeny(organizationScope, auth)
  if (!organizationId) {
    throw new CrudHttpError(400, { error: translate('sales.settings.errors.organization_required', 'Organization context is required') })
  }
  const scope = { tenantId: auth.tenantId, organizationId }
  const rbac = container.resolve('rbacService') as RbacService
  if (!(await rbac.userHasAllFeatures(auth.sub, ['sales.settings.manage'], scope))) {
    throw new CrudHttpError(403, { error: translate('sales.documents.errors.forbidden', 'Forbidden') })
  }
  const ctx: CommandRuntimeContext = {
    container, auth, organizationScope, selectedOrganizationId: organizationId,
    organizationIds: organizationScope?.filterIds ?? [organizationId], request: req,
  }
  return { ctx, scope, em: container.resolve('em') as EntityManager }
}

async function handleError(error: unknown) {
  if (isCrudHttpError(error)) return NextResponse.json(error.body, { status: error.status })
  const rejection = getCommandInterceptorHttpRejection(error)
  if (rejection) return NextResponse.json(rejection.body, { status: rejection.status })
  const { translate } = await resolveTranslations()
  if (error instanceof z.ZodError) {
    return NextResponse.json({ error: translate('sales.recurring.settings.errors.invalid', 'Choose how a cancelled recurring order is settled.') }, { status: 400 })
  }
  logger.error('sales.settings.recurring failed', { err: error })
  getTelemetryRuntime()?.reportError(error, { module: 'sales', code: 'sales.recurring_settings_failed' })
  return NextResponse.json({ error: translate('sales.settings.errors.load_failed', 'Failed to load sales settings') }, { status: 500 })
}

export async function GET(req: Request, handlerContext?: HandlerContext) {
  try {
    const { em, scope } = await resolveContext(req, handlerContext)
    const settings = await loadSalesSettings(em, scope)
    return NextResponse.json({
      cancelSettlement: settings?.recurringCancelSettlement ?? 'keep',
      updatedAt: settings?.updatedAt.toISOString() ?? null,
    })
  } catch (error) {
    return handleError(error)
  }
}

export async function PUT(req: Request, handlerContext?: HandlerContext) {
  try {
    const { ctx, scope } = await resolveContext(req, handlerContext)
    const input = recurringSettingsSchema.parse(await readJsonSafe(req, {}))
    const guardResult = await runRouteMutationGuards({
      container: ctx.container, req,
      auth: { ...scope, userId: ctx.auth!.sub },
      input: { resourceKind: 'sales.settings', resourceId: scope.organizationId, operation: 'update', mutationPayload: input },
    })
    if (!guardResult.ok) return guardResult.response
    const guardedInput = recurringSettingsSchema.parse({ ...input, ...(guardResult.modifiedPayload ?? {}) })
    const commandBus = ctx.container.resolve('commandBus') as CommandBus
    const { result, logEntry } = await commandBus.execute<RecurringSettingsSaveInput, { recurringCancelSettlement: string; updatedAt: string }>(
      'sales.settings.recurring.save',
      { input: { ...guardedInput, ...scope }, ctx },
    )
    await guardResult.runAfterSuccess()
    const response = NextResponse.json({ cancelSettlement: result.recurringCancelSettlement, updatedAt: result.updatedAt })
    if (logEntry?.undoToken && logEntry?.id && logEntry?.commandId) {
      response.headers.set('x-om-operation', serializeOperationMetadata({
        id: logEntry.id,
        undoToken: logEntry.undoToken,
        commandId: logEntry.commandId,
        actionLabel: logEntry.actionLabel ?? null,
        resourceKind: logEntry.resourceKind ?? null,
        resourceId: logEntry.resourceId ?? null,
        executedAt: logEntry.createdAt instanceof Date
          ? logEntry.createdAt.toISOString()
          : typeof logEntry.createdAt === 'string'
            ? logEntry.createdAt
            : result.updatedAt,
      }))
    }
    return response
  } catch (error) {
    return handleError(error)
  }
}

const errorSchema = z.object({ error: z.string(), code: z.string().optional() })
const responseSchema = z.object({ cancelSettlement: z.enum(['prorate', 'credit_full', 'keep']), updatedAt: z.string().nullable() })
const errors = [
  { status: 400, description: 'Invalid input or missing organization', schema: errorSchema },
  { status: 401, description: 'Unauthorized', schema: errorSchema },
  { status: 403, description: 'Forbidden', schema: errorSchema },
]

export const openApi: OpenApiRouteDoc = {
  tag: 'Sales', summary: 'Recurring order settings',
  methods: {
    GET: {
      summary: 'Read the default settlement used when a recurring order is cancelled',
      responses: [{ status: 200, description: 'Current settings', schema: responseSchema }, ...errors],
    },
    PUT: {
      summary: 'Update the default settlement used when a recurring order is cancelled',
      requestBody: { contentType: 'application/json', schema: recurringSettingsSchema },
      responses: [
        { status: 200, description: 'Updated settings', schema: responseSchema }, ...errors,
        { status: 409, description: 'Concurrent edit conflict', schema: errorSchema },
        { status: 423, description: 'Record locked', schema: errorSchema },
      ],
    },
  },
}
