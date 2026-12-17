import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { EntityName } from '@mikro-orm/core'
import type { AwilixContainer } from 'awilix'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { Cart, CartMergeLog } from '../../../data/entities'
import { buildCartResponseEnvelope } from '../../../lib/cartView'
import { mapRouteErrorToResponse } from '../../../lib/currentCartRoute'
import {
  adminCartNotFound,
  assertProposalsViewGranted,
  findAdminCart,
  resolveAdminCartAccess,
} from '../../../lib/adminCartRoute'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['cart.carts.view'] },
}

const paramsSchema = z.object({ id: z.string().uuid() })

type RouteContext = { params: Promise<{ id: string }> | { id: string } }

type CustomerNameRow = { id: string; tenantId: string; organizationId: string; deletedAt?: Date | null; displayName?: string | null }

async function resolveCustomerName(container: AwilixContainer, em: EntityManager, cart: Cart): Promise<string | null> {
  if (!cart.customerId) return null
  const customerEntity = tryResolve<EntityName<CustomerNameRow>>(container, 'CustomerEntity')
  if (!customerEntity) return null
  const scope = { tenantId: cart.tenantId, organizationId: cart.organizationId }
  const customer = await findOneWithDecryption(
    em,
    customerEntity,
    { id: cart.customerId, tenantId: cart.tenantId, organizationId: cart.organizationId, deletedAt: null },
    { fields: ['id', 'displayName'] },
    scope,
  )
  return customer?.displayName ?? null
}

async function loadMergeLogEntries(em: EntityManager, cart: Cart) {
  const scope = { tenantId: cart.tenantId, organizationId: cart.organizationId }
  const logs = (await findWithDecryption(
    em,
    CartMergeLog,
    { tenantId: cart.tenantId, organizationId: cart.organizationId, $or: [{ sourceCartId: cart.id }, { targetCartId: cart.id }] },
    { orderBy: { createdAt: 'desc' } },
    scope,
  )) as CartMergeLog[]
  return logs.map((log) => ({
    id: log.id,
    strategy: log.strategy,
    createdAt: log.createdAt,
    mergedByActorType: log.mergedByActorType,
    proposalCartId: log.proposalCartId ?? null,
  }))
}

/**
 * `GET /api/cart/carts/:id` (§10.2): the §10.1 cart view without a token, plus the admin-only
 * fields, each line's `unitPriceOverride`, and the merge-log entries where the cart is source or
 * target. A proposal needs `cart.proposals.view` too. `approval` stays `null` until slice CA7.
 */
export async function GET(req: Request, context: RouteContext) {
  const { translate } = await resolveTranslations()
  try {
    const params = paramsSchema.safeParse(await context.params)
    if (!params.success) throw adminCartNotFound(translate)

    const container = await createRequestContainer()
    const access = await resolveAdminCartAccess(req, container, translate)
    const em = (container.resolve('em') as EntityManager).fork()
    const cart = await findAdminCart(em, access, params.data.id)
    if (!cart) throw adminCartNotFound(translate)
    if (cart.kind === 'proposal') await assertProposalsViewGranted(container, access, cart.organizationId, translate)

    const envelope = await buildCartResponseEnvelope({
      container,
      cartId: cart.id,
      tenantId: cart.tenantId,
      organizationId: cart.organizationId,
      kind: cart.kind,
      includeAdminLineFields: true,
    })
    const customerName = await resolveCustomerName(container, em, cart)
    const mergeLogEntries = await loadMergeLogEntries(em, cart)

    return NextResponse.json({
      cart: {
        ...envelope.cart,
        id: cart.id,
        kind: cart.kind,
        channel: cart.channel,
        storeId: cart.storeId ?? null,
        customerId: cart.customerId ?? null,
        customerName,
        customerUserId: cart.customerUserId ?? null,
        email: cart.email ?? null,
        note: cart.note ?? null,
        proposedToCartId: cart.proposedToCartId ?? null,
      },
      approval: null,
      mergeLogEntries,
      ...(envelope.warnings ? { warnings: envelope.warnings } : {}),
    })
  } catch (err) {
    return mapRouteErrorToResponse(err)
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Cart',
  summary: 'Admin cart detail',
  pathParams: paramsSchema,
  methods: {
    GET: {
      summary: 'Read one cart with its lines, warnings and merge history',
      description:
        'Read-only admin detail (§10.2). `email` and `note` are decrypted. Each line carries `addedByActorType`, `addedByActorId` and `unitPriceOverride`. A proposal cart also requires `cart.proposals.view`. `approval` is `null` until the approval gate lands.',
      responses: [{ status: 200, description: 'The cart with its admin-only fields' }],
      errors: [
        { status: 403, description: 'Missing cart.carts.view, or cart.proposals.view for a proposal cart' },
        { status: 404, description: 'Unknown cart or a cart of another organization' },
      ],
    },
  },
}
