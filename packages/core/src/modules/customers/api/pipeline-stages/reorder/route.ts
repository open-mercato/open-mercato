import { NextResponse } from 'next/server'
import { z } from 'zod'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import type { CommandBus } from '@open-mercato/shared/lib/commands'
import { pipelineStageReorderSchema, type PipelineStageReorderInput } from '../../../data/validators'
import { withScopedPayload } from '../../utils'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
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
} from '../../../lib/authorizedOrgScope'

const logger = createLogger('customers')

const PIPELINE_STAGE_RESOURCE_KIND = 'customers.pipelineStage'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['customers.pipelines.manage'] },
}

export async function POST(req: Request) {
  try {
    const container = await createRequestContainer()
    const auth = await getAuthFromRequest(req)
    const { translate } = await resolveTranslations()
    if (!auth || !normalizeScopeId(auth.sub)) {
      throw new CrudHttpError(401, { error: translate('customers.errors.unauthorized', 'Unauthorized') })
    }
    const rawBody = await req.json().catch(() => ({}))
    const requestedOrganizationId = readExplicitBodyOrganizationId(rawBody)
    const scope = await resolveOrganizationScopeForRequest({
      container,
      auth,
      request: req,
      ...(requestedOrganizationId !== undefined ? { selectedId: requestedOrganizationId } : {}),
    })
    const resolved = await resolveAuthorizedSingleOrgScope({
      container,
      scope,
      auth,
      request: req,
      requestedOrganizationId,
      translate,
    })
    const ctx = buildScopedCommandContext({ container, resolved, request: req })
    const { organizationId, tenantId } = resolved

    const body = assertExplicitBodyScopeMatches(rawBody, resolved, translate) as Record<string, unknown>
    const scoped = withScopedPayload(body, ctx, translate)
    let input = pipelineStageReorderSchema.parse(scoped)

    const guardResult = await runRouteMutationGuards({
      container: ctx.container,
      req,
      auth: { tenantId, organizationId, userId: resolved.scopedAuth.sub },
      input: {
        resourceKind: PIPELINE_STAGE_RESOURCE_KIND,
        resourceId: organizationId,
        operation: 'custom',
        mutationPayload: input,
      },
      legacyOperation: 'custom',
    })
    if (!guardResult.ok) {
      return guardResult.response
    }
    if (guardResult.modifiedPayload) {
      input = pipelineStageReorderSchema.parse({
        ...guardResult.modifiedPayload,
        tenantId: input.tenantId,
        organizationId: input.organizationId,
      })
    }

    const commandBus = (ctx.container.resolve('commandBus') as CommandBus)
    await commandBus.execute<PipelineStageReorderInput, void>(
      'customers.pipeline-stages.reorder',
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
    logger.error('customers.pipeline-stages.reorder failed', { err })
    return NextResponse.json({ error: 'Failed to reorder pipeline stages' }, { status: 400 })
  }
}

const reorderOkResponseSchema = z.object({ ok: z.boolean() })
const reorderErrorSchema = z.object({ error: z.string() })

export const openApi: OpenApiRouteDoc = {
  tag: 'Customers',
  summary: 'Reorder pipeline stages',
  methods: {
    POST: {
      summary: 'Reorder pipeline stages',
      description: 'Updates the order of pipeline stages in bulk.',
      requestBody: { contentType: 'application/json', schema: pipelineStageReorderSchema },
      responses: [
        { status: 200, description: 'Stages reordered', schema: reorderOkResponseSchema },
      ],
      errors: [
        { status: 400, description: 'Validation failed', schema: reorderErrorSchema },
        { status: 401, description: 'Unauthorized', schema: reorderErrorSchema },
      ],
    },
  },
}
