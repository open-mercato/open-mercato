import { NextResponse } from 'next/server'
import { z } from 'zod'
import { makeCrudRoute } from '@open-mercato/shared/lib/crud/factory'
import { withScopedPayload } from '@open-mercato/shared/lib/api/scoped'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
<<<<<<< HEAD
import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import { isSuperAdminAuth } from '@open-mercato/shared/lib/auth/superAdmin'
import type { OrganizationScopeService } from '@open-mercato/shared/lib/auth/principal-service'
=======
import { resolveAuthorizedCurrencyOrganizationId } from '../../lib/organizationScope'
>>>>>>> dc96b8ff31 (fix(security): scope custom API routes and SSO admin context to authorized organization (#13899) (#14600))
import { Currency } from '../../data/entities'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { FilterQuery } from '@mikro-orm/core'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { isSuperAdminAuth } from '@open-mercato/shared/lib/auth/superAdmin'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { escapeLikePattern } from '@open-mercato/shared/lib/db/escapeLikePattern'
import { currencyCreateSchema, currencyUpdateSchema } from '../../data/validators'
import {
  createCurrenciesCrudOpenApi,
  createPagedListResponseSchema,
  defaultOkResponseSchema,
} from '../openapi'

const routeMetadata = {
  GET: { requireAuth: true, requireFeatures: ['currencies.view'] },
  POST: { requireAuth: true, requireFeatures: ['currencies.manage'] },
  PUT: { requireAuth: true, requireFeatures: ['currencies.manage'] },
  DELETE: { requireAuth: true, requireFeatures: ['currencies.manage'] },
}

export const metadata = routeMetadata

const rawBodySchema = z.object({}).loose()
type CrudInput = Record<string, unknown>

const crud = makeCrudRoute<CrudInput, CrudInput, Record<string, unknown>>({
  metadata: routeMetadata,
  orm: {
    entity: Currency,
    idField: 'id',
    orgField: 'organizationId',
    tenantField: 'tenantId',
    softDeleteField: 'deletedAt',
  },
  events: {
    module: 'currencies',
    entity: 'currency',
    persistent: true,
  },
  actions: {
    create: {
      commandId: 'currencies.currencies.create',
      schema: rawBodySchema,
      mapInput: async ({ parsed, ctx }) => {
        const { translate } = await resolveTranslations()
        return withScopedPayload(parsed, ctx, translate)
      },
      response: ({ result }) => ({ id: String(result.currencyId) }),
      status: 201,
    },
    update: {
      commandId: 'currencies.currencies.update',
      schema: rawBodySchema,
      mapInput: ({ parsed }) => parsed,
      response: () => ({ ok: true }),
    },
    delete: {
      commandId: 'currencies.currencies.delete',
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

const listQuerySchema = z.object({
  id: z.uuid().optional(),
  page: z.coerce.number().min(1).default(1),
  pageSize: z.coerce.number().min(1).max(100).default(50),
  search: z.string().optional(),
  sortField: z.enum(['code', 'name', 'createdAt', 'updatedAt']).optional(),
  sortDir: z.enum(['asc', 'desc']).optional(),
  isBase: z.enum(['true', 'false']).optional(),
  isActive: z.enum(['true', 'false']).optional(),
  code: z.string().optional(),
}).loose()

type CurrencyRow = {
  id: string
  code: string
  name: string
  symbol: string | null
  decimalPlaces: number
  thousandsSeparator: string | null
  decimalSeparator: string | null
  isBase: boolean
  isActive: boolean
  createdAt: string | null
  updatedAt: string | null
  organizationId: string
  tenantId: string
}

const toRow = (currency: Currency): CurrencyRow => ({
  id: String(currency.id),
  code: String(currency.code),
  name: String(currency.name),
  symbol: currency.symbol ?? null,
  decimalPlaces: currency.decimalPlaces,
  thousandsSeparator: currency.thousandsSeparator ?? null,
  decimalSeparator: currency.decimalSeparator ?? null,
  isBase: !!currency.isBase,
  isActive: !!currency.isActive,
  createdAt: currency.createdAt ? currency.createdAt.toISOString() : null,
  updatedAt: currency.updatedAt ? currency.updatedAt.toISOString() : null,
  organizationId: String(currency.organizationId),
  tenantId: String(currency.tenantId),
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
    search: url.searchParams.get('search') ?? undefined,
    sortField: url.searchParams.get('sortField') ?? undefined,
    sortDir: url.searchParams.get('sortDir') ?? undefined,
    isBase: url.searchParams.get('isBase') ?? undefined,
    isActive: url.searchParams.get('isActive') ?? undefined,
    code: url.searchParams.get('code') ?? undefined,
  })
  if (!parsed.success) {
    return NextResponse.json({ items: [], total: 0, page: 1, pageSize: 50, totalPages: 1 }, { status: 400 })
  }

  const container = await createRequestContainer()
  const em = container.resolve('em') as EntityManager
  const organizationScopeService = container.resolve('organizationScopeService') as OrganizationScopeService
  let organizationId: string | null
  try {
<<<<<<< HEAD
    if (organizationScopeService.resolveAuthorizedOrganizationIdForRequest) {
      organizationId = await organizationScopeService.resolveAuthorizedOrganizationIdForRequest({
        auth,
        request: req,
        allowAllOrganizations: true,
      })
    } else if (isSuperAdminAuth(auth)) {
      organizationId = auth.orgId ?? null
    } else {
      const scope = await organizationScopeService.resolveForRequest({ auth, request: req })
      if (isExplicitlyEmptyOrganizationScope(scope)) {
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
            headers: {
              'set-cookie': 'om_selected_org=; Path=/; Max-Age=0; SameSite=Lax',
            },
          },
        )
      }
      const allowedIds = scope.allowedIds ?? null
      const authOrgId = auth.orgId ?? null
      organizationId = scope.selectedId
        ?? (authOrgId && (!Array.isArray(allowedIds) || allowedIds.includes(authOrgId)) ? authOrgId : null)
        ?? (Array.isArray(allowedIds) && allowedIds.length ? allowedIds[0] : null)
    }
=======
    organizationId = await resolveAuthorizedCurrencyOrganizationId({
      container,
      auth,
      request: req,
      allowAllOrganizations: true,
    })
>>>>>>> dc96b8ff31 (fix(security): scope custom API routes and SSO admin context to authorized organization (#13899) (#14600))
  } catch (error) {
    if (!isCrudHttpError(error)) throw error
    return NextResponse.json(error.body, { status: error.status, ...(error.headers ? { headers: error.headers } : {}) })
  }
  if (!organizationId && !isSuperAdminAuth(auth)) {
    const { translate } = await resolveTranslations()
    return NextResponse.json({ error: translate('api.errors.forbidden', 'Forbidden') }, { status: 403 })
  }

  const { id, page, pageSize, search, sortField, sortDir, isBase, isActive, code } = parsed.data
  const filter: FilterQuery<Currency> = {
    tenantId: auth.tenantId,
    deletedAt: null,
  }
  if (organizationId) {
    filter.organizationId = organizationId
  }
  
  if (id) filter.id = id
  if (code) filter.code = code
  if (search) {
    filter.$or = [
      { code: { $ilike: `%${escapeLikePattern(search)}%` } },
      { name: { $ilike: `%${escapeLikePattern(search)}%` } },
      { symbol: { $ilike: `%${escapeLikePattern(search)}%` } },
    ]
  }
  if (isBase === 'true') filter.isBase = true
  if (isBase === 'false') filter.isBase = false
  if (isActive === 'true') filter.isActive = true
  if (isActive === 'false') filter.isActive = false

  const fieldMap: Record<string, string> = {
    code: 'code',
    name: 'name',
    createdAt: 'createdAt',
    updatedAt: 'updatedAt',
  }
  const orderBy: Record<string, 'ASC' | 'DESC'> = {}
  if (sortField) {
    const mapped = fieldMap[sortField] || 'code'
    orderBy[mapped] = sortDir === 'desc' ? 'DESC' : 'ASC'
  } else {
    orderBy.code = 'ASC'
  }

  const offset = (page - 1) * pageSize
  const [rows, total] = await em.findAndCount(Currency, filter, { orderBy, limit: pageSize, offset })
  const items = rows.map(toRow)
  const totalPages = Math.max(1, Math.ceil(total / pageSize))

  return NextResponse.json({ items, total, page, pageSize, totalPages })
}

export const POST = crud.POST
export const PUT = crud.PUT
export const DELETE = crud.DELETE

const currencyListItemSchema = z.object({
  id: z.uuid(),
  code: z.string(),
  name: z.string(),
  symbol: z.string().nullable(),
  decimalPlaces: z.number(),
  thousandsSeparator: z.string().nullable(),
  decimalSeparator: z.string().nullable(),
  isBase: z.boolean(),
  isActive: z.boolean(),
  createdAt: z.string().nullable(),
  updatedAt: z.string().nullable(),
  organizationId: z.uuid(),
  tenantId: z.uuid(),
})

export const openApi = createCurrenciesCrudOpenApi({
  resourceName: 'Currency',
  pluralName: 'Currencies',
  querySchema: listQuerySchema,
  listResponseSchema: createPagedListResponseSchema(currencyListItemSchema),
  create: {
    schema: currencyCreateSchema,
    description: 'Creates a new currency.',
  },
  update: {
    schema: currencyUpdateSchema,
    responseSchema: defaultOkResponseSchema,
    description: 'Updates an existing currency by id.',
  },
  del: {
    schema: z.object({ id: z.string().uuid() }),
    responseSchema: defaultOkResponseSchema,
    description: 'Deletes a currency by id.',
  },
})
