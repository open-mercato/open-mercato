import { NextResponse } from 'next/server'
import { z } from 'zod'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import {
  assertExplicitBodyScopeMatches,
  buildCrudErrorResponse,
  buildScopedCommandContext,
  resolveAuthorizedSingleOrgScope,
} from '../../../lib/quotesSettingsOrgScope'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import type { EntityManager } from '@mikro-orm/postgresql'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { salesEditingSettingsSchema, salesSettingsUpsertSchema } from '../../../data/validators'
import { loadSalesSettings } from '../../../commands/settings'
import { DEFAULT_ORDER_NUMBER_FORMAT, DEFAULT_QUOTE_NUMBER_FORMAT } from '../../../lib/documentNumberTokens'
import { withScopedPayload } from '../../utils'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { ensureSalesDictionary } from '../../../lib/dictionaries'
import { DictionaryEntry } from '@open-mercato/core/modules/dictionaries/data/entities'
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
  const ctx = buildScopedCommandContext({ container, resolved, request: req })

  const em = container.resolve('em') as EntityManager

  return {
    ctx,
    em,
    translate,
    tenantId: resolved.tenantId,
    organizationId: resolved.organizationId,
  }
}

async function loadStatusOptions(em: EntityManager, tenantId: string, organizationId: string) {
  const dictionary = await ensureSalesDictionary({
    em,
    tenantId,
    organizationId,
    kind: 'order-status',
  })
  const entries = await em.find(
    DictionaryEntry,
    {
      dictionary,
      tenantId,
      organizationId,
    },
    { orderBy: { value: 'asc' } }
  )
  return entries.map((entry) => ({
    id: entry.id,
    value: entry.value ?? '',
    label: entry.label ?? entry.value ?? '',
  }))
}

export async function GET(req: Request) {
  try {
    const { em, organizationId, tenantId } = await resolveSettingsContext(req)
    const record = await loadSalesSettings(em, { tenantId, organizationId })
    const orderStatuses = await loadStatusOptions(em, tenantId, organizationId)

    return NextResponse.json({
      orderCustomerEditableStatuses: record?.orderCustomerEditableStatuses ?? null,
      orderAddressEditableStatuses: record?.orderAddressEditableStatuses ?? null,
      orderStatuses,
    })
  } catch (err) {
    if (isCrudHttpError(err)) {
      return buildCrudErrorResponse(err)
    }
    const { translate } = await resolveTranslations()
    logger.error('sales.settings.order-editing.get failed', { err })
    return NextResponse.json(
      { error: translate('sales.settings.errors.load_failed', 'Failed to load sales settings') },
      { status: 400 }
    )
  }
}

export async function PUT(req: Request) {
  try {
    const { ctx, translate, organizationId, tenantId, em } = await resolveSettingsContext(req)
    const rawPayload = await readJsonSafe<Record<string, unknown>>(req, {})
    const payload = (assertExplicitBodyScopeMatches(
      rawPayload,
      { tenantId, organizationId },
      translate,
    ) ?? {}) as Record<string, unknown>
    const scoped = withScopedPayload(payload, ctx, translate)
    let parsed = salesEditingSettingsSchema.parse(scoped)

    const guardResult = await runRouteMutationGuards({
      container: ctx.container,
      req,
      auth: { tenantId, organizationId, userId: ctx.auth!.sub },
      input: {
        resourceKind: 'sales.settings',
        resourceId: organizationId,
        operation: 'update',
        mutationPayload: parsed,
      },
    })
    if (!guardResult.ok) {
      return guardResult.response
    }
    if (guardResult.modifiedPayload) {
      parsed = salesEditingSettingsSchema.parse({
        ...guardResult.modifiedPayload,
        tenantId: parsed.tenantId,
        organizationId: parsed.organizationId,
      })
    }

    const current = await loadSalesSettings(em, { tenantId, organizationId })
    const commandInput = salesSettingsUpsertSchema.parse({
      ...parsed,
      orderNumberFormat: parsed.orderNumberFormat ?? current?.orderNumberFormat ?? DEFAULT_ORDER_NUMBER_FORMAT,
      quoteNumberFormat: parsed.quoteNumberFormat ?? current?.quoteNumberFormat ?? DEFAULT_QUOTE_NUMBER_FORMAT,
      orderNextNumber: payload.orderNextNumber,
      quoteNextNumber: payload.quoteNextNumber,
    })

    const commandBus = ctx.container.resolve('commandBus') as CommandBus
    const response = await commandBus.execute('sales.settings.save', { input: commandInput, ctx })
    const result = (response as { result?: { orderCustomerEditableStatuses?: string[] | null; orderAddressEditableStatuses?: string[] | null } }).result

    await guardResult.runAfterSuccess()

    const orderStatuses = await loadStatusOptions(em, tenantId, organizationId)

    return NextResponse.json({
      orderCustomerEditableStatuses: result?.orderCustomerEditableStatuses ?? null,
      orderAddressEditableStatuses: result?.orderAddressEditableStatuses ?? null,
      orderStatuses,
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
    logger.error('sales.settings.order-editing.put failed', { err })
    return NextResponse.json(
      { error: translate('sales.settings.errors.save_failed', 'Failed to save sales settings') },
      { status: 400 }
    )
  }
}

const orderStatusOptionSchema = z.object({
  id: z.string().uuid(),
  value: z.string(),
  label: z.string(),
})

const settingsResponseSchema = z.object({
  orderCustomerEditableStatuses: z.array(z.string()).nullable(),
  orderAddressEditableStatuses: z.array(z.string()).nullable(),
  orderStatuses: z.array(orderStatusOptionSchema),
})

const settingsErrorSchema = z.object({
  error: z.string(),
  code: z.string().optional(),
})

export const openApi: OpenApiRouteDoc = {
  tag: 'Sales',
  summary: 'Sales order editing settings',
  methods: {
    GET: {
      summary: 'Get order editing guards',
      responses: [
        { status: 200, description: 'Current order editing guards', schema: settingsResponseSchema },
        { status: 400, description: 'Missing scope', schema: settingsErrorSchema },
        { status: 401, description: 'Unauthorized', schema: settingsErrorSchema },
        { status: 403, description: 'Forbidden', schema: settingsErrorSchema },
        { status: 422, description: 'Selected organization is no longer available', schema: settingsErrorSchema },
      ],
    },
    PUT: {
      summary: 'Update order editing guards',
      requestBody: {
        contentType: 'application/json',
        schema: salesEditingSettingsSchema,
      },
      responses: [
        { status: 200, description: 'Updated order editing guards', schema: settingsResponseSchema },
        { status: 400, description: 'Invalid payload', schema: settingsErrorSchema },
        { status: 401, description: 'Unauthorized', schema: settingsErrorSchema },
        {
          status: 403,
          description: 'Forbidden or changing a document-number counter requires sales.documents.number.edit',
          schema: settingsErrorSchema,
        },
        { status: 422, description: 'Selected organization is no longer available', schema: settingsErrorSchema },
      ],
    },
  },
}
