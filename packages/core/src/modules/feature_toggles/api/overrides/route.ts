import type { ZodError } from 'zod'
import { NextResponse } from 'next/server'
import type { EntityManager } from '@mikro-orm/postgresql'
import { Tenant } from '@open-mercato/core/modules/directory/data/entities'
import type { CommandBus } from '@open-mercato/shared/lib/commands'
import { serializeOperationMetadata } from '@open-mercato/shared/lib/commands/operationMetadata'
import { getOverrides } from '../../lib/queries'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { requireTenantWideWriteAccess } from '@open-mercato/core/modules/auth/lib/tenantWideWriteAccess'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { enforceCommandOptimisticLockWithGuards } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { logCrudAccess } from '@open-mercato/shared/lib/crud/factory'
import { FeatureToggleOverride } from '../../data/entities'
import { buildContext } from '../../lib/utils'
import { resolveFeatureCheckContext } from "@open-mercato/core/modules/directory/utils/organizationScope"
import { ProcessedChangeOverrideStateInput } from '../../data/validators'
import {
  changeOverrideStateBaseSchema,
  overrideListQuerySchema,
  featureTogglesTag,
  featureToggleOverrideListResponseSchema,
  featureToggleErrorSchema,
  changeOverrideStateResponseSchema,
  optimisticLockConflictResponseSchema,
} from '../openapi'
import type { OpenApiRouteDoc, OpenApiMethodDoc } from '@open-mercato/shared/lib/openapi'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'

const logger = createLogger('feature_toggles').child({ component: 'overrides' })

export async function GET(req: Request) {
  const { auth, ctx, scope } = await buildContext(req)

  const url = new URL(req.url)
  const parsed = overrideListQuerySchema.safeParse(Object.fromEntries(url.searchParams.entries()))
  if (!parsed.success) {
    return NextResponse.json({ error: 'Invalid query parameters' }, { status: 400 })
  }
  const em = ctx.container.resolve('em') as EntityManager

  const tenant = await em.findOne(Tenant, {
    id: scope.tenantId,
  })

  if (!tenant) {
    return NextResponse.json({
      error: 'Tenant context required. Please select a tenant.'
    }, { status: 400 })
  }

  const result = await getOverrides(em, tenant, parsed.data)

  await logCrudAccess({
    container: ctx.container,
    auth,
    request: req,
    items: [...result.raw.toggles, ...result.raw.overrides],
    idField: 'id',
    resourceKind: 'feature_toggles.override_list',
    tenantId: scope.tenantId ?? null,
    query: parsed.data,
    accessType: 'read:list',
    fields: ['id', 'toggleId', 'tenantId', 'identifier', 'name', 'category']
  })

  return NextResponse.json({
    items: result.items,
    total: result.total,
    totalPages: result.totalPages,
    page: result.page,
    pageSize: result.pageSize,
    isSuperAdmin: auth.isSuperAdmin ?? false
  })
}

function invalidPayloadResponse(error: ZodError) {
  return NextResponse.json({ error: 'Invalid payload', details: error.flatten() }, { status: 400 })
}

export async function PUT(req: Request) {
  try {
    const { ctx } = await buildContext(req)

    const parsed = changeOverrideStateBaseSchema.safeParse(await readJsonSafe(req))
    if (!parsed.success) return invalidPayloadResponse(parsed.error)

    const { scope, organizationId } = await resolveFeatureCheckContext({
      container: ctx.container,
      auth: ctx.auth,
      request: req
    })

    if (!scope.tenantId) {
      return NextResponse.json({
        error: 'Tenant context required. Please select a tenant.'
      }, { status: 400 })
    }

    await requireTenantWideWriteAccess({
      container: ctx.container,
      userId: ctx.auth?.sub,
      tenantId: scope.tenantId,
      features: ['feature_toggles.manage'],
    })

    // Optimistic lock: refuse a stale override overwrite when two admins edit the
    // same global toggle override in parallel. This early check covers an existing
    // row; the command re-checks against its own read, so the reserved
    // not-yet-saved version also guards the first save. Strictly additive.
    const em = ctx.container.resolve('em') as EntityManager
    const existingOverride = await em.findOne(FeatureToggleOverride, {
      tenantId: scope.tenantId,
      toggle: { id: parsed.data.toggleId },
    })
    if (existingOverride) {
      await enforceCommandOptimisticLockWithGuards(ctx.container, {
        resourceKind: 'feature_toggles.feature_toggle_override',
        resourceId: existingOverride.id,
        current: existingOverride.updatedAt ?? null,
        request: req,
      })
    }

    const guardUserId = ctx.auth?.userId ?? ctx.auth?.sub ?? null
    if (!guardUserId) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }
    const guardResourceKind = 'feature_toggles.feature_toggle_override'
    const guardResourceId = existingOverride?.id ?? parsed.data.toggleId
    const operation = parsed.data.isOverride ? (existingOverride ? 'update' : 'create') : 'delete'
    const guardResult = await runRouteMutationGuards({
      container: ctx.container,
      req,
      auth: {
        tenantId: scope.tenantId,
        organizationId: organizationId ?? null,
        userId: guardUserId,
        featurePrincipalId: ctx.auth?.sub,
      },
      legacyOperation: 'update',
      input: {
        resourceKind: guardResourceKind,
        resourceId: guardResourceId,
        operation,
        mutationPayload: parsed.data,
      },
    })
    if (!guardResult.ok) {
      return guardResult.response
    }
    if (guardResult.modifiedPayload) {
      const updated = changeOverrideStateBaseSchema.safeParse({
        ...guardResult.modifiedPayload,
        toggleId: parsed.data.toggleId,
        isOverride: parsed.data.isOverride,
      })
      if (!updated.success) return invalidPayloadResponse(updated.error)
      parsed.data = updated.data
    }

    const commandBus = ctx.container.resolve('commandBus') as CommandBus
    const { result, logEntry } = await commandBus.execute<ProcessedChangeOverrideStateInput, { overrideToggleId: string | null; updatedAt: string | null }>('feature_toggles.overrides.changeState', {
      input: {
        toggleId: parsed.data.toggleId,
        tenantId: scope.tenantId,
        isOverride: parsed.data.isOverride,
        overrideValue: parsed.data.overrideValue,
      },
      ctx,
    })

    await guardResult.runAfterSuccess(result?.overrideToggleId ?? guardResourceId)

    const response = NextResponse.json({
      ok: true,
      overrideToggleId: result?.overrideToggleId ?? null,
      updatedAt: result?.updatedAt ?? null,
    })

    if (logEntry?.undoToken && logEntry?.id && logEntry?.commandId) {
      response.headers.set(
        'x-om-operation',
        serializeOperationMetadata({
          id: logEntry.id,
          undoToken: logEntry.undoToken,
          commandId: logEntry.commandId,
          actionLabel: logEntry.actionLabel ?? null,
          resourceKind: logEntry.resourceKind ?? 'feature_toggles.override',
          resourceId: logEntry.resourceId ?? result?.overrideToggleId ?? null,
          executedAt: logEntry.createdAt instanceof Date ? logEntry.createdAt.toISOString() : undefined,
        })
      )
    }

    return response
  } catch (error) {
    if (isCrudHttpError(error)) {
      return NextResponse.json(error.body, { status: error.status })
    }
    const interceptorRejection = getCommandInterceptorHttpRejection(error)
    if (interceptorRejection) {
      return NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status })
    }
    const message = error instanceof Error ? error.message : 'Unknown error'
    if (message === 'NOT_FOUND') return NextResponse.json({ error: 'Not found' }, { status: 404 })
    if (message === 'INVALID_STATE' || message === 'INVALID_TOGGLE_ID' || message === 'INVALID_TENANT_ID') {
      return NextResponse.json({ error: message }, { status: 400 })
    }
    logger.error('Override state change failed', { err: error })
    return NextResponse.json({ error: 'Failed to update override' }, { status: 500 })
  }
}

const routeMetadata = {
  GET: { requireAuth: true, requireFeatures: ['feature_toggles.view'] },
  PUT: { requireAuth: true, requireFeatures: ['feature_toggles.manage'] },
}

export const metadata = routeMetadata

const overrideGetDoc: OpenApiMethodDoc = {
  summary: 'List overrides',
  description: 'Returns list of feature toggle overrides.',
  tags: [featureTogglesTag],
  query: overrideListQuerySchema,
  responses: [
    { status: 200, description: 'List of overrides', schema: featureToggleOverrideListResponseSchema },
  ],
  errors: [
    { status: 400, description: 'Invalid query parameters', schema: featureToggleErrorSchema },
    { status: 401, description: 'Authentication required', schema: featureToggleErrorSchema },
  ],
}

const overridePutDoc: OpenApiMethodDoc = {
  summary: 'Change override state',
  description: 'Enable, disable or inherit a feature toggle for a specific tenant. Send the override\'s `updatedAt` in `x-om-ext-optimistic-lock-expected-updated-at`, or `1970-01-01T00:00:00.000Z` (reserved not-yet-saved version) while no override exists; a stale version answers 409 `optimistic_lock_conflict`.',
  tags: [featureTogglesTag],
  requestBody: {
    contentType: 'application/json',
    schema: changeOverrideStateBaseSchema,
    description: 'Override details.',
  },
  responses: [
    { status: 200, description: 'Override updated', schema: changeOverrideStateResponseSchema },
  ],
  errors: [
    { status: 400, description: 'Validation failed', schema: featureToggleErrorSchema },
    { status: 401, description: 'Authentication required', schema: featureToggleErrorSchema },
    { status: 404, description: 'Not found', schema: featureToggleErrorSchema },
    { status: 409, description: 'The override changed since it was loaded (optimistic lock)', schema: optimisticLockConflictResponseSchema },
    { status: 500, description: 'Internal server error', schema: featureToggleErrorSchema },
  ],
}

export const openApi: OpenApiRouteDoc = {
  tag: featureTogglesTag,
  summary: 'Manage feature toggle overrides',
  methods: {
    GET: overrideGetDoc,
    PUT: overridePutDoc,
  },
}
