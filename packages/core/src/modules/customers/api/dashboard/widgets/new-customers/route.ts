import { NextResponse } from 'next/server'
import { z } from 'zod'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { crudHttpErrorResponse } from '@open-mercato/shared/lib/crud/http-error-response'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { runWithSealedReadsKept } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { createDashboardReadPresentation, dashboardReadMetaSchema } from '@open-mercato/core/modules/dashboards/lib/readPresentation'
import { CustomerEntity, type CustomerEntityKind } from '../../../../data/entities'
import { resolveWidgetScope, type WidgetScopeContext } from '../utils'
import { createWidgetFeatureReadChecker } from '../readFeature'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import type { FilterQuery } from '@mikro-orm/core'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { resolveRouteRecordReadGuard } from '@open-mercato/shared/lib/access/route'
import { E } from '#generated/entities.ids.generated'

const logger = createLogger('customers')

const querySchema = z.object({
  limit: z.coerce.number().min(1).max(20).default(5),
  tenantId: z.string().uuid().optional(),
  organizationId: z.string().uuid().optional(),
  kind: z.enum(['person', 'company']).optional(),
})

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['dashboards.view', 'customers.widgets.new-customers'] },
}

type WidgetContext = WidgetScopeContext & {
  limit: number
  kind: CustomerEntityKind | null
}

async function resolveContext(req: Request, translate: (key: string, fallback?: string) => string): Promise<WidgetContext> {
  const url = new URL(req.url)
  const rawQuery: Record<string, string> = {}
  for (const [key, value] of url.searchParams.entries()) {
    rawQuery[key] = value
  }
  const parsed = querySchema.safeParse(rawQuery)
  if (!parsed.success) {
    throw new CrudHttpError(400, { error: translate('customers.errors.invalid_query', 'Invalid query parameters') })
  }

  const { container, em, tenantId, organizationIds, auth } = await resolveWidgetScope(req, translate, {
    tenantId: parsed.data.tenantId ?? null,
    organizationId: parsed.data.organizationId ?? null,
  })

  return {
    container,
    em,
    tenantId,
    organizationIds,
    auth,
    limit: parsed.data.limit,
    kind: parsed.data.kind ?? null,
  }
}

export async function GET(req: Request) {
  const { translate } = await resolveTranslations()
  try {
    const { container, em, tenantId, organizationIds, auth, limit, kind } = await resolveContext(req, translate)
    const recordAccess = resolveRouteRecordReadGuard(container, { request: req, auth })
    const canRead = createWidgetFeatureReadChecker(
      container?.resolve<RbacService>('rbacService'),
      auth?.sub,
      tenantId,
    )

    const where: FilterQuery<CustomerEntity> = {
      tenantId,
      deletedAt: null,
    }
    if (Array.isArray(organizationIds)) {
      where.organizationId =
        organizationIds.length === 1 ? organizationIds[0] : { $in: Array.from(new Set(organizationIds)) }
    }
    if (kind) where.kind = kind

    const entities = await recordAccess.filterRows(
      E.customers.customer_entity,
      await runWithSealedReadsKept(() => findWithDecryption(em, CustomerEntity, where, {
        limit,
        orderBy: { createdAt: 'desc' as const },
      }, { tenantId })),
      (entity) => entity.id,
    )
    // The widget feature alone must not surface customer records: a caller without the
    // read feature for a record's kind (in the record's organization) only gets rows of
    // kinds they may read (#12658).
    const readableEntities: typeof entities = []
    for (const entity of entities) {
      const readable = await canRead(
        entity.kind === 'company' ? 'customers.companies.view' : 'customers.people.view',
        entity.organizationId ?? null,
      )
      if (readable) readableEntities.push(entity)
    }

    const presentation = createDashboardReadPresentation()
    const items = await recordAccess.projectRows(E.customers.customer_entity, readableEntities.map((entity) => ({
      id: entity.id,
      displayName: presentation.text(entity.displayName),
      kind: entity.kind,
      organizationId: entity.organizationId,
      createdAt: entity.createdAt.toISOString(),
      ownerUserId: entity.ownerUserId ?? null,
    })))

    return NextResponse.json({ items, ...(presentation.meta.degraded ? { meta: presentation.meta } : {}) })
  } catch (err) {
    if (isCrudHttpError(err)) {
      return crudHttpErrorResponse(err)
    }
    logger.error('customers.widgets.newCustomers failed', { err })
    return NextResponse.json(
      { error: translate('customers.widgets.newCustomers.error', 'Failed to load recently added customers') },
      { status: 500 }
    )
  }
}

const newCustomersItemSchema = z.object({
  id: z.string().uuid(),
  displayName: z.string().nullable().optional(),
  kind: z.string().nullable().optional(),
  organizationId: z.string().uuid().nullable().optional(),
  createdAt: z.string(),
  ownerUserId: z.string().uuid().nullable().optional(),
})

const newCustomersResponseSchema = z.object({
  items: z.array(newCustomersItemSchema),
  meta: dashboardReadMetaSchema.optional(),
})

const widgetErrorSchema = z.object({
  error: z.string(),
})

export const openApi: OpenApiRouteDoc = {
  tag: 'Customers',
  summary: 'New customers widget',
  methods: {
    GET: {
      summary: 'Fetch recently created customers',
      description: 'Returns the latest customers created within the scoped tenant/organization for dashboard display.',
      query: querySchema,
      responses: [
        { status: 200, description: 'Widget payload', schema: newCustomersResponseSchema },
      ],
      errors: [
        { status: 400, description: 'Invalid query parameters', schema: widgetErrorSchema },
        { status: 401, description: 'Unauthorized', schema: widgetErrorSchema },
        { status: 403, description: 'Requested scope is not accessible', schema: widgetErrorSchema },
        { status: 500, description: 'Widget failed to load', schema: widgetErrorSchema },
      ],
    },
  },
}
