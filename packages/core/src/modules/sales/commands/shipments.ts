// @ts-nocheck

import { randomUUID } from 'crypto'
import { registerCommand, type CommandHandler, type CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { CrudHttpError, notFound } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { loadSnapshotCustomFields } from '../lib/snapshotCustomFields'
import {
  normalizeCustomFieldResponse,
  normalizeCustomFieldValues,
} from '@open-mercato/shared/lib/custom-fields/normalize'
import { setRecordCustomFields, setRecordCustomFieldsBatch } from '@open-mercato/core/modules/entities/lib/helpers'
import { CustomFieldValue } from '@open-mercato/core/modules/entities/data/entities'
import { E } from '#generated/entities.ids.generated'
import { SalesOrder, SalesOrderLine, SalesShipment, SalesShipmentItem, SalesShippingMethod } from '../data/entities'
import {
  shipmentCreateSchema,
  shipmentUpdateSchema,
  type ShipmentCreateInput,
  type ShipmentUpdateInput,
} from '../data/validators'
import {
  coerceShipmentQuantity as toNumber,
  readShipmentItemsSnapshot,
  refreshShipmentItemsSnapshot,
  type ShipmentItemSnapshot,
  buildShipmentItemSnapshots,
} from '../lib/shipments/snapshots'
import { isActiveShipmentStatus, isDispatchedShipmentStatus } from '../lib/shipments/status'
import {
  cloneJson,
  ensureOrderStatusWritePermission,
  ensureOrganizationScope,
  ensureSameScope,
  ensureTenantScope,
  exactAmountString,
  extractUndoPayload,
  toNumericString,
  enforceSalesDocumentOptimisticLock,
  lockSalesDocumentRow,
  SALES_RESOURCE_KIND_ORDER,
} from './shared'
import {
  DEFAULT_AMOUNT_DECIMAL_PLACES,
  countDecimalPlaces,
  parseDecimal,
  toDecimal,
  withExactAmounts,
  type DecimalInput,
} from '@open-mercato/shared/lib/decimal'
import { resolveCurrencyAmountDecimalPlaces } from '@open-mercato/shared/lib/currencyPrecision'
import { resolveDictionaryEntryValue } from '../lib/dictionaries'
import { SHIPMENT_EXACT_AMOUNT_FIELDS } from '../lib/exactAmountFields'
import { assertOrderCanBeCancelled, isBlockingShipment, isCancelledOrderStatus } from '../lib/orderCancellationGuard'
import {
  enforceSalesDocumentWorkflowPolicy,
  rejectSalesDocumentWorkflowAction,
} from '../lib/documentWorkflowPolicy'
import {
  applyOrderStatusTransitionState,
  emitOrderLifecycleEventsForTransition,
  notifyStaffOfCreatedOrder,
  type OrderStatusTransition,
} from '../lib/orderLifecycleEvents'
import { assertRecurringOrderStatusAllowed } from '../lib/recurringOrderGuard'
import { resolveRedoSnapshot } from '@open-mercato/shared/lib/commands/redo'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import { emitCrudSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import type { CrudEventsConfig } from '@open-mercato/shared/lib/crud/types'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createLogger } from '@open-mercato/shared/lib/logger'

const fallbackShipmentLogger = createLogger('sales').child({ component: 'shipments' })

const shipmentCrudEvents: CrudEventsConfig = {
  module: 'sales',
  entity: 'shipment',
  persistent: true,
  buildPayload: (ctx) => ({
    id: ctx.identifiers.id,
    organizationId: ctx.identifiers.organizationId,
    tenantId: ctx.identifiers.tenantId,
  }),
}

const ADDRESS_SNAPSHOT_KEY = 'shipmentAddressSnapshot'

/**
 * Whether `amount` settles `grandTotal`. Rows written by the old float math can be
 * one unit of the last amount decimal short, so a total that close still counts as
 * settled. `amountDecimalPlaces` is the order currency's amount precision (4 for
 * fiat); the tolerance shrinks further when `grandTotal` carries more decimals,
 * but never with `amount`'s decimals so coverage stays monotonic in `amount`.
 */
export function coversGrandTotal(
  amount: DecimalInput,
  grandTotal: DecimalInput,
  amountDecimalPlaces: number = DEFAULT_AMOUNT_DECIMAL_PLACES,
): boolean {
  const total = toDecimal(grandTotal)
  const covered = toDecimal(amount)
  const scale = Math.max(amountDecimalPlaces, countDecimalPlaces(total))
  return covered.gte(total.minus(toDecimal(`1e-${scale}`)))
}

export type ShipmentSnapshot = {
  id: string
  orderId: string
  organizationId: string
  tenantId: string
  shipmentNumber: string | null
  shippingMethodId: string | null
  statusEntryId: string | null
  status: string | null
  carrierName: string | null
  trackingNumbers: string[] | null
  shippedAt: string | null
  deliveredAt: string | null
  weightValue: number | null
  weightUnit: string | null
  declaredValueNet: number | null
  declaredValueNetExact?: string | null
  declaredValueGross: number | null
  declaredValueGrossExact?: string | null
  currencyCode: string | null
  notesText: string | null
  metadata: Record<string, unknown> | null
  customFields?: Record<string, unknown> | null
  items: ShipmentItemSnapshot[]
  itemsSnapshot?: ShipmentItemSnapshot[] | null
  // Keyed by ShipmentItemSnapshot.id — items[] custom fields are not part of the
  // stored itemsSnapshot JSON column, so they are carried here for audit/undo/redo.
  itemCustomFields?: Record<string, Record<string, unknown>> | null
}

type ShipmentUndoPayload = {
  before?: ShipmentSnapshot | null
  after?: ShipmentSnapshot | null
}

const buildShipmentCreateRedoInput = (snapshot: ShipmentSnapshot): ShipmentCreateInput => ({
  orderId: snapshot.orderId,
  organizationId: snapshot.organizationId,
  tenantId: snapshot.tenantId,
  shipmentNumber: snapshot.shipmentNumber ?? undefined,
  shippingMethodId: snapshot.shippingMethodId ?? undefined,
  statusEntryId: snapshot.statusEntryId ?? undefined,
  carrierName: snapshot.carrierName ?? undefined,
  trackingNumbers: snapshot.trackingNumbers ?? undefined,
  shippedAt: snapshot.shippedAt ? new Date(snapshot.shippedAt) : undefined,
  deliveredAt: snapshot.deliveredAt ? new Date(snapshot.deliveredAt) : undefined,
  weightValue: snapshot.weightValue ?? undefined,
  weightUnit: snapshot.weightUnit ?? undefined,
  declaredValueNet: snapshot.declaredValueNet ?? undefined,
  declaredValueNetExact: snapshot.declaredValueNetExact ?? undefined,
  declaredValueGross: snapshot.declaredValueGross ?? undefined,
  declaredValueGrossExact: snapshot.declaredValueGrossExact ?? undefined,
  currencyCode: snapshot.currencyCode ?? undefined,
  notes: snapshot.notesText ?? undefined,
  metadata: snapshot.metadata ? cloneJson(snapshot.metadata) : undefined,
  customFields: snapshot.customFields ? cloneJson(snapshot.customFields) : undefined,
  items: snapshot.items.map((item) => ({
    orderLineId: item.orderLineId,
    quantity: item.quantity,
    metadata: item.metadata ? cloneJson(item.metadata) : undefined,
    customFields: snapshot.itemCustomFields?.[item.id]
      ? cloneJson(snapshot.itemCustomFields[item.id])
      : undefined,
  })),
})

const parseTrackingNumbers = (input: unknown): string[] | null => {
  if (typeof input === 'string') {
    const entries = input
      .split(/[\n,]/g)
      .map((value) => value.trim())
      .filter((value) => value.length > 0)
    return entries.length ? entries : null
  }
  if (Array.isArray(input)) {
    const entries = input
      .map((value) => (typeof value === 'string' ? value.trim() : ''))
      .filter((value) => value.length > 0)
    return entries.length ? entries : null
  }
  return null
}

const normalizeCustomFieldsInput = (input: unknown): Record<string, unknown> =>
  input && typeof input === 'object' && !Array.isArray(input) ? (input as Record<string, unknown>) : {}

// Mirrors setRecordCustomFields' own tenant reconciliation (entities/lib/helpers.ts):
// a purge of a record's custom field values must not reach across tenants, while still
// reconciling instance-global (NULL tenant) rows the way every reader does.
const tenantReconciliationFilter = (tenantId: string | null | undefined) => ({
  $or: [{ tenantId }, { tenantId: null }],
})

async function purgeRecordCustomFieldValues(
  em: EntityManager,
  entityId: string,
  recordIds: string[],
  tenantId: string | null | undefined,
): Promise<void> {
  if (!recordIds.length) return
  await em.nativeDelete(CustomFieldValue, {
    entityId,
    recordId: { $in: recordIds },
    ...tenantReconciliationFilter(tenantId),
  })
}

const resolveLogger = (ctx: any): { warn?: (meta: any, message?: string) => void } | null => {
  const container = ctx?.container as any
  if (!container) return null
  const cradleLogger = container?.cradle?.logger ?? null
  if (cradleLogger?.warn) return cradleLogger
  const hasRegistration = typeof container.hasRegistration === 'function' ? container.hasRegistration.bind(container) : null
  if (hasRegistration?.('logger')) {
    const logger = container.resolve('logger')
    if (logger?.warn) return logger
  }
  if (hasRegistration?.('coreLogger')) {
    const logger = container.resolve('coreLogger')
    if (logger?.warn) return logger
  }
  return null
}

const logShipmentDeleteScopeRejection = (
  ctx: any,
  reason: string,
  meta: Record<string, unknown>
): void => {
  const logger = resolveLogger(ctx)
  const payload = { ...meta, command: 'sales.shipments.delete' }
  if (logger?.warn) {
    logger.warn(payload, reason)
    return
  }
  fallbackShipmentLogger.warn(reason, payload)
}

export async function loadShipmentSnapshot(em: EntityManager, id: string): Promise<ShipmentSnapshot | null> {
  const shipment = await em.findOne(
    SalesShipment,
    { id },
    { populate: ['order', 'items', 'items.orderLine'] }
  )
  if (!shipment || !shipment.order) return null
  return (await buildShipmentSnapshots(em, [shipment]))[0]
}

function shipmentSnapshotItems(shipment: SalesShipment) {
  const storedSnapshot = readShipmentItemsSnapshot(
    shipment.itemsSnapshot ?? ('items_snapshot' in shipment ? shipment.items_snapshot : null)
  )
  const lineMap = new Map(
    Array.from(shipment.items ?? [])
      .map((item) => {
        const line = typeof item.orderLine === 'string' ? null : (item.orderLine as SalesOrderLine | null)
        return line ? [line.id, line] : null
      })
      .filter((entry): entry is [string, SalesOrderLine] => Boolean(entry))
  )
  const fallbackItems = buildShipmentItemSnapshots(Array.from(shipment.items ?? []), { lineMap })
  return storedSnapshot.length ? storedSnapshot : fallbackItems
}

export async function buildShipmentSnapshots(em: EntityManager, shipments: SalesShipment[]): Promise<ShipmentSnapshot[]> {
  const entries = shipments.filter((shipment) => shipment.order).map((shipment) => {
    const itemsSnapshot = shipmentSnapshotItems(shipment)
    const itemIds = itemsSnapshot.map((item) => item.id)
      .filter((id): id is string => typeof id === 'string' && id.length > 0)
    return { shipment, itemsSnapshot, itemIds }
  })
  const itemRows = entries.flatMap(({ shipment, itemIds }) =>
    itemIds.map((id) => ({ id, tenantId: shipment.tenantId, organizationId: shipment.organizationId })),
  )
  const customFieldValues = await loadSnapshotCustomFields(em, E.sales.sales_shipment, entries.map(({ shipment }) => shipment))
  const itemCustomFieldValues = await loadSnapshotCustomFields(em, E.sales.sales_shipment_item, itemRows)
  return entries.map(({ shipment, itemsSnapshot, itemIds }) => {
    const customFields = customFieldValues[shipment.id]
    const itemCustomFields: Record<string, Record<string, unknown>> = {}
    for (const id of itemIds) {
      const normalized = normalizeCustomFieldResponse(itemCustomFieldValues[id])
      if (normalized && Object.keys(normalized).length) itemCustomFields[id] = normalized
    }
    return {
      id: shipment.id,
      orderId: typeof shipment.order === 'string' ? shipment.order : shipment.order.id,
      organizationId: shipment.organizationId,
      tenantId: shipment.tenantId,
      shipmentNumber: shipment.shipmentNumber ?? null,
      shippingMethodId: shipment.shippingMethodId ?? null,
      statusEntryId: shipment.statusEntryId ?? null,
      status: shipment.status ?? null,
      carrierName: shipment.carrierName ?? null,
      trackingNumbers: shipment.trackingNumbers ? [...shipment.trackingNumbers] : null,
      shippedAt: shipment.shippedAt ? shipment.shippedAt.toISOString() : null,
      deliveredAt: shipment.deliveredAt ? shipment.deliveredAt.toISOString() : null,
      weightValue: shipment.weightValue !== undefined && shipment.weightValue !== null ? Number(shipment.weightValue) : null,
      weightUnit: shipment.weightUnit ?? null,
      declaredValueNet:
        shipment.declaredValueNet !== undefined && shipment.declaredValueNet !== null
          ? Number(shipment.declaredValueNet)
          : null,
      declaredValueGross:
        shipment.declaredValueGross !== undefined && shipment.declaredValueGross !== null
          ? Number(shipment.declaredValueGross)
          : null,
      declaredValueNetExact: toNumericString(shipment.declaredValueNet),
      declaredValueGrossExact: toNumericString(shipment.declaredValueGross),
      currencyCode: shipment.currencyCode ?? null,
      notesText: shipment.notesText ?? null,
      metadata: shipment.metadata ? cloneJson(shipment.metadata) : null,
      customFields: customFields && Object.keys(customFields).length ? customFields : null,
      items: itemsSnapshot,
      itemsSnapshot,
      itemCustomFields: Object.keys(itemCustomFields).length ? itemCustomFields : null,
    }
  })
}

export async function restoreShipmentSnapshot(em: EntityManager, snapshot: ShipmentSnapshot): Promise<void> {
  const order = await findOneWithDecryption(em, SalesOrder, { id: snapshot.orderId }, {}, { tenantId: snapshot.tenantId, organizationId: snapshot.organizationId })
  if (!order) return
  const existing = await em.findOne(SalesShipment, { id: snapshot.id })
  const entity =
    existing ??
    em.create(SalesShipment, {
      id: snapshot.id,
      createdAt: new Date(),
      organizationId: snapshot.organizationId,
      tenantId: snapshot.tenantId,
    })
  entity.order = order
  entity.organizationId = snapshot.organizationId
  entity.tenantId = snapshot.tenantId
  entity.shipmentNumber = snapshot.shipmentNumber ?? null
  entity.shippingMethodId = snapshot.shippingMethodId ?? null
  entity.statusEntryId = snapshot.statusEntryId ?? null
  entity.status = snapshot.status ?? null
  entity.carrierName = snapshot.carrierName ?? null
  entity.trackingNumbers = snapshot.trackingNumbers ? [...snapshot.trackingNumbers] : null
  entity.shippedAt = snapshot.shippedAt ? new Date(snapshot.shippedAt) : null
  entity.deliveredAt = snapshot.deliveredAt ? new Date(snapshot.deliveredAt) : null
  entity.weightValue = snapshot.weightValue !== null ? snapshot.weightValue.toString() : null
  entity.weightUnit = snapshot.weightUnit ?? null
  entity.declaredValueNet = exactAmountString(snapshot.declaredValueNetExact, snapshot.declaredValueNet)
  entity.declaredValueGross = exactAmountString(snapshot.declaredValueGrossExact, snapshot.declaredValueGross)
  entity.currencyCode = snapshot.currencyCode ?? null
  entity.notesText = snapshot.notesText ?? null
  entity.metadata = snapshot.metadata ? cloneJson(snapshot.metadata) : null
  entity.updatedAt = new Date()
  em.persist(entity)
  await em.flush()

  const existingItems = await em.find(SalesShipmentItem, { shipment: entity })
  await purgeRecordCustomFieldValues(
    em,
    E.sales.sales_shipment_item,
    existingItems.map((item) => item.id),
    snapshot.tenantId,
  )
  existingItems.forEach((item) => em.remove(item))
  const items = Array.isArray(snapshot.items) ? snapshot.items : []
  const lineIds = items
    .map((item) => item.orderLineId)
    .filter((id): id is string => typeof id === 'string' && id.length > 0)
  const lines = lineIds.length
    ? await em.find(SalesOrderLine, { id: { $in: lineIds }, order: order.id })
    : []
  const lineMap = new Map(lines.map((line) => [line.id, line]))
  const restoredItems: ShipmentItemSnapshot[] = []
  const itemCustomFieldEntries: Array<{ recordId: string; values: Record<string, unknown> }> = []
  for (const item of items) {
    const line = lineMap.get(item.orderLineId)
    if (!line) continue
    restoredItems.push(item)
    const lineRef = em.getReference(SalesOrderLine, line.id)
    const shipmentItem = em.create(SalesShipmentItem, {
      id: item.id ?? randomUUID(),
      shipment: entity,
      orderLine: lineRef,
      organizationId: snapshot.organizationId,
      tenantId: snapshot.tenantId,
      quantity: item.quantity.toString(),
      metadata: item.metadata ? cloneJson(item.metadata) : null,
    })
    em.persist(shipmentItem)
    const itemCustomFields = snapshot.itemCustomFields?.[item.id]
    if (itemCustomFields && Object.keys(itemCustomFields).length) {
      itemCustomFieldEntries.push({
        recordId: shipmentItem.id,
        values: normalizeCustomFieldValues(itemCustomFields),
      })
    }
  }
  // ONE definition lookup and ONE flush for every restored item's custom fields,
  // instead of N (#10904 review / #10912).
  if (itemCustomFieldEntries.length) {
    await setRecordCustomFieldsBatch(em, {
      entityId: E.sales.sales_shipment_item,
      organizationId: snapshot.organizationId,
      tenantId: snapshot.tenantId,
      items: itemCustomFieldEntries,
    })
  }
  const snapshotItems = (snapshot.itemsSnapshot ?? restoredItems).filter((entry) =>
    entry?.orderLineId ? lineMap.has(entry.orderLineId) : false
  )
  entity.itemsSnapshot = snapshotItems && snapshotItems.length ? cloneJson(snapshotItems) : null
  if (!entity.itemsSnapshot) {
    await refreshShipmentItemsSnapshot(em, entity)
  }
  if ((snapshot as any).customFields !== undefined) {
    await setRecordCustomFields(em, {
      entityId: E.sales.sales_shipment,
      recordId: entity.id,
      organizationId: snapshot.organizationId,
      tenantId: snapshot.tenantId,
      values: normalizeCustomFieldResponse(normalizeCustomFieldsInput((snapshot as any).customFields)) ?? {},
    })
  }
  em.persist(entity)
}

async function deleteShipmentWithItems(em: EntityManager, shipment: SalesShipment): Promise<void> {
  const scope = { tenantId: shipment.tenantId, organizationId: shipment.organizationId }
  const items = await findWithDecryption(em, SalesShipmentItem, { shipment }, {}, scope)
  await purgeRecordCustomFieldValues(
    em,
    E.sales.sales_shipment_item,
    items.map((item) => item.id),
    shipment.tenantId,
  )
  items.forEach((item) => em.remove(item))
  em.remove(shipment)
  await em.flush()
}

async function lockOrderBeforeLines(em: EntityManager, order: SalesOrder): Promise<boolean> {
  return lockSalesDocumentRow(em, 'sales_orders', order.id, {
    tenantId: order.tenantId,
    organizationId: order.organizationId,
  })
}

async function assertShipmentOrderStatusAllowed(
  em: EntityManager,
  order: SalesOrder,
  documentStatusEntryId: string | null | undefined,
): Promise<void> {
  if (!documentStatusEntryId) return
  const scope = { tenantId: order.tenantId, organizationId: order.organizationId }
  await lockOrderBeforeLines(em, order)
  await findOneWithDecryption(em, SalesOrder, { id: order.id, ...scope }, { refresh: true }, scope)
  const requestedStatus = await resolveDictionaryEntryValue(em, documentStatusEntryId, { tenantId: order.tenantId })
  if (requestedStatus !== (order.status ?? null)) {
    await assertRecurringOrderStatusAllowed(em, order, requestedStatus)
  }
}

async function recomputeFulfilledQuantities(
  em: EntityManager,
  order: SalesOrder,
  options: { orderLocked?: boolean } = {},
): Promise<void> {
  const scope = { tenantId: order.tenantId, organizationId: order.organizationId }
  if (!options.orderLocked) {
    await lockOrderBeforeLines(em, order)
  }
  const shipments = (await findWithDecryption(em, SalesShipment, { order, deletedAt: null }, {}, scope)).filter(
    (entry) => isDispatchedShipmentStatus(entry.status),
  )
  const shipmentIds = shipments.map((entry) => entry.id)
  const shipmentItems = shipmentIds.length
    ? await findWithDecryption(em, SalesShipmentItem, { shipment: { $in: shipmentIds } }, {}, scope)
    : []
  const totals = shipmentItems.reduce<Map<string, number>>((acc, item) => {
    const lineId =
      typeof item.orderLine === 'string'
        ? item.orderLine
        : item.orderLine?.id ?? (item as any).orderLineId ?? null
    if (!lineId) return acc
    const next = (acc.get(lineId) ?? 0) + toNumber(item.quantity)
    acc.set(lineId, next)
    return acc
  }, new Map())
  const lines = await findWithDecryption(em, SalesOrderLine, { order }, { lockMode: LockMode.PESSIMISTIC_WRITE }, scope)
  lines.forEach((line) => {
    const shipped = totals.get(line.id) ?? 0
    line.fulfilledQuantity = shipped.toString()
  })
}

async function loadOrder(
  em: EntityManager,
  id: string,
  scope?: { tenantId: string; organizationId: string }
): Promise<SalesOrder> {
  const order = await findOneWithDecryption(em, SalesOrder, { id, deletedAt: null }, {}, scope)
  if (!order) throw notFound('sales.shipments.not_found')
  return order
}

function assertOrderPaymentsNotFullyRefunded(
  order: SalesOrder,
  translate: Awaited<ReturnType<typeof resolveTranslations>>['translate'],
  amountDecimalPlaces: number = DEFAULT_AMOUNT_DECIMAL_PLACES,
): void {
  const refundedAmount = parseDecimal(order.refundedTotalAmount) ?? toDecimal(0)
  const paidAmount = parseDecimal(order.paidTotalAmount) ?? toDecimal(0)
  const grandTotal = parseDecimal(order.grandTotalGrossAmount) ?? toDecimal(0)
  const isFullyRefunded =
    refundedAmount.gt(0) &&
    coversGrandTotal(refundedAmount, paidAmount, amountDecimalPlaces) &&
    coversGrandTotal(refundedAmount, grandTotal, amountDecimalPlaces)
  if (isFullyRefunded) {
    throw new CrudHttpError(422, {
      error: translate(
        'sales.shipments.create_order_refunded',
        "Cannot create a shipment: the order's payments have been fully refunded.",
      ),
    })
  }
}

async function lockAndReloadOrder(em: EntityManager, order: SalesOrder): Promise<SalesOrder> {
  const scope = { tenantId: order.tenantId, organizationId: order.organizationId }
  const lockedRow = await lockOrderBeforeLines(em, order)
  if (!lockedRow) throw notFound('sales.shipments.not_found')
  const locked = await findOneWithDecryption(em, SalesOrder, { id: order.id, deletedAt: null, ...scope }, { refresh: true }, scope)
  if (!locked) throw notFound('sales.shipments.not_found')
  return locked
}

async function loadShippedTotals(
  em: EntityManager,
  order: { id: string; tenantId: string; organizationId: string },
  excludeShipmentId?: string | null
): Promise<Map<string, ReturnType<typeof toDecimal>>> {
  const scope = { tenantId: order.tenantId, organizationId: order.organizationId }
  const shipments = (await findWithDecryption(
    em,
    SalesShipment,
    { order: order.id, deletedAt: null, ...scope },
    {},
    scope,
  )).filter(
    (entry) => isActiveShipmentStatus(entry.status),
  )
  const shipmentIds = shipments
    .map((entry) => entry.id)
    .filter((id) => !excludeShipmentId || id !== excludeShipmentId)
  if (!shipmentIds.length) return new Map()
  const items = await findWithDecryption(
    em,
    SalesShipmentItem,
    { shipment: { $in: shipmentIds }, ...scope },
    {},
    scope,
  )
  return items.reduce<Map<string, ReturnType<typeof toDecimal>>>((acc, item) => {
    const lineId =
      typeof item.orderLine === 'string'
        ? item.orderLine
        : item.orderLine?.id ?? (item as any).orderLineId ?? null
    if (!lineId) return acc
    const qty = parseDecimal(item.quantity) ?? toDecimal(0)
    const next = (acc.get(lineId) ?? toDecimal(0)).plus(qty)
    acc.set(lineId, next)
    return acc
  }, new Map())
}

type ShipmentQuantityItem = { orderLineId: string | null | undefined; quantity: unknown }

function sumItemsByLine(items: ReadonlyArray<ShipmentQuantityItem>): Map<string, number> {
  return items.reduce<Map<string, number>>((acc, item) => {
    if (!item.orderLineId) return acc
    acc.set(item.orderLineId, (acc.get(item.orderLineId) ?? 0) + toNumber(item.quantity))
    return acc
  }, new Map())
}

function resolveItemLineId(item: SalesShipmentItem): string | null {
  return typeof item.orderLine === 'string'
    ? item.orderLine
    : item.orderLine?.id ?? (item as any).orderLineId ?? null
}

async function assertShipmentChangeKeepsReturnsCovered(
  em: EntityManager,
  params: {
    orderId: string
    shipmentId: string
    scope: { tenantId: string; organizationId: string }
    nextStatus: string | null
    nextItems?: ReadonlyArray<ShipmentQuantityItem>
  },
): Promise<void> {
  const { orderId, shipmentId, scope } = params
  const shipments = await findWithDecryption(em, SalesShipment, { order: orderId, deletedAt: null, ...scope }, {}, scope)
  const dispatchedIds = shipments
    .filter((entry) => isDispatchedShipmentStatus(entry.status))
    .map((entry) => entry.id)
  if (!dispatchedIds.includes(shipmentId)) return
  const items = await findWithDecryption(em, SalesShipmentItem, { shipment: { $in: dispatchedIds }, ...scope }, {}, scope)
  const otherShipped = new Map<string, number>()
  const currentItems: ShipmentQuantityItem[] = []
  for (const item of items) {
    const itemShipmentId = typeof item.shipment === 'string' ? item.shipment : item.shipment?.id ?? null
    const orderLineId = resolveItemLineId(item)
    if (!orderLineId) continue
    if (itemShipmentId === shipmentId) {
      currentItems.push({ orderLineId, quantity: item.quantity })
      continue
    }
    otherShipped.set(orderLineId, (otherShipped.get(orderLineId) ?? 0) + toNumber(item.quantity))
  }
  const currentByLine = sumItemsByLine(currentItems)
  const nextByLine = isDispatchedShipmentStatus(params.nextStatus)
    ? sumItemsByLine(params.nextItems ?? currentItems)
    : new Map<string, number>()
  const loweredLineIds = [...currentByLine.entries()]
    .filter(([lineId, current]) => (nextByLine.get(lineId) ?? 0) < current - 1e-6)
    .map(([lineId]) => lineId)
  if (!loweredLineIds.length) return
  const lines = await findWithDecryption(
    em,
    SalesOrderLine,
    { id: { $in: loweredLineIds }, order: orderId, deletedAt: null, ...scope },
    {},
    scope,
  )
  const uncoveredLine = lines.find((line) => {
    const returned = toNumber(line.returnedQuantity)
    const remainingShipped = (otherShipped.get(line.id) ?? 0) + (nextByLine.get(line.id) ?? 0)
    return returned > remainingShipped + 1e-6
  })
  if (!uncoveredLine) return
  const { translate } = await resolveTranslations()
  throw new CrudHttpError(400, {
    error: translate(
      'sales.shipments.returned_quantity_not_covered',
      'Line {{line}} has returned units that this change would leave unshipped. Reverse the return first.',
      { line: String(uncoveredLine.lineNumber ?? '') },
    ),
  })
}

async function assertShipmentItemsStillShippable(
  em: EntityManager,
  snapshot: ShipmentSnapshot,
  options: { orderLocked?: boolean } = {},
): Promise<void> {
  const items = Array.isArray(snapshot.items) ? snapshot.items : []
  const lineIds = Array.from(new Set(items.map((item) => item.orderLineId).filter(Boolean)))
  if (!lineIds.length) return
  const scope = { tenantId: snapshot.tenantId, organizationId: snapshot.organizationId }
  if (!options.orderLocked) {
    const locked = await lockSalesDocumentRow(em, 'sales_orders', snapshot.orderId, scope)
    if (!locked) throw notFound('sales.shipments.not_found')
  }
  const lines = await findWithDecryption(
    em,
    SalesOrderLine,
    { id: { $in: lineIds }, order: snapshot.orderId, deletedAt: null, ...scope },
    { lockMode: LockMode.PESSIMISTIC_WRITE },
    scope,
  )
  const { translate } = await resolveTranslations()
  const serviceLine = lines.find((line) => Boolean(line.serviceId))
  if (serviceLine) {
    throw new CrudHttpError(409, {
      error: translate(
        'sales.shipments.undo_service_line',
        'This shipment cannot be restored because line {{line}} is now a service.',
        { line: String(serviceLine.lineNumber) },
      ),
    })
  }
  if (!isActiveShipmentStatus(snapshot.status)) return
  const lineMap = new Map(lines.filter((line) => !line.deletedAt).map((line) => [line.id, line]))
  const shippedTotals = await loadShippedTotals(
    em,
    { id: snapshot.orderId, tenantId: snapshot.tenantId, organizationId: snapshot.organizationId },
    snapshot.id,
  )
  const requestedTotals = new Map<string, ReturnType<typeof toDecimal>>()
  for (const item of items) {
    const lineId = item.orderLineId
    const quantity = parseDecimal(item.quantity) ?? toDecimal(0)
    if (!lineId || quantity.lte(0)) continue
    const line = lineMap.get(lineId)
    if (!line) {
      throw new CrudHttpError(409, {
        error: translate(
          'sales.shipments.undo_line_missing',
          'This shipment cannot be restored because one of its order lines no longer exists.',
        ),
      })
    }
    const lineTotal = parseDecimal(line.quantity) ?? toDecimal(0)
    const alreadyShipped = shippedTotals.get(lineId) ?? toDecimal(0)
    const nextTotal = (requestedTotals.get(lineId) ?? toDecimal(0)).plus(quantity)
    if (nextTotal.plus(alreadyShipped).gt(lineTotal)) {
      throw new CrudHttpError(409, {
        error: translate(
          'sales.shipments.undo_quantity_exceeded',
          'This shipment cannot be restored because it would exceed the remaining shippable quantity.',
        ),
      })
    }
    requestedTotals.set(lineId, nextTotal)
  }
}

async function restoreShipmentWithGuards(
  tx: EntityManager,
  ctx: CommandRuntimeContext,
  snapshot: ShipmentSnapshot,
): Promise<void> {
  const scope = { tenantId: snapshot.tenantId, organizationId: snapshot.organizationId }
  const locked = await lockSalesDocumentRow(tx, 'sales_orders', snapshot.orderId, scope)
  if (!locked) {
    throw notFound('sales.shipments.not_found')
  }
  const order = await findOneWithDecryption(
    tx,
    SalesOrder,
    { id: snapshot.orderId, deletedAt: null, ...scope },
    { refresh: true },
    scope,
  )
  if (order && isActiveShipmentStatus(snapshot.status)) {
    const { translate } = await resolveTranslations()
    const amountDecimalPlaces = await resolveCurrencyAmountDecimalPlaces(ctx.container, {
      code: order.currencyCode,
      tenantId: order.tenantId,
      organizationId: order.organizationId,
    })
    assertOrderPaymentsNotFullyRefunded(order, translate, amountDecimalPlaces)
    if (isCancelledOrderStatus(order.status) && isBlockingShipment({ status: snapshot.status })) {
      throw new CrudHttpError(409, {
        error: translate(
          'sales.shipments.undo_order_cancelled',
          'This shipment cannot be restored because the order is cancelled.',
        ),
      })
    }
  }
  await assertShipmentItemsStillShippable(tx, snapshot, { orderLocked: true })
  await assertShipmentChangeKeepsReturnsCovered(tx, {
    orderId: snapshot.orderId,
    shipmentId: snapshot.id,
    scope,
    nextStatus: snapshot.status ?? null,
    nextItems: Array.isArray(snapshot.items) ? snapshot.items : [],
  })
  await restoreShipmentSnapshot(tx, snapshot)
  await tx.flush()
  if (order) {
    await recomputeFulfilledQuantities(tx, order, { orderLocked: true })
    await tx.flush()
  }
}

async function validateShipmentItems(params: {
  em: EntityManager
  order: SalesOrder
  items?: ShipmentCreateInput['items']
  excludeShipmentId?: string | null
  lockOrderLines?: boolean
  orderLocked?: boolean
  checkCapacity?: boolean
}): Promise<{
  items: Array<{
    orderLineId: string
    quantity: number
    metadata: Record<string, unknown> | null
    customFields: Record<string, unknown> | undefined
  }>
  lineMap: Map<string, SalesOrderLine>
}> {
  const { em, order, items, excludeShipmentId, lockOrderLines, orderLocked = false, checkCapacity = true } = params
  const { translate } = await resolveTranslations()
  if (!items || !items.length) {
    throw new CrudHttpError(400, { error: translate('sales.shipments.items_required', 'Add at least one line to ship.') })
  }
  const scope = { tenantId: order.tenantId, organizationId: order.organizationId }
  if (lockOrderLines && !orderLocked) {
    const locked = await lockOrderBeforeLines(em, order)
    if (!locked) throw notFound('sales.shipments.not_found')
  }
  const orderLines = await findWithDecryption(
    em,
    SalesOrderLine,
    { order },
    lockOrderLines ? { lockMode: LockMode.PESSIMISTIC_WRITE } : undefined,
    scope,
  )
  const lineMap = new Map(orderLines.map((line) => [line.id, line]))
  const shippedTotals = checkCapacity ? await loadShippedTotals(em, order, excludeShipmentId) : new Map<string, ReturnType<typeof toDecimal>>()
  const requestedTotals = new Map<string, ReturnType<typeof toDecimal>>()

  for (const item of items) {
    const lineId = item.orderLineId
    const quantity = toNumber(item.quantity)
    const quantityDecimal = parseDecimal(item.quantity) ?? toDecimal(0)
    if (!lineId || quantity <= 0) {
      throw new CrudHttpError(400, { error: translate('sales.shipments.items_required', 'Add at least one line to ship.') })
    }
    const line = lineMap.get(lineId)
    if (!line) {
      throw notFound(translate('sales.shipments.line_missing', 'Order line not found.'))
    }
    if (line.serviceId) {
      throw new CrudHttpError(400, {
        error: translate(
          'sales.shipments.service_line_not_shippable',
          'Line {{line}} is a service and cannot be shipped.',
          { line: String(line.lineNumber) },
        ),
      })
    }
    if (checkCapacity) {
      const lineTotal = parseDecimal(line.quantity) ?? toDecimal(0)
      const alreadyShipped = shippedTotals.get(lineId) ?? toDecimal(0)
      const nextTotal = (requestedTotals.get(lineId) ?? toDecimal(0)).plus(quantityDecimal)
      if (nextTotal.plus(alreadyShipped).gt(lineTotal)) {
        throw new CrudHttpError(400, { error: translate('sales.shipments.quantity_exceeded', 'Cannot ship more than the remaining quantity.') })
      }
      requestedTotals.set(lineId, nextTotal)
    }
  }

  return {
    items: items.map((item) => ({
      orderLineId: item.orderLineId,
      quantity: toNumber(item.quantity),
      metadata: item.metadata ? cloneJson(item.metadata) : null,
      customFields: item.customFields,
    })),
    lineMap,
  }
}

function mergeAddressSnapshot(
  baseMetadata: Record<string, unknown> | null | undefined,
  snapshot: Record<string, unknown> | null | undefined
): Record<string, unknown> | null {
  const metadata = baseMetadata ? { ...baseMetadata } : {}
  if (snapshot && typeof snapshot === 'object') {
    metadata[ADDRESS_SNAPSHOT_KEY] = cloneJson(snapshot)
  }
  return Object.keys(metadata).length ? metadata : null
}

const createShipmentCommand: CommandHandler<ShipmentCreateInput, { shipmentId: string }> = {
  id: 'sales.shipments.create',
  replayAuthorization: { features: ['sales.shipments.manage'] },
  async execute(rawInput, ctx) {
    const input = withExactAmounts(shipmentCreateSchema.parse(rawInput ?? {}), rawInput, SHIPMENT_EXACT_AMOUNT_FIELDS)
    ensureTenantScope(ctx, input.tenantId)
    ensureOrganizationScope(ctx, input.organizationId)
    if (input.documentStatusEntryId !== undefined || input.lineStatusEntryId !== undefined) {
      await ensureOrderStatusWritePermission(ctx, { tenantId: input.tenantId, organizationId: input.organizationId })
    }
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const { translate } = await resolveTranslations()
    let statusTransition = null as OrderStatusTransition | null
    let createdNotificationOrder = null as SalesOrder | null
    const shipment = await em.transactional(async (tx) => {
      let order = await loadOrder(tx, input.orderId, { tenantId: input.tenantId, organizationId: input.organizationId })
      ensureSameScope(order, input.organizationId, input.tenantId)
      const scope = { tenantId: order.tenantId, organizationId: order.organizationId }
      if (input.shippingMethodId) {
        const method = await findOneWithDecryption(tx, SalesShippingMethod, {
          id: input.shippingMethodId, ...scope, deletedAt: null,
        }, {}, scope)
        if (!method) {
          throw new CrudHttpError(400, { error: translate('sales.documents.detail.shippingMethodInvalid', 'Selected shipping method could not be found.') })
        }
      }
      const statusValue = await resolveDictionaryEntryValue(tx, input.statusEntryId ?? null, scope)
      if (input.statusEntryId && !statusValue) {
        throw new CrudHttpError(400, { error: translate('sales.documents.detail.statusInvalid', 'Selected status could not be found.') })
      }
      // Guard the parent order's aggregate version (Gap B): a shipment mutation
      // recalculates the order's fulfilled quantities, so a stale parent must 409
      // before we touch it.
      await enforceSalesDocumentOptimisticLock(ctx, order, SALES_RESOURCE_KIND_ORDER)
      order = await lockAndReloadOrder(tx, order)
      await enforceSalesDocumentOptimisticLock(ctx, order, SALES_RESOURCE_KIND_ORDER)
      const workflowPolicy = await enforceSalesDocumentWorkflowPolicy(ctx, order, 'shipment')
      const amountDecimalPlaces = await resolveCurrencyAmountDecimalPlaces(ctx.container, {
        code: order.currencyCode,
        tenantId: order.tenantId,
        organizationId: order.organizationId,
      })
      assertOrderPaymentsNotFullyRefunded(order, translate, amountDecimalPlaces)
      await assertShipmentOrderStatusAllowed(tx, order, input.documentStatusEntryId)
      if (input.documentStatusEntryId && !isCancelledOrderStatus(order.status)) {
        const requestedOrderStatus = await resolveDictionaryEntryValue(tx, input.documentStatusEntryId, { tenantId: input.tenantId, organizationId: input.organizationId })
        if (isCancelledOrderStatus(requestedOrderStatus)) {
          await assertOrderCanBeCancelled(tx, order, {
            shipment: {
              status: statusValue,
            },
          })
        }
      }
      const { items: normalizedItems, lineMap } = await validateShipmentItems({
        em: tx,
        order,
        items: input.items,
        lockOrderLines: true,
        orderLocked: true,
      })
      const positiveLines = [...lineMap.values()].filter((line) => !line.deletedAt && toNumber(line.quantity) > 0)
      if (workflowPolicy && positiveLines.length > 0
        && positiveLines.every((line) => toNumber(line.returnedQuantity) >= toNumber(line.quantity))) {
        await rejectSalesDocumentWorkflowAction('shipment')
      }
      const trackingNumbers = parseTrackingNumbers(input.trackingNumbers) ?? null
      const metadata =
        mergeAddressSnapshot(
          input.metadata ? cloneJson(input.metadata) : null,
          input.shipmentAddressSnapshot ?? order.shippingAddressSnapshot ?? null
        ) ?? null

      const shipmentId = randomUUID()
      const entity = tx.create(SalesShipment, {
        id: shipmentId,
        order,
        organizationId: input.organizationId,
        tenantId: input.tenantId,
        shipmentNumber: input.shipmentNumber ?? null,
        shippingMethodId: input.shippingMethodId ?? null,
        statusEntryId: input.statusEntryId ?? null,
        status: statusValue,
        carrierName: input.carrierName ?? null,
        trackingNumbers,
        shippedAt: input.shippedAt ?? null,
        deliveredAt: input.deliveredAt ?? null,
        weightValue: input.weightValue !== undefined ? input.weightValue.toString() : null,
        weightUnit: input.weightUnit ?? null,
        declaredValueNet: exactAmountString(input.declaredValueNetExact, input.declaredValueNet),
        declaredValueGross: exactAmountString(input.declaredValueGrossExact, input.declaredValueGross),
        currencyCode: input.currencyCode ?? order.currencyCode ?? null,
        notesText: input.notes ?? null,
        metadata,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      const createdItems: SalesShipmentItem[] = []
      const itemCustomFieldEntries: Array<{ recordId: string; values: Record<string, unknown> }> = []
      for (const item of normalizedItems) {
        const lineRef = tx.getReference(SalesOrderLine, item.orderLineId)
        const shipmentItem = tx.create(SalesShipmentItem, {
          id: randomUUID(),
          shipment: entity,
          orderLine: lineRef,
          organizationId: input.organizationId,
          tenantId: input.tenantId,
          quantity: item.quantity.toString(),
          metadata: item.metadata ? cloneJson(item.metadata) : null,
        })
        createdItems.push(shipmentItem)
        tx.persist(shipmentItem)
        if (item.customFields !== undefined) {
          itemCustomFieldEntries.push({
            recordId: shipmentItem.id,
            values: normalizeCustomFieldValues(normalizeCustomFieldsInput(item.customFields)),
          })
        }
      }
      // ONE definition lookup and ONE flush for every item's custom fields, instead
      // of N (#10904 review / #10912): setRecordCustomFieldsBatch batches the EAV
      // write across the whole shipment's items.
      if (itemCustomFieldEntries.length) {
        await setRecordCustomFieldsBatch(tx, {
          entityId: E.sales.sales_shipment_item,
          organizationId: input.organizationId,
          tenantId: input.tenantId,
          items: itemCustomFieldEntries,
        })
      }
      tx.persist(entity)
      if (input.customFields !== undefined) {
        await setRecordCustomFields(tx, {
          entityId: E.sales.sales_shipment,
          recordId: entity.id,
          organizationId: input.organizationId,
          tenantId: input.tenantId,
          values: normalizeCustomFieldsInput(input.customFields),
        })
      }
      if (input.documentStatusEntryId !== undefined) {
        const orderStatus = await resolveDictionaryEntryValue(tx, input.documentStatusEntryId ?? null, { tenantId: input.tenantId, organizationId: input.organizationId })
        if (input.documentStatusEntryId && !orderStatus) {
          throw new CrudHttpError(400, { error: translate('sales.documents.detail.statusInvalid', 'Selected status could not be found.') })
        }
        statusTransition = { order, previousStatus: order.status ?? null }
        order.statusEntryId = input.documentStatusEntryId ?? null
        order.status = orderStatus
        if (applyOrderStatusTransitionState(order, { previousStatus: statusTransition.previousStatus, nextStatus: orderStatus }).notifyCreated) {
          createdNotificationOrder = order
        }
        order.updatedAt = new Date()
      }
      if (input.lineStatusEntryId !== undefined) {
        const lineStatus = await resolveDictionaryEntryValue(tx, input.lineStatusEntryId ?? null, { tenantId: input.tenantId, organizationId: input.organizationId })
        if (input.lineStatusEntryId && !lineStatus) {
          throw new CrudHttpError(400, { error: translate('sales.documents.detail.statusInvalid', 'Selected status could not be found.') })
        }
        const uniqueLineIds = Array.from(new Set(normalizedItems.map((item) => item.orderLineId)))
        uniqueLineIds.forEach((lineId) => {
          const line = lineMap.get(lineId)
          if (!line) return
          line.statusEntryId = input.lineStatusEntryId ?? null
          line.status = lineStatus
          line.updatedAt = new Date()
        })
      }
      await refreshShipmentItemsSnapshot(tx, entity, { items: createdItems, lineMap })
      await tx.flush()
      await recomputeFulfilledQuantities(tx, order, { orderLocked: true })
      await tx.flush()
      return entity
    })

    if (statusTransition) await emitOrderLifecycleEventsForTransition(statusTransition)
    if (statusTransition && createdNotificationOrder) await notifyStaffOfCreatedOrder(ctx, createdNotificationOrder)
    const dataEngine = ctx.container.resolve('dataEngine') as DataEngine
    await emitCrudSideEffects({
      dataEngine,
      action: 'created',
      entity: shipment,
      identifiers: {
        id: shipment.id,
        organizationId: shipment.organizationId,
        tenantId: shipment.tenantId,
      },
      indexer: { entityType: E.sales.sales_shipment },
      events: shipmentCrudEvents,
    })

    return { shipmentId: shipment.id }
  },
  captureAfter: async (_input, result, ctx) => {
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    return loadShipmentSnapshot(em, result.shipmentId)
  },
  buildLog: async ({ result, snapshots }) => {
    const after = snapshots.after as ShipmentSnapshot | undefined
    if (!after) return null
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('sales.audit.shipments.create', 'Create shipment'),
      resourceKind: 'sales.shipment',
      resourceId: result.shipmentId,
      parentResourceKind: 'sales.order',
      parentResourceId: after.orderId ?? null,
      tenantId: after.tenantId,
      organizationId: after.organizationId,
      snapshotAfter: after,
      payload: {
        undo: { after } satisfies ShipmentUndoPayload,
        __redoInput: buildShipmentCreateRedoInput(after),
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<ShipmentUndoPayload>(logEntry)
    const after = payload?.after
    if (!after) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    await em.transactional(async (tx) => {
      const scope = { tenantId: after.tenantId, organizationId: after.organizationId }
      const locked = await lockSalesDocumentRow(tx, 'sales_orders', after.orderId, scope)
      const existing = await findOneWithDecryption(
        tx,
        SalesShipment,
        { id: after.id, deletedAt: null, ...scope },
        { populate: ['order'], refresh: true },
        scope,
      )
      if (!existing) return
      const order = existing.order as SalesOrder | null
      if (!locked || !order || order.deletedAt) {
        throw notFound('sales.shipments.not_found')
      }
      await assertShipmentChangeKeepsReturnsCovered(tx, {
        orderId: order.id,
        shipmentId: existing.id,
        scope,
        nextStatus: null,
        nextItems: [],
      })
      await deleteShipmentWithItems(tx, existing)
      await recomputeFulfilledQuantities(tx, order, { orderLocked: true })
      await tx.flush()
    })
  },
  redo: async ({ ctx, logEntry }) => {
    const after = resolveRedoSnapshot<ShipmentSnapshot>(logEntry)
    const shipmentId = after?.id ?? logEntry.resourceId ?? null
    if (!after || !shipmentId) {
      throw new CrudHttpError(400, { error: '[internal] redo snapshot unavailable for sales.shipments.create' })
    }
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    await em.transactional(async (tx) => {
      await restoreShipmentWithGuards(tx, ctx, after)
    })

    const shipment = await findOneWithDecryption(
      em,
      SalesShipment,
      { id: after.id },
      {},
      { tenantId: after.tenantId, organizationId: after.organizationId },
    )
    const dataEngine = ctx.container.resolve('dataEngine') as DataEngine
    await emitCrudSideEffects({
      dataEngine,
      action: 'created',
      entity: shipment,
      identifiers: {
        id: after.id,
        organizationId: after.organizationId,
        tenantId: after.tenantId,
      },
      indexer: { entityType: E.sales.sales_shipment },
      events: shipmentCrudEvents,
    })

    return { shipmentId: after.id }
  },
}

const updateShipmentCommand: CommandHandler<ShipmentUpdateInput, { shipmentId: string }> = {
  id: 'sales.shipments.update',
  replayAuthorization: { features: ['sales.shipments.manage'] },
  async prepare(rawInput, ctx) {
    const parsed = shipmentUpdateSchema.parse(rawInput ?? {})
    const requestsOrderStatusWrite =
      parsed.documentStatusEntryId !== undefined || parsed.lineStatusEntryId !== undefined
    if (requestsOrderStatusWrite && parsed.tenantId && parsed.organizationId) {
      ensureTenantScope(ctx, parsed.tenantId, 'sales.shipments.not_found')
      ensureOrganizationScope(ctx, parsed.organizationId)
      await ensureOrderStatusWritePermission(ctx, {
        tenantId: parsed.tenantId,
        organizationId: parsed.organizationId,
      })
    }
    if (!parsed.id) return {}
    const em = ctx.container.resolve('em') as EntityManager
    const snapshot = await loadShipmentSnapshot(em, parsed.id)
    if (snapshot) {
      ensureTenantScope(ctx, snapshot.tenantId, 'sales.shipments.not_found')
      ensureOrganizationScope(ctx, snapshot.organizationId)
    }
    return snapshot ? { before: snapshot } : {}
  },
  async execute(rawInput, ctx) {
    const input = withExactAmounts(shipmentUpdateSchema.parse(rawInput ?? {}), rawInput, SHIPMENT_EXACT_AMOUNT_FIELDS)
    ensureTenantScope(ctx, input.tenantId)
    ensureOrganizationScope(ctx, input.organizationId)
    const requestsOrderStatusWrite =
      input.documentStatusEntryId !== undefined || input.lineStatusEntryId !== undefined
    if (requestsOrderStatusWrite && input.tenantId && input.organizationId) {
      await ensureOrderStatusWritePermission(ctx, {
        tenantId: input.tenantId,
        organizationId: input.organizationId,
      })
    }
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const { translate } = await resolveTranslations()

    let statusTransition = null as OrderStatusTransition | null
    let createdNotificationOrder = null as SalesOrder | null
    const shipment = await em.transactional(async (tx) => {
      const initialShipment = await findOneWithDecryption(
        tx,
        SalesShipment,
        { id: input.id, deletedAt: null },
        { populate: ['order'] },
        { tenantId: input.tenantId, organizationId: input.organizationId },
      )
      if (!initialShipment || !initialShipment.order) {
        throw notFound('sales.shipments.not_found')
      }
      ensureSameScope(initialShipment, input.organizationId, input.tenantId)
      const initialOrder = initialShipment.order as SalesOrder
      if (input.orderId && input.orderId !== initialOrder.id) {
        throw new CrudHttpError(400, { error: 'sales.shipments.invalid_order' })
      }
      // Guard the parent order's aggregate version (Gap B): updating a shipment
      // recalculates the order's fulfilled quantities, so a stale parent must 409
      // before we touch it.
      await enforceSalesDocumentOptimisticLock(ctx, initialOrder, SALES_RESOURCE_KIND_ORDER)
      const scope = { tenantId: initialShipment.tenantId, organizationId: initialShipment.organizationId }
      const locked = await lockOrderBeforeLines(tx, initialOrder)
      if (!locked) {
        throw notFound('sales.shipments.not_found')
      }
      const shipmentEntity = await findOneWithDecryption(
        tx,
        SalesShipment,
        { id: input.id, deletedAt: null, ...scope },
        { populate: ['order'], refresh: true },
        scope,
      )
      if (!shipmentEntity || !shipmentEntity.order) {
        throw notFound('sales.shipments.not_found')
      }
      const order = shipmentEntity.order as SalesOrder
      if (order.deletedAt) {
        throw notFound('sales.shipments.not_found')
      }
      await enforceSalesDocumentOptimisticLock(ctx, order, SALES_RESOURCE_KIND_ORDER)

      // Check if order is financially closed - prevent modifications to shipments
      const paidAmount = parseDecimal(order.paidTotalAmount) ?? toDecimal(0)
      const refundedAmount = parseDecimal(order.refundedTotalAmount) ?? toDecimal(0)
      const grandTotal = parseDecimal(order.grandTotalGrossAmount) ?? toDecimal(0)
      const amountDecimalPlaces = await resolveCurrencyAmountDecimalPlaces(ctx.container, {
        code: order.currencyCode,
        tenantId: order.tenantId,
        organizationId: order.organizationId,
      })

      // Check for full refund first (higher priority than payment)
      const isFullyRefunded = coversGrandTotal(refundedAmount, grandTotal, amountDecimalPlaces)
      if (isFullyRefunded) {
        throw new CrudHttpError(422, { error: translate('sales.shipments.fully_returned', 'Cannot modify shipment: order is fully returned') })
      }

      // Check for completed payment
      const isFullyPaid = coversGrandTotal(paidAmount, grandTotal, amountDecimalPlaces)
      if (isFullyPaid) {
        throw new CrudHttpError(422, { error: translate('sales.shipments.payment_completed', 'Cannot modify shipment: order payment is completed') })
      }
      // Resolve the status label BEFORE mutating shipment scalars so this
      // dictionary read does not interleave with (and drop) the pending
      // shipment changeset under MikroORM v7 (SPEC-018 / #2453 class).
      const resolvedShipmentStatus = input.statusEntryId !== undefined
        ? await resolveDictionaryEntryValue(tx, input.statusEntryId ?? null, scope)
        : undefined
      if (input.statusEntryId && !resolvedShipmentStatus) {
        throw new CrudHttpError(400, { error: translate('sales.documents.detail.statusInvalid', 'Selected status could not be found.') })
      }
      const nextShipmentStatus =
        resolvedShipmentStatus !== undefined ? resolvedShipmentStatus : shipmentEntity.status ?? null
      const nextShipmentIsActive = isActiveShipmentStatus(nextShipmentStatus)
      const validatedItems = input.items
        ? await validateShipmentItems({
            em: tx,
            order,
            items: input.items,
            excludeShipmentId: shipmentEntity.id,
            lockOrderLines: true,
            orderLocked: true,
            checkCapacity: nextShipmentIsActive,
          })
        : null
      const normalizedItems = validatedItems?.items ?? null
      const lineMap = validatedItems?.lineMap ?? new Map<string, SalesOrderLine>()
      if (input.shippingMethodId) {
        const method = await findOneWithDecryption(tx, SalesShippingMethod, {
          id: input.shippingMethodId, ...scope, deletedAt: null,
        }, {}, scope)
        if (!method) {
          throw new CrudHttpError(400, { error: translate('sales.documents.detail.shippingMethodInvalid', 'Selected shipping method could not be found.') })
        }
      }
      await assertShipmentOrderStatusAllowed(tx, order, input.documentStatusEntryId)
      if (input.documentStatusEntryId && !isCancelledOrderStatus(order.status)) {
        const requestedOrderStatus = await resolveDictionaryEntryValue(tx, input.documentStatusEntryId, { tenantId: shipmentEntity.tenantId, organizationId: shipmentEntity.organizationId })
        if (isCancelledOrderStatus(requestedOrderStatus)) {
          await assertOrderCanBeCancelled(tx, order, {
            shipment: {
              id: shipmentEntity.id,
              status: nextShipmentStatus,
            },
          })
        }
      }
      if (
        !validatedItems &&
        input.statusEntryId !== undefined &&
        !isActiveShipmentStatus(shipmentEntity.status) &&
        nextShipmentIsActive
      ) {
        const existingForReactivation = await findWithDecryption(
          tx,
          SalesShipmentItem,
          { shipment: shipmentEntity },
          {},
          scope,
        )
        const reactivationItems = existingForReactivation
          .map((item) => {
            const orderLineId =
              typeof item.orderLine === 'string'
                ? item.orderLine
                : item.orderLine?.id ?? null
            return orderLineId ? { orderLineId, quantity: toNumber(item.quantity) } : null
          })
          .filter((entry): entry is { orderLineId: string; quantity: number } => Boolean(entry))
        if (reactivationItems.length) {
          await validateShipmentItems({
            em: tx,
            order,
            items: reactivationItems,
            excludeShipmentId: shipmentEntity.id,
            lockOrderLines: true,
            orderLocked: true,
          })
        }
      }
      await assertShipmentChangeKeepsReturnsCovered(tx, {
        orderId: order.id,
        shipmentId: shipmentEntity.id,
        scope,
        nextStatus: nextShipmentStatus,
        nextItems: normalizedItems ?? undefined,
      })
      if (input.shipmentNumber !== undefined) shipmentEntity.shipmentNumber = input.shipmentNumber ?? null
      if (input.shippingMethodId !== undefined) shipmentEntity.shippingMethodId = input.shippingMethodId ?? null
      if (input.statusEntryId !== undefined) {
        shipmentEntity.statusEntryId = input.statusEntryId ?? null
        shipmentEntity.status = resolvedShipmentStatus ?? null
      }
      if (input.carrierName !== undefined) shipmentEntity.carrierName = input.carrierName ?? null
      if (input.trackingNumbers !== undefined) shipmentEntity.trackingNumbers = parseTrackingNumbers(input.trackingNumbers)
      if (input.shippedAt !== undefined) shipmentEntity.shippedAt = input.shippedAt ?? null
      if (input.deliveredAt !== undefined) shipmentEntity.deliveredAt = input.deliveredAt ?? null
      if (input.weightValue !== undefined) shipmentEntity.weightValue = input.weightValue !== null ? input.weightValue.toString() : null
      if (input.weightUnit !== undefined) shipmentEntity.weightUnit = input.weightUnit ?? null
      if (input.declaredValueNet !== undefined) {
        shipmentEntity.declaredValueNet = exactAmountString(input.declaredValueNetExact, input.declaredValueNet)
      }
      if (input.declaredValueGross !== undefined) {
        shipmentEntity.declaredValueGross = exactAmountString(input.declaredValueGrossExact, input.declaredValueGross)
      }
      if (input.currencyCode !== undefined) shipmentEntity.currencyCode = input.currencyCode ?? null
      if (input.notes !== undefined) shipmentEntity.notesText = input.notes ?? null
      if (input.metadata !== undefined || input.shipmentAddressSnapshot !== undefined) {
        shipmentEntity.metadata = mergeAddressSnapshot(
          input.metadata ? cloneJson(input.metadata) : shipmentEntity.metadata ?? null,
          input.shipmentAddressSnapshot
        )
      }
      shipmentEntity.updatedAt = new Date()

      // Persist the shipment scalar mutations before the item reads below run on
      // the same EntityManager. Under MikroORM v7 an interleaved query (the
      // findWithDecryption on SalesShipmentItem here and in the snapshot step)
      // resets the identity-map changeset, so shippingMethodId/status/carrier/etc.
      // would silently not persist even though the write returns 200 (#2453).
      await tx.flush()

      const shouldLoadItems = Boolean(normalizedItems || input.lineStatusEntryId !== undefined)
      const existingItems = shouldLoadItems ? await findWithDecryption(tx, SalesShipmentItem, { shipment: shipmentEntity }, {}, { tenantId: shipmentEntity.tenantId, organizationId: shipmentEntity.organizationId }) : []
      const newItems: SalesShipmentItem[] = []
      if (normalizedItems) {
        await purgeRecordCustomFieldValues(
          tx,
          E.sales.sales_shipment_item,
          existingItems.map((item) => item.id),
          shipmentEntity.tenantId,
        )
        existingItems.forEach((item) => tx.remove(item))
        const itemCustomFieldEntries: Array<{ recordId: string; values: Record<string, unknown> }> = []
        for (const item of normalizedItems) {
          const lineRef = tx.getReference(SalesOrderLine, item.orderLineId)
          const shipmentItem = tx.create(SalesShipmentItem, {
            id: randomUUID(),
            shipment: shipmentEntity,
            orderLine: lineRef,
            organizationId: shipmentEntity.organizationId,
            tenantId: shipmentEntity.tenantId,
            quantity: item.quantity.toString(),
            metadata: item.metadata ? cloneJson(item.metadata) : null,
          })
          newItems.push(shipmentItem)
          tx.persist(shipmentItem)
          if (item.customFields !== undefined) {
            itemCustomFieldEntries.push({
              recordId: shipmentItem.id,
              values: normalizeCustomFieldValues(normalizeCustomFieldsInput(item.customFields)),
            })
          }
        }
        // ONE definition lookup and ONE flush for every item's custom fields,
        // instead of N (#10904 review / #10912).
        if (itemCustomFieldEntries.length) {
          await setRecordCustomFieldsBatch(tx, {
            entityId: E.sales.sales_shipment_item,
            organizationId: shipmentEntity.organizationId,
            tenantId: shipmentEntity.tenantId,
            items: itemCustomFieldEntries,
          })
        }
      }

      if (input.customFields !== undefined) {
        await setRecordCustomFields(tx, {
          entityId: E.sales.sales_shipment,
          recordId: shipmentEntity.id,
          organizationId: shipmentEntity.organizationId,
          tenantId: shipmentEntity.tenantId,
          values: normalizeCustomFieldsInput(input.customFields),
        })
      }
      if (input.documentStatusEntryId !== undefined) {
        const orderStatus = await resolveDictionaryEntryValue(tx, input.documentStatusEntryId ?? null, { tenantId: shipmentEntity.tenantId, organizationId: shipmentEntity.organizationId })
        if (input.documentStatusEntryId && !orderStatus) {
          throw new CrudHttpError(400, { error: translate('sales.documents.detail.statusInvalid', 'Selected status could not be found.') })
        }
        statusTransition = { order, previousStatus: order.status ?? null }
        order.statusEntryId = input.documentStatusEntryId ?? null
        order.status = orderStatus
        if (applyOrderStatusTransitionState(order, { previousStatus: statusTransition.previousStatus, nextStatus: orderStatus }).notifyCreated) {
          createdNotificationOrder = order
        }
        order.updatedAt = new Date()
      }
      if (input.lineStatusEntryId !== undefined) {
        const lineStatus = await resolveDictionaryEntryValue(tx, input.lineStatusEntryId ?? null, { tenantId: shipmentEntity.tenantId, organizationId: shipmentEntity.organizationId })
        if (input.lineStatusEntryId && !lineStatus) {
          throw new CrudHttpError(400, { error: translate('sales.documents.detail.statusInvalid', 'Selected status could not be found.') })
        }
        const targetLineIds = normalizedItems
          ? Array.from(new Set(normalizedItems.map((item) => item.orderLineId)))
          : Array.from(
              new Set(
                existingItems
                  .map((item) =>
                    typeof item.orderLine === 'string'
                      ? item.orderLine
                      : (item.orderLine as SalesOrderLine | null)?.id ?? null
                  )
                  .filter((id): id is string => Boolean(id))
              )
            )
        if (targetLineIds.length) {
          const missing = targetLineIds.filter((id) => !lineMap.has(id))
          if (missing.length) {
            const fetched = await tx.find(SalesOrderLine, { id: { $in: missing } })
            fetched.forEach((line) => lineMap.set(line.id, line))
          }
          targetLineIds.forEach((lineId) => {
            const line = lineMap.get(lineId)
            if (!line) return
            line.statusEntryId = input.lineStatusEntryId ?? null
            line.status = lineStatus
            line.updatedAt = new Date()
          })
        }
      }

      // Flush any order/line status mutations applied above before the snapshot
      // read below queries the same EntityManager (same interleaved-read hazard).
      await tx.flush()
      const itemsForSnapshot =
        normalizedItems || shouldLoadItems
          ? (normalizedItems ? newItems : existingItems)
          : await findWithDecryption(tx, SalesShipmentItem, { shipment: shipmentEntity }, {}, { tenantId: shipmentEntity.tenantId, organizationId: shipmentEntity.organizationId })
      await refreshShipmentItemsSnapshot(tx, shipmentEntity, { items: itemsForSnapshot, lineMap })
      await tx.flush()
      await recomputeFulfilledQuantities(tx, order, { orderLocked: true })
      await tx.flush()
      return shipmentEntity
    })

    if (statusTransition) await emitOrderLifecycleEventsForTransition(statusTransition)
    if (statusTransition && createdNotificationOrder) await notifyStaffOfCreatedOrder(ctx, createdNotificationOrder)
    const dataEngine = ctx.container.resolve('dataEngine') as DataEngine
    await emitCrudSideEffects({
      dataEngine,
      action: 'updated',
      entity: shipment,
      identifiers: {
        id: shipment.id,
        organizationId: shipment.organizationId,
        tenantId: shipment.tenantId,
      },
      indexer: { entityType: E.sales.sales_shipment },
      events: shipmentCrudEvents,
    })

    return { shipmentId: shipment.id }
  },
  captureAfter: async (_input, result, ctx) => {
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    return loadShipmentSnapshot(em, result.shipmentId)
  },
  buildLog: async ({ snapshots, result }) => {
    const { translate } = await resolveTranslations()
    const before = snapshots.before as ShipmentSnapshot | undefined
    const after = snapshots.after as ShipmentSnapshot | undefined
    return {
      actionLabel: translate('sales.audit.shipments.update', 'Update shipment'),
      resourceKind: 'sales.shipment',
      resourceId: result.shipmentId,
      parentResourceKind: 'sales.order',
      parentResourceId: after?.orderId ?? before?.orderId ?? null,
      tenantId: after?.tenantId ?? before?.tenantId ?? null,
      organizationId: after?.organizationId ?? before?.organizationId ?? null,
      snapshotBefore: before ?? null,
      snapshotAfter: after ?? null,
      payload: {
        undo: { before, after } satisfies ShipmentUndoPayload,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<ShipmentUndoPayload>(logEntry)
    const before = payload?.before
    if (!before) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    await em.transactional(async (tx) => {
      await restoreShipmentWithGuards(tx, ctx, before)
    })
  },
}

const deleteShipmentCommand: CommandHandler<
  { id: string; orderId: string; organizationId: string; tenantId: string },
  { shipmentId: string }
> = {
  id: 'sales.shipments.delete',
  replayAuthorization: { features: ['sales.shipments.manage'] },
  async prepare(rawInput, ctx) {
    const parsed = shipmentUpdateSchema.parse(rawInput ?? {})
    if (!parsed.id) return {}
    const em = ctx.container.resolve('em') as EntityManager
    const snapshot = await loadShipmentSnapshot(em, parsed.id)
    if (snapshot) {
      const { translate } = await resolveTranslations()
      try {
        ensureTenantScope(
          ctx,
          snapshot.tenantId,
          translate('sales.shipments.not_found', 'Shipment not found'),
        )
      } catch (error) {
        logShipmentDeleteScopeRejection(ctx, 'Tenant mismatch while preparing shipment delete', {
          shipmentId: snapshot.id,
          snapshotTenantId: snapshot.tenantId,
          authTenantId: ctx.auth?.tenantId ?? null,
        })
        throw error
      }
      try {
        ensureOrganizationScope(ctx, snapshot.organizationId)
      } catch (error) {
        logShipmentDeleteScopeRejection(ctx, 'Organization mismatch while preparing shipment delete', {
          shipmentId: snapshot.id,
          snapshotOrganizationId: snapshot.organizationId,
          selectedOrganizationId: ctx.selectedOrganizationId ?? null,
          authOrganizationId: ctx.auth?.orgId ?? null,
        })
        throw error
      }
    }
    return snapshot ? { before: snapshot } : {}
  },
  async execute(rawInput, ctx) {
    const { translate } = await resolveTranslations()
    const payload = shipmentUpdateSchema
      .pick({ id: true, orderId: true, organizationId: true, tenantId: true })
      .parse(rawInput ?? {})
    try {
      ensureTenantScope(ctx, payload.tenantId)
    } catch (error) {
      logShipmentDeleteScopeRejection(ctx, 'Tenant mismatch while executing shipment delete', {
        shipmentId: payload.id,
        payloadTenantId: payload.tenantId,
        authTenantId: ctx.auth?.tenantId ?? null,
      })
      throw error
    }
    try {
      ensureOrganizationScope(ctx, payload.organizationId)
    } catch (error) {
      logShipmentDeleteScopeRejection(ctx, 'Organization mismatch while executing shipment delete', {
        shipmentId: payload.id,
        payloadOrganizationId: payload.organizationId,
        selectedOrganizationId: ctx.selectedOrganizationId ?? null,
        authOrganizationId: ctx.auth?.orgId ?? null,
      })
      throw error
    }
    const em = (ctx.container.resolve('em') as EntityManager).fork()

    const { shipment, shipmentItems } = await em.transactional(async (tx) => {
      const initialShipment = await findOneWithDecryption(
        tx,
        SalesShipment,
        { id: payload.id, deletedAt: null },
        { populate: ['order'] },
        { tenantId: payload.tenantId, organizationId: payload.organizationId },
      )
      if (!initialShipment || !initialShipment.order) {
        throw notFound(translate('sales.shipments.not_found', 'Shipment not found'))
      }
      try {
        ensureSameScope(initialShipment, payload.organizationId, payload.tenantId)
      } catch (error) {
        logShipmentDeleteScopeRejection(ctx, 'Shipment scope mismatch against payload', {
          shipmentId: payload.id,
          shipmentOrganizationId: initialShipment.organizationId,
          shipmentTenantId: initialShipment.tenantId,
          payloadOrganizationId: payload.organizationId,
          payloadTenantId: payload.tenantId,
        })
        throw error
      }
      const initialOrder = initialShipment.order as SalesOrder
      if (initialOrder.id !== payload.orderId) {
        throw new CrudHttpError(400, { error: translate('sales.shipments.invalid_order', 'Shipment does not belong to this order') })
      }
      // Guard the parent order's aggregate version (Gap B): deleting a shipment
      // recalculates the order's fulfilled quantities, so a stale parent must 409
      // before we touch it.
      await enforceSalesDocumentOptimisticLock(ctx, initialOrder, SALES_RESOURCE_KIND_ORDER)
      const scope = { tenantId: initialShipment.tenantId, organizationId: initialShipment.organizationId }
      // Acquire the parent order lock BEFORE deleting shipment items/header so all
      // shipment writers follow the same sales_orders -> sales_order_lines -> sales_shipments
      // lock order and cannot AB-BA deadlock with concurrent updates.
      const locked = await lockOrderBeforeLines(tx, initialOrder)
      if (!locked) {
        throw notFound(translate('sales.shipments.not_found', 'Shipment not found'))
      }
      const shipmentEntity = await findOneWithDecryption(
        tx,
        SalesShipment,
        { id: payload.id, deletedAt: null, ...scope },
        { populate: ['order'], refresh: true },
        scope,
      )
      if (!shipmentEntity || !shipmentEntity.order) {
        throw notFound(translate('sales.shipments.not_found', 'Shipment not found'))
      }
      const order = shipmentEntity.order as SalesOrder
      if (order.deletedAt) {
        throw notFound(translate('sales.shipments.not_found', 'Shipment not found'))
      }
      await enforceSalesDocumentOptimisticLock(ctx, order, SALES_RESOURCE_KIND_ORDER)
      await assertShipmentChangeKeepsReturnsCovered(tx, {
        orderId: order.id,
        shipmentId: shipmentEntity.id,
        scope,
        nextStatus: null,
        nextItems: [],
      })
      const items = await findWithDecryption(tx, SalesShipmentItem, { shipment: shipmentEntity }, {}, scope)
      await purgeRecordCustomFieldValues(
        tx,
        E.sales.sales_shipment_item,
        items.map((item) => item.id),
        shipmentEntity.tenantId,
      )
      items.forEach((item) => tx.remove(item))
      tx.remove(shipmentEntity)
      await tx.flush()
      await recomputeFulfilledQuantities(tx, order, { orderLocked: true })
      await tx.flush()
      return { shipment: shipmentEntity, shipmentItems: items }
    })

    const dataEngine = ctx.container.resolve('dataEngine') as DataEngine
    await emitCrudSideEffects({
      dataEngine,
      action: 'deleted',
      entity: shipment,
      identifiers: {
        id: shipment.id,
        organizationId: shipment.organizationId,
        tenantId: shipment.tenantId,
      },
      indexer: { entityType: E.sales.sales_shipment },
      events: shipmentCrudEvents,
    })
    if (shipmentItems.length) {
      await Promise.all(
        shipmentItems.map((item) =>
          emitCrudSideEffects({
            dataEngine,
            action: 'deleted',
            entity: item,
            identifiers: {
              id: item.id,
              organizationId: item.organizationId ?? null,
              tenantId: item.tenantId ?? null,
            },
            indexer: { entityType: E.sales.sales_shipment_item },
          })
        )
      )
    }
    return { shipmentId: shipment.id }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<ShipmentUndoPayload>(logEntry)
    const snapshot = payload?.before ?? null
    if (!snapshot) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    await em.transactional(async (tx) => {
      await restoreShipmentWithGuards(tx, ctx, snapshot)
    })
  },
  buildLog: async ({ snapshots }) => {
    const before = snapshots.before as ShipmentSnapshot | undefined
    if (!before) return null
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('sales.audit.shipments.delete', 'Delete shipment'),
      resourceKind: 'sales.shipment',
      resourceId: before.id ?? null,
      parentResourceKind: 'sales.order',
      parentResourceId: before.orderId ?? null,
      tenantId: before.tenantId,
      organizationId: before.organizationId,
      snapshotBefore: before,
      payload: {
        undo: { before } satisfies ShipmentUndoPayload,
      },
    }
  },
}

registerCommand(createShipmentCommand)
registerCommand(updateShipmentCommand)
registerCommand(deleteShipmentCommand)

export const shipmentCommands = [createShipmentCommand, updateShipmentCommand, deleteShipmentCommand]
