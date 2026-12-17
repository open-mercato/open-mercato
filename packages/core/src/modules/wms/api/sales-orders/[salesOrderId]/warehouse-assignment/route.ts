import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { resolveSingleOrganizationIdOrDeny } from '@open-mercato/core/modules/directory/utils/organizationScopeFilter'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { ensureOrganizationScope } from '@open-mercato/shared/lib/commands/scope'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import {
  runCrudMutationGuardAfterSuccess,
  validateCrudMutationGuard,
} from '@open-mercato/shared/lib/crud/mutation-guard'
import { runCustomRouteAfterInterceptors } from '@open-mercato/shared/lib/crud/custom-route-interceptor'
import { createLogger } from '@open-mercato/shared/lib/logger'
<<<<<<< HEAD:packages/core/src/modules/wms/api/sales-orders/[salesOrderId]/warehouse-assignment/route.ts
import { salesOrderWarehouseAssignBodySchema } from '../../../../data/validators'
import { loadSalesOrderWarehouseAssignmentView } from '../../../../lib/salesOrderWarehouseAssignment'
import { executeWmsCustomPostRoute } from '../../../inventory/helpers'
=======
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { salesOrderWarehouseAssignBodySchema, salesOrderWarehouseUnassignSchema } from '@open-mercato/core/modules/wms/data/validators'
import { loadSalesOrderWarehouseAssignmentView } from '@open-mercato/core/modules/wms/lib/salesOrderWarehouseAssignment'
import { executeWmsCustomPostRoute } from '@open-mercato/core/modules/wms/api/inventory/helpers'
>>>>>>> 40ea67d936 (fix(commerce,wms): group 12 checkout, sales, catalog, availability, and WMS bug fixes (#12772)):packages/core/src/modules/wms_sales/api/sales-orders/[salesOrderId]/warehouse-assignment/route.ts
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import { assertCommandFeatures, hasCommandFeatures } from '@open-mercato/core/modules/wms/commands/featureGuard'

const logger = createLogger('wms')

const paramsSchema = z.object({
  salesOrderId: z.string().uuid(),
})

const assignmentResponseSchema = z.object({
  assignment: z
    .object({
      id: z.string().uuid(),
      salesOrderId: z.string().uuid(),
      warehouseId: z.string().uuid(),
      warehouseName: z.string().nullable(),
      warehouseCode: z.string().nullable(),
      notes: z.string().nullable(),
      assignedBy: z.string().uuid().nullable(),
    })
    .nullable(),
  canManageAssignment: z.boolean().optional(),
})

const assignSuccessSchema = z.object({
  ok: z.literal(true),
  assignmentId: z.string().uuid(),
  warehouseId: z.string().uuid(),
})

const okSchema = z.object({ ok: z.literal(true) })
const errorSchema = z.object({ error: z.string() })
const scopeVerificationUnavailable = {
  status: 503,
  description: 'Sales order scope verification is unavailable',
  schema: errorSchema.extend({ code: z.literal('sales_order_scope_verification_unavailable') }),
}
const readQuerySchema = z.object({ organizationId: z.string().uuid().optional() })
const unassignBodySchema = salesOrderWarehouseUnassignSchema.pick({ organizationId: true }).partial()

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['wms.view'] },
  PUT: { requireAuth: true, requireFeatures: ['wms.manage_reservations'] },
  PATCH: { requireAuth: true, requireFeatures: ['wms.manage_reservations'] },
  DELETE: { requireAuth: true, requireFeatures: ['wms.manage_reservations'] },
}

async function resolveCommandContext(request: Request): Promise<CommandRuntimeContext> {
  const container = await createRequestContainer()
  const auth = await getAuthFromRequest(request)
  if (!auth || !auth.tenantId) {
    throw new CrudHttpError(401, { error: 'Unauthorized' })
  }
  const organizationScope = await resolveOrganizationScopeForRequest({
    container,
    auth,
    request,
  })
  return {
    container,
    auth,
    organizationScope,
    selectedOrganizationId: resolveSingleOrganizationIdOrDeny(organizationScope, auth) ?? null,
    organizationIds: organizationScope?.filterIds ?? (auth.orgId ? [auth.orgId] : null),
    request,
  }
}

function resolveScope(ctx: CommandRuntimeContext, requestedOrganizationId?: string) {
  const organizationId = requestedOrganizationId ?? ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null
  const tenantId = ctx.auth?.tenantId ?? null
  if (!organizationId || !tenantId) {
    throw new CrudHttpError(401, { error: 'Unauthorized' })
  }
  return { organizationId, tenantId }
}

export async function GET(
  request: Request,
  { params }: { params: { salesOrderId: string } },
) {
  try {
    const parsedParams = paramsSchema.parse(params)
    const ctx = await resolveCommandContext(request)
    const query = new URL(request.url).searchParams
    const { organizationId } = readQuerySchema.parse({ organizationId: query.get('organizationId') ?? undefined })
    const scope = resolveScope(ctx, organizationId)
    ensureOrganizationScope(ctx, scope.organizationId)
    await assertCommandFeatures(ctx, [['wms.view']], scope)
    // Keep populated assignment relations isolated to this read.
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const assignment = await loadSalesOrderWarehouseAssignmentView(
      em,
      parsedParams.salesOrderId,
      scope,
    )
    const canManageAssignment = organizationId
      ? await hasCommandFeatures(ctx, [['wms.manage_reservations']], scope)
      : undefined
    return NextResponse.json({ assignment, canManageAssignment })
  } catch (error) {
    if (error instanceof CrudHttpError) {
      return NextResponse.json(error.body, { status: error.status })
    }
    if (error instanceof z.ZodError) {
      return NextResponse.json({ error: 'Validation failed', details: error.issues }, { status: 400 })
    }
    logger.error('GET warehouse-assignment failed', { err: error })
    getTelemetryRuntime()?.reportError(error, { module: 'wms_sales', code: 'wms_sales.warehouse_assignment_get_failed' })
    const { translate } = await resolveTranslations()
    return NextResponse.json({ error: translate('wms.errors.internalServerError', 'Internal server error') }, { status: 500 })
  }
}

async function executeAssignMutation(request: Request, salesOrderId: string) {
  const body = await readJsonSafe<Record<string, unknown>>(request, {})
  const parsedBody = salesOrderWarehouseAssignBodySchema.parse(body)
  const scopedRequest = new Request(request.url, {
    method: 'POST',
    headers: request.headers,
    body: JSON.stringify({
      ...parsedBody,
      salesOrderId,
    }),
  })
  return executeWmsCustomPostRoute({
    request: scopedRequest,
    routePath: `wms/sales-orders/${salesOrderId}/warehouse-assignment`,
    inputSchema: z.object({
      salesOrderId: z.string().uuid(),
      warehouseId: z.string().uuid(),
      notes: z.string().trim().max(500).optional(),
      tenantId: z.string().uuid().optional(),
      organizationId: z.string().uuid().optional(),
      metadata: z.record(z.string(), z.unknown()).optional(),
    }),
    commandId: 'wms.sales-order.assign-warehouse',
    describeResource: (input) => ({
      resourceKind: 'wms.sales_order_warehouse_assignment',
      resourceId: input.salesOrderId,
    }),
    mapSuccess: (result: { assignmentId: string; warehouseId: string }) => ({
      ok: true,
      assignmentId: result.assignmentId,
      warehouseId: result.warehouseId,
    }),
  })
}

export async function PUT(
  request: Request,
  routeContext: { params: { salesOrderId: string } },
) {
  const parsedParams = paramsSchema.parse(routeContext.params)
  return executeAssignMutation(request, parsedParams.salesOrderId)
}

export async function PATCH(
  request: Request,
  routeContext: { params: { salesOrderId: string } },
) {
  const parsedParams = paramsSchema.parse(routeContext.params)
  return executeAssignMutation(request, parsedParams.salesOrderId)
}

export async function DELETE(
  request: Request,
  routeContext: { params: { salesOrderId: string } },
) {
  try {
    const parsedParams = paramsSchema.parse(routeContext.params)
    const ctx = await resolveCommandContext(request)
    const body = (await readJsonSafe<Record<string, unknown>>(request.clone(), {})) ?? {}
    const { organizationId } = unassignBodySchema.parse(body)
    const scope = resolveScope(ctx, organizationId)
    ensureOrganizationScope(ctx, scope.organizationId)
    await assertCommandFeatures(ctx, [['wms.manage_reservations']], scope)
    const resource = {
      resourceKind: 'wms.sales_order_warehouse_assignment',
      resourceId: parsedParams.salesOrderId,
    }
    const guardResult = await validateCrudMutationGuard(ctx.container, {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      userId: ctx.auth?.sub ?? '',
      resourceKind: resource.resourceKind,
      resourceId: resource.resourceId,
      operation: 'custom',
      requestMethod: request.method,
      requestHeaders: request.headers,
      mutationPayload: { salesOrderId: parsedParams.salesOrderId },
    })
    if (guardResult && !guardResult.ok) {
      return NextResponse.json(guardResult.body, { status: guardResult.status })
    }

    const commandBus = ctx.container.resolve('commandBus') as CommandBus
    await commandBus.execute('wms.sales-order.unassign-warehouse', {
      input: {
        salesOrderId: parsedParams.salesOrderId,
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
      },
      ctx: { ...ctx, selectedOrganizationId: scope.organizationId },
    })

    if (guardResult?.ok && guardResult.shouldRunAfterSuccess) {
      await runCrudMutationGuardAfterSuccess(ctx.container, {
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        userId: ctx.auth?.sub ?? '',
        resourceKind: resource.resourceKind,
        resourceId: resource.resourceId,
        operation: 'custom',
        requestMethod: request.method,
        requestHeaders: request.headers,
        metadata: guardResult.metadata ?? null,
      })
    }

    const responseBody = { ok: true as const }
    const intercepted = await runCustomRouteAfterInterceptors({
      routePath: `wms/sales-orders/${parsedParams.salesOrderId}/warehouse-assignment`,
      method: 'DELETE',
      request: {
        method: 'DELETE',
        url: request.url,
        body: { salesOrderId: parsedParams.salesOrderId },
        headers: Object.fromEntries(request.headers.entries()),
      },
      response: {
        statusCode: 200,
        body: responseBody,
        headers: {},
      },
      context: {
        em: ctx.container.resolve('em'),
        container: ctx.container,
        userId: ctx.auth?.sub ?? '',
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
      },
    })
    if (!intercepted.ok) {
      return NextResponse.json(intercepted.body, { status: intercepted.statusCode })
    }
    return NextResponse.json(intercepted.body, { status: intercepted.statusCode })
  } catch (error) {
    const interceptorRejection = getCommandInterceptorHttpRejection(error)
    if (interceptorRejection) {
      return NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status })
    }
    if (error instanceof CrudHttpError) {
      return NextResponse.json(error.body, { status: error.status })
    }
    if (error instanceof z.ZodError) {
      return NextResponse.json({ error: 'Validation failed', details: error.issues }, { status: 400 })
    }
    logger.error('DELETE warehouse-assignment failed', { err: error })
    getTelemetryRuntime()?.reportError(error, { module: 'wms_sales', code: 'wms_sales.warehouse_assignment_delete_failed' })
    const { translate } = await resolveTranslations()
    return NextResponse.json({ error: translate('wms.errors.internalServerError', 'Internal server error') }, { status: 500 })
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'WMS',
  summary: 'Sales order warehouse assignment',
  methods: {
    GET: {
      summary: 'Get warehouse assignment for sales order',
      description:
        'Returns the explicit WMS warehouse assignment for a sales order, or null when none is set.',
      query: readQuerySchema,
      responses: [
        { status: 200, description: 'Assignment state', schema: assignmentResponseSchema },
      ],
      errors: [
        { status: 400, description: 'Validation failed', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Organization scope denied', schema: errorSchema },
      ],
    },
    PUT: {
      summary: 'Assign warehouse to sales order',
      description:
        'Creates or replaces the explicit warehouse assignment for a sales order.',
      requestBody: { contentType: 'application/json', schema: salesOrderWarehouseAssignBodySchema },
      responses: [
        { status: 200, description: 'Warehouse assigned', schema: assignSuccessSchema },
        { status: 201, description: 'Warehouse assigned', schema: assignSuccessSchema },
      ],
      errors: [
        { status: 400, description: 'Validation failed', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 404, description: 'Sales order or warehouse not found', schema: errorSchema },
        { status: 422, description: 'Warehouse is inactive', schema: errorSchema },
        scopeVerificationUnavailable,
      ],
    },
    PATCH: {
      summary: 'Patch warehouse assignment for sales order',
      description: 'Same as PUT — upserts the explicit warehouse assignment.',
      requestBody: { contentType: 'application/json', schema: salesOrderWarehouseAssignBodySchema },
      responses: [{ status: 200, description: 'Warehouse assigned', schema: assignSuccessSchema }],
      errors: [
        { status: 400, description: 'Validation failed', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 404, description: 'Sales order or warehouse not found', schema: errorSchema },
        { status: 422, description: 'Warehouse is inactive', schema: errorSchema },
        scopeVerificationUnavailable,
      ],
    },
    DELETE: {
      summary: 'Remove warehouse assignment from sales order',
      description: 'Clears the explicit assignment. An optional JSON body can specify an allowed organizationId.',
      responses: [{ status: 200, description: 'Assignment removed', schema: okSchema }],
      errors: [
        { status: 400, description: 'Validation failed', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Organization scope denied', schema: errorSchema },
      ],
    },
  },
}
