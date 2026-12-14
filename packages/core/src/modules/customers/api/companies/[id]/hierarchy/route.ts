import { IsolationLevel } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { NextResponse } from 'next/server'
import { resolveRouteRecordReadGuard } from '@open-mercato/shared/lib/access/route'
import { E } from '#generated/entities.ids.generated'
import { z } from 'zod'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { isExplicitlyEmptyOrganizationScope, resolveSingleOrganizationIdOrDeny } from '@open-mercato/shared/lib/auth/organizationScope'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { buildQueryParams } from '@open-mercato/shared/lib/crud/query-params'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { CustomerEntity } from '../../../../data/entities'
import { listCompanyChildren, loadCompanyAncestorIds } from '../../../../lib/companyHierarchy'
import { denyCustomerDetailReadAsNotFound } from '../../../../lib/detailReadAccess'
import { resolveCustomerDetailTenantScope } from '../../../../lib/detailTenantScope'
import { companyRefSchema, serializeCompanyRef } from '../../payload'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['customers.companies.view'] },
}

const paramsSchema = z.object({ id: z.string().uuid().toLowerCase() })
const querySchema = z.object({
  page: z.coerce.number().int().min(1).max(1_000_000).default(1).describe('Child page number, from 1 to 1,000,000. Defaults to 1.'),
  pageSize: z.coerce.number().int().min(1).max(100).default(20).describe('Number of children per page, from 1 to 100. Defaults to 20.'),
})
const companyRefFields = ['id', 'displayName', 'isActive', 'updatedAt', 'tenantId', 'organizationId'] as const
const ownershipFields = ['id', 'tenantId', 'organizationId'] as const

async function hydrateCompanyRefs(em: EntityManager, ids: string[], scope: { tenantId: string; organizationId: string }) {
  if (ids.length === 0) return []
  const companies = await findWithDecryption(
    em, CustomerEntity,
    { ...scope, kind: 'company', deletedAt: null, id: { $in: [...new Set(ids)] } },
    { fields: [...companyRefFields] }, scope,
  )
  const byId = new Map(companies.map((company) => [company.id, serializeCompanyRef(company)]))
  return ids.flatMap((id) => byId.get(id) ?? [])
}

export async function GET(request: Request, context: { params?: { id?: string }; auth?: AuthContext | null }) {
  const { translate } = await resolveTranslations()
  const auth = context.auth ?? null
  if (!auth) {
    return NextResponse.json({ error: translate('customers.errors.unauthorized', 'Unauthorized') }, { status: 401 })
  }
  const notFoundMessage = translate('customers.errors.company_not_found', 'Company not found')
  const params = paramsSchema.safeParse(context.params)
  if (!params.success) {
    return NextResponse.json({ error: translate('customers.errors.invalid_company_id', 'Invalid company id') }, { status: 400 })
  }
  const query = querySchema.safeParse(buildQueryParams(new URL(request.url).searchParams))
  if (!query.success) {
    return NextResponse.json({
      error: translate('customers.errors.validationFailed', 'Validation failed'),
      details: query.error.issues,
    }, { status: 400 })
  }

  const container = await createRequestContainer()
  const scope = await resolveOrganizationScopeForRequest({ container, auth, request })
  const tenantScope = resolveCustomerDetailTenantScope(params.data.id, 'company', auth)
  if (!tenantScope.allowed || isExplicitlyEmptyOrganizationScope(scope)) {
    return NextResponse.json({ error: notFoundMessage }, { status: 404 })
  }

  return container.resolve<EntityManager>('em').transactional(async (tx) => {
    const company = await findOneWithDecryption(tx, CustomerEntity, tenantScope.where, { fields: [...ownershipFields] }, {
      tenantId: auth.tenantId ?? null,
      organizationId: resolveSingleOrganizationIdOrDeny(scope, auth),
    })
    if (!company) return NextResponse.json({ error: notFoundMessage }, { status: 404 })
    const denied = denyCustomerDetailReadAsNotFound({ scope, auth, organizationId: company.organizationId }, notFoundMessage)
    if (denied) return denied
    const recordAccess = resolveRouteRecordReadGuard(container, { request, auth })
    if (!(await recordAccess.canRead(E.customers.customer_entity, company.id))) {
      return NextResponse.json({ error: notFoundMessage }, { status: 404 })
    }

    const companyScope = { tenantId: company.tenantId, organizationId: company.organizationId }
    const target = { ...companyScope, companyId: company.id }
    const ancestorIds = await loadCompanyAncestorIds(tx, target)
    const { ids, total } = await listCompanyChildren(tx, { ...target, ...query.data })
    const [companyRef, ...hydratedAncestors] = await hydrateCompanyRefs(tx, [company.id, ...ancestorIds], companyScope)
    if (companyRef?.id !== company.id) return NextResponse.json({ error: notFoundMessage }, { status: 404 })
    const ancestors = await recordAccess.filterRows(E.customers.customer_entity, hydratedAncestors, (ref) => ref.id)
    const directParentId = hydratedAncestors.at(-1)?.id ?? null
    const readableParent = ancestors.at(-1)
    const parent = readableParent && readableParent.id === directParentId ? readableParent : null
    const children = await recordAccess.filterRows(
      E.customers.customer_entity,
      await hydrateCompanyRefs(tx, ids, companyScope),
      (ref) => ref.id,
    )
    return NextResponse.json({
      company: companyRef,
      parent,
      ancestors,
      children,
      ...query.data,
      total,
    })
  }, { isolationLevel: IsolationLevel.REPEATABLE_READ, readOnly: true })
}

const errorSchema = z.object({ error: z.string() })

export const openApi: OpenApiRouteDoc = {
  tag: 'Customers',
  pathParams: paramsSchema,
  methods: {
    GET: {
      summary: 'Fetch a company hierarchy',
      description: 'Returns the company, up to 32 ancestors in root-first order, and a page of direct children ordered by creation time and ID.',
      query: querySchema,
      responses: [{
        status: 200,
        description: 'Company hierarchy in the organization that owns the company',
        schema: z.object({
          company: companyRefSchema,
          parent: companyRefSchema.nullable(),
          ancestors: z.array(companyRefSchema),
          children: z.array(companyRefSchema),
          page: z.number().int().min(1),
          pageSize: z.number().int().min(1).max(100),
          total: z.number().int().nonnegative(),
        }),
      }],
      errors: [
        { status: 400, description: 'Invalid company ID or pagination', schema: errorSchema.extend({ details: z.array(z.unknown()).optional() }) },
        { status: 401, description: 'Authentication required', schema: errorSchema },
        { status: 403, description: 'Company view permission required', schema: errorSchema },
        { status: 404, description: 'Company missing or outside the caller’s scope', schema: errorSchema },
      ],
    },
  },
}
