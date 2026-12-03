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
import { CustomerEntity } from '../../../../data/entities'
import {
  COMPANY_HIERARCHY_CHILDREN_DEFAULT_PAGE_SIZE,
  COMPANY_HIERARCHY_CHILDREN_MAX_PAGE_SIZE,
  COMPANY_HIERARCHY_MAX_ANCESTORS,
  loadCompanyHierarchyView,
} from '../../../../lib/companyHierarchy'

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
    .max(COMPANY_HIERARCHY_CHILDREN_MAX_PAGE_SIZE)
    .default(COMPANY_HIERARCHY_CHILDREN_DEFAULT_PAGE_SIZE),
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
    const { id } = paramsSchema.parse({ id: ctx.params?.id })
    const url = new URL(req.url)
    const query = querySchema.parse({
      page: url.searchParams.get('page') ?? undefined,
      pageSize: url.searchParams.get('pageSize') ?? undefined,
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

    const view = await loadCompanyHierarchyView(
      em,
      { tenantId: auth.tenantId, organizationId: company.organizationId },
      company,
      query,
    )
    return NextResponse.json(view)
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
    logger.error('customers.companies.hierarchy.GET', { err: error })
    getTelemetryRuntime()?.reportError(error, { module: 'customers', code: 'customers.company_hierarchy_load_failed' })
    return NextResponse.json(
      { error: translate('customers.companies.hierarchy.errors.loadFailed', 'Failed to load the company hierarchy.') },
      { status: 500 },
    )
  }
}

const companyRefSchema = z.object({
  id: z.string().uuid(),
  displayName: z.string(),
  isActive: z.boolean(),
  updatedAt: z.string(),
})

export const openApi: OpenApiRouteDoc = {
  tag: 'Customers',
  methods: {
    GET: {
      summary: 'Get the company hierarchy',
      description: `Returns the company's ancestors (root first, at most ${COMPANY_HIERARCHY_MAX_ANCESTORS}; the last one is the direct parent) and one page of direct children ordered by creation time. Read-only; the parent is changed through the company update endpoint.`,
      pathParams: paramsSchema,
      query: querySchema,
      responses: [
        {
          status: 200,
          description: 'Company hierarchy',
          schema: z.object({
            parent: companyRefSchema.nullable(),
            ancestors: z.array(companyRefSchema),
            children: z.array(companyRefSchema),
            page: z.number().int().min(1),
            pageSize: z.number().int().min(1),
            total: z.number().int().nonnegative(),
          }),
        },
      ],
      errors: [
        { status: 400, description: 'Invalid company id or pagination', schema: z.object({ error: z.string() }).passthrough() },
        { status: 401, description: 'Unauthorized', schema: z.object({ error: z.string() }) },
        { status: 403, description: 'The caller has no organization in scope', schema: z.object({ error: z.string() }).passthrough() },
        { status: 404, description: 'Company not found or not visible to the caller', schema: z.object({ error: z.string() }) },
        { status: 500, description: 'The hierarchy could not be loaded', schema: z.object({ error: z.string() }) },
      ],
    },
  },
}
