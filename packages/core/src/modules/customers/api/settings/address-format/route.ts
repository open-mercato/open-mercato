import { NextResponse } from 'next/server'
import { z } from 'zod'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { isSuperAdminAuth } from '@open-mercato/shared/lib/auth/superAdmin'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import type { EntityManager } from '@mikro-orm/postgresql'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { customerSettingsUpsertSchema, type CustomerSettingsUpsertInput } from '../../../data/validators'
import { loadCustomerSettings } from '../../../commands/settings'
import type { CustomerAddressFormat } from '../../../data/entities'
import { withScopedPayload } from '../../utils'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import {
  assertExplicitBodyScopeMatches,
  buildCrudErrorResponse,
  buildScopedCommandContext,
  normalizeScopeId,
  readExplicitBodyOrganizationId,
  resolveAuthorizedSingleOrgScope,
  type AuthorizedSingleOrgScope,
} from '../../../lib/authorizedOrgScope'

const logger = createLogger('customers')

const SETTINGS_RESOURCE_KIND = 'customers.settings'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['customers.settings.manage'] },
  PUT: { requireAuth: true, requireFeatures: ['customers.settings.manage'] },
}

type SettingsRouteContext = {
  ctx: CommandRuntimeContext
  resolved: AuthorizedSingleOrgScope
  tenantId: string
  organizationId: string
  translate: (key: string, fallback?: string) => string
  em: EntityManager
}

async function resolveSettingsContext(
  req: Request,
  options?: { requestedOrganizationId?: string },
): Promise<SettingsRouteContext> {
  const container = await createRequestContainer()
  const auth = await getAuthFromRequest(req)
  const { translate } = await resolveTranslations()
  if (!auth || !normalizeScopeId(auth.sub) || (!isSuperAdminAuth(auth) && !normalizeScopeId(auth.tenantId))) {
    throw new CrudHttpError(401, { error: translate('customers.errors.unauthorized', 'Unauthorized') })
  }

  const scope = await resolveOrganizationScopeForRequest({
    container,
    auth,
    request: req,
    ...(options?.requestedOrganizationId !== undefined ? { selectedId: options.requestedOrganizationId } : {}),
  })
  const resolved = await resolveAuthorizedSingleOrgScope({
    container,
    scope,
    auth,
    request: req,
    requestedOrganizationId: options?.requestedOrganizationId,
    translate,
  })
  const ctx = buildScopedCommandContext({ container, resolved, request: req })

  const em = (container.resolve('em') as EntityManager)
  return {
    ctx,
    resolved,
    tenantId: resolved.tenantId,
    organizationId: resolved.organizationId,
    translate,
    em,
  }
}

export async function GET(req: Request) {
  try {
    const { em, tenantId, organizationId } = await resolveSettingsContext(req)
    const record = await loadCustomerSettings(em, { tenantId, organizationId })
    return NextResponse.json({
      addressFormat: record?.addressFormat ?? 'line_first',
    })
  } catch (err) {
    if (isCrudHttpError(err)) {
      return buildCrudErrorResponse(err)
    }
    const { translate } = await resolveTranslations()
    logger.error('customers.settings.address-format.get failed', { err })
    return NextResponse.json({ error: translate('customers.errors.lookup_failed', 'Failed to load settings') }, { status: 400 })
  }
}

export async function PUT(req: Request) {
  try {
    const rawPayload = await req.json().catch(() => ({}))
    const requestedOrganizationId = readExplicitBodyOrganizationId(rawPayload)
    const { ctx, resolved, tenantId, organizationId, translate } = await resolveSettingsContext(req, {
      requestedOrganizationId,
    })
    const payload = assertExplicitBodyScopeMatches(rawPayload, resolved, translate) as Record<string, unknown>
    const scoped = withScopedPayload(payload, ctx, translate)
    let input = customerSettingsUpsertSchema.parse(scoped)

    const guardResult = await runRouteMutationGuards({
      container: ctx.container,
      req,
      auth: { tenantId, organizationId, userId: resolved.scopedAuth.sub },
      input: {
        resourceKind: SETTINGS_RESOURCE_KIND,
        resourceId: organizationId,
        operation: 'update',
        mutationPayload: input,
      },
    })
    if (!guardResult.ok) {
      return guardResult.response
    }
    if (guardResult.modifiedPayload) {
      input = customerSettingsUpsertSchema.parse({
        ...guardResult.modifiedPayload,
        tenantId: input.tenantId,
        organizationId: input.organizationId,
      })
    }

    const commandBus = (ctx.container.resolve('commandBus') as CommandBus)
    const { result } = await commandBus.execute<CustomerSettingsUpsertInput, { settingsId: string; addressFormat: CustomerAddressFormat }>(
      'customers.settings.save',
      { input, ctx },
    )

    await guardResult.runAfterSuccess()

    return NextResponse.json({
      addressFormat: result?.addressFormat ?? input.addressFormat,
    })
  } catch (err) {
    if (isCrudHttpError(err)) {
      return buildCrudErrorResponse(err)
    }
    const interceptorRejection = getCommandInterceptorHttpRejection(err)
    if (interceptorRejection) {
      return NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status })
    }
    const { translate } = await resolveTranslations()
    logger.error('customers.settings.address-format.put failed', { err })
    return NextResponse.json({ error: translate('customers.errors.save_failed', 'Failed to save settings') }, { status: 400 })
  }
}

const addressFormatResponseSchema = z.object({
  addressFormat: z.string(),
})

const addressFormatErrorSchema = z.object({
  error: z.string(),
})

export const openApi: OpenApiRouteDoc = {
  tag: 'Customers',
  summary: 'Customer address format settings',
  methods: {
    GET: {
      summary: 'Retrieve address format',
      description: 'Returns the current address formatting preference for the selected organization.',
      responses: [
        { status: 200, description: 'Current address format', schema: addressFormatResponseSchema },
        { status: 401, description: 'Unauthorized', schema: addressFormatErrorSchema },
        { status: 400, description: 'Organization context missing', schema: addressFormatErrorSchema },
      ],
    },
    PUT: {
      summary: 'Update address format',
      description: 'Updates the address format preference for the selected organization.',
      requestBody: {
        contentType: 'application/json',
        schema: customerSettingsUpsertSchema,
      },
      responses: [
        { status: 200, description: 'Updated address format', schema: addressFormatResponseSchema },
        { status: 401, description: 'Unauthorized', schema: addressFormatErrorSchema },
        { status: 400, description: 'Invalid payload or organization context', schema: addressFormatErrorSchema },
      ],
    },
  },
}
