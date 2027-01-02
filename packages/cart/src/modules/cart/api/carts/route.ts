import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { EntityName } from '@mikro-orm/core'
import { makeCrudRoute } from '@open-mercato/shared/lib/crud/factory'
import type { CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { resolveFeatureScopedOrganizationIds } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { E } from '#generated/entities.ids.generated'
import { Cart, CartLine } from '../../data/entities'
import { cartAdminListQuerySchema, type CartAdminListQuery } from '../../data/validators'
import { CART_PROPOSALS_VIEW_FEATURE } from '../../lib/adminCartRoute'

export { cartAdminListQuerySchema }

export const cartAdminListRouteMetadata = {
  GET: { requireAuth: true, requireFeatures: ['cart.carts.view'] },
}

/** The columns the admin list reads (§10.2). Never `token_hash`. */
export const CART_ADMIN_LIST_FIELDS = [
  'id',
  'organization_id',
  'tenant_id',
  'kind',
  'status',
  'channel',
  'store_id',
  'customer_id',
  'customer_user_id',
  'email',
  'currency_code',
  'grand_total_gross_amount',
  'requires_approval',
  'approval_id',
  'awaiting_approval_since',
  'proposed_to_cart_id',
  'last_activity_at',
  'expires_at',
  'updated_at',
]

type ListRow = Record<string, unknown>

type CustomerNameRow = { id: string; tenantId: string; organizationId: string; deletedAt?: Date | null; displayName?: string | null }

function readString(row: ListRow, camel: string, snake: string): string | null {
  const value = row[camel] ?? row[snake]
  return typeof value === 'string' && value.length > 0 ? value : null
}

function readTimestamp(row: ListRow, camel: string, snake: string): string | null {
  const value = row[camel] ?? row[snake]
  if (value instanceof Date) return value.toISOString()
  return typeof value === 'string' ? value : null
}

function readDecimal(row: ListRow, camel: string, snake: string): string | null {
  const value = row[camel] ?? row[snake]
  if (typeof value === 'string') return value
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return null
}

function readBoolean(row: ListRow, camel: string, snake: string): boolean {
  const value = row[camel] ?? row[snake]
  return value === true || value === 'true' || value === 't'
}

/** Maps a query-engine row onto the §10.2 row shape (camelCase, decimal string total). */
export function toCartAdminListRow(item: unknown): ListRow {
  if (!item || typeof item !== 'object') return {}
  const row = item as ListRow
  return {
    id: readString(row, 'id', 'id'),
    organizationId: readString(row, 'organizationId', 'organization_id'),
    kind: readString(row, 'kind', 'kind'),
    status: readString(row, 'status', 'status'),
    channel: readString(row, 'channel', 'channel'),
    storeId: readString(row, 'storeId', 'store_id'),
    customerId: readString(row, 'customerId', 'customer_id'),
    customerUserId: readString(row, 'customerUserId', 'customer_user_id'),
    email: readString(row, 'email', 'email'),
    currencyCode: readString(row, 'currencyCode', 'currency_code'),
    grandTotalGrossAmount: readDecimal(row, 'grandTotalGrossAmount', 'grand_total_gross_amount'),
    requiresApproval: readBoolean(row, 'requiresApproval', 'requires_approval'),
    approvalId: readString(row, 'approvalId', 'approval_id'),
    awaitingApprovalSince: readTimestamp(row, 'awaitingApprovalSince', 'awaiting_approval_since'),
    proposedToCartId: readString(row, 'proposedToCartId', 'proposed_to_cart_id'),
    lastActivityAt: readTimestamp(row, 'lastActivityAt', 'last_activity_at'),
    expiresAt: readTimestamp(row, 'expiresAt', 'expires_at'),
    updatedAt: readTimestamp(row, 'updatedAt', 'updated_at'),
  }
}

const authorizedCartKinds = new WeakMap<CrudCtx, CartAdminListQuery['kind']>()

async function throwProposalsViewForbidden(): Promise<never> {
  const { translate } = await resolveTranslations()
  throw new CrudHttpError(403, {
    error: translate('cart.admin.errors.proposalsViewRequired', 'Viewing proposal carts requires the proposal view permission.'),
  })
}

async function assertProposalsViewGranted(ctx: CrudCtx): Promise<void> {
  const auth = ctx.auth
  const tenantId = auth?.tenantId ?? null
  const rbac = tryResolve<RbacService>(ctx.container, 'rbacService')
  const em = tryResolve<EntityManager>(ctx.container, 'em')
  if (!auth?.sub || !tenantId || !rbac || !em || typeof rbac.resolveFeatureOrganizationAccess !== 'function') {
    return await throwProposalsViewForbidden()
  }
  if (Array.isArray(ctx.organizationIds) && ctx.organizationIds.length === 0) {
    return await throwProposalsViewForbidden()
  }

  const approvedOrganizationIds = await resolveFeatureScopedOrganizationIds({
    em,
    rbac,
    subject: auth.sub,
    tenantId,
    organizationIds: ctx.organizationIds ?? null,
    requiredFeatures: [CART_PROPOSALS_VIEW_FEATURE],
  })
  if (approvedOrganizationIds === null) return

  const approvedSet = new Set(approvedOrganizationIds)
  const selectedOrganizationId = ctx.selectedOrganizationId ?? null
  if (
    (selectedOrganizationId !== null && !approvedSet.has(selectedOrganizationId))
    || approvedOrganizationIds.length === 0
  ) {
    return await throwProposalsViewForbidden()
  }

  ctx.organizationIds = approvedOrganizationIds
  if (ctx.organizationScope) {
    const baseAllowedIds = ctx.organizationScope.allowedIds
    const nextAllowedIds = Array.isArray(baseAllowedIds)
      ? baseAllowedIds.filter((id) => approvedSet.has(id))
      : [...approvedOrganizationIds]
    ctx.organizationScope = {
      ...ctx.organizationScope,
      filterIds: [...approvedOrganizationIds],
      allowedIds: nextAllowedIds,
    }
  }
}

function groupIdsByOrganization(items: ListRow[], readId: (row: ListRow) => string | null): Map<string, Set<string>> {
  const grouped = new Map<string, Set<string>>()
  for (const item of items) {
    const id = readId(item)
    const organizationId = readString(item, 'organizationId', 'organization_id')
    if (!id || !organizationId) continue
    const bucket = grouped.get(organizationId) ?? new Set<string>()
    bucket.add(id)
    grouped.set(organizationId, bucket)
  }
  return grouped
}

async function countLinesPerCart(
  em: EntityManager,
  tenantId: string,
  cartIdsByOrganization: Map<string, Set<string>>,
): Promise<Map<string, number>> {
  const counts = new Map<string, number>()
  for (const [organizationId, cartIds] of cartIdsByOrganization) {
    const scope = { tenantId, organizationId }
    const lines = (await findWithDecryption(
      em,
      CartLine,
      { cartId: { $in: Array.from(cartIds) }, deletedAt: null, tenantId, organizationId },
      { fields: ['id', 'cartId'] },
      scope,
    )) as Array<Pick<CartLine, 'cartId'>>
    for (const line of lines) counts.set(line.cartId, (counts.get(line.cartId) ?? 0) + 1)
  }
  return counts
}

/**
 * `customerName` through the `CustomerEntity` class `customers` registers in DI, so `cart` takes
 * no value import from `customers`. `null` names when the module is absent.
 */
async function resolveCustomerNames(
  container: CrudCtx['container'],
  em: EntityManager,
  tenantId: string,
  customerIdsByOrganization: Map<string, Set<string>>,
): Promise<Map<string, string | null>> {
  const names = new Map<string, string | null>()
  if (!customerIdsByOrganization.size) return names
  const customerEntity = tryResolve<EntityName<CustomerNameRow>>(container, 'CustomerEntity')
  if (!customerEntity) return names
  for (const [organizationId, customerIds] of customerIdsByOrganization) {
    const scope = { tenantId, organizationId }
    const customers = (await findWithDecryption(
      em,
      customerEntity,
      { id: { $in: Array.from(customerIds) }, tenantId, organizationId, deletedAt: null },
      { fields: ['id', 'displayName'] },
      scope,
    )) as CustomerNameRow[]
    for (const customer of customers) names.set(customer.id, customer.displayName ?? null)
  }
  return names
}

export const cartAdminListCrud = makeCrudRoute<never, never, CartAdminListQuery>({
  metadata: cartAdminListRouteMetadata,
  orm: {
    entity: Cart,
    idField: 'id',
    orgField: 'organizationId',
    tenantField: 'tenantId',
    softDeleteField: null,
  },
  indexer: { entityType: E.cart.cart },
  list: {
    schema: cartAdminListQuerySchema,
    entityId: E.cart.cart,
    fields: CART_ADMIN_LIST_FIELDS,
    sortFieldMap: {
      lastActivityAt: 'last_activity_at',
      grandTotalGrossAmount: 'grand_total_gross_amount',
    },
    defaultSort: { field: 'lastActivityAt', dir: 'desc' },
    tiebreakSortField: 'id',
    buildFilters: (query, ctx) => {
      const kind = authorizedCartKinds.get(ctx) ?? 'basket'
      const filters: Record<string, unknown> = { kind: { $eq: kind } }
      if (kind === 'proposal' && query.proposedToCartId) filters.proposed_to_cart_id = { $eq: query.proposedToCartId }
      if (query.status) filters.status = { $eq: query.status }
      if (query.channel) filters.channel = { $eq: query.channel }
      if (query.storeId) filters.store_id = { $eq: query.storeId }
      if (query.customerId) filters.customer_id = { $eq: query.customerId }
      if (query.requiresApproval) filters.requires_approval = { $eq: query.requiresApproval === 'true' }
      if (query.awaitingApproval) {
        filters.awaiting_approval_since = query.awaitingApproval === 'true' ? { $ne: null } : { $eq: null }
      }
      if (query.lastActivityFrom || query.lastActivityTo) {
        const range: Record<string, string> = {}
        if (query.lastActivityFrom) range.$gte = query.lastActivityFrom
        if (query.lastActivityTo) range.$lte = query.lastActivityTo
        filters.last_activity_at = range
      }
      return filters
    },
    transformItem: toCartAdminListRow,
  },
  hooks: {
    beforeList: async (query, ctx) => {
      if (query.kind === 'proposal') await assertProposalsViewGranted(ctx)
      authorizedCartKinds.set(ctx, query.kind)
    },
    afterList: async (res, ctx) => {
      const payload = res as { items?: ListRow[] }
      const items = Array.isArray(payload.items) ? payload.items : []
      for (const item of items) {
        item.lineCount = 0
        item.customerName = null
      }
      const tenantId = ctx.auth?.tenantId ?? null
      if (!items.length || !tenantId) return
      const em = (ctx.container.resolve('em') as EntityManager).fork()

      const counts = await countLinesPerCart(em, tenantId, groupIdsByOrganization(items, (row) => readString(row, 'id', 'id')))
      const names = await resolveCustomerNames(
        ctx.container,
        em,
        tenantId,
        groupIdsByOrganization(items, (row) => readString(row, 'customerId', 'customer_id')),
      )
      for (const item of items) {
        const cartId = readString(item, 'id', 'id')
        const customerId = readString(item, 'customerId', 'customer_id')
        item.lineCount = cartId ? counts.get(cartId) ?? 0 : 0
        item.customerName = customerId ? names.get(customerId) ?? null : null
      }
    },
  },
})

export const metadata = cartAdminListCrud.metadata
export const GET = cartAdminListCrud.GET

const cartAdminListRowSchema = z.object({
  id: z.string().uuid(),
  organizationId: z.string().uuid(),
  kind: z.enum(['basket', 'proposal']),
  status: z.string(),
  channel: z.string(),
  storeId: z.string().uuid().nullable(),
  customerId: z.string().uuid().nullable(),
  customerUserId: z.string().uuid().nullable(),
  customerName: z.string().nullable(),
  email: z.string().nullable(),
  currencyCode: z.string(),
  grandTotalGrossAmount: z.string().nullable().describe('Decimal string in currencyCode; a read-only projection of the cart totals'),
  lineCount: z.number().int(),
  requiresApproval: z.boolean(),
  approvalId: z.string().uuid().nullable(),
  awaitingApprovalSince: z.string().nullable().describe('When the cart started waiting on its approval request; null when it is not waiting'),
  proposedToCartId: z.string().uuid().nullable(),
  lastActivityAt: z.string(),
  expiresAt: z.string(),
  updatedAt: z.string(),
})

export const openApi: OpenApiRouteDoc = {
  tag: 'Cart',
  summary: 'Admin cart list',
  methods: {
    GET: {
      summary: 'List carts for staff inspection',
      description:
        'Read-only admin list (§10.2). `kind` defaults to `basket`; `kind=proposal` also requires `cart.proposals.view`. `email` is decrypted through the query engine and cannot be searched; filter by `customerId` instead. `awaitingApproval=true` lists carts waiting on an approval request (`awaitingApprovalSince` set).',
      query: cartAdminListQuerySchema,
      responses: [
        {
          status: 200,
          description: 'Paged list of carts',
          schema: z.object({ items: z.array(cartAdminListRowSchema), total: z.number(), page: z.number(), pageSize: z.number(), totalPages: z.number() }),
        },
      ],
      errors: [
        { status: 400, description: 'Invalid query (for example pageSize above 100, or proposedToCartId without kind=proposal)' },
        { status: 403, description: 'Missing cart.carts.view, or cart.proposals.view for kind=proposal' },
      ],
    },
  },
}
