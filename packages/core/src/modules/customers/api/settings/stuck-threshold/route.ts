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
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import {
  customerStuckThresholdUpsertSchema,
  type CustomerStuckThresholdUpsertInput,
} from '../../../data/validators'
import { loadCustomerSettings } from '../../../commands/settings'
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

const DEFAULT_THRESHOLD = 14

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['customers.deals.manage'] },
  PUT: { requireAuth: true, requireFeatures: ['customers.deals.manage'] },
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
    throw new CrudHttpError(401, {
      error: translate('customers.errors.unauthorized', 'Unauthorized'),
    })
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

  const em = container.resolve('em') as EntityManager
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
      stuckThresholdDays: record?.stuckThresholdDays ?? DEFAULT_THRESHOLD,
    })
  } catch (err) {
    if (isCrudHttpError(err)) {
      return buildCrudErrorResponse(err)
    }
    const { translate } = await resolveTranslations()
    logger.error('customers.settings.stuck-threshold.get failed', { err })
    return NextResponse.json(
      { error: translate('customers.errors.lookup_failed', 'Failed to load settings') },
      { status: 400 },
    )
  }
}

export async function PUT(req: Request) {
  try {
    const rawPayload = await readJsonSafe(req, {})
    const requestedOrganizationId = readExplicitBodyOrganizationId(rawPayload)
    const { ctx, resolved, tenantId, organizationId, translate } = await resolveSettingsContext(req, {
      requestedOrganizationId,
    })
    const payload = assertExplicitBodyScopeMatches(rawPayload, resolved, translate) as Record<string, unknown>
    const scoped = withScopedPayload(payload, ctx, translate)
    let input = customerStuckThresholdUpsertSchema.parse(scoped)

    // Mutation-guard contract for custom write routes. The resource is the customer
    // settings row scoped to the organization; we use the organizationId as the
    // resourceId because the (tenant, organization) pair uniquely identifies it.
    const guardResult = await runRouteMutationGuards({
      container: ctx.container,
      req,
      auth: { tenantId, organizationId, userId: resolved.scopedAuth.sub },
      input: {
        resourceKind: 'customers.settings',
        resourceId: organizationId,
        operation: 'update',
        mutationPayload: input,
      },
    })
    if (!guardResult.ok) {
      return guardResult.response
    }
    if (guardResult.modifiedPayload) {
      input = customerStuckThresholdUpsertSchema.parse({
        ...guardResult.modifiedPayload,
        tenantId: input.tenantId,
        organizationId: input.organizationId,
      })
    }

    const commandBus = ctx.container.resolve('commandBus') as CommandBus
    const { result } = await commandBus.execute<
      CustomerStuckThresholdUpsertInput,
      { settingsId: string; stuckThresholdDays: number }
    >('customers.settings.save_stuck_threshold', { input, ctx })

    await guardResult.runAfterSuccess()

    return NextResponse.json({
      stuckThresholdDays: result?.stuckThresholdDays ?? input.stuckThresholdDays,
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
    logger.error('customers.settings.stuck-threshold.put failed', { err })
    return NextResponse.json(
      { error: translate('customers.errors.save_failed', 'Failed to save settings') },
      { status: 400 },
    )
  }
}

const stuckThresholdResponseSchema = z.object({
  stuckThresholdDays: z.number(),
})

const stuckThresholdErrorSchema = z.object({
  error: z.string(),
})

export const openApi: OpenApiRouteDoc = {
  tag: 'Customers',
  summary: 'Customer deals stuck-threshold setting',
  methods: {
    GET: {
      summary: 'Retrieve stuck-threshold days',
      description: 'Returns the current stuck-deal threshold (in days) for the selected organization.',
      responses: [
        { status: 200, description: 'Current threshold', schema: stuckThresholdResponseSchema },
        { status: 401, description: 'Unauthorized', schema: stuckThresholdErrorSchema },
        { status: 400, description: 'Organization context missing', schema: stuckThresholdErrorSchema },
      ],
    },
    PUT: {
      summary: 'Update stuck-threshold days',
      description: 'Updates the stuck-deal threshold for the selected organization.',
      requestBody: {
        contentType: 'application/json',
        schema: customerStuckThresholdUpsertSchema,
      },
      responses: [
        { status: 200, description: 'Updated threshold', schema: stuckThresholdResponseSchema },
        { status: 401, description: 'Unauthorized', schema: stuckThresholdErrorSchema },
        { status: 400, description: 'Invalid payload', schema: stuckThresholdErrorSchema },
      ],
    },
  },
}
