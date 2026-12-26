import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { ZodError } from 'zod'
import { NextResponse } from 'next/server'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import { isSuperAdminAuth } from '@open-mercato/shared/lib/auth/superAdmin'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { SELECTED_ORGANIZATION_COOKIE } from '@open-mercato/core/modules/directory/constants'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { buildQueryParams } from '@open-mercato/shared/lib/crud/query-params'
import {
  resolveAuthorizedOrganizationIdForRequest,
  resolveFeatureCheckContext,
  resolveFeatureScopedOrganizationIds,
} from '@open-mercato/core/modules/directory/utils/organizationScope'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import type { ShippingCarrierService } from '../../lib/shipping-service'
import { isShipmentIdempotencyConflictError } from '../../lib/shipment-idempotency'
import { shippingCarrierUpstreamErrorResponse } from '../../lib/upstream-error-response'
import { carrierShipmentListQuerySchema, carrierShipmentListSchema, createShipmentSchema } from '../../data/validators'
import { CarrierShipment } from '../../data/entities'
import { shippingCarriersTag } from '../openapi'

type OrderOrganizationLookupDb = {
  sales_orders: {
    id: string
    tenant_id: string
    organization_id: string
    deleted_at: Date | null
  }
}

function isMissingSalesOrdersTableError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false
  const candidate = err as { code?: unknown; message?: unknown }
  return candidate.code === '42P01'
    || (typeof candidate.message === 'string' && candidate.message.includes('does not exist'))
}

async function hasShipmentReadAccess(
  rbac: RbacService,
  userId: string,
  scope: { tenantId: string; organizationId: string | null },
): Promise<boolean> {
  return await rbac.userHasAllFeatures(userId, ['shipping_carriers.view'], scope)
    || await rbac.userHasAllFeatures(userId, ['shipping_carriers.manage'], scope)
}

async function resolveAuthorizedShipmentOrganizationIds(
  em: EntityManager,
  rbac: RbacService,
  input: {
    userId: string
    tenantId: string
    visibleOrganizationIds: readonly string[] | null
  },
): Promise<string[] | null | undefined> {
  if (typeof rbac.resolveFeatureOrganizationAccess !== 'function' || typeof em.find !== 'function') {
    return undefined
  }
  const [viewIds, manageIds] = await Promise.all([
    resolveFeatureScopedOrganizationIds({
      em,
      rbac,
      subject: input.userId,
      tenantId: input.tenantId,
      organizationIds: input.visibleOrganizationIds,
      requiredFeatures: ['shipping_carriers.view'],
    }),
    resolveFeatureScopedOrganizationIds({
      em,
      rbac,
      subject: input.userId,
      tenantId: input.tenantId,
      organizationIds: input.visibleOrganizationIds,
      requiredFeatures: ['shipping_carriers.manage'],
    }),
  ])
  if (viewIds === null || manageIds === null) {
    return input.visibleOrganizationIds ? [...input.visibleOrganizationIds] : null
  }
  return Array.from(new Set([...viewIds, ...manageIds]))
}

async function findOrderOrganizationId(
  em: EntityManager,
  input: { tenantId: string; orderId: string; allowedOrganizationIds: readonly string[] | null },
): Promise<string | null> {
  if (typeof em.getKysely !== 'function') return null
  if (input.allowedOrganizationIds !== null && input.allowedOrganizationIds.length === 0) return null
  const db = em.getKysely<OrderOrganizationLookupDb>()
  let query = db
    .selectFrom('sales_orders')
    .select('organization_id')
    .where('id', '=', input.orderId)
    .where('tenant_id', '=', input.tenantId)
    .where('deleted_at', 'is', null)
  if (input.allowedOrganizationIds !== null) {
    query = query.where('organization_id', 'in', [...input.allowedOrganizationIds])
  }
  try {
    const row = await query.executeTakeFirst()
    return typeof row?.organization_id === 'string' && row.organization_id.trim().length > 0
      ? row.organization_id.trim()
      : null
  } catch (err) {
    if (isMissingSalesOrdersTableError(err)) return null
    throw err
  }
}

async function findShipmentOrganizationId(
  em: EntityManager,
  input: { tenantId: string; orderId: string; allowedOrganizationIds: readonly string[] | null },
): Promise<string | null> {
  if (typeof em.findOne !== 'function') return null
  if (input.allowedOrganizationIds !== null && input.allowedOrganizationIds.length === 0) return null
  const shipment = await findOneWithDecryption(
    em,
    CarrierShipment,
    {
      tenantId: input.tenantId,
      orderId: input.orderId,
      deletedAt: null,
      ...(input.allowedOrganizationIds !== null ? { organizationId: { $in: [...input.allowedOrganizationIds] } } : {}),
    },
    {
      fields: ['organizationId'],
      orderBy: { createdAt: 'DESC', id: 'DESC' },
    },
    {
      tenantId: input.tenantId,
      organizationId: input.allowedOrganizationIds?.length === 1 ? input.allowedOrganizationIds[0] : null,
    },
  )
  return typeof shipment?.organizationId === 'string' && shipment.organizationId.trim().length > 0
    ? shipment.organizationId.trim()
    : null
}

async function listCarrierShipmentsResponse(
  em: EntityManager,
  scope: { tenantId: string; organizationId: string },
  query: { orderId: string; page: number; pageSize: number },
) {
  const { orderId, page, pageSize } = query
  const filter = { ...scope, orderId, deletedAt: null }
  const total = await em.count(CarrierShipment, filter)
  const records = await findWithDecryption(em, CarrierShipment, filter, {
    fields: ['id', 'orderId', 'providerKey', 'carrierShipmentId', 'trackingNumber', 'unifiedStatus', 'createdAt', 'updatedAt'],
    orderBy: { createdAt: 'DESC', id: 'DESC' },
    limit: pageSize,
    offset: (page - 1) * pageSize,
  }, scope)
  const items = records.map((record) => ({
    id: record.id,
    orderId: record.orderId,
    providerKey: record.providerKey,
    carrierShipmentId: record.carrierShipmentId,
    trackingNumber: record.trackingNumber,
    status: record.unifiedStatus,
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
  }))
  return NextResponse.json({ items, total, page, pageSize, totalPages: Math.ceil(total / pageSize) })
}

function resolveGuardUserId(auth: {
  sub?: string | null
  userId?: string | null
  keyId?: string | null
}): string {
  if (typeof auth.sub === 'string' && auth.sub.trim().length > 0) return auth.sub
  if (typeof auth.userId === 'string' && auth.userId.trim().length > 0) return auth.userId
  if (typeof auth.keyId === 'string' && auth.keyId.trim().length > 0) return auth.keyId
  return 'system'
}

export const metadata = {
  path: '/shipping-carriers/shipments',
  GET: { requireAuth: true },
  POST: { requireAuth: true, requireFeatures: ['shipping_carriers.manage'] },
}

export async function GET(req: Request) {
  const { translate } = await resolveTranslations()
  const auth = await getAuthFromRequest(req)
  if (!auth?.tenantId || !auth.sub) {
    return NextResponse.json({ error: translate('shipping_carriers.history.unauthorized') }, { status: 401 })
  }
  const container = await createRequestContainer()
  const { organizationId: fallbackOrganizationId, scope: orgScope } = await resolveFeatureCheckContext({
    container,
    auth,
    request: req,
  })
  if (orgScope.selectionRejected && !(Array.isArray(orgScope.allowedIds) && orgScope.allowedIds.length === 0)) {
    return NextResponse.json(
      {
        error: translate(
          'directory.errors.organizationSelectionInvalid',
          'Your selected organization is no longer available. Please re-select an organization and try again.',
        ),
        code: 'organization_selection_invalid',
      },
      {
        status: 422,
        headers: { 'set-cookie': `${SELECTED_ORGANIZATION_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax` },
      },
    )
  }
  if (isExplicitlyEmptyOrganizationScope(orgScope)) {
    return NextResponse.json({ error: translate('shipping_carriers.history.forbidden') }, { status: 403 })
  }
  const tenantId = orgScope.tenantId ?? auth.tenantId
  if (!tenantId) {
    return NextResponse.json({ error: translate('shipping_carriers.history.unauthorized') }, { status: 401 })
  }
  const visibleOrganizationIds: string[] | null = Array.isArray(orgScope.filterIds)
    ? orgScope.filterIds
    : orgScope.selectedId
      ? [orgScope.selectedId]
      : Array.isArray(orgScope.allowedIds)
        ? orgScope.allowedIds
        : null

  const rbac = container.resolve('rbacService') as RbacService
  const em = container.resolve('em') as EntityManager

  if (visibleOrganizationIds !== null && visibleOrganizationIds.length === 1) {
    const organizationId = visibleOrganizationIds[0]
    const scope = { tenantId, organizationId }
    const canRead = await hasShipmentReadAccess(rbac, auth.sub, scope)
    if (!canRead) return NextResponse.json({ error: translate('shipping_carriers.history.forbidden') }, { status: 403 })

    const parsed = carrierShipmentListQuerySchema.safeParse(buildQueryParams(new URL(req.url).searchParams))
    if (!parsed.success) {
      return NextResponse.json({ error: translate('shipping_carriers.history.invalidQuery'), details: parsed.error.flatten() }, { status: 400 })
    }
    return listCarrierShipmentsResponse(em, scope, parsed.data)
  }

  const authorizedShipmentOrgIds = await resolveAuthorizedShipmentOrganizationIds(em, rbac, {
    userId: auth.sub,
    tenantId,
    visibleOrganizationIds,
  })
  if (Array.isArray(authorizedShipmentOrgIds) && authorizedShipmentOrgIds.length === 0) {
    return NextResponse.json({ error: translate('shipping_carriers.history.forbidden') }, { status: 403 })
  }

  const parsed = carrierShipmentListQuerySchema.safeParse(buildQueryParams(new URL(req.url).searchParams))
  if (!parsed.success) {
    return NextResponse.json({ error: translate('shipping_carriers.history.invalidQuery'), details: parsed.error.flatten() }, { status: 400 })
  }
  const { orderId, page, pageSize } = parsed.data

  let targetOrganizationId = await findOrderOrganizationId(em, {
    tenantId,
    orderId,
    allowedOrganizationIds: visibleOrganizationIds,
  })
  if (!targetOrganizationId) {
    targetOrganizationId = await findShipmentOrganizationId(em, {
      tenantId,
      orderId,
      allowedOrganizationIds: visibleOrganizationIds,
    })
  }

  if (targetOrganizationId) {
    const scope = { tenantId, organizationId: targetOrganizationId }
    const canRead = await hasShipmentReadAccess(rbac, auth.sub, scope)
    if (!canRead) return NextResponse.json({ error: translate('shipping_carriers.history.forbidden') }, { status: 403 })
    return listCarrierShipmentsResponse(em, scope, parsed.data)
  }

  if (!fallbackOrganizationId && !isSuperAdminAuth(auth)) {
    return NextResponse.json({ error: translate('shipping_carriers.history.unauthorized') }, { status: 401 })
  }
  if (authorizedShipmentOrgIds === undefined) {
    const canRead = await hasShipmentReadAccess(rbac, auth.sub, {
      tenantId,
      organizationId: fallbackOrganizationId,
    })
    if (!canRead) return NextResponse.json({ error: translate('shipping_carriers.history.forbidden') }, { status: 403 })
  }
  return NextResponse.json({ items: [], total: 0, page, pageSize, totalPages: 0 })
}

function invalidPayloadResponse(error: ZodError) {
  return NextResponse.json({ error: 'Invalid payload', details: error.flatten() }, { status: 422 })
}

export async function POST(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth?.tenantId || !auth.orgId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  const payload = await readJsonSafe<unknown>(req)
  const parsed = createShipmentSchema.safeParse(payload)
  if (!parsed.success) return invalidPayloadResponse(parsed.error)
  const container = await createRequestContainer()
  const organizationId = await resolveAuthorizedOrganizationIdForRequest({ container, auth, request: req })
  if (!organizationId) {
    const { translate } = await resolveTranslations()
    return NextResponse.json({ error: translate('api.errors.unauthorized', 'Unauthorized') }, { status: 401 })
  }
  const guardUserId = resolveGuardUserId(auth)
  const guardResult = await runRouteMutationGuards({
    container,
    req,
    auth: {
      tenantId: auth.tenantId,
      organizationId,
      userId: guardUserId,
    },
    input: {
      resourceKind: 'shipping_carriers.shipment',
      resourceId: parsed.data.orderId,
      operation: 'create',
      mutationPayload: parsed.data as Record<string, unknown>,
    },
    legacyOperation: 'create',
  })
  if (!guardResult.ok) {
    return guardResult.response
  }
  if (guardResult.modifiedPayload) {
    const updated = createShipmentSchema.safeParse({ ...guardResult.modifiedPayload, orderId: parsed.data.orderId })
    if (!updated.success) return invalidPayloadResponse(updated.error)
    parsed.data = updated.data
  }

  const service = container.resolve('shippingCarrierService') as ShippingCarrierService
  try {
    const shipment = await service.createShipment({
      ...parsed.data,
      organizationId,
      tenantId: auth.tenantId,
    })

    await guardResult.runAfterSuccess()

    return NextResponse.json({
      shipmentId: shipment.id,
      carrierShipmentId: shipment.carrierShipmentId,
      trackingNumber: shipment.trackingNumber,
      status: shipment.unifiedStatus,
      labelUrl: shipment.labelUrl,
    }, { status: 201 })
  } catch (error: unknown) {
    if (isShipmentIdempotencyConflictError(error)) {
      return NextResponse.json(
        { error: 'Shipment idempotency conflict', code: 'idempotency_conflict' },
        { status: 409 },
      )
    }
    return shippingCarrierUpstreamErrorResponse('shipments.create', error)
  }
}

export const openApi = {
  tags: [shippingCarriersTag],
  summary: 'Create shipment',
  methods: {
    GET: {
      summary: 'List carrier shipments for an order',
      tags: [shippingCarriersTag],
      query: carrierShipmentListQuerySchema,
      responses: [{ status: 200, description: 'Scoped carrier shipment summaries', schema: carrierShipmentListSchema }],
      errors: [
        { status: 400, description: 'Invalid query' },
        { status: 401, description: 'Unauthorized or no concrete organization scope' },
        { status: 403, description: 'Missing shipping carrier permissions' },
        { status: 422, description: 'Selected organization is no longer available' },
      ],
    },
    POST: {
      summary: 'Create shipment',
      tags: [shippingCarriersTag],
      responses: [
        { status: 201, description: 'Shipment created' },
        { status: 409, description: 'Idempotency conflict: the idempotency key was reused with a different payload' },
        { status: 422, description: 'Validation failed or unknown shipping provider' },
        { status: 502, description: 'Provider upstream error' },
      ],
    },
  },
}
