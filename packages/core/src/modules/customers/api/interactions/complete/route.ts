import { NextResponse } from 'next/server'
import { z } from 'zod'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { isSuperAdminAuth } from '@open-mercato/shared/lib/auth/superAdmin'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import type { CommandBus } from '@open-mercato/shared/lib/commands'
import { interactionCompleteSchema, type InteractionCompleteInput } from '../../../data/validators'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { resolveAuthActorId } from '../../../lib/interactionRequestContext'
import { withOperationMetadata } from '../../../lib/operationMetadata'
import {
  assertExplicitBodyScopeMatches,
  buildCrudErrorResponse,
  buildScopedCommandContext,
  normalizeScopeId,
  resolveAuthorizedSingleOrgScope,
} from '../../../lib/authorizedOrgScope'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'

const logger = createLogger('customers')

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['customers.interactions.manage'] },
}

export async function POST(req: Request) {
  try {
    const container = await createRequestContainer()
    const auth = await getAuthFromRequest(req)
    const { translate } = await resolveTranslations()
    if (!auth || !normalizeScopeId(auth.sub) || (!isSuperAdminAuth(auth) && !normalizeScopeId(auth.tenantId))) {
      throw new CrudHttpError(401, { error: translate('customers.errors.unauthorized', 'Unauthorized') })
    }
    const scope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
    const resolved = await resolveAuthorizedSingleOrgScope({
      container,
      scope,
      auth,
      request: req,
      translate,
    })
    const ctx = buildScopedCommandContext({ container, resolved, request: req })

    const rawBody = await readJsonSafe<Record<string, unknown>>(req, {})
    const body = assertExplicitBodyScopeMatches(rawBody, resolved, translate)
    let parsed = interactionCompleteSchema.parse(body)
    const guardUserId = resolveAuthActorId(resolved.scopedAuth)
    const guardResult = await runRouteMutationGuards({
      container,
      req,
      auth: {
        tenantId: resolved.tenantId,
        organizationId: resolved.organizationId,
        userId: guardUserId,
      },
      input: {
        resourceKind: 'customers.interaction',
        resourceId: parsed.id,
        operation: 'custom',
        mutationPayload: parsed,
      },
      legacyOperation: 'custom',
    })
    if (!guardResult.ok) {
      return guardResult.response
    }
    if (guardResult.modifiedPayload) {
      parsed = interactionCompleteSchema.parse({ ...guardResult.modifiedPayload, id: parsed.id })
    }

    const commandBus = ctx.container.resolve('commandBus') as CommandBus
    const { logEntry } = await commandBus.execute<InteractionCompleteInput, { interactionId: string }>(
      'customers.interactions.complete',
      { input: parsed, ctx },
    )
    await guardResult.runAfterSuccess()
    return withOperationMetadata(
      NextResponse.json({ ok: true }),
      logEntry,
      { resourceKind: 'customers.interaction', resourceId: parsed.id },
    )
  } catch (err) {
    if (isCrudHttpError(err)) {
      return buildCrudErrorResponse(err)
    }
    const interceptorRejection = getCommandInterceptorHttpRejection(err)
    if (interceptorRejection) {
      return NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status })
    }
    if (err instanceof z.ZodError) {
      return NextResponse.json({ error: 'Validation failed', details: err.issues }, { status: 400 })
    }
    logger.error('customers.interactions.complete failed', { err })
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}

const okResponseSchema = z.object({ ok: z.boolean() })
const errorSchema = z.object({ error: z.string() })

export const openApi: OpenApiRouteDoc = {
  tag: 'Customers',
  summary: 'Complete an interaction',
  methods: {
    POST: {
      summary: 'Complete an interaction',
      description: 'Marks an interaction as done and sets occurredAt to current time (or a provided timestamp).',
      requestBody: { contentType: 'application/json', schema: interactionCompleteSchema },
      responses: [
        { status: 200, description: 'Interaction completed', schema: okResponseSchema },
      ],
      errors: [
        { status: 400, description: 'Validation failed', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 404, description: 'Interaction not found', schema: errorSchema },
      ],
    },
  },
}
