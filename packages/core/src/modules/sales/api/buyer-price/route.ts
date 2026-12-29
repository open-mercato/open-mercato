import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { buildQueryParams } from '@open-mercato/shared/lib/crud/query-params'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { resolveAuthorizedOrganizationIdForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { buyerPriceQuerySchema, buyerPriceResponseSchema } from '../../data/validators'
import { resolveBuyerPrice } from '../../lib/buyerPrice'

const logger = createLogger('sales')

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['catalog.products.view'] },
}

export async function GET(req: Request) {
  const { translate } = await resolveTranslations()
  try {
    const container = await createRequestContainer()
    const auth = await getAuthFromRequest(req)
    if (!auth?.tenantId || !auth.sub) {
      throw new CrudHttpError(401, { error: translate('sales.documents.errors.unauthorized', 'Unauthorized') })
    }
    const organizationId = await resolveAuthorizedOrganizationIdForRequest({ container, auth, request: req })
    if (!organizationId) {
      throw new CrudHttpError(400, {
        error: translate('sales.documents.errors.organization_required', 'Organization context is required'),
      })
    }
    const scope = { tenantId: auth.tenantId, organizationId }
    const query = buyerPriceQuerySchema.parse(buildQueryParams(new URL(req.url).searchParams))
    const rbac = container.resolve('rbacService') as RbacService
    const feature = query.kind === 'order' ? 'sales.orders.manage' : 'sales.quotes.manage'
    if (!(await rbac.userHasAllFeatures(auth.sub, [feature], scope))) {
      throw new CrudHttpError(403, { error: translate('api.errors.forbidden', 'Forbidden') })
    }
    const price = await resolveBuyerPrice(container, container.resolve('em') as EntityManager, scope, query)
    return NextResponse.json({ price })
  } catch (err) {
    if (isCrudHttpError(err)) {
      return NextResponse.json(err.body, {
        status: err.status,
        ...(err.headers ? { headers: err.headers } : {}),
      })
    }
    if (err instanceof z.ZodError) {
      return NextResponse.json(
        { error: translate('sales.documents.items.bulk.errorInvalidInput', 'Invalid input'), details: err.issues },
        { status: 400 },
      )
    }
    logger.error('sales.buyer-price failed', { err })
    getTelemetryRuntime()?.reportError(err, { module: 'sales', code: 'sales.buyer_price_failed' })
    return NextResponse.json(
      { error: translate('sales.documents.items.errorBuyerPrice', 'Failed to resolve the customer price.') },
      { status: 500 },
    )
  }
}

const errorSchema = z.object({ error: z.string() })

export const openApi: OpenApiRouteDoc = {
  tag: 'Sales',
  summary: 'Buyer price for a document line',
  methods: {
    GET: {
      summary: 'Resolve which catalog price applies to the customer of an order or quote',
      description:
        'Applies the buyer pricing used by the cart: customer, company, customer groups, channel, currency, quantity and date. '
        + '`quantity` is in the product base unit. `price` is null when no catalog price applies.',
      query: buyerPriceQuerySchema,
      responses: [
        { status: 200, description: 'Resolved price', schema: buyerPriceResponseSchema },
        { status: 400, description: 'Invalid query or missing organization', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Forbidden', schema: errorSchema },
        { status: 422, description: 'Selected organization is no longer available', schema: errorSchema },
        { status: 500, description: 'Resolution failed', schema: errorSchema },
      ],
    },
  },
}
