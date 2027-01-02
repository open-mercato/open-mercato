import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { makeCrudRoute, type CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { splitCustomFieldPayload } from '@open-mercato/shared/lib/crud/custom-fields'
import { DictionaryEntry } from '@open-mercato/core/modules/dictionaries/data/entities'
import { SalesOrderLine, SalesShipment, SalesShipmentItem, SalesShippingMethod } from '../../data/entities'
import { shipmentCreateSchema, shipmentUpdateSchema } from '../../data/validators'
import { withScopedPayload } from '../utils'
import { withExactShipmentInput } from '../../lib/exactAmountFields'
import { readShipmentItemsSnapshot } from '../../lib/shipments/snapshots'
import {
  createPagedListResponseSchema,
  createSalesCrudOpenApi,
  defaultOkResponseSchema,
} from '../openapi'
import { E } from '#generated/entities.ids.generated'
import * as F from '#generated/entities/sales_shipment'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'

const rawBodySchema = z.object({}).passthrough()

const listSchema = z
  .object({
    page: z.coerce.number().min(1).default(1),
    pageSize: z.coerce.number().min(1).max(200).default(50).describe('Items per page (effective max 100; values up to 200 are accepted for backward compatibility and clamped to 100)'),
    orderId: z.string().uuid().optional(),
    sortField: z.string().optional(),
    sortDir: z.enum(['asc', 'desc']).optional(),
  })
  .passthrough()

const routeMetadata = {
  GET: { requireAuth: true, requireFeatures: ['sales.orders.view'] },
  POST: { requireAuth: true, requireFeatures: ['sales.shipments.manage'] },
  PUT: { requireAuth: true, requireFeatures: ['sales.shipments.manage'] },
  DELETE: { requireAuth: true, requireFeatures: ['sales.shipments.manage'] },
}

const deleteSchema = shipmentUpdateSchema.pick({
  id: true,
  orderId: true,
  organizationId: true,
  tenantId: true,
})

const toNumber = (value: unknown): number => {
  if (typeof value === 'number') return value
  if (typeof value === 'string') {
    const parsed = Number(value)
    if (!Number.isNaN(parsed)) return parsed
  }
  return 0
}

type AuthorizedShipmentListScope = {
  tenantId: string
  organizationFilter: { organizationId: { $in: string[] } } | Record<string, never>
  decryptOrganizationId: string | null
}

function normalizeOrganizationId(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function normalizeOrganizationIds(values: readonly string[] | null | undefined): string[] | null {
  if (!Array.isArray(values)) return null
  return Array.from(
    new Set(
      values
        .map((value) => normalizeOrganizationId(value))
        .filter((value): value is string => value !== null),
    ),
  )
}

function resolveAuthorizedShipmentListScope(ctx: CrudCtx): AuthorizedShipmentListScope | null {
  const scopeTenantId = normalizeOrganizationId(ctx.organizationScope?.tenantId)
  const authTenantId = normalizeOrganizationId(ctx.auth?.tenantId)
  const isSuperAdmin = ctx.auth?.isSuperAdmin === true
  const tenantId = isSuperAdmin ? (scopeTenantId ?? authTenantId) : authTenantId
  if (!tenantId) return null
  if (!isSuperAdmin && scopeTenantId && scopeTenantId !== tenantId) return null
  if (!isSuperAdmin && ctx.organizationScope?.tenantId === null) return null
  if (ctx.organizationScope?.selectionRejected === true) return null
  if (isExplicitlyEmptyOrganizationScope(ctx.organizationScope)) return null
  if (Array.isArray(ctx.organizationIds) && ctx.organizationIds.length === 0) return null

  const selectedId =
    normalizeOrganizationId(ctx.selectedOrganizationId)
    ?? normalizeOrganizationId(ctx.organizationScope?.selectedId)
  const explicitOrgIds = normalizeOrganizationIds(ctx.organizationIds)
  const scopeFilterIds = normalizeOrganizationIds(ctx.organizationScope?.filterIds)
  const scopeAllowedIds = normalizeOrganizationIds(ctx.organizationScope?.allowedIds)
  const filterSet = scopeFilterIds !== null ? new Set(scopeFilterIds) : null
  const allowedSet = scopeAllowedIds !== null ? new Set(scopeAllowedIds) : null

  if (
    selectedId
    && (
      (allowedSet !== null && !allowedSet.has(selectedId))
      || (filterSet !== null && !filterSet.has(selectedId))
    )
  ) {
    return null
  }

  let effectiveIds: string[] | null = explicitOrgIds ?? scopeFilterIds
  if (effectiveIds !== null) {
    if (filterSet) effectiveIds = effectiveIds.filter((id) => filterSet.has(id))
    if (allowedSet) effectiveIds = effectiveIds.filter((id) => allowedSet.has(id))
    if (effectiveIds.length === 0) return null
    const decryptOrganizationId =
      selectedId && effectiveIds.includes(selectedId)
        ? selectedId
        : effectiveIds.length === 1
          ? effectiveIds[0]
          : null
    return {
      tenantId,
      organizationFilter: { organizationId: { $in: effectiveIds } },
      decryptOrganizationId,
    }
  }

  if (selectedId) {
    return {
      tenantId,
      organizationFilter: { organizationId: { $in: [selectedId] } },
      decryptOrganizationId: selectedId,
    }
  }

  if (scopeAllowedIds !== null) {
    if (scopeAllowedIds.length === 0) return null
    return {
      tenantId,
      organizationFilter: { organizationId: { $in: scopeAllowedIds } },
      decryptOrganizationId: scopeAllowedIds.length === 1 ? scopeAllowedIds[0] : null,
    }
  }

  if (
    ctx.organizationScope?.allowedIds === null
    && (ctx.organizationScope.filterIds === null || ctx.organizationScope.filterIds === undefined)
  ) {
    return {
      tenantId,
      organizationFilter: {},
      decryptOrganizationId: null,
    }
  }

  return null
}

export async function enrichShipmentListResponse(
  payload: { items?: unknown[] },
  ctx: CrudCtx,
): Promise<void> {
  const items = Array.isArray(payload.items) ? payload.items : []
  if (!items.length) return
  const scope = resolveAuthorizedShipmentListScope(ctx)
  if (!scope) return
  const referenceScope = {
    tenantId: scope.tenantId,
    ...scope.organizationFilter,
  }
  const decryptScope = {
    tenantId: scope.tenantId,
    organizationId: scope.decryptOrganizationId,
  }
  const snapshotMap = new Map<string, ReturnType<typeof readShipmentItemsSnapshot>>()
  items.forEach((item: unknown) => {
    if (!item || typeof item !== 'object') return
    const id = (item as Record<string, unknown>).id
    if (typeof id !== 'string') return
    const snapshot = readShipmentItemsSnapshot(
      (item as any).items_snapshot ?? (item as any).itemsSnapshot ?? null
    )
    if (snapshot.length) {
      snapshotMap.set(id, snapshot)
    }
  })
  const shipmentIds = items
    .map((item: unknown) => {
      if (!item || typeof item !== 'object') return null
      const raw = (item as Record<string, unknown>).id
      return typeof raw === 'string' ? raw : null
    })
    .filter((value: string | null): value is string => typeof value === 'string')
  if (!shipmentIds.length) return
  const em = ctx.container.resolve('em') as EntityManager
  const statusIds: string[] = Array.from(
    new Set(
      items
        .map((item: unknown) => {
          if (!item || typeof item !== 'object') return null
          const raw = (item as Record<string, unknown>).status_entry_id
          return typeof raw === 'string' ? raw : null
        })
        .filter((value: string | null): value is string => typeof value === 'string' && value.length > 0)
    )
  )
  const [shipmentItems, shippingMethods, statusEntries] = await Promise.all([
    findWithDecryption(
      em,
      SalesShipmentItem,
      { shipment: { $in: shipmentIds }, ...referenceScope },
      { populate: ['orderLine'] },
      decryptScope,
    ),
    (async () => {
      const ids: string[] = Array.from(
        new Set(
          items
            .map((item: unknown) => {
              if (!item || typeof item !== 'object') return null
              const raw = (item as Record<string, unknown>).shipping_method_id
              return typeof raw === 'string' ? raw : null
            })
            .filter((value: string | null): value is string => typeof value === 'string' && value.length > 0)
        )
      )
      if (!ids.length) return []
      return findWithDecryption(em, SalesShippingMethod, { id: { $in: ids }, ...referenceScope }, {}, decryptScope)
    })(),
    statusIds.length ? findWithDecryption(em, DictionaryEntry, { id: { $in: statusIds }, ...referenceScope }, {}, decryptScope) : [],
  ])
  const orderLineIds = Array.from(
    new Set(
      shipmentItems
        .map((entry) =>
          typeof entry.orderLine === 'string'
            ? entry.orderLine
            : entry.orderLine?.id ?? (entry as any).orderLineId ?? null
        )
        .filter((value): value is string => typeof value === 'string')
    )
  )
  const orderLines = orderLineIds.length
    ? await findWithDecryption(em, SalesOrderLine, { id: { $in: orderLineIds }, ...referenceScope }, {}, decryptScope)
    : []
  const lineMap = new Map(
    orderLines.map((line) => [
      line.id,
      {
        lineNumber: line.lineNumber ?? null,
        name:
          line.name ??
          (typeof line.catalogSnapshot === 'object' && line.catalogSnapshot
            ? ((line.catalogSnapshot as any).name as string | undefined) ?? null
            : null),
      },
    ])
  )
  const grouped = shipmentItems.reduce<Map<string, Array<Record<string, unknown>>>>((acc, entry) => {
    const shipmentId =
      typeof entry.shipment === 'string'
        ? entry.shipment
        : entry.shipment?.id ?? (entry as any).shipment_id ?? null
    const lineId =
      typeof entry.orderLine === 'string'
        ? entry.orderLine
        : entry.orderLine?.id ?? (entry as any).order_line_id ?? null
    if (!shipmentId || !lineId) return acc
    const line = lineMap.get(lineId)
    const list = acc.get(shipmentId) ?? []
    list.push({
      id: entry.id,
      orderLineId: lineId,
      orderLineName: line?.name ?? null,
      orderLineNumber: line?.lineNumber ?? null,
      quantity: toNumber(entry.quantity),
      metadata: entry.metadata ?? null,
    })
    acc.set(shipmentId, list)
    return acc
  }, new Map())
  const shippingMap = new Map(
    shippingMethods.map((method) => [
      method.id,
      {
        code: method.code ?? null,
        name: method.name ?? method.code ?? null,
      },
    ])
  )
  const statusMap = new Map<string, { value: string | null; label: string | null }>()
  statusEntries.forEach((entry) =>
    statusMap.set(entry.id, {
      value: entry.value ?? null,
      label: entry.label ?? entry.value ?? null,
    })
  )
  items.forEach((item: unknown) => {
    if (!item || typeof item !== 'object') return
    const id = (item as Record<string, unknown>).id
    if (typeof id !== 'string') return
    const snapshot = snapshotMap.get(id)
    if (snapshot?.length) {
      ;(item as Record<string, unknown>).items_snapshot = snapshot
    }
    ;(item as Record<string, unknown>).items = snapshot?.length ? snapshot : grouped.get(id) ?? []
    const shippingId = (item as Record<string, unknown>).shipping_method_id
    if (typeof shippingId === 'string' && shippingMap.has(shippingId)) {
      const method = shippingMap.get(shippingId)
      ;(item as Record<string, unknown>).shipping_method_code = method?.code ?? null
      ;(item as Record<string, unknown>).shipping_method_name = method?.name ?? null
    }
    const statusId = (item as Record<string, unknown>).status_entry_id
    if (typeof statusId === 'string' && statusMap.has(statusId)) {
      const status = statusMap.get(statusId)
      if (!(item as Record<string, unknown>).status) {
        ;(item as Record<string, unknown>).status = status?.value ?? null
      }
      ;(item as Record<string, unknown>).status_label = status?.label ?? status?.value ?? null
    }
  })
}

const crud = makeCrudRoute({
  metadata: routeMetadata,
  orm: {
    entity: SalesShipment,
    idField: 'id',
    orgField: 'organizationId',
    tenantField: 'tenantId',
    softDeleteField: 'deletedAt',
  },
  indexer: {
    entityType: E.sales.sales_shipment,
  },
  list: {
    schema: listSchema,
    entityId: E.sales.sales_shipment,
    fields: [
      F.id,
      'order_id',
      F.shipment_number,
      F.shipping_method_id,
      F.status_entry_id,
      F.status,
      F.carrier_name,
      F.tracking_numbers,
      F.shipped_at,
      F.delivered_at,
      F.weight_value,
      F.weight_unit,
      F.declared_value_net,
      F.declared_value_gross,
      F.currency_code,
      F.notes,
      F.metadata,
      F.items_snapshot,
      F.created_at,
      F.updated_at,
    ],
    decorateCustomFields: { entityIds: [E.sales.sales_shipment] },
    sortFieldMap: {
      createdAt: F.created_at,
      updatedAt: F.updated_at,
      shippedAt: F.shipped_at,
    },
    buildFilters: async (query: any) => {
      const filters: Record<string, any> = {}
      if (query.orderId) filters.order_id = { $eq: query.orderId }
      return filters
    },
  },
  actions: {
    create: {
      commandId: 'sales.shipments.create',
      schema: rawBodySchema,
      mapInput: async ({ raw, ctx }) => {
        const { translate } = await resolveTranslations()
        const scoped = withScopedPayload(raw ?? {}, ctx, translate)
        const { base, custom } = splitCustomFieldPayload(scoped)
        const payload = {
          ...base,
          ...(Object.keys(custom).length ? { customFields: custom } : {}),
        }
        return withExactShipmentInput(shipmentCreateSchema.parse(payload), payload)
      },
      response: ({ result }) => ({ id: result?.shipmentId ?? null }),
      status: 201,
    },
    update: {
      commandId: 'sales.shipments.update',
      schema: rawBodySchema,
      mapInput: async ({ raw, ctx }) => {
        const { translate } = await resolveTranslations()
        const scoped = withScopedPayload(raw ?? {}, ctx, translate)
        const { base, custom } = splitCustomFieldPayload(scoped)
        const payload = {
          ...base,
          ...(Object.keys(custom).length ? { customFields: custom } : {}),
        }
        return withExactShipmentInput(shipmentUpdateSchema.parse(payload), payload)
      },
      response: () => ({ ok: true }),
    },
    delete: {
      commandId: 'sales.shipments.delete',
      schema: rawBodySchema,
      mapInput: async ({ raw, ctx }) => {
        const { translate } = await resolveTranslations()
        const merged = {
          ...(raw?.body ?? {}),
          ...(raw?.query ?? {}),
        }
        const payload = deleteSchema.parse(withScopedPayload(merged, ctx, translate))
        if (!payload.id || !payload.orderId) {
          throw new CrudHttpError(400, {
            error: translate('sales.shipments.not_found', 'Shipment not found'),
          })
        }
        return payload
      },
      response: () => ({ ok: true }),
    },
  },
  hooks: {
    afterList: (payload, ctx) => enrichShipmentListResponse(payload, ctx),
  },
  enrichers: { entityId: 'sales.shipment' },
})

const { GET, POST, PUT, DELETE } = crud

export const metadata = routeMetadata
export { GET, POST, PUT, DELETE }

const shipmentItemSchema = z.object({
  id: z.string().uuid(),
  orderLineId: z.string().uuid(),
  orderLineName: z.string().nullable().optional(),
  orderLineNumber: z.number().nullable().optional(),
  quantity: z.number(),
  metadata: z.record(z.string(), z.unknown()).nullable().optional(),
})

const shipmentSchema = z
  .object({
    id: z.string().uuid(),
    order_id: z.string().uuid(),
    shipment_number: z.string().nullable().optional(),
    shipping_method_id: z.string().uuid().nullable().optional(),
    shipping_method_code: z.string().nullable().optional(),
    shipping_method_name: z.string().nullable().optional(),
    status_entry_id: z.string().uuid().nullable().optional(),
    status: z.string().nullable().optional(),
    status_label: z.string().nullable().optional(),
    carrier_name: z.string().nullable().optional(),
    tracking_numbers: z.array(z.string()).nullable().optional(),
    shipped_at: z.string().nullable().optional(),
    delivered_at: z.string().nullable().optional(),
    weight_value: z.number().nullable().optional(),
    weight_unit: z.string().nullable().optional(),
    declared_value_net: z.string().nullable().optional(),
    declared_value_gross: z.string().nullable().optional(),
    currency_code: z.string().nullable().optional(),
    notes: z.string().nullable().optional(),
    metadata: z.record(z.string(), z.unknown()).nullable().optional(),
    custom_values: z.record(z.string(), z.unknown()).nullable().optional(),
    customValues: z.record(z.string(), z.unknown()).nullable().optional(),
    custom_fields: z.array(z.record(z.string(), z.unknown())).nullable().optional(),
    customFields: z.array(z.record(z.string(), z.unknown())).nullable().optional(),
    items_snapshot: z.array(shipmentItemSchema).nullable().optional(),
    itemsSnapshot: z.array(shipmentItemSchema).nullable().optional(),
    created_at: z.string(),
    updated_at: z.string(),
    items: z.array(shipmentItemSchema).optional(),
  })
  .passthrough()

export const openApi = createSalesCrudOpenApi({
  resourceName: 'Shipment',
  querySchema: listSchema,
  listResponseSchema: createPagedListResponseSchema(shipmentSchema),
  create: {
    schema: shipmentCreateSchema,
    responseSchema: z.object({ id: z.string().uuid().nullable() }),
    description: 'Creates a shipment for an order.',
  },
  update: {
    schema: shipmentUpdateSchema,
    responseSchema: defaultOkResponseSchema,
    description: 'Updates a shipment.',
  },
  del: {
    schema: deleteSchema,
    responseSchema: defaultOkResponseSchema,
    description: 'Deletes a shipment.',
  },
})
