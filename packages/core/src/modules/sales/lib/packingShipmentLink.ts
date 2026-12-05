import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { OPTIMISTIC_LOCK_CONFLICT_CODE } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { decimalToString, parseDecimal, toDecimal, type DecimalValue } from '@open-mercato/shared/lib/decimal'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { SalesOrder, SalesOrderLine, SalesShipment, SalesShipmentItem } from '../data/entities'

const logger = createLogger('sales')
const RETRY_LIMIT = 5
const PASS_LIMIT = 8

type Scope = { tenantId: string; organizationId: string }

type PackedLine = { catalogVariantId: string; quantity: string }

type CompletedPacking = {
  packingTaskId: string
  salesOrderId: string
  tenantId: string
  organizationId: string
  lines: PackedLine[]
}

type LoadedLine = {
  id: string
  productVariantId: string | null
  quantity: string
  serviceId: string | null
}

type LoadedShipment = {
  id: string
  wmsPackingTaskId: string | null
  updatedAt: string
}

type LoadedItem = {
  shipmentId: string
  orderLineId: string
  quantity: string
}

type PassResult =
  | { kind: 'done' }
  | { kind: 'blocked' }
  | { kind: 'retry' }
  | { kind: 'drop'; shipmentId: string }

export type PackingCommandExecutor = (commandId: string, input: Record<string, unknown>) => Promise<unknown>

type LinkContext = {
  resolve: <T = unknown>(name: string) => T
}

function quantityOf(value: unknown): DecimalValue {
  return parseDecimal(value) ?? toDecimal(0)
}

function versionOf(value: Date | string | null | undefined): string | null {
  if (value instanceof Date && Number.isFinite(value.getTime())) return value.toISOString()
  if (typeof value === 'string' && value.trim().length > 0) return value.trim()
  return null
}

function relationId(value: { id?: string } | string | null | undefined): string | null {
  if (typeof value === 'string') return value.length > 0 ? value : null
  if (!value) return null
  return typeof value.id === 'string' ? value.id : null
}

function readEvent(payload: unknown): CompletedPacking | null {
  if (!payload || typeof payload !== 'object') return null
  const record = payload as Record<string, unknown>
  const packingTaskId = typeof record.packingTaskId === 'string' ? record.packingTaskId : ''
  const salesOrderId = typeof record.salesOrderId === 'string' ? record.salesOrderId : ''
  const tenantId = typeof record.tenantId === 'string' ? record.tenantId : ''
  const organizationId = typeof record.organizationId === 'string' ? record.organizationId : ''
  if (!packingTaskId || !salesOrderId || !tenantId || !organizationId) return null
  const lines = Array.isArray(record.lines)
    ? record.lines.flatMap((line) => {
        if (!line || typeof line !== 'object') return []
        const row = line as Record<string, unknown>
        const catalogVariantId = typeof row.catalogVariantId === 'string' ? row.catalogVariantId : ''
        const quantity =
          typeof row.quantity === 'string' || typeof row.quantity === 'number' ? String(row.quantity) : ''
        if (!catalogVariantId || !quantity || quantityOf(quantity).lte(0)) return []
        return [{ catalogVariantId, quantity }]
      })
    : []
  return { packingTaskId, salesOrderId, tenantId, organizationId, lines }
}

function crudFailure(error: unknown): { status: number; code: string } | null {
  if (!isCrudHttpError(error)) return null
  const code =
    typeof error.body?.code === 'string' ? error.body.code : typeof error.body?.error === 'string' ? error.body.error : ''
  return { status: error.status, code }
}

function isOptimisticLock(error: unknown): boolean {
  const failure = crudFailure(error)
  return failure?.status === 409 && failure.code === OPTIMISTIC_LOCK_CONFLICT_CODE
}

function isAlreadyLinked(error: unknown): boolean {
  const failure = crudFailure(error)
  return failure?.status === 409 && failure.code === 'shipment_already_linked'
}

function isMissing(error: unknown): boolean {
  return crudFailure(error)?.status === 404
}

function addQuantity(totals: Map<string, DecimalValue>, key: string, quantity: unknown): void {
  totals.set(key, (totals.get(key) ?? toDecimal(0)).plus(quantityOf(quantity)))
}

function positiveTotals(totals: Map<string, DecimalValue>): Map<string, DecimalValue> {
  const next = new Map<string, DecimalValue>()
  for (const [key, quantity] of totals) {
    if (quantity.gt(0)) next.set(key, quantity)
  }
  return next
}

function sameTotals(left: Map<string, DecimalValue>, right: Map<string, DecimalValue>): boolean {
  if (left.size !== right.size) return false
  for (const [key, quantity] of left) {
    const other = right.get(key)
    if (!other || !quantity.eq(other)) return false
  }
  return true
}

function packedTotals(lines: PackedLine[]): Map<string, DecimalValue> {
  const totals = new Map<string, DecimalValue>()
  lines.forEach((line) => addQuantity(totals, line.catalogVariantId, line.quantity))
  return positiveTotals(totals)
}

function commandContext(ctx: LinkContext, scope: Scope): CommandRuntimeContext {
  return {
    container: { resolve: ctx.resolve } as CommandRuntimeContext['container'],
    auth: null,
    organizationScope: null,
    selectedOrganizationId: scope.organizationId,
    organizationIds: [scope.organizationId],
  }
}

function resolveEm(ctx: LinkContext): EntityManager {
  const em = ctx.resolve<EntityManager>('em')
  return typeof em.fork === 'function' ? em.fork() : em
}

async function loadOrderGraph(
  em: EntityManager,
  orderId: string,
  scope: Scope,
): Promise<{ orderUpdatedAt: string; lines: LoadedLine[]; shipments: LoadedShipment[]; items: LoadedItem[] } | null> {
  const order = await findOneWithDecryption(em, SalesOrder, { id: orderId, deletedAt: null }, {}, scope)
  if (!order) return null
  const orderUpdatedAt = versionOf(order.updatedAt)
  if (!orderUpdatedAt) return null
  const orderLines = await findWithDecryption(em, SalesOrderLine, { order: orderId }, undefined, scope)
  const lines: LoadedLine[] = orderLines
    .filter((line) => line.deletedAt == null)
    .map((line) => ({
      id: line.id,
      productVariantId: line.productVariantId ?? null,
      quantity: String(line.quantity ?? '0'),
      serviceId: line.serviceId ?? null,
    }))
  const shipmentRows = await findWithDecryption(em, SalesShipment, { order: orderId, deletedAt: null }, undefined, scope)
  const shipments: LoadedShipment[] = []
  for (const shipment of shipmentRows) {
    if (shipment.deletedAt != null) continue
    const updatedAt = versionOf(shipment.updatedAt)
    if (!updatedAt) continue
    shipments.push({
      id: shipment.id,
      wmsPackingTaskId: shipment.wmsPackingTaskId ?? null,
      updatedAt,
    })
  }
  const shipmentIds = shipments.map((shipment) => shipment.id)
  const itemRows = shipmentIds.length
    ? await findWithDecryption(em, SalesShipmentItem, { shipment: { $in: shipmentIds } }, undefined, scope)
    : []
  const items: LoadedItem[] = itemRows.flatMap((item) => {
    const shipmentId = relationId(item.shipment as { id?: string } | string)
    const orderLineId = relationId(item.orderLine as { id?: string } | string)
    if (!shipmentId || !orderLineId) return []
    return [{ shipmentId, orderLineId, quantity: String(item.quantity ?? '0') }]
  })
  return { orderUpdatedAt, lines, shipments, items }
}

function itemsFor(items: LoadedItem[], shipmentId: string): LoadedItem[] {
  return items.filter((item) => item.shipmentId === shipmentId)
}

function shippedTotals(items: LoadedItem[], excludeShipmentId?: string): Map<string, DecimalValue> {
  const totals = new Map<string, DecimalValue>()
  items.forEach((item) => {
    if (excludeShipmentId && item.shipmentId === excludeShipmentId) return
    addQuantity(totals, item.orderLineId, item.quantity)
  })
  return totals
}

function variantTotals(items: LoadedItem[], linesById: Map<string, LoadedLine>): Map<string, DecimalValue> | null {
  const totals = new Map<string, DecimalValue>()
  for (const item of items) {
    const line = linesById.get(item.orderLineId)
    if (!line?.productVariantId || line.serviceId) return null
    addQuantity(totals, line.productVariantId, item.quantity)
  }
  return positiveTotals(totals)
}

function itemsFit(items: LoadedItem[], linesById: Map<string, LoadedLine>, shipped: Map<string, DecimalValue>): boolean {
  const requested = new Map<string, DecimalValue>()
  items.forEach((item) => addQuantity(requested, item.orderLineId, item.quantity))
  for (const [lineId, quantity] of requested) {
    const line = linesById.get(lineId)
    if (!line) return false
    const remaining = quantityOf(line.quantity).minus(shipped.get(lineId) ?? toDecimal(0))
    if (quantity.gt(remaining)) return false
  }
  return true
}

function allocatePackedQuantity(
  packed: Map<string, DecimalValue>,
  lines: LoadedLine[],
  shipped: Map<string, DecimalValue>,
): Array<{ orderLineId: string; quantity: string }> | null {
  const productLines = lines
    .filter((line) => !line.serviceId && line.productVariantId)
    .sort((left, right) => left.id.localeCompare(right.id))
  const allocated: Array<{ orderLineId: string; quantity: string }> = []
  for (const [variantId, packedQuantity] of packed) {
    let remainingPacked = packedQuantity
    for (const line of productLines) {
      if (line.productVariantId !== variantId || remainingPacked.lte(0)) continue
      const remaining = quantityOf(line.quantity).minus(shipped.get(line.id) ?? toDecimal(0))
      if (remaining.lte(0)) continue
      const take = remaining.lt(remainingPacked) ? remaining : remainingPacked
      allocated.push({ orderLineId: line.id, quantity: decimalToString(take) })
      remainingPacked = remainingPacked.minus(take)
    }
    if (remainingPacked.gt(0)) return null
  }
  return allocated.length > 0 ? allocated : null
}

async function runPass(
  event: CompletedPacking,
  em: EntityManager,
  execute: PackingCommandExecutor,
  dropped: Set<string>,
): Promise<PassResult> {
  const scope: Scope = { tenantId: event.tenantId, organizationId: event.organizationId }
  const links = (await execute('wms.packing-tasks.shipment-links', {
    id: event.packingTaskId,
    ...scope,
  })) as { salesShipmentId?: string | null; occupiedShipmentIds?: string[] }
  if (links.salesShipmentId) {
    await execute('wms.packing-tasks.link-shipment', {
      id: event.packingTaskId,
      salesShipmentId: links.salesShipmentId,
      ...scope,
    })
    return { kind: 'done' }
  }
  const graph = await loadOrderGraph(em, event.salesOrderId, scope)
  if (!graph) {
    logger.warn('sales.packing-shipment-link skipped because the order is missing', {
      salesOrderId: event.salesOrderId,
      packingTaskId: event.packingTaskId,
    })
    return { kind: 'done' }
  }
  const owned = graph.shipments.find((shipment) => shipment.wmsPackingTaskId === event.packingTaskId)
  if (owned) {
    try {
      await execute('wms.packing-tasks.link-shipment', {
        id: event.packingTaskId,
        salesShipmentId: owned.id,
        ...scope,
      })
      return { kind: 'done' }
    } catch (error) {
      if (isOptimisticLock(error)) return { kind: 'retry' }
      throw error
    }
  }
  const occupied = new Set(links.occupiedShipmentIds ?? [])
  const linesById = new Map(graph.lines.map((line) => [line.id, line]))
  const packed = packedTotals(event.lines)
  const matches = graph.shipments.filter((shipment) => {
    if (dropped.has(shipment.id) || occupied.has(shipment.id) || shipment.wmsPackingTaskId) return false
    const items = itemsFor(graph.items, shipment.id)
    const variants = variantTotals(items, linesById)
    if (!variants || !sameTotals(variants, packed)) return false
    return itemsFit(items, linesById, shippedTotals(graph.items, shipment.id))
  })
  if (matches.length > 1) {
    await execute('wms.packing-tasks.record-link-block', {
      id: event.packingTaskId,
      reason: 'ambiguous_shipment',
      ...scope,
    })
    return { kind: 'blocked' }
  }
  if (matches.length === 1) {
    const match = matches[0]
    try {
      await execute('sales.shipments.claim-for-packing', {
        shipmentId: match.id,
        packingTaskId: event.packingTaskId,
        expectedUpdatedAt: match.updatedAt,
        ...scope,
      })
    } catch (error) {
      if (isAlreadyLinked(error) || isMissing(error)) return { kind: 'drop', shipmentId: match.id }
      if (isOptimisticLock(error)) return { kind: 'retry' }
      throw error
    }
    try {
      await execute('wms.packing-tasks.link-shipment', {
        id: event.packingTaskId,
        salesShipmentId: match.id,
        ...scope,
      })
      return { kind: 'done' }
    } catch (error) {
      if (isAlreadyLinked(error)) return { kind: 'drop', shipmentId: match.id }
      if (isOptimisticLock(error)) return { kind: 'retry' }
      throw error
    }
  }
  const allocated = allocatePackedQuantity(packed, graph.lines, shippedTotals(graph.items))
  if (!allocated) {
    await execute('wms.packing-tasks.record-link-block', {
      id: event.packingTaskId,
      reason: 'quantity_exceeds_remaining',
      ...scope,
    })
    return { kind: 'blocked' }
  }
  try {
    const created = (await execute('sales.shipments.create-for-packing', {
      orderId: event.salesOrderId,
      packingTaskId: event.packingTaskId,
      expectedUpdatedAt: graph.orderUpdatedAt,
      items: allocated,
      ...scope,
    })) as { shipmentId?: string }
    if (!created.shipmentId) throw new Error('[internal] create-for-packing returned no shipment')
    await execute('wms.packing-tasks.link-shipment', {
      id: event.packingTaskId,
      salesShipmentId: created.shipmentId,
      ...scope,
    })
    return { kind: 'done' }
  } catch (error) {
    if (isOptimisticLock(error) || crudFailure(error)?.status === 400) return { kind: 'retry' }
    if (isAlreadyLinked(error)) return { kind: 'retry' }
    throw error
  }
}

async function loadCommand(commandId: string) {
  try {
    return await commandRegistry.load(commandId)
  } catch {
    return null
  }
}

async function peerCommandExists(commandId: string): Promise<boolean> {
  const command = await loadCommand(commandId)
  return typeof command?.execute === 'function'
}

export async function linkShipmentForCompletedPacking(
  payload: unknown,
  ctx: LinkContext,
  executeCommand?: PackingCommandExecutor,
): Promise<void> {
  const event = readEvent(payload)
  if (!event) return
  const scope: Scope = { tenantId: event.tenantId, organizationId: event.organizationId }
  if (!executeCommand && !(await peerCommandExists('wms.packing-tasks.link-shipment'))) return
  const execute =
    executeCommand ??
    (async (commandId: string, input: Record<string, unknown>) => {
      const command = await loadCommand(commandId)
      if (!command?.execute) {
        if (commandId.startsWith('wms.')) return null
        throw new Error(`[internal] missing command ${commandId}`)
      }
      return command.execute(input, commandContext(ctx, scope))
    })
  const em = resolveEm(ctx)
  const dropped = new Set<string>()
  let retries = 0
  for (let pass = 0; pass < PASS_LIMIT; pass += 1) {
    const result = await runPass(event, em, execute, dropped)
    if (result.kind === 'done' || result.kind === 'blocked') return
    if (result.kind === 'drop') {
      dropped.add(result.shipmentId)
      continue
    }
    retries += 1
    if (retries >= RETRY_LIMIT) {
      throw new Error('[internal] packing shipment link exceeded optimistic-lock retries')
    }
  }
  throw new Error('[internal] packing shipment link did not settle')
}
