import { NextResponse } from 'next/server'
import { z } from 'zod'
import { raw as sqlFilter, type EntityManager } from '@mikro-orm/postgresql'
import { makeCrudRoute } from '@open-mercato/shared/lib/crud/factory'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveSingleOrganizationIdOrDeny } from '@open-mercato/shared/lib/auth/organizationScope'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { QueryEngine } from '@open-mercato/shared/lib/query/types'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { calendarTimezoneSchema } from '@open-mercato/core/modules/customers/data/validators'
import { CustomerInteraction } from '@open-mercato/core/modules/customers/data/entities'
import { resolveCustomersRequestContext } from '@open-mercato/core/modules/customers/lib/interactionRequestContext'
import { TERMINAL_INTERACTION_STATUS_LIST } from '@open-mercato/core/modules/customers/lib/interactionStatus'
import { serializeFollowUpDueDate } from '../../lib/followUpDueDate'

const orderIdsSchema = z.array(z.string().uuid()).min(1).max(100).refine(ids => new Set(ids).size === ids.length)
const listSchema = z.object({ orderIds: z.string().transform(value => value.split(',')).pipe(orderIdsSchema) })
const createSchema = z.object({
  id: z.string().uuid(),
  orderIds: orderIdsSchema,
  ownerUserId: z.string().uuid(),
  dueDate: z.string().date(),
  timezone: calendarTimezoneSchema,
  title: z.string().trim().min(1).max(500),
})
const assignmentSchema = z.object({ orderId: z.string().uuid(), taskId: z.string().uuid(), owner: z.string().nullable(), dueDate: z.string().nullable(), allDay: z.boolean() })
const source = 'dashboards.order-watch'
const readFeatures = ['customers.interactions.view', 'sales.orders.view']

export const metadata = {
  GET: { requireAuth: true, requireFeatures: readFeatures },
  POST: { requireAuth: true, requireFeatures: [...readFeatures, 'customers.interactions.manage'] },
}

type Order = { id: string; customer_entity_id: string | null; order_number: string }

async function readOrders(engine: QueryEngine, tenantId: string, organizationId: string, ids: string[]) {
  const result = await engine.query<Order>('sales:sales_order', {
    tenantId, organizationId,
    fields: ['id', 'customer_entity_id', 'order_number'],
    filters: { id: { $in: ids } },
    page: { page: 1, pageSize: ids.length },
  })
  return result.items
}

export async function GET(req: Request) {
  try {
    const parsed = listSchema.safeParse(Object.fromEntries(new URL(req.url).searchParams))
    if (!parsed.success) {
      const { translate } = await resolveTranslations()
      return NextResponse.json({ error: translate('customers.errors.validationFailed') }, { status: 400 })
    }
    const { em, container, auth, selectedOrganizationId: organizationId } = await resolveCustomersRequestContext(req)
    if (!organizationId) {
      const { translate } = await resolveTranslations()
      return NextResponse.json({ error: translate('customers.errors.organization_required') }, { status: 400 })
    }
    const scope = { tenantId: auth.tenantId, organizationId }
    const orders = await readOrders(container.resolve<QueryEngine>('queryEngine'), scope.tenantId, organizationId, parsed.data.orderIds)
    const visible = new Map(orders.map(order => [order.id, order.customer_entity_id]))
    const tasks = orders.length ? await findWithDecryption<CustomerInteraction>(em, CustomerInteraction, {
      ...scope, source, interactionType: 'task', deletedAt: null, status: { $nin: [...TERMINAL_INTERACTION_STATUS_LIST] },
      $or: orders.map(order => ({ [sqlFilter('linked_entities @> ?::jsonb', [JSON.stringify([{ type: 'sales:order', id: order.id }])])]: true })),
    }, { orderBy: { createdAt: 'desc' } }, scope) : []
    const ownerIds = [...new Set(tasks.flatMap(task => task.ownerUserId ? [task.ownerUserId] : []))]
    const owners = ownerIds.length ? await findWithDecryption(em, User, { ...scope, id: { $in: ownerIds }, deletedAt: null }, undefined, scope) : []
    const names = new Map(owners.map(user => [user.id, user.name || user.email]))
    const assignments = tasks.flatMap(task => (task.linkedEntities ?? []).flatMap(link => {
      const parent = typeof task.entity === 'string' ? task.entity : task.entity?.id ?? null
      return parent !== null && link.type === 'sales:order' && visible.get(link.id) === parent ? [{
        orderId: link.id, taskId: task.id, owner: task.ownerUserId ? names.get(task.ownerUserId) ?? null : null,
        ...serializeFollowUpDueDate(task),
      }] : []
    }))
    const rbac = container.resolve<RbacService>('rbacService')
    const canCreate = await rbac.userHasAllFeatures(String(auth.sub), ['customers.interactions.manage'], scope)
    return NextResponse.json({ assignments, canCreate, orderIds: [...visible.keys()] }, { headers: { 'Cache-Control': 'private, no-store' } })
  } catch (err) {
    if (isCrudHttpError(err)) return NextResponse.json(err.body, { status: err.status })
    throw err
  }
}

const crud = makeCrudRoute({
  metadata,
  orm: { entity: CustomerInteraction, idField: 'id', orgField: 'organizationId', tenantField: 'tenantId', softDeleteField: 'deletedAt' },
  indexer: { entityType: 'customers:customer_interaction' },
  actions: {
    create: {
      commandId: 'customers.interactions.create',
      schema: createSchema,
      mapInput: async ({ raw, ctx }) => {
        const input = createSchema.parse(raw)
        const { translate } = await resolveTranslations()
        const tenantId = ctx.auth?.tenantId
        const organizationId = resolveSingleOrganizationIdOrDeny(ctx.organizationScope, ctx.auth)
        if (!tenantId || !organizationId) throw new CrudHttpError(403, { error: translate('dashboards.watchTasks.scope') })
        const scope = { tenantId, organizationId }
        const orders = await readOrders(ctx.container.resolve<QueryEngine>('queryEngine'), tenantId, organizationId, input.orderIds)
        const customerId = orders[0]?.customer_entity_id
        if (!customerId || orders.length !== input.orderIds.length || orders.some(order => order.customer_entity_id !== customerId)) {
          throw new CrudHttpError(400, { error: translate('dashboards.watchTasks.sameCustomer') })
        }
        const em = ctx.container.resolve<EntityManager>('em').fork()
        const assignee = await findOneWithDecryption(em, User, { ...scope, id: input.ownerUserId, kind: 'human', deletedAt: null }, undefined, scope)
        if (!assignee) throw new CrudHttpError(400, { error: translate('dashboards.watchTasks.assigneeUnavailable') })
        return {
          ...scope, id: input.id, entityId: customerId, interactionType: 'task', title: input.title,
          source, ownerUserId: assignee.id, date: input.dueDate, allDay: true, timezone: input.timezone,
          body: orders.map(order => `/backend/sales/orders/${order.id}`).join('\n'),
          linkedEntities: orders.map(order => ({ type: 'sales:order', id: order.id, label: order.order_number })),
        }
      },
      response: ({ result }) => ({ id: result?.interactionId }),
      status: 201,
    },
  },
})

export const POST = crud.POST

export const openApi: OpenApiRouteDoc = {
  tag: 'Customers',
  summary: 'Order follow-up tasks',
  methods: {
    GET: { summary: 'Read open CRM assignments for the selected sales orders', query: listSchema, responses: [{ status: 200, description: 'Visible assignments', schema: z.object({ assignments: z.array(assignmentSchema), canCreate: z.boolean(), orderIds: z.array(z.string().uuid()) }) }] },
    POST: { summary: 'Create a CRM task for selected orders of one customer', requestBody: { contentType: 'application/json', schema: createSchema }, responses: [{ status: 201, description: 'Created task', schema: z.object({ id: z.string().uuid() }) }] },
  },
}
