import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { CrudHttpError, isCrudHttpError, notFound } from '@open-mercato/shared/lib/crud/errors'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { resolveSingleOrganizationIdOrDeny } from '@open-mercato/core/modules/directory/utils/organizationScopeFilter'
import { isOrganizationReadAccessAllowed } from '@open-mercato/core/modules/directory/utils/organizationScopeGuard'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { resolveRouteRecordReadGuard } from '@open-mercato/shared/lib/access/route'
import { E } from '#generated/entities.ids.generated'
import { CustomerEntity } from '../../../../data/entities'
import { companyLinkDependencyTypeSchema } from '../../../../data/validators'
import {
  COMPANY_LINKS_DEFAULT_PAGE_SIZE,
  COMPANY_LINKS_MAX_PAGE_SIZE,
  MAX_COMPANY_LINKS,
  loadCompanyLinksView,
} from '../../../../lib/companyLinks'

const logger = createLogger('customers')

const paramsSchema = z.object({
  id: z.string().uuid(),
})

const querySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce
    .number()
    .int()
    .min(1)
    .max(COMPANY_LINKS_MAX_PAGE_SIZE)
    .default(COMPANY_LINKS_DEFAULT_PAGE_SIZE),
  search: z.string().trim().max(200).optional(),
  linkTypeId: z.string().uuid().optional(),
  sort: z.enum(['name-asc', 'name-desc']).default('name-asc'),
})

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['customers.companies.view'] },
}

export async function GET(req: Request, ctx: { params?: { id?: string }; auth?: AuthContext | null }) {
  const { translate } = await resolveTranslations()
  const companyNotFound = () => notFound(translate('customers.errors.company_not_found', 'Company not found'))
  try {
    const auth = ctx.auth ?? null
    if (!auth?.tenantId) {
      throw new CrudHttpError(401, { error: translate('customers.errors.unauthorized', 'Unauthorized') })
    }
    const { id: rawId } = paramsSchema.parse({ id: ctx.params?.id })
    const id = rawId.toLowerCase()
    const url = new URL(req.url)
    const query = querySchema.parse({
      page: url.searchParams.get('page') ?? undefined,
      pageSize: url.searchParams.get('pageSize') ?? undefined,
      search: url.searchParams.get('search') ?? undefined,
      linkTypeId: url.searchParams.get('linkTypeId') ?? undefined,
      sort: url.searchParams.get('sort') ?? undefined,
    })

    const container = await createRequestContainer()
    const scope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
    const em = container.resolve('em') as EntityManager
    const company = await findOneWithDecryption(
      em,
      CustomerEntity,
      { id, kind: 'company', tenantId: auth.tenantId, deletedAt: null },
      undefined,
      { tenantId: auth.tenantId, organizationId: resolveSingleOrganizationIdOrDeny(scope, auth) ?? null },
    )
    if (!company) throw companyNotFound()
    if (!isOrganizationReadAccessAllowed({ scope, auth, organizationId: company.organizationId })) {
      throw companyNotFound()
    }
    const recordAccess = resolveRouteRecordReadGuard(container, { request: req, auth })
    if (!(await recordAccess.canRead(E.customers.customer_entity, company.id))) {
      throw companyNotFound()
    }

    const view = await loadCompanyLinksView(
      em,
      { tenantId: auth.tenantId, organizationId: company.organizationId },
      company.id,
      {
        page: query.page,
        pageSize: query.pageSize,
        search: query.search ?? null,
        linkTypeId: query.linkTypeId?.toLowerCase() ?? null,
        sort: query.sort,
      },
      (companies) => recordAccess.readRows(E.customers.customer_entity, companies),
    )
    const organizationInScope = !Array.isArray(scope?.filterIds) || scope.filterIds.includes(company.organizationId)
    return NextResponse.json({ ...view, organizationInScope })
  } catch (error) {
    if (isCrudHttpError(error)) {
      return NextResponse.json(error.body, { status: error.status })
    }
    if (error instanceof z.ZodError) {
      return NextResponse.json(
        { error: translate('customers.errors.validationFailed', 'Validation failed'), details: error.issues },
        { status: 400 },
      )
    }
    logger.error('customers.companies.links.GET', { err: error })
    getTelemetryRuntime()?.reportError(error, { module: 'customers', code: 'customers.company_links_load_failed' })
    return NextResponse.json(
      { error: translate('customers.companyLinks.errors.loadFailed', 'Failed to load the company relationships.') },
      { status: 500 },
    )
  }
}

const linkViewItemSchema = z.object({
  id: z.string().uuid(),
  updatedAt: z.string(),
  role: z.enum(['parent', 'child', 'peer']),
  label: z.string(),
  linkType: z.object({
    id: z.string().uuid(),
    name: z.string(),
    dependencyType: companyLinkDependencyTypeSchema,
    parentLabel: z.string().nullable(),
    childLabel: z.string().nullable(),
  }),
  relatedCompany: z.object({
    id: z.string().uuid(),
    displayName: z.string(),
    deletedAt: z.null(),
  }),
})

export const openApi: OpenApiRouteDoc = {
  tag: 'Customers',
  methods: {
    GET: {
      summary: 'List the relationships of a company',
      description: `Returns one page of the company's active relationships, each oriented from the viewed company: \`role\` is \`parent\` when the related company is its parent, \`child\` when it is a child and \`peer\` for equal relationships, and \`label\` is the matching side label (or the type name for equal types). Search matches the related company name as a case-insensitive substring; rows are ordered by related company name (\`sort\`), then type name, then id. A company holds at most ${MAX_COMPANY_LINKS} relationships.`,
      pathParams: paramsSchema,
      query: querySchema,
      responses: [
        {
          status: 200,
          description: 'Company relationships',
          schema: z.object({
            items: z.array(linkViewItemSchema),
            total: z.number().int().nonnegative(),
            page: z.number().int().min(1),
            pageSize: z.number().int().min(1),
            totalPages: z.number().int().nonnegative(),
            organizationInScope: z.boolean().describe('False when the company belongs to an organization outside the current organization selection. The relationship type and company lists follow that selection, so they do not offer the records of this company.'),
          }),
        },
      ],
      errors: [
        { status: 400, description: 'Invalid company id or query', schema: z.object({ error: z.string() }).passthrough() },
        { status: 401, description: 'Unauthorized', schema: z.object({ error: z.string() }) },
        { status: 404, description: 'Company not found or not visible to the caller', schema: z.object({ error: z.string() }) },
      ],
    },
  },
}
