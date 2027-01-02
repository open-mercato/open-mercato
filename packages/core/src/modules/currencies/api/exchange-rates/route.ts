import { NextResponse } from 'next/server'
import { z } from 'zod'
import { makeCrudRoute } from '@open-mercato/shared/lib/crud/factory'
import { withScopedPayload } from '@open-mercato/shared/lib/api/scoped'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { ExchangeRate } from '../../data/entities'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { FilterQuery } from '@mikro-orm/core'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import type { OrganizationScopeService } from '@open-mercato/shared/lib/auth/principal-service'
import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import { SELECTED_ORGANIZATION_COOKIE } from '@open-mercato/shared/lib/scope/cookies'
import { resolveScopedOrganizationIds } from '../../lib/organizationScope'
import { exchangeRateCreateSchema, exchangeRateUpdateSchema } from '../../data/validators'
import {
  createCurrenciesCrudOpenApi,
  createPagedListResponseSchema,
  defaultOkResponseSchema,
} from '../openapi'

const routeMetadata = {
  GET: { requireAuth: true, requireFeatures: ['currencies.rates.view'] },
  POST: { requireAuth: true, requireFeatures: ['currencies.rates.manage'] },
  PUT: { requireAuth: true, requireFeatures: ['currencies.rates.manage'] },
  DELETE: { requireAuth: true, requireFeatures: ['currencies.rates.manage'] },
}

export const metadata = routeMetadata

const rawBodySchema = z.looseObject({})
type CrudInput = Record<string, unknown>

const crud = makeCrudRoute<CrudInput, CrudInput, Record<string, unknown>>({
  metadata: routeMetadata,
  orm: {
    entity: ExchangeRate,
    idField: 'id',
    orgField: 'organizationId',
    tenantField: 'tenantId',
    softDeleteField: 'deletedAt',
  },
  events: {
    module: 'currencies',
    entity: 'exchange_rate',
    persistent: true,
  },
  actions: {
    create: {
      commandId: 'currencies.exchange_rates.create',
      schema: rawBodySchema,
      mapInput: async ({ parsed, ctx }) => {
        const { translate } = await resolveTranslations()
        return withScopedPayload(parsed, ctx, translate)
      },
      response: ({ result }) => ({ id: String(result.exchangeRateId) }),
      status: 201,
    },
    update: {
      commandId: 'currencies.exchange_rates.update',
      schema: rawBodySchema,
      mapInput: ({ parsed }) => parsed,
      response: () => ({ ok: true }),
    },
    delete: {
      commandId: 'currencies.exchange_rates.delete',
      schema: rawBodySchema,
      mapInput: ({ raw, ctx }) => {
        const rawRecord = raw as Record<string, unknown>
        const body = rawRecord.body as Record<string, unknown> | undefined
        const query = rawRecord.query as Record<string, unknown> | undefined
        const candidate = body?.id ?? query?.id
        return {
          id: typeof candidate === 'string' ? candidate : undefined,
          organizationId: ctx.selectedOrganizationId ?? (Array.isArray(ctx.organizationIds) && ctx.organizationIds.length === 1 ? ctx.organizationIds[0] : undefined),
          tenantId: ctx.auth?.tenantId ?? undefined,
        }
      },
      response: () => ({ ok: true }),
    },
  },
})

const listQuerySchema = z
  .object({
    id: z.string().uuid().optional(),
    page: z.coerce.number().min(1).default(1),
    pageSize: z.coerce.number().min(1).max(100).default(50),
    sortField: z.enum(['fromCurrencyCode', 'toCurrencyCode', 'date', 'createdAt', 'updatedAt']).optional(),
    sortDir: z.enum(['asc', 'desc']).optional(),
    fromCurrencyCode: z.string().optional(),
    toCurrencyCode: z.string().optional(),
    isActive: z.enum(['true', 'false']).optional(),
    source: z.string().optional(),
    type: z.enum(['buy', 'sell', 'average']).optional(),
  })
  .loose()

type ExchangeRateRow = {
  id: string
  fromCurrencyCode: string
  toCurrencyCode: string
  rate: string
  date: string
  source: string
  type: string | null
  externalReference: string | null
  metadata: Record<string, unknown> | null
  isActive: boolean
  createdAt: string | null
  updatedAt: string | null
  organizationId: string
  tenantId: string
}

const toRow = (rate: ExchangeRate): ExchangeRateRow => ({
  id: String(rate.id),
  fromCurrencyCode: String(rate.fromCurrencyCode),
  toCurrencyCode: String(rate.toCurrencyCode),
  rate: String(rate.rate),
  date: rate.date.toISOString(),
  source: String(rate.source),
  type: rate.type ?? null,
  externalReference: rate.externalReference ?? null,
  metadata: rate.metadata ?? null,
  isActive: !!rate.isActive,
  createdAt: rate.createdAt ? rate.createdAt.toISOString() : null,
  updatedAt: rate.updatedAt ? rate.updatedAt.toISOString() : null,
  organizationId: String(rate.organizationId),
  tenantId: String(rate.tenantId),
})

export async function GET(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth || !auth.tenantId) {
    return NextResponse.json({ items: [], total: 0, page: 1, pageSize: 50, totalPages: 1 }, { status: 401 })
  }

  const url = new URL(req.url)
  const parsed = listQuerySchema.safeParse({
    id: url.searchParams.get('id') ?? undefined,
    page: url.searchParams.get('page') ?? undefined,
    pageSize: url.searchParams.get('pageSize') ?? undefined,
    sortField: url.searchParams.get('sortField') ?? undefined,
    sortDir: url.searchParams.get('sortDir') ?? undefined,
    fromCurrencyCode: url.searchParams.get('fromCurrencyCode') ?? undefined,
    toCurrencyCode: url.searchParams.get('toCurrencyCode') ?? undefined,
    isActive: url.searchParams.get('isActive') ?? undefined,
    source: url.searchParams.get('source') ?? undefined,
    type: url.searchParams.get('type') ?? undefined,
  })
  if (!parsed.success) {
    return NextResponse.json({ items: [], total: 0, page: 1, pageSize: 50, totalPages: 1 }, { status: 400 })
  }

  const container = await createRequestContainer()
  const em = container.resolve('em') as EntityManager

  const { id, page, pageSize, sortField, sortDir, fromCurrencyCode, toCurrencyCode, isActive, source, type } = parsed.data
  const organizationScopeService = container.resolve('organizationScopeService') as OrganizationScopeService
  const scope = await organizationScopeService.resolveForRequest({ auth, request: req })
  if (Array.isArray(scope.allowedIds) && scope.allowedIds.length === 0) {
    const { translate } = await resolveTranslations()
    return NextResponse.json({ error: translate('api.errors.forbidden', 'Forbidden') }, { status: 403 })
  }
  if (scope.selectionRejected) {
    const { translate } = await resolveTranslations()
    return NextResponse.json(
      {
        error: translate(
          'directory.errors.organizationSelectionInvalid',
          'Your selected organization is no longer available. Please re-select an organization and try again.',
        ),
        code: 'organization_selection_invalid',
      },
      {
        status: 422,
        headers: { 'set-cookie': `${SELECTED_ORGANIZATION_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax` },
      },
    )
  }
  if (isExplicitlyEmptyOrganizationScope(scope)) {
    const { translate } = await resolveTranslations()
    return NextResponse.json({ error: translate('api.errors.forbidden', 'Forbidden') }, { status: 403 })
  }
  const organizationIds = resolveScopedOrganizationIds(scope, auth)
  if (organizationIds && organizationIds.length === 0) {
    return NextResponse.json({ items: [], total: 0, page, pageSize, totalPages: 1 })
  }
  const where: FilterQuery<ExchangeRate> = {
    tenantId: auth.tenantId,
    deletedAt: null,
  }
  if (organizationIds && organizationIds.length === 1) {
    where.organizationId = organizationIds[0]
  } else if (organizationIds && organizationIds.length > 1) {
    where.organizationId = { $in: organizationIds }
  }

  if (id) where.id = id
  if (fromCurrencyCode) where.fromCurrencyCode = fromCurrencyCode
  if (toCurrencyCode) where.toCurrencyCode = toCurrencyCode
  if (source) where.source = source
  if (type) where.type = type
  if (isActive === 'true') where.isActive = true
  if (isActive === 'false') where.isActive = false

  const fieldMap: Record<string, string> = {
    fromCurrencyCode: 'fromCurrencyCode',
    toCurrencyCode: 'toCurrencyCode',
    date: 'date',
    createdAt: 'createdAt',
    updatedAt: 'updatedAt',
  }
  const orderBy: Record<string, 'ASC' | 'DESC'> = {}
  if (sortField) {
    const mapped = fieldMap[sortField] || 'date'
    orderBy[mapped] = sortDir === 'desc' ? 'DESC' : 'ASC'
  } else {
    orderBy.date = 'DESC'
  }

  const offset = (page - 1) * pageSize
  const [rows, total] = await em.findAndCount(ExchangeRate, where, { orderBy, limit: pageSize, offset })
  const items = rows.map(toRow)
  const totalPages = Math.max(1, Math.ceil(total / pageSize))

  return NextResponse.json({ items, total, page, pageSize, totalPages })
}

export const POST = crud.POST
export const PUT = crud.PUT
export const DELETE = crud.DELETE

const exchangeRateListItemSchema = z.object({
  id: z.string().uuid(),
  fromCurrencyCode: z.string(),
  toCurrencyCode: z.string(),
  rate: z.string(),
  date: z.string(),
  source: z.string(),
  type: z.string().nullable(),
  externalReference: z.string().nullable(),
  metadata: z.record(z.string(), z.unknown()).nullable(),
  isActive: z.boolean(),
  createdAt: z.string().nullable(),
  updatedAt: z.string().nullable(),
  organizationId: z.string().uuid(),
  tenantId: z.string().uuid(),
})

export const openApi = createCurrenciesCrudOpenApi({
  resourceName: 'ExchangeRate',
  pluralName: 'ExchangeRates',
  querySchema: listQuerySchema,
  listResponseSchema: createPagedListResponseSchema(exchangeRateListItemSchema),
  create: {
    schema: exchangeRateCreateSchema,
    description: 'Creates a new exchange rate.',
  },
  update: {
    schema: exchangeRateUpdateSchema,
    responseSchema: defaultOkResponseSchema,
    description: 'Updates an existing exchange rate by id.',
  },
  del: {
    schema: z.object({ id: z.string().uuid() }),
    responseSchema: defaultOkResponseSchema,
    description: 'Deletes an exchange rate by id.',
  },
})
