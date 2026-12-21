import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { CrudHttpError, isCrudHttpError, notFound } from '@open-mercato/shared/lib/crud/errors'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { resolveSingleOrganizationIdOrDeny } from '@open-mercato/core/modules/directory/utils/organizationScopeFilter'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { isOrganizationReadAccessAllowed } from '@open-mercato/core/modules/directory/utils/organizationScopeGuard'
import { CustomerCompanyProfile, CustomerDeal, CustomerDealCompanyLink, CustomerEntity } from '../../../../data/entities'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { resolveRouteRecordReadGuard } from '@open-mercato/shared/lib/access/route'
import { E } from '#generated/entities.ids.generated'

const logger = createLogger('customers')

const paramsSchema = z.object({
  id: z.string().uuid(),
})

const querySchema = z.object({
  page: z.coerce.number().min(1).default(1),
  pageSize: z.coerce.number().min(1).max(100).default(20),
  search: z.string().optional(),
  sort: z.enum(['label-asc', 'label-desc', 'name-asc', 'name-desc', 'recent']).default('label-asc'),
})

type DealLinkedEntitySort = 'label-asc' | 'label-desc' | 'recent'

function normalizeSort(sort: z.infer<typeof querySchema>['sort']): DealLinkedEntitySort {
  if (sort === 'name-asc') return 'label-asc'
  if (sort === 'name-desc') return 'label-desc'
  return sort
}

type DealCompanyItem = {
  id: string
  label: string
  subtitle: string | null
  kind: 'company'
  linkedAt: string
}

function matchesSearch(item: DealCompanyItem, query: string): boolean {
  const normalized = query.trim().toLowerCase()
  if (!normalized.length) return true
  return [item.label, item.subtitle]
    .filter((value): value is string => typeof value === 'string' && value.length > 0)
    .some((value) => value.toLowerCase().includes(normalized))
}

function sortItems(items: DealCompanyItem[], sort: 'label-asc' | 'label-desc' | 'recent'): DealCompanyItem[] {
  if (sort === 'recent') {
    return [...items].sort((left, right) => {
      const compare = new Date(right.linkedAt).getTime() - new Date(left.linkedAt).getTime()
      if (compare !== 0) return compare
      return left.label.localeCompare(right.label, undefined, { sensitivity: 'base' })
    })
  }
  return [...items].sort((left, right) => {
    const compare = left.label.localeCompare(right.label, undefined, { sensitivity: 'base' })
    return sort === 'label-asc' ? compare : -compare
  })
}

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['customers.deals.view'] },
}

export async function GET(req: Request, ctx: { params?: { id?: string } }) {
  const { translate } = await resolveTranslations()
  try {
    const { id } = paramsSchema.parse({ id: ctx.params?.id })
    const auth = await getAuthFromRequest(req)
    if (!auth?.tenantId) throw new CrudHttpError(401, { error: 'Unauthorized' })

    const url = new URL(req.url)
    const query = querySchema.parse({
      page: url.searchParams.get('page') ?? undefined,
      pageSize: url.searchParams.get('pageSize') ?? undefined,
      search: url.searchParams.get('search') ?? undefined,
      sort: url.searchParams.get('sort') ?? undefined,
    })

    const container = await createRequestContainer()
    const scope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
    const em = (container.resolve('em') as EntityManager).fork()
    const decryptionScope = {
      tenantId: auth.tenantId,
      organizationId: resolveSingleOrganizationIdOrDeny(scope, auth) ?? null,
    }

    const deal = await findOneWithDecryption(
      em,
      CustomerDeal,
      { id, tenantId: auth.tenantId, deletedAt: null },
      {},
      decryptionScope,
    )
    if (!deal) {
      throw notFound(translate('customers.errors.deal_not_found', 'Deal not found'))
    }

    // Existence oracle (#5504): deny a cross-org read as not-found — identical to
    // the parent-not-found above — so it cannot reveal that a deal exists in an
    // organization the caller cannot see.
    if (!isOrganizationReadAccessAllowed({ scope, auth, organizationId: deal.organizationId })) {
      throw notFound(translate('customers.errors.deal_not_found', 'Deal not found'))
    }

    const recordAccess = resolveRouteRecordReadGuard(container, { request: req, auth })
    if (!(await recordAccess.canRead(E.customers.customer_deal, deal.id))) {
      throw notFound(translate('customers.errors.deal_not_found', 'Deal not found'))
    }

    const entityScope = { tenantId: deal.tenantId, organizationId: deal.organizationId }
    const rbac = container.resolve<RbacService>('rbacService')
    const canView = auth.sub && entityScope.organizationId && entityScope.tenantId &&
      await rbac.userHasAllFeatures(auth.sub, ['customers.companies.view'], entityScope)
    if (!canView) {
      return NextResponse.json({ items: [], total: 0, page: 1, pageSize: query.pageSize, totalPages: 1 })
    }
    const links = await findWithDecryption(
      em,
      CustomerDealCompanyLink,
      { deal: deal.id, company: { ...entityScope, kind: 'company', deletedAt: null } },
      { populate: ['company'] },
      entityScope,
    )

    const companyIds = links
      .map((link) => link.company?.id)
      .filter((companyId): companyId is string => typeof companyId === 'string' && companyId.length > 0)
    const profiles = companyIds.length > 0
      ? await findWithDecryption(
          em,
          CustomerCompanyProfile,
          {
            entity: { $in: companyIds },
            tenantId: deal.tenantId,
            organizationId: deal.organizationId,
          },
          {},
          entityScope,
        )
      : []
    const profileByCompanyId = new Map(
      profiles.map((profile) => [(profile.entity as { id: string }).id, profile]),
    )

    const items = links
      .map((link) => {
        const company = link.company as CustomerEntity | null
        if (!company?.id) return null
        const profile = profileByCompanyId.get(company.id) ?? null
        return {
          id: company.id,
          label: company.displayName ?? profile?.domain ?? company.id,
          subtitle: profile?.domain ?? company.primaryEmail ?? company.primaryPhone ?? null,
          kind: 'company',
          linkedAt: link.createdAt.toISOString(),
        } satisfies DealCompanyItem
      })
      .filter((item): item is DealCompanyItem => item !== null)

    const readableItems = await recordAccess.filterRows(E.customers.customer_entity, items, (item) => item.id)
    const filtered = query.search?.trim().length ? readableItems.filter((item) => matchesSearch(item, query.search ?? '')) : readableItems
    const sorted = sortItems(filtered, normalizeSort(query.sort))
    const total = sorted.length
    const totalPages = Math.max(1, Math.ceil(total / query.pageSize))
    const page = Math.min(query.page, totalPages)
    const start = (page - 1) * query.pageSize

    return NextResponse.json({
      items: sorted.slice(start, start + query.pageSize),
      total,
      page,
      pageSize: query.pageSize,
      totalPages,
    })
  } catch (error) {
    if (isCrudHttpError(error)) {
      return NextResponse.json(error.body, { status: error.status })
    }
    if (error instanceof z.ZodError) {
      return NextResponse.json({ error: translate('customers.errors.validationFailed', 'Validation failed'), details: error.issues }, { status: 400 })
    }
    reportTelemetryError(error, { module: 'customers', code: 'customers.deals.companies.load_failed' })
    logger.error('customers.deals.companies.GET', { err: error })
    return NextResponse.json({ error: translate('customers.errors.deal_companies_load_failed', 'Failed to load linked companies') }, { status: 500 })
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Customers',
  methods: {
    GET: {
      summary: 'List linked companies for a deal',
      query: querySchema,
      responses: [
        {
          status: 200,
          description: 'Paginated linked companies',
          schema: z.object({
            items: z.array(
              z.object({
                id: z.string().uuid(),
                label: z.string(),
                subtitle: z.string().nullable(),
                kind: z.literal('company'),
                linkedAt: z.string(),
              }),
            ),
            total: z.number().int().nonnegative(),
            page: z.number().int().min(1),
            pageSize: z.number().int().min(1),
            totalPages: z.number().int().min(1),
          }),
        },
      ],
    },
  },
}
