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
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import type { EntityManager } from '@mikro-orm/postgresql'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { salesSettingsUpsertSchema, type SalesSettingsUpsertInput } from '../../../data/validators'
import { loadSalesSettings } from '../../../commands/settings'
import { SalesDocumentNumberGenerator } from '../../../services/salesDocumentNumberGenerator'
import { DOCUMENT_NUMBER_TOKENS, DEFAULT_ORDER_NUMBER_FORMAT, DEFAULT_QUOTE_NUMBER_FORMAT } from '../../../lib/documentNumberTokens'
import { withScopedPayload } from '../../utils'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'

const logger = createLogger('sales')

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['sales.settings.manage'] },
  PUT: { requireAuth: true, requireFeatures: ['sales.settings.manage'] },
}

type SettingsRouteContext = {
  ctx: CommandRuntimeContext
  em: EntityManager
  generator: SalesDocumentNumberGenerator
  translate: (key: string, fallback?: string) => string
  organizationId: string
  tenantId: string
}

async function resolveSettingsContext(req: Request): Promise<SettingsRouteContext> {
  const container = await createRequestContainer()
  const auth = await getAuthFromRequest(req)
  const { translate } = await resolveTranslations()
  if (!auth) {
    throw new CrudHttpError(401, { error: translate('sales.settings.errors.unauthorized', 'Unauthorized') })
  }

  const scope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
  const resolved = await resolveAuthorizedSingleOrgScope({
    container,
    scope,
    auth,
    request: req,
    translate,
    messages: {
      unauthorizedKey: 'sales.settings.errors.unauthorized',
      organizationRequiredKey: 'sales.settings.errors.organization_required',
    },
  })

  const ctx: CommandRuntimeContext = {
    container,
    auth: resolved.scopedAuth,
    organizationScope: resolved.organizationScope,
    selectedOrganizationId: resolved.organizationId,
    organizationIds: resolved.organizationIds,
    request: req,
  }

  const em = container.resolve('em') as EntityManager
  const generator = container.resolve('salesDocumentNumberGenerator') as SalesDocumentNumberGenerator

  return {
    ctx,
    em,
    generator,
    translate,
    tenantId: resolved.tenantId,
    organizationId: resolved.organizationId,
  }
}

export async function GET(req: Request) {
  try {
    const { em, generator, organizationId, tenantId } = await resolveSettingsContext(req)
    const record = await loadSalesSettings(em, { tenantId, organizationId })
    const sequences = await generator.peekSequences({ organizationId, tenantId })
    return NextResponse.json({
      orderNumberFormat: record?.orderNumberFormat ?? DEFAULT_ORDER_NUMBER_FORMAT,
      quoteNumberFormat: record?.quoteNumberFormat ?? DEFAULT_QUOTE_NUMBER_FORMAT,
      nextOrderNumber: sequences.order,
      nextQuoteNumber: sequences.quote,
      tokens: DOCUMENT_NUMBER_TOKENS,
    })
  } catch (err) {
    if (isCrudHttpError(err)) {
      return buildCrudErrorResponse(err)
    }
    const { translate } = await resolveTranslations()
    logger.error('sales.settings.document-numbers.get failed', { err })
    return NextResponse.json(
      { error: translate('sales.settings.errors.load_failed', 'Failed to load sales settings') },
      { status: 400 }
    )
  }
}

export async function PUT(req: Request) {
  try {
    const { ctx, translate, generator, organizationId, tenantId } = await resolveSettingsContext(req)
    const rawPayload = await readJsonSafe(req, {})
    const payload = assertExplicitBodyScopeMatches(
      rawPayload,
      { tenantId, organizationId },
      { translate },
    ) as Record<string, unknown>
    const scoped = withScopedPayload(payload, ctx, translate)
    let input = salesSettingsUpsertSchema.parse(scoped)

    const guardResult = await runRouteMutationGuards({
      container: ctx.container,
      req,
      auth: { tenantId, organizationId, userId: ctx.auth!.sub },
      input: {
        resourceKind: 'sales.settings',
        resourceId: organizationId,
        operation: 'update',
        mutationPayload: input,
      },
    })
    if (!guardResult.ok) {
      return guardResult.response
    }
    if (guardResult.modifiedPayload) {
      input = salesSettingsUpsertSchema.parse({
        ...guardResult.modifiedPayload,
        tenantId: input.tenantId,
        organizationId: input.organizationId,
      })
    }

    const commandBus = ctx.container.resolve('commandBus') as CommandBus
    const { result } = await commandBus.execute<
      SalesSettingsUpsertInput,
      {
        settingsId: string
        orderNumberFormat: string
        quoteNumberFormat: string
        nextOrderNumber: number
        nextQuoteNumber: number
      }
    >('sales.settings.save', { input, ctx })

    await guardResult.runAfterSuccess()

    const sequences = await generator.peekSequences({ organizationId, tenantId })

    return NextResponse.json({
      orderNumberFormat: result?.orderNumberFormat ?? input.orderNumberFormat,
      quoteNumberFormat: result?.quoteNumberFormat ?? input.quoteNumberFormat,
      nextOrderNumber: result?.nextOrderNumber ?? sequences.order,
      nextQuoteNumber: result?.nextQuoteNumber ?? sequences.quote,
      tokens: DOCUMENT_NUMBER_TOKENS,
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
    logger.error('sales.settings.document-numbers.put failed', { err })
    return NextResponse.json(
      { error: translate('sales.settings.errors.save_failed', 'Failed to save sales settings') },
      { status: 400 }
    )
  }
}

const settingsResponseSchema = z.object({
  orderNumberFormat: z.string(),
  quoteNumberFormat: z.string(),
  nextOrderNumber: z.number(),
  nextQuoteNumber: z.number(),
  tokens: z
    .array(
      z.object({
        token: z.string(),
        description: z.string(),
      })
    )
    .optional(),
})

const settingsErrorSchema = z.object({
  error: z.string(),
})

export const openApi: OpenApiRouteDoc = {
  tag: 'Sales',
  summary: 'Sales document numbering settings',
  methods: {
    GET: {
      summary: 'Get document numbering settings',
      responses: [
        { status: 200, description: 'Current numbering formats and counters', schema: settingsResponseSchema },
        { status: 401, description: 'Unauthorized', schema: settingsErrorSchema },
        { status: 403, description: 'Forbidden', schema: settingsErrorSchema },
        { status: 400, description: 'Missing scope', schema: settingsErrorSchema },
        { status: 422, description: 'Selected organization is no longer available', schema: z.object({ error: z.string(), code: z.literal('organization_selection_invalid') }) },
      ],
    },
    PUT: {
      summary: 'Update document numbering settings',
      requestBody: {
        contentType: 'application/json',
        schema: salesSettingsUpsertSchema,
      },
      responses: [
        { status: 200, description: 'Updated numbering formats and counters', schema: settingsResponseSchema },
        { status: 401, description: 'Unauthorized', schema: settingsErrorSchema },
        {
          status: 403,
          description: 'Changing a counter requires sales.documents.number.edit or target scope is forbidden',
          schema: settingsErrorSchema,
        },
        { status: 400, description: 'Invalid payload', schema: settingsErrorSchema },
        { status: 422, description: 'Selected organization is no longer available', schema: z.object({ error: z.string(), code: z.literal('organization_selection_invalid') }) },
      ],
    },
  },
}
