import { NextResponse } from 'next/server'
import { z } from 'zod'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { crudHttpErrorResponse } from '@open-mercato/shared/lib/crud/http-error-response'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { runWithSealedReadsKept } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { createDashboardReadPresentation, dashboardReadMetaSchema } from '@open-mercato/core/modules/dashboards/lib/readPresentation'
import { CustomerDeal } from '../../../../data/entities'
import { resolveWidgetScope, type WidgetScopeContext } from '../utils'
import { createWidgetFeatureReadChecker } from '../readFeature'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import type { FilterQuery } from '@mikro-orm/core'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { resolveRouteRecordReadGuard } from '@open-mercato/shared/lib/access/route'
import { E } from '#generated/entities.ids.generated'
import { applyRecordReadOrmScope, filterRowsForRecordReadOrmScope } from '../../../../lib/recordAccess'

const logger = createLogger('customers')

const querySchema = z.object({
  limit: z.coerce.number().min(1).max(20).default(5),
  tenantId: z.string().uuid().optional(),
  organizationId: z.string().uuid().optional(),
})

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['dashboards.view', 'customers.widgets.new-deals'] },
}

type WidgetContext = WidgetScopeContext & {
  limit: number
}

async function resolveContext(req: Request, translate: (key: string, fallback?: string) => string): Promise<WidgetContext> {
  const url = new URL(req.url)
  const rawQuery: Record<string, string> = {}
  for (const [key, value] of url.searchParams.entries()) rawQuery[key] = value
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
  }
}

export async function GET(req: Request) {
  const { translate } = await resolveTranslations()
  try {
    const { container, em, tenantId, organizationIds, auth, limit } = await resolveContext(req, translate)
    const recordAccess = resolveRouteRecordReadGuard(container, { request: req, auth })
    const canRead = createWidgetFeatureReadChecker(
      container?.resolve<RbacService>('rbacService'),
      auth?.sub,
      tenantId,
    )

    const where: FilterQuery<CustomerDeal> = {
      tenantId,
      deletedAt: null,
    }
    if (Array.isArray(organizationIds)) {
      where.organizationId = organizationIds.length === 1 ? organizationIds[0] : { $in: Array.from(new Set(organizationIds)) }
    }

    const dealAccessScope = await recordAccess.ormScope(E.customers.customer_deal, em, CustomerDeal)
    const deals = applyRecordReadOrmScope(where as Record<string, unknown>, dealAccessScope)
      ? await filterRowsForRecordReadOrmScope(
          recordAccess,
          dealAccessScope,
          E.customers.customer_deal,
          await runWithSealedReadsKept(() => findWithDecryption(em, CustomerDeal, where, {
            limit,
            orderBy: { createdAt: 'desc' as const },
          }, { tenantId })),
          (deal) => deal.id,
        )
      : []

    // The widget feature alone must not surface deal data: rows are dropped when the
    // caller lacks the deals read feature for the deal's organization (#12658).
    const readableDeals: typeof deals = []
    for (const deal of deals) {
      if (await canRead('customers.deals.view', deal.organizationId ?? null)) readableDeals.push(deal)
    }

    const presentation = createDashboardReadPresentation()
    const items = await recordAccess.projectRows(E.customers.customer_deal, readableDeals.map((deal) => ({
      id: deal.id,
      title: presentation.text(deal.title),
      status: deal.status,
      organizationId: deal.organizationId,
      createdAt: deal.createdAt.toISOString(),
      ownerUserId: deal.ownerUserId ?? null,
      valueAmount: deal.valueAmount ?? null,
      valueCurrency: deal.valueCurrency ?? null,
    })))

    return NextResponse.json({ items, ...(presentation.meta.degraded ? { meta: presentation.meta } : {}) })
  } catch (err) {
    if (isCrudHttpError(err)) {
      return crudHttpErrorResponse(err)
    }
    logger.error('customers.widgets.newDeals failed', { err })
    return NextResponse.json(
      { error: translate('customers.widgets.newDeals.error', 'Failed to load recently created deals') },
      { status: 500 },
    )
  }
}

const newDealsItemSchema = z.object({
  id: z.string().uuid(),
  title: z.string().nullable().optional(),
  status: z.string().nullable().optional(),
  organizationId: z.string().uuid().nullable().optional(),
  createdAt: z.string(),
  ownerUserId: z.string().uuid().nullable().optional(),
  valueAmount: z.string().nullable().optional(),
  valueCurrency: z.string().nullable().optional(),
})

const newDealsResponseSchema = z.object({
  items: z.array(newDealsItemSchema),
  meta: dashboardReadMetaSchema.optional(),
})

const widgetErrorSchema = z.object({ error: z.string() })

export const openApi: OpenApiRouteDoc = {
  tag: 'Customers',
  summary: 'New deals widget',
  methods: {
    GET: {
      summary: 'Fetch recently created deals',
      description: 'Returns the latest deals created within the scoped tenant/organization for dashboard display.',
      query: querySchema,
      responses: [{ status: 200, description: 'Widget payload', schema: newDealsResponseSchema }],
      errors: [
        { status: 400, description: 'Invalid query parameters', schema: widgetErrorSchema },
        { status: 401, description: 'Unauthorized', schema: widgetErrorSchema },
        { status: 403, description: 'Requested scope is not accessible', schema: widgetErrorSchema },
        { status: 500, description: 'Widget failed to load', schema: widgetErrorSchema },
      ],
    },
  },
}
