import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { buildAccessSubject } from '@open-mercato/shared/lib/access'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { escapeLikePattern } from '@open-mercato/shared/lib/db/escapeLikePattern'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { SortDir, type QueryEngine, type Where } from '@open-mercato/shared/lib/query/types'
import { DictionaryEntry } from '@open-mercato/core/modules/dictionaries/data/entities'
import {
  ACCESS_SCOPE_DIMENSION_CODE_PATTERN,
  accessScopeDimensionValuesQuerySchema,
  accessScopeDimensionValuesResponseSchema,
} from '../../../../data/validators'
import { resolveAccessScopeDimension } from '../../../../services/dimensionCatalog'
import {
  buildGrantorReach,
  loadTenantOrganizations,
  resolveAccessScopeRbac,
} from '../../../../services/grantAdministration'
import {
  listDimensionValues,
  resolveCallerDimensionReach,
  type DimensionValueQuery,
} from '../../../../services/dimensionValues'

const VALUES_FEATURE = 'access_scopes.grants.manage'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: [VALUES_FEATURE] },
}

type RouteContext = {
  params?: { code?: string } | Promise<{ code?: string }>
}

function readText(value: unknown): string {
  return value === null || value === undefined ? '' : String(value)
}

export async function GET(req: Request, routeCtx: RouteContext) {
  const auth = await getAuthFromRequest(req)
  const { translate } = await resolveTranslations()
  if (!auth?.tenantId || !auth.sub) {
    return NextResponse.json({ error: translate('access_scopes.errors.tenantRequired', 'Tenant context is required.') }, { status: 400 })
  }
  const tenantId = auth.tenantId
  const params = await routeCtx?.params
  let code = ''
  if (typeof params?.code === 'string') {
    try {
      code = decodeURIComponent(params.code)
    } catch {
      return NextResponse.json({ error: translate('access_scopes.errors.invalidQuery', 'Invalid grant query.') }, { status: 400 })
    }
  }
  const url = new URL(req.url)
  const parsed = accessScopeDimensionValuesQuerySchema.safeParse({
    q: url.searchParams.get('q') ?? undefined,
    features: url.searchParams.get('features') ?? undefined,
    limit: url.searchParams.get('limit') ?? undefined,
  })
  if (!ACCESS_SCOPE_DIMENSION_CODE_PATTERN.test(code) || !parsed.success) {
    return NextResponse.json({ error: translate('access_scopes.errors.invalidQuery', 'Invalid grant query.') }, { status: 400 })
  }
  const container = await createRequestContainer()
  const em = container.resolve<EntityManager>('em').fork()
  const dimension = await resolveAccessScopeDimension(em, tenantId, code)
  if (!dimension) {
    return NextResponse.json({ error: translate('access_scopes.errors.dimensionNotFound', 'Access scope dimension not found.') }, { status: 404 })
  }
  const features = parsed.data.features?.length ? parsed.data.features : [VALUES_FEATURE]
  const grantorReach = await buildGrantorReach({
    rbacService: resolveAccessScopeRbac(container),
    actorUserId: auth.sub,
    tenantId,
    features,
    organizations: await loadTenantOrganizations(em, tenantId),
  })
  const caller = resolveCallerDimensionReach(grantorReach, features, code)
  const accessSubject = buildAccessSubject({ auth, requiredFeatures: features }) ?? undefined

  const result = await listDimensionValues({
    dimension,
    caller,
    search: parsed.data.q ?? null,
    limit: parsed.data.limit,
    sources: {
      translate,
      queryEntity: async (source, query: DimensionValueQuery) => {
        const filters: Where = {}
        if (query.values) filters[source.valueField] = { $in: query.values }
        if (query.search) filters[source.labelField] = { $ilike: `%${escapeLikePattern(query.search)}%` }
        const queryEngine = container.resolve<QueryEngine>('queryEngine')
        const rows = await queryEngine.query<Record<string, unknown>>(source.entityId, {
          tenantId,
          ...(query.organizationIds ? { organizationIds: query.organizationIds } : {}),
          fields: Array.from(new Set([source.valueField, source.labelField])),
          filters,
          sort: [{ field: source.labelField, dir: SortDir.Asc }],
          page: { page: 1, pageSize: query.limit },
          accessSubject,
        })
        return rows.items.map((row) => ({ value: readText(row[source.valueField]), label: readText(row[source.labelField]) }))
      },
      queryDictionary: async (dictionaryId, query: DimensionValueQuery) => {
        const where: Record<string, unknown> = { tenantId, dictionary: dictionaryId }
        if (query.organizationIds) where.organizationId = { $in: query.organizationIds }
        if (query.values) where.value = { $in: query.values }
        if (query.search) where.label = { $ilike: `%${escapeLikePattern(query.search)}%` }
        const entries = await findWithDecryption(
          em,
          DictionaryEntry,
          where as FilterQuery<DictionaryEntry>,
          { limit: query.limit, orderBy: { label: 'asc', id: 'asc' } },
          { tenantId, organizationId: null },
        )
        return entries.map((entry) => ({ value: entry.value, label: entry.label }))
      },
    },
  })
  return NextResponse.json(result)
}

const errorSchema = z.object({ error: z.string() })

export const openApi: OpenApiRouteDoc = {
  tag: 'Access Scopes',
  summary: 'Dimension values for pickers',
  methods: {
    GET: {
      summary: 'Search values of an access scope dimension within the caller reach',
      description: 'Returns values of a declared or admin-defined dimension for restriction pickers. Values are limited to the caller own restriction reach for the requested features (default: access_scopes.grants.manage), so a grantor never sees values they could not grant. Text dimensions answer `freeText: true`.',
      query: accessScopeDimensionValuesQuerySchema,
      responses: [
        { status: 200, description: 'Values within the caller reach', schema: accessScopeDimensionValuesResponseSchema },
      ],
      errors: [
        { status: 400, description: 'Missing tenant context or invalid query', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Missing access_scopes.grants.manage', schema: errorSchema },
        { status: 404, description: 'Dimension not found', schema: errorSchema },
      ],
    },
  },
}
