import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveRouteRecordReadGuard } from '@open-mercato/shared/lib/access/route'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { resolveFeatureCheckContext } from '@open-mercato/core/modules/directory/utils/organizationScope'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { SalesOrder } from '../../../data/entities'
import { E } from '#generated/entities.ids.generated'

const requiredFeatures = ['sales.orders.view', 'dashboards.view']
export const metadata = { GET: { requireAuth: true, requireFeatures: requiredFeatures } }
const querySchema = z.object({
  scopeOnly: z.literal('1').optional(),
  hours: z.coerce.number().int().min(1).max(8760).default(48),
  ids: z.string().transform((value) => value.split(',')).pipe(z.array(z.string().uuid()).min(1).max(100)).optional(),
})
const recordSchema = z.object({ id: z.string().uuid(), orderNumber: z.string(), customerId: z.string().uuid().nullable() })
const responseSchema = z.object({ scopeKey: z.string(), records: z.array(recordSchema) })

async function errorResponse(key: string, fallback: string, status: number): Promise<Response> {
  const { translate } = await resolveTranslations()
  return Response.json({ error: translate(key, fallback) }, { status })
}

export async function GET(request: Request) {
  const auth = await getAuthFromRequest(request)
  if (!auth?.tenantId || !auth.sub) return errorResponse('api.errors.unauthorized', 'Unauthorized', 401)
  const params = querySchema.safeParse(Object.fromEntries(new URL(request.url).searchParams))
  if (!params.success) return errorResponse('api.errors.badRequest', 'Invalid watch query', 400)
  const container = await createRequestContainer()
  const { scope, organizationId } = await resolveFeatureCheckContext({ container, auth, request, requiredFeatures })
  const tenantId = auth.tenantId
  const rbac = container.resolve<RbacService>('rbacService')
  if (scope.tenantId !== tenantId || scope.selectionRejected ||
      !(await rbac.userHasAllFeatures(auth.sub, requiredFeatures, { tenantId, organizationId }))) {
    return errorResponse('api.errors.forbidden', 'Forbidden', 403)
  }
  const organizationIds = scope.filterIds ?? scope.allowedIds ?? (scope.selectedId ? [scope.selectedId] : null)
  const scopeKey = createHash('sha256').update(JSON.stringify([tenantId, scope.selectedId, organizationIds?.slice().sort((left, right) => (left < right ? -1 : left > right ? 1 : 0)) ?? '*'])).digest('hex')
  const respond = (records: z.infer<typeof recordSchema>[]) =>
    Response.json({ scopeKey, records }, { headers: { 'Cache-Control': 'private, no-store' } })
  if (params.data.scopeOnly || isExplicitlyEmptyOrganizationScope(scope)) return respond([])
  const em = container.resolve<EntityManager>('em')
  let ids = params.data.ids
  if (!ids) {
    const orgClause = organizationIds ? `and orders.organization_id in (${organizationIds.map(() => '?').join(',')})` : ''
    const cutoff = new Date(Date.now() - params.data.hours * 3_600_000)
    const matching = await em.getConnection().execute<{ id: string }[]>(
      `select orders.id from sales_orders orders
       where orders.tenant_id = ? ${orgClause} and orders.deleted_at is null and orders.placed_at < ?
         and coalesce(orders.status, '') not in ('canceled', 'cancelled', 'rejected', 'fulfilled', 'shipped', 'delivered', 'returned')
         and coalesce(orders.fulfillment_status, '') not in ('fulfilled', 'shipped', 'delivered', 'returned', 'partial', 'partially_fulfilled')
         and (orders.refunded_total_amount = 0 or (orders.outstanding_amount <= 0 and orders.paid_total_amount > orders.refunded_total_amount))
         and (orders.payment_status = 'paid' or (orders.paid_total_amount > 0 and orders.outstanding_amount <= 0 and orders.paid_total_amount > orders.refunded_total_amount))
         and not exists (select 1 from sales_shipments shipment where shipment.order_id = orders.id
           and shipment.tenant_id = orders.tenant_id and shipment.organization_id = orders.organization_id and shipment.deleted_at is null
           and (shipment.shipped_at is not null or shipment.delivered_at is not null or shipment.status in ('shipped', 'delivered', 'in_transit', 'returned')))
       order by orders.placed_at, orders.id limit 10001`, [tenantId, ...(organizationIds ?? []), cutoff],
    )
    if (matching.length > 10000) return errorResponse('sales.errors.order_watch_too_large', 'Review set exceeds 10000 records', 422)
    ids = matching.map(({ id }) => id)
  }
  if (!ids.length) return respond([])
  const orders = await findWithDecryption(em, SalesOrder, {
    id: { $in: ids }, tenantId, ...(organizationIds ? { organizationId: { $in: organizationIds } } : {}), deletedAt: null,
  }, { fields: ['id', 'orderNumber', 'customerEntityId', 'organizationId'], orderBy: { placedAt: 'asc', id: 'asc' } }, { tenantId, organizationId })
  const readable = await resolveRouteRecordReadGuard(container, { request, auth, requiredFeatures })
    .filterRows(E.sales.sales_order, orders, (order) => order.id, (order) => order.organizationId)
  return respond(readable.map((order) => ({ id: order.id, orderNumber: order.orderNumber, customerId: order.customerEntityId ?? null })))
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Sales', summary: 'Paid orders awaiting first shipment',
  methods: { GET: {
    summary: 'Find paid orders older than the threshold with no dispatched shipment, or resolve accessible watched IDs.',
    query: querySchema, responses: [{ status: 200, description: 'Scoped records', schema: responseSchema }],
    errors: [{ status: 400, description: 'Invalid query' }, { status: 401, description: 'Authentication required' }, { status: 403, description: 'Insufficient access' }, { status: 422, description: 'Too many matching records' }],
  } },
}
