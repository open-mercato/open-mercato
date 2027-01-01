import { NextResponse } from 'next/server'
import { z } from 'zod'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import {
  assertExplicitBodyScopeMatches,
  buildCrudErrorResponse,
  resolveAuthorizedSingleOrgScope,
} from '@open-mercato/core/modules/sales/lib/authorizedOrgScope'
import { serializeOperationMetadata } from '@open-mercato/shared/lib/commands/operationMetadata'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { withScopedPayload } from '../../utils'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'

const logger = createLogger('sales')

const convertSchema = z.object({
  quoteId: z.string().uuid(),
  orderId: z.string().uuid().optional(),
  orderNumber: z.string().trim().max(191).optional(),
})

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['sales.quotes.manage', 'sales.orders.manage'] },
}

type RequestContext = {
  ctx: CommandRuntimeContext
  translate: (key: string, fallback?: string) => string
  resolvedScope: { tenantId: string; organizationId: string }
}

async function resolveRequestContext(req: Request): Promise<RequestContext> {
  const container = await createRequestContainer()
  const auth = await getAuthFromRequest(req)
  const { translate } = await resolveTranslations()

  if (!auth) {
    throw new CrudHttpError(401, { error: translate('sales.documents.errors.unauthorized', 'Unauthorized') })
  }

  const scope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
  const resolved = await resolveAuthorizedSingleOrgScope({
    container,
    scope,
    auth,
    request: req,
    translate,
  })

  const ctx: CommandRuntimeContext = {
    container,
    auth: resolved.scopedAuth,
    organizationScope: resolved.organizationScope,
    selectedOrganizationId: resolved.organizationId,
    organizationIds: resolved.organizationIds,
    request: req,
  }

  return {
    ctx,
    translate,
    resolvedScope: {
      tenantId: resolved.tenantId,
      organizationId: resolved.organizationId,
    },
  }
}

export async function POST(req: Request) {
  try {
    const { ctx, translate, resolvedScope } = await resolveRequestContext(req)
    const rawPayload = await readJsonSafe(req, {})
    const payload = assertExplicitBodyScopeMatches(rawPayload, resolvedScope, { translate }) as Record<string, unknown>
    const scoped = withScopedPayload(payload ?? {}, ctx, translate)
    const input = convertSchema.parse(scoped)
    const guardResult = await runRouteMutationGuards({
      container: ctx.container,
      req,
      auth: {
        tenantId: resolvedScope.tenantId,
        organizationId: resolvedScope.organizationId,
        userId: ctx.auth?.sub ?? '',
      },
      input: {
        resourceKind: 'sales.quote',
        resourceId: input.quoteId,
        operation: 'update',
        mutationPayload: input,
      },
    })
    if (!guardResult.ok) {
      return guardResult.response
    }
    const commandBus = ctx.container.resolve('commandBus') as CommandBus
    const { result, logEntry } = await commandBus.execute<
      { quoteId: string; orderId?: string; orderNumber?: string },
      { orderId: string }
    >('sales.quotes.convert_to_order', { input, ctx })

    const orderId = result?.orderId ?? input.orderId ?? input.quoteId
    const jsonResponse = NextResponse.json({ orderId })

    if (logEntry?.undoToken && logEntry?.id && logEntry?.commandId) {
      jsonResponse.headers.set(
        'x-om-operation',
        serializeOperationMetadata({
          id: logEntry.id,
          undoToken: logEntry.undoToken,
          commandId: logEntry.commandId,
          actionLabel: logEntry.actionLabel ?? null,
          resourceKind: logEntry.resourceKind ?? 'sales.order',
          resourceId: logEntry.resourceId ?? orderId,
          executedAt: logEntry.createdAt instanceof Date
            ? logEntry.createdAt.toISOString()
            : typeof logEntry.createdAt === 'string'
              ? logEntry.createdAt
              : new Date().toISOString(),
        })
      )
    }

    await guardResult.runAfterSuccess()

    return jsonResponse
  } catch (err) {
    if (isCrudHttpError(err)) {
      return buildCrudErrorResponse(err)
    }
    const interceptorRejection = getCommandInterceptorHttpRejection(err)
    if (interceptorRejection) {
      return NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status })
    }
    const { translate } = await resolveTranslations()
    logger.error('sales.quotes.convert failed', { err })
    return NextResponse.json(
      { error: translate('sales.documents.detail.convertError', 'Failed to convert quote.') },
      { status: 400 }
    )
  }
}

const convertResponseSchema = z.object({
  orderId: z.string().uuid(),
})

export const openApi: OpenApiRouteDoc = {
  tag: 'Sales',
  summary: 'Convert quote to order',
  methods: {
    POST: {
      summary: 'Convert quote',
      description: 'Creates a sales order from a quote and removes the original quote record.',
      requestBody: {
        contentType: 'application/json',
        schema: convertSchema,
      },
      responses: [
        { status: 200, description: 'Conversion succeeded', schema: convertResponseSchema },
        { status: 400, description: 'Invalid payload', schema: z.object({ error: z.string() }) },
        { status: 401, description: 'Unauthorized', schema: z.object({ error: z.string() }) },
        { status: 403, description: 'Forbidden', schema: z.object({ error: z.string() }) },
        { status: 409, description: 'Conflict detected', schema: z.object({ error: z.string(), code: z.string().optional() }) },
        { status: 422, description: 'Selected organization is no longer available', schema: z.object({ error: z.string(), code: z.literal('organization_selection_invalid') }) },
        { status: 423, description: 'Record locked', schema: z.object({ error: z.string(), code: z.string().optional() }) },
      ],
    },
  },
}
