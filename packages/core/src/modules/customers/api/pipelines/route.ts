import { NextResponse } from 'next/server'
import { z } from 'zod'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandRuntimeContext, CommandBus } from '@open-mercato/shared/lib/commands'
import {
  assertExplicitBodyScopeMatches,
  buildCrudErrorResponse,
  buildScopedCommandContext,
  normalizeScopeId,
  readExplicitBodyOrganizationId,
  resolveAuthorizedMultiOrgScope,
  resolveAuthorizedSingleOrgScope,
  type AuthorizedMultiOrgScope,
  type AuthorizedSingleOrgScope,
} from '../../lib/authorizedOrgScope'
import { CustomerPipeline } from '../../data/entities'
import {
  pipelineCreateSchema,
  pipelineUpdateSchema,
  pipelineDeleteSchema,
  type PipelineCreateInput,
  type PipelineUpdateInput,
  type PipelineDeleteInput,
} from '../../data/validators'
import { withScopedPayload } from '../utils'
import { CrudHttpError, isCrudHttpError, notFound } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { serializeOperationMetadata } from '@open-mercato/shared/lib/commands/operationMetadata'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'

const logger = createLogger('customers')

const PIPELINE_RESOURCE_KIND = 'customers.pipeline'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['customers.pipelines.view'] },
  POST: { requireAuth: true, requireFeatures: ['customers.pipelines.manage'] },
  PUT: { requireAuth: true, requireFeatures: ['customers.pipelines.manage'] },
  DELETE: { requireAuth: true, requireFeatures: ['customers.pipelines.manage'] },
}

async function buildReadContext(
  req: Request,
): Promise<{
  container: Awaited<ReturnType<typeof createRequestContainer>>
  resolved: AuthorizedMultiOrgScope
  translate: (key: string, fallback?: string) => string
}> {
  const container = await createRequestContainer()
  const auth = await getAuthFromRequest(req)
  const { translate } = await resolveTranslations()
  if (!auth || !normalizeScopeId(auth.sub)) {
    throw new CrudHttpError(401, { error: translate('customers.errors.unauthorized', 'Unauthorized') })
  }
  const scope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
  const resolved = resolveAuthorizedMultiOrgScope({
    scope,
    auth,
    request: req,
    translate,
    emptyScopeBehavior: 'empty',
  })
  return { container, resolved, translate }
}

async function buildWriteContext(
  req: Request,
  options?: { requestedOrganizationId?: string; organizationForbiddenError?: () => CrudHttpError },
): Promise<{
  ctx: CommandRuntimeContext
  resolved: AuthorizedSingleOrgScope
  translate: (key: string, fallback?: string) => string
}> {
  const container = await createRequestContainer()
  const auth = await getAuthFromRequest(req)
  const { translate } = await resolveTranslations()
  if (!auth || !normalizeScopeId(auth.sub)) {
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
    organizationForbiddenError: options?.organizationForbiddenError,
    translate,
  })
  const ctx = buildScopedCommandContext({ container, resolved, request: req })
  return { ctx, resolved, translate }
}

export async function GET(req: Request) {
  try {
    const { container, resolved } = await buildReadContext(req)
    if (resolved.isEmpty) {
      return NextResponse.json({ items: [], total: 0 })
    }
    const url = new URL(req.url)
    const isDefaultParam = url.searchParams.get('isDefault')

    const em = (container.resolve('em') as EntityManager)
    const where: Record<string, unknown> = {
      tenantId: resolved.tenantId,
      ...(resolved.organizationIds ? { organizationId: { $in: resolved.organizationIds } } : {}),
    }
    if (isDefaultParam === 'true') where.isDefault = true
    if (isDefaultParam === 'false') where.isDefault = false

    const pipelines = await em.find(CustomerPipeline, where, { orderBy: { createdAt: 'ASC' } })
    const items = pipelines.map((pipeline) => ({
      id: pipeline.id,
      name: pipeline.name,
      isDefault: pipeline.isDefault,
      stageProbabilitiesEnabled: pipeline.stageProbabilitiesEnabled,
      organizationId: pipeline.organizationId,
      tenantId: pipeline.tenantId,
      createdAt: pipeline.createdAt,
      updatedAt: pipeline.updatedAt,
    }))
    return NextResponse.json({ items, total: items.length })
  } catch (err) {
    if (isCrudHttpError(err)) {
      return buildCrudErrorResponse(err)
    }
    logger.error('customers.pipelines GET failed', { err })
    return NextResponse.json({ error: 'Failed to load pipelines' }, { status: 500 })
  }
}

export async function POST(req: Request) {
  try {
    const rawBody = await req.json().catch(() => ({}))
    const requestedOrganizationId = readExplicitBodyOrganizationId(rawBody)
    const { ctx, resolved, translate } = await buildWriteContext(req, { requestedOrganizationId })
    const { organizationId, tenantId } = resolved
    const body = assertExplicitBodyScopeMatches(rawBody, resolved, translate) as Record<string, unknown>
    const scoped = withScopedPayload(body, ctx, translate)
    let input = pipelineCreateSchema.parse(scoped)

    const guardResult = await runRouteMutationGuards({
      container: ctx.container,
      req,
      auth: { tenantId, organizationId, userId: resolved.scopedAuth.sub },
      input: {
        resourceKind: PIPELINE_RESOURCE_KIND,
        resourceId: organizationId,
        operation: 'create',
        mutationPayload: input,
      },
      legacyOperation: 'create',
    })
    if (!guardResult.ok) {
      return guardResult.response
    }
    if (guardResult.modifiedPayload) {
      input = pipelineCreateSchema.parse({
        ...guardResult.modifiedPayload,
        tenantId: input.tenantId,
        organizationId: input.organizationId,
      })
    }

    const commandBus = (ctx.container.resolve('commandBus') as CommandBus)
    const { result, logEntry } = await commandBus.execute<PipelineCreateInput, { pipelineId: string }>(
      'customers.pipelines.create',
      { input, ctx },
    )
    await guardResult.runAfterSuccess(result?.pipelineId ?? organizationId)
    const response = NextResponse.json({ id: result?.pipelineId ?? null }, { status: 201 })
    if (logEntry?.undoToken && logEntry?.id && logEntry?.commandId) {
      response.headers.set(
        'x-om-operation',
        serializeOperationMetadata({
          id: logEntry.id,
          undoToken: logEntry.undoToken,
          commandId: logEntry.commandId,
          actionLabel: logEntry.actionLabel ?? null,
          resourceKind: logEntry.resourceKind ?? 'customers.pipeline',
          resourceId: logEntry.resourceId ?? result?.pipelineId ?? null,
          executedAt: logEntry.createdAt instanceof Date ? logEntry.createdAt.toISOString() : undefined,
        })
      )
    }
    return response
  } catch (err) {
    if (isCrudHttpError(err)) {
      return buildCrudErrorResponse(err)
    }
    const interceptorRejection = getCommandInterceptorHttpRejection(err)
    if (interceptorRejection) {
      return NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status })
    }
    logger.error('customers.pipelines POST failed', { err })
    return NextResponse.json({ error: 'Failed to create pipeline' }, { status: 400 })
  }
}

export async function PUT(req: Request) {
  try {
    const { ctx, resolved, translate } = await buildWriteContext(req)
    const { organizationId, tenantId } = resolved
    const rawBody = await req.json().catch(() => ({}))
    const notFoundOnCrossOrg = () => notFound(translate('customers.errors.pipeline_not_found', 'Pipeline not found'))
    const body = assertExplicitBodyScopeMatches(rawBody, resolved, translate, {
      organizationForbiddenError: notFoundOnCrossOrg,
    }) as Record<string, unknown>
    const scoped = withScopedPayload(body, ctx, translate, {
      organizationForbiddenError: notFoundOnCrossOrg,
    })
    let input = pipelineUpdateSchema.parse(scoped)

    const guardResult = await runRouteMutationGuards({
      container: ctx.container,
      req,
      auth: { tenantId, organizationId, userId: resolved.scopedAuth.sub },
      input: {
        resourceKind: PIPELINE_RESOURCE_KIND,
        resourceId: input.id,
        operation: 'update',
        mutationPayload: input,
      },
    })
    if (!guardResult.ok) {
      return guardResult.response
    }
    if (guardResult.modifiedPayload) {
      input = pipelineUpdateSchema.parse({
        ...guardResult.modifiedPayload,
        id: input.id,
      })
    }

    const commandBus = (ctx.container.resolve('commandBus') as CommandBus)
    const { logEntry } = await commandBus.execute<PipelineUpdateInput, void>(
      'customers.pipelines.update',
      { input, ctx },
    )
    await guardResult.runAfterSuccess()
    const response = NextResponse.json({ ok: true })
    if (logEntry?.undoToken && logEntry?.id && logEntry?.commandId) {
      response.headers.set(
        'x-om-operation',
        serializeOperationMetadata({
          id: logEntry.id,
          undoToken: logEntry.undoToken,
          commandId: logEntry.commandId,
          actionLabel: logEntry.actionLabel ?? null,
          resourceKind: logEntry.resourceKind ?? 'customers.pipeline',
          resourceId: logEntry.resourceId ?? null,
          executedAt: logEntry.createdAt instanceof Date ? logEntry.createdAt.toISOString() : undefined,
        })
      )
    }
    return response
  } catch (err) {
    if (isCrudHttpError(err)) {
      return buildCrudErrorResponse(err)
    }
    const interceptorRejection = getCommandInterceptorHttpRejection(err)
    if (interceptorRejection) {
      return NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status })
    }
    logger.error('customers.pipelines PUT failed', { err })
    return NextResponse.json({ error: 'Failed to update pipeline' }, { status: 400 })
  }
}

export async function DELETE(req: Request) {
  try {
    const { ctx, resolved, translate } = await buildWriteContext(req)
    const { organizationId, tenantId } = resolved
    const rawBody = await req.json().catch(() => ({}))
    const notFoundOnCrossOrg = () => notFound(translate('customers.errors.pipeline_not_found', 'Pipeline not found'))
    const body = assertExplicitBodyScopeMatches(rawBody, resolved, translate, {
      organizationForbiddenError: notFoundOnCrossOrg,
    }) as Record<string, unknown>
    const scoped = withScopedPayload(body, ctx, translate, {
      organizationForbiddenError: notFoundOnCrossOrg,
    })
    const input = pipelineDeleteSchema.parse(scoped)

    const guardResult = await runRouteMutationGuards({
      container: ctx.container,
      req,
      auth: { tenantId, organizationId, userId: resolved.scopedAuth.sub },
      input: {
        resourceKind: PIPELINE_RESOURCE_KIND,
        resourceId: input.id,
        operation: 'delete',
        mutationPayload: input,
      },
    })
    if (!guardResult.ok) {
      return guardResult.response
    }

    const commandBus = (ctx.container.resolve('commandBus') as CommandBus)
    await commandBus.execute<PipelineDeleteInput, void>(
      'customers.pipelines.delete',
      { input, ctx },
    )
    await guardResult.runAfterSuccess()
    return NextResponse.json({ ok: true })
  } catch (err) {
    if (isCrudHttpError(err)) {
      return buildCrudErrorResponse(err)
    }
    const interceptorRejection = getCommandInterceptorHttpRejection(err)
    if (interceptorRejection) {
      return NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status })
    }
    logger.error('customers.pipelines DELETE failed', { err })
    return NextResponse.json({ error: 'Failed to delete pipeline' }, { status: 400 })
  }
}

const pipelineItemSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  isDefault: z.boolean(),
  stageProbabilitiesEnabled: z.boolean(),
  organizationId: z.string().uuid(),
  tenantId: z.string().uuid(),
  createdAt: z.date(),
  updatedAt: z.date(),
})

const pipelineListResponseSchema = z.object({
  items: z.array(pipelineItemSchema),
  total: z.number(),
})

const pipelineCreateResponseSchema = z.object({
  id: z.string().uuid().nullable(),
})

const pipelineOkResponseSchema = z.object({
  ok: z.boolean(),
})

const pipelineErrorSchema = z.object({
  error: z.string(),
})

export const openApi: OpenApiRouteDoc = {
  tag: 'Customers',
  summary: 'Manage customer pipelines',
  methods: {
    GET: {
      summary: 'List pipelines',
      description: 'Returns a list of pipelines scoped to the authenticated organization.',
      query: z.object({ isDefault: z.string().optional() }),
      responses: [
        { status: 200, description: 'Pipeline list', schema: pipelineListResponseSchema },
      ],
      errors: [
        { status: 401, description: 'Unauthorized', schema: pipelineErrorSchema },
        { status: 400, description: 'Invalid request', schema: pipelineErrorSchema },
      ],
    },
    POST: {
      summary: 'Create pipeline',
      description: 'Creates a new pipeline within the authenticated organization.',
      requestBody: { contentType: 'application/json', schema: pipelineCreateSchema },
      responses: [
        { status: 201, description: 'Pipeline created', schema: pipelineCreateResponseSchema },
      ],
      errors: [
        { status: 400, description: 'Validation failed', schema: pipelineErrorSchema },
        { status: 401, description: 'Unauthorized', schema: pipelineErrorSchema },
      ],
    },
    PUT: {
      summary: 'Update pipeline',
      description: 'Updates an existing pipeline.',
      requestBody: { contentType: 'application/json', schema: pipelineUpdateSchema },
      responses: [
        { status: 200, description: 'Pipeline updated', schema: pipelineOkResponseSchema },
      ],
      errors: [
        { status: 400, description: 'Validation failed', schema: pipelineErrorSchema },
        { status: 404, description: 'Pipeline not found', schema: pipelineErrorSchema },
      ],
    },
    DELETE: {
      summary: 'Delete pipeline',
      description: 'Deletes a pipeline. Returns 409 if active deals exist.',
      requestBody: { contentType: 'application/json', schema: pipelineDeleteSchema },
      responses: [
        { status: 200, description: 'Pipeline deleted', schema: pipelineOkResponseSchema },
      ],
      errors: [
        { status: 409, description: 'Pipeline has active deals', schema: pipelineErrorSchema },
        { status: 404, description: 'Pipeline not found', schema: pipelineErrorSchema },
      ],
    },
  },
}
