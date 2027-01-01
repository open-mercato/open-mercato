import { randomUUID } from 'crypto'
import { registerCommand, type CommandHandler } from '@open-mercato/shared/lib/commands'
import { LockMode, type OptionalProps, type RequiredEntityData } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { CrudHttpError, forbidden, isUniqueViolation, notFound } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { loadSnapshotCustomFields } from '../lib/snapshotCustomFields'
import {
  normalizeCustomFieldResponse,
  normalizeCustomFieldValues,
} from '@open-mercato/shared/lib/custom-fields/normalize'
import { setRecordCustomFields, setRecordCustomFieldsBatch } from '@open-mercato/core/modules/entities/lib/helpers'
import { CustomFieldValue } from '@open-mercato/core/modules/entities/data/entities'
import { E } from '#generated/entities.ids.generated'
import {
  SalesInvoice,
  SalesOrder,
  SalesOrderLine,
  SalesPayment,
  SalesPaymentAllocation,
  SalesPaymentMethod,
  SalesPaymentOperationKey,
} from '../data/entities'
import {
  paymentCreateSchema,
  paymentUpdateSchema,
  type PaymentCreateInput,
  type PaymentUpdateInput,
} from '../data/validators'
import {
  assertFound,
  cloneJson,
  ensureOrderStatusWritePermission,
  ensureOrganizationScope,
  ensureSameScope,
  ensureTenantScope,
  exactAmountString,
  extractUndoPayload,
  toNumericString,
  enforceSalesDocumentOptimisticLock,
  SALES_RESOURCE_KIND_ORDER,
} from './shared'
import {
  decimalToNumber,
  decimalToString,
  parseDecimal,
  toDecimal,
  withExactAmounts,
  type DecimalValue,
} from '@open-mercato/shared/lib/decimal'
import { resolveDictionaryEntryValue } from '../lib/dictionaries'
import {
  PAYMENT_OPERATION_KEY_INDEX,
  findPaymentOperationKey,
  isPaymentOperationKeyViolation,
  relinkPaymentOperationKey,
  resolvePaymentOperationKeyReplay,
  retirePaymentOperationKeys,
} from '../lib/paymentOperationKeys'
import { PAYMENT_EXACT_AMOUNT_FIELDS } from '../lib/exactAmountFields'
import { assertOrderCanBeCancelled, isCancelledOrderStatus } from '../lib/orderCancellationGuard'
import {
  applyOrderStatusTransitionState,
  emitOrderLifecycleEventsForTransition,
  notifyStaffOfCreatedOrder,
  type OrderStatusTransition,
} from '../lib/orderLifecycleEvents'
import { assertRecurringOrderStatusAllowed } from '../lib/recurringOrderGuard'
import { hasRecurringPeriods } from '../lib/recurrenceStore'
import { resolveRedoSnapshot } from '@open-mercato/shared/lib/commands/redo'
import { invalidateCrudCache } from '@open-mercato/shared/lib/crud/cache'
import { emitCrudSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import type { CrudEventsConfig } from '@open-mercato/shared/lib/crud/types'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveNotificationService } from '../../notifications/lib/notificationService'
import { buildFeatureNotificationFromType } from '../../notifications/lib/notificationBuilder'
import { notificationTypes } from '../notifications'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { createMoney, resolveCurrency, type Currency } from '@open-mercato/shared/lib/money'
import { moneyToColumns } from '@open-mercato/shared/lib/db/moneyColumns'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'

const logger = createLogger('sales')

export type PaymentAllocationSnapshot = {
  id: string
  orderId: string | null
  invoiceId: string | null
  amount: number
  amountExact?: string
  currencyCode: string
  metadata: Record<string, unknown> | null
  customFields?: Record<string, unknown> | null
}

export type PaymentSnapshot = {
  id: string
  createdAt?: string
  orderId: string | null
  organizationId: string
  tenantId: string
  paymentMethodId: string | null
  paymentReference: string | null
  operationKey?: string | null
  statusEntryId: string | null
  status: string | null
  amount: number
  amountExact?: string
  currencyCode: string
  capturedAmount: number
  capturedAmountExact?: string
  refundedAmount: number
  refundedAmountExact?: string
  receivedAt: string | null
  capturedAt: string | null
  metadata: Record<string, unknown> | null
  customFields?: Record<string, unknown> | null
  customFieldSetId?: string | null
  allocations: PaymentAllocationSnapshot[]
}

type PaymentUndoPayload = {
  before?: PaymentSnapshot | null
  after?: PaymentSnapshot | null
  orderPaymentMethodIdBefore?: string | null
  orderPaymentMethodCodeBefore?: string | null
}

type SalesPaymentWithTimestampDefaults = SalesPayment & {
  [OptionalProps]?: 'createdAt' | 'updatedAt'
}

type PaymentCustomFields = Parameters<typeof setRecordCustomFields>[1]['values']

function toExactDecimal(value: unknown): DecimalValue {
  return parseDecimal(value) ?? toDecimal(0)
}

function resolveAllocationInputs<T extends object>(allocations: T[] | null | undefined, rawInput: unknown) {
  if (!Array.isArray(allocations)) return []
  const rawAllocations =
    rawInput && typeof rawInput === 'object' ? (rawInput as Record<string, unknown>).allocations : undefined
  return allocations.map((allocation, index) =>
    withExactAmounts(allocation, Array.isArray(rawAllocations) ? rawAllocations[index] : undefined, ['amount'] as const),
  )
}

type PaymentAllocationAmountInput = {
  amount: unknown
  amountExact?: unknown
  currencyCode: string
}

function assertAllocationCurrencyMatches(
  allocationCurrencyCode: string,
  targetCurrencyCode: string,
  translate: (key: string, fallback: string) => string,
) {
  if (allocationCurrencyCode.trim().toUpperCase() === targetCurrencyCode.trim().toUpperCase()) return
  throw new CrudHttpError(400, {
    error: translate(
      'sales.payments.allocation_currency_mismatch',
      'Payment allocation currency must match the payment and the allocated order or invoice currency.',
    ),
  })
}

function assertPaymentAllocationsValid(
  allocations: readonly PaymentAllocationAmountInput[],
  paymentAmount: unknown,
  paymentCurrencyCode: string,
  translate: (key: string, fallback: string) => string,
) {
  let allocatedAmount = toDecimal(0)
  for (const allocation of allocations) {
    assertAllocationCurrencyMatches(allocation.currencyCode, paymentCurrencyCode, translate)
    const exactAmount = exactAmountString(allocation.amountExact, allocation.amount)
    allocatedAmount = allocatedAmount.plus(parseDecimal(exactAmount ?? '0') ?? toDecimal(0))
  }
  const exactPaymentAmount = parseDecimal(paymentAmount)
  if (exactPaymentAmount && allocatedAmount.gt(exactPaymentAmount)) {
    throw new CrudHttpError(400, {
      error: translate(
        'sales.payments.allocations_exceed_amount',
        'Total payment allocations cannot exceed the payment amount.',
      ),
    })
  }
}

const toNumber = (value: unknown): number => {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim().length) {
    const parsed = Number(value)
    if (!Number.isNaN(parsed)) return parsed
  }
  return 0
}

const normalizeCustomFieldsInput = (input: unknown): PaymentCustomFields =>
  input && typeof input === 'object' && !Array.isArray(input) ? (input as PaymentCustomFields) : {}

function readLegacyId(record: object, key: 'order_id' | 'invoice_id' | 'custom_field_set_id'): string | null {
  const value: unknown = Reflect.get(record, key)
  return typeof value === 'string' ? value : null
}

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

const paymentCrudEvents: CrudEventsConfig = {
  module: 'sales',
  entity: 'payment',
  persistent: true,
  buildPayload: (ctx) => ({
    id: ctx.identifiers.id,
    organizationId: ctx.identifiers.organizationId,
    tenantId: ctx.identifiers.tenantId,
  }),
}

const ORDER_RESOURCE = 'sales.order'

async function invalidateOrderCache(container: Parameters<typeof invalidateCrudCache>[0], order: SalesOrder | null | undefined, tenantId: string | null) {
  if (!order) return
  await invalidateCrudCache(
    container,
    ORDER_RESOURCE,
    { id: order.id, organizationId: order.organizationId, tenantId: order.tenantId },
    tenantId,
    'updated'
  )
}

export async function loadPaymentSnapshot(em: EntityManager, id: string, scope?: { tenantId?: string | null; organizationId?: string | null }): Promise<PaymentSnapshot | null> {
  const payment = await findOneWithDecryption(
    em,
    SalesPayment,
    { id },
    { populate: ['order', 'allocations', 'allocations.order', 'allocations.invoice'] },
    scope,
  )
  if (!payment) return null
  return (await buildPaymentSnapshots(em, [payment]))[0]
}

export async function buildPaymentSnapshots(em: EntityManager, payments: SalesPayment[]): Promise<PaymentSnapshot[]> {
  const entries = payments.map((payment) => ({ payment, allocationEntities: Array.from(payment.allocations ?? []) }))
  const allocationRows = entries.flatMap(({ payment, allocationEntities }) =>
    allocationEntities.map(({ id }) => ({ id, tenantId: payment.tenantId, organizationId: payment.organizationId })),
  )
  const allocationCustomFieldValues = await loadSnapshotCustomFields(em, E.sales.sales_payment_allocation, allocationRows)
  const customFieldValues = await loadSnapshotCustomFields(em, E.sales.sales_payment, payments)
  return entries.map(({ payment, allocationEntities }) => {
    const allocations: PaymentAllocationSnapshot[] = allocationEntities.map((allocation) => {
      const normalizedAllocationCustomFields = normalizeCustomFieldResponse(allocationCustomFieldValues[allocation.id])
      return {
        id: allocation.id,
        orderId:
          typeof allocation.order === 'string'
            ? allocation.order
            : allocation.order?.id ?? readLegacyId(allocation, 'order_id'),
        invoiceId:
          typeof allocation.invoice === 'string'
            ? allocation.invoice
            : allocation.invoice?.id ?? readLegacyId(allocation, 'invoice_id'),
        amount: toNumber(allocation.amount),
        amountExact: toNumericString(allocation.amount) ?? '0',
        currencyCode: allocation.currencyCode,
        metadata: allocation.metadata ? cloneJson(allocation.metadata) : null,
        customFields:
          normalizedAllocationCustomFields && Object.keys(normalizedAllocationCustomFields).length
            ? normalizedAllocationCustomFields
            : null,
      }
    })
    const customFields = customFieldValues[payment.id]
    const normalizedCustomFields =
      customFields && Object.keys(customFields).length ? customFields : null
    return {
      id: payment.id,
      createdAt: payment.createdAt?.toISOString(),
      orderId: typeof payment.order === 'string' ? payment.order : payment.order?.id ?? null,
      organizationId: payment.organizationId,
      tenantId: payment.tenantId,
      paymentMethodId:
        typeof payment.paymentMethod === 'string'
          ? payment.paymentMethod
          : payment.paymentMethod?.id ?? null,
      paymentReference: payment.paymentReference ?? null,
      // Only keyed payments carry the field, so an unkeyed snapshot stays equal to one
      // logged before the key existed (the order-graph undo compares them).
      ...(payment.operationKey ? { operationKey: payment.operationKey } : {}),
      statusEntryId: payment.statusEntryId ?? null,
      status: payment.status ?? null,
      amount: toNumber(payment.amount),
      amountExact: toNumericString(payment.amount) ?? '0',
      currencyCode: payment.currencyCode,
      capturedAmount: toNumber(payment.capturedAmount),
      capturedAmountExact: toNumericString(payment.capturedAmount) ?? '0',
      refundedAmount: toNumber(payment.refundedAmount),
      refundedAmountExact: toNumericString(payment.refundedAmount) ?? '0',
      receivedAt: payment.receivedAt ? payment.receivedAt.toISOString() : null,
      capturedAt: payment.capturedAt ? payment.capturedAt.toISOString() : null,
      metadata: payment.metadata ? cloneJson(payment.metadata) : null,
      customFields: normalizedCustomFields,
      customFieldSetId: payment.customFieldSetId ?? readLegacyId(payment, 'custom_field_set_id'),
      allocations,
    }
  })
}

export async function restorePaymentSnapshot(em: EntityManager, snapshot: PaymentSnapshot): Promise<void> {
  const orderRef = snapshot.orderId ? em.getReference(SalesOrder, snapshot.orderId) : null
  const methodRef = snapshot.paymentMethodId
    ? em.getReference(SalesPaymentMethod, snapshot.paymentMethodId)
    : null
  const existing = await findOneWithDecryption(em, SalesPayment, { id: snapshot.id }, {}, { tenantId: snapshot.tenantId, organizationId: snapshot.organizationId })
  const restoredAt = new Date()
  const values = {
    order: orderRef,
    paymentMethod: methodRef,
    organizationId: snapshot.organizationId,
    tenantId: snapshot.tenantId,
    paymentReference: snapshot.paymentReference,
    // Snapshots written before the key existed carry no field: leave the column as it is.
    ...(snapshot.operationKey !== undefined ? { operationKey: snapshot.operationKey } : {}),
    statusEntryId: snapshot.statusEntryId,
    status: snapshot.status,
    amount: exactAmountString(snapshot.amountExact, snapshot.amount) ?? '0',
    currencyCode: snapshot.currencyCode,
    capturedAmount: exactAmountString(snapshot.capturedAmountExact, snapshot.capturedAmount) ?? '0',
    refundedAmount: exactAmountString(snapshot.refundedAmountExact, snapshot.refundedAmount) ?? '0',
    receivedAt: snapshot.receivedAt ? new Date(snapshot.receivedAt) : null,
    capturedAt: snapshot.capturedAt ? new Date(snapshot.capturedAt) : null,
    metadata: snapshot.metadata ? cloneJson(snapshot.metadata) : null,
    customFieldSetId: snapshot.customFieldSetId ?? readLegacyId(snapshot, 'custom_field_set_id'),
    updatedAt: restoredAt,
  } satisfies RequiredEntityData<SalesPaymentWithTimestampDefaults>
  const entity = existing
    ? Object.assign(existing, values)
    : em.create<SalesPaymentWithTimestampDefaults>(SalesPayment, { id: snapshot.id, createdAt: snapshot.createdAt ? new Date(snapshot.createdAt) : restoredAt, ...values })
  await em.flush()
  if (entity.operationKey && snapshot.orderId) {
    await relinkPaymentOperationKey(em, {
      tenantId: snapshot.tenantId,
      organizationId: snapshot.organizationId,
      orderId: snapshot.orderId,
      operationKey: entity.operationKey,
      paymentId: entity.id,
    })
  }

  if (snapshot.customFields !== undefined) {
    await setRecordCustomFields(em, {
      entityId: E.sales.sales_payment,
      recordId: entity.id,
      organizationId: entity.organizationId,
      tenantId: entity.tenantId,
      values:
        snapshot.customFields && typeof snapshot.customFields === 'object'
          ? normalizeCustomFieldsInput(normalizeCustomFieldResponse(snapshot.customFields))
          : {},
    })
  }

  const existingAllocations = await findWithDecryption(em, SalesPaymentAllocation, { payment: entity }, {}, { tenantId: snapshot.tenantId, organizationId: snapshot.organizationId })
  await purgeRecordCustomFieldValues(
    em,
    E.sales.sales_payment_allocation,
    existingAllocations.map((allocation) => allocation.id),
    snapshot.tenantId,
  )
  existingAllocations.forEach((allocation) => em.remove(allocation))
  const allocationCustomFieldEntries: Array<{ recordId: string; values: PaymentCustomFields }> = []
  for (const allocation of snapshot.allocations) {
    const order =
      allocation.orderId && typeof allocation.orderId === 'string'
        ? em.getReference(SalesOrder, allocation.orderId)
        : null
    const invoice =
      allocation.invoiceId && typeof allocation.invoiceId === 'string'
        ? em.getReference(SalesInvoice, allocation.invoiceId)
        : null
    const newAllocation = em.create(SalesPaymentAllocation, {
      id: allocation.id ?? randomUUID(),
      payment: entity,
      order,
      invoice,
      organizationId: snapshot.organizationId,
      tenantId: snapshot.tenantId,
      amount: exactAmountString(allocation.amountExact, allocation.amount) ?? '0',
      currencyCode: allocation.currencyCode,
      metadata: allocation.metadata ? cloneJson(allocation.metadata) : null,
    })
    em.persist(newAllocation)
    const allocationCustomFields = allocation.customFields
    if (allocationCustomFields && typeof allocationCustomFields === 'object' && Object.keys(allocationCustomFields).length) {
      allocationCustomFieldEntries.push({
        recordId: newAllocation.id,
        values: normalizeCustomFieldsInput(normalizeCustomFieldValues(allocationCustomFields)),
      })
    }
  }
  // ONE definition lookup and ONE flush for every restored allocation's custom
  // fields, instead of N (#10904 review / #10912).
  if (allocationCustomFieldEntries.length) {
    await setRecordCustomFieldsBatch(em, {
      entityId: E.sales.sales_payment_allocation,
      organizationId: snapshot.organizationId,
      tenantId: snapshot.tenantId,
      items: allocationCustomFieldEntries,
    })
  }
  em.persist(entity)
}

const NON_SETTLING_PAYMENT_STATUSES = new Set(['failed', 'canceled', 'cancelled'])

export function paymentCountsTowardOrderBalance(payment: Pick<SalesPayment, 'status'>): boolean {
  const status = typeof payment.status === 'string' ? payment.status.trim().toLowerCase() : ''
  return !NON_SETTLING_PAYMENT_STATUSES.has(status)
}

type OrderPaymentTotals = { paidTotalAmount: number; refundedTotalAmount: number; outstandingAmount: number }
type ExactOrderPaymentTotals = OrderPaymentTotals & Record<`${keyof OrderPaymentTotals}Exact`, string>

export async function recomputeOrderPaymentTotals(
  em: EntityManager,
  order: SalesOrder,
  options?: { lock?: boolean }
): Promise<OrderPaymentTotals> {
  const orderId = order.id
  const scope = { organizationId: order.organizationId, tenantId: order.tenantId }

  if (options?.lock) {
    await findOneWithDecryption(em, SalesOrder, { id: orderId, ...scope }, { lockMode: LockMode.PESSIMISTIC_WRITE }, scope)
  }

  const allocations = await findWithDecryption(
    em,
    SalesPaymentAllocation,
    { ...scope, order: orderId },
    { populate: ['payment'] },
    scope,
  )

  const paymentIds = new Set<string>()
  allocations.forEach((allocation) => {
    const paymentRef = allocation.payment
    const paymentId =
      typeof paymentRef === 'object' && paymentRef !== null
        ? paymentRef.id
        : typeof paymentRef === 'string'
          ? paymentRef
          : null
    if (paymentId) paymentIds.add(paymentId)
  })

  const loadedPayments =
    paymentIds.size > 0
      ? await findWithDecryption(em, SalesPayment, { id: { $in: Array.from(paymentIds) }, deletedAt: null, ...scope }, {}, scope)
      : await findWithDecryption(em, SalesPayment, { order: orderId, deletedAt: null, ...scope }, {}, scope)
  const payments = loadedPayments.filter(paymentCountsTowardOrderBalance)

  const resolvePaidAmount = (payment: SalesPayment): DecimalValue => {
    const captured = toExactDecimal(payment.capturedAmount)
    return captured.gt(0) ? captured : toExactDecimal(payment.amount)
  }

  const activePaymentIds = new Set(payments.map((payment) => payment.id))
  const zero = toDecimal(0)
  const paidTotal =
    allocations.length > 0
      ? allocations.reduce((sum, allocation) => {
          const paymentRef = allocation.payment
          const paymentId =
            typeof paymentRef === 'object' && paymentRef !== null
              ? paymentRef.id
              : typeof paymentRef === 'string'
                ? paymentRef
                : null
          if (paymentId && !activePaymentIds.has(paymentId)) return sum
          return sum.plus(toExactDecimal(allocation.amount))
        }, zero)
      : payments.reduce((sum, payment) => sum.plus(resolvePaidAmount(payment)), zero)

  const refundedTotal = payments.reduce(
    (sum, payment) => sum.plus(toExactDecimal(payment.refundedAmount)),
    zero
  )

  const grandTotal = toExactDecimal(order.grandTotalGrossAmount)
  const outstandingRaw = grandTotal.minus(paidTotal).plus(refundedTotal)
  const outstanding = outstandingRaw.gt(0) ? outstandingRaw : zero
  order.paidTotalAmount = decimalToString(paidTotal)
  order.refundedTotalAmount = decimalToString(refundedTotal)
  order.outstandingAmount = decimalToString(outstanding)
  const totals = {
    paidTotalAmount: decimalToNumber(paidTotal),
    paidTotalAmountExact: decimalToString(paidTotal),
    refundedTotalAmount: decimalToNumber(refundedTotal),
    refundedTotalAmountExact: decimalToString(refundedTotal),
    outstandingAmount: decimalToNumber(outstanding),
    outstandingAmountExact: decimalToString(outstanding),
  } satisfies ExactOrderPaymentTotals
  return totals
}

type PaymentScope = { tenantId: string; organizationId: string }
type OrderIdSource = string | null | undefined | ReadonlyArray<string | null | undefined>

const resolveRefId = (ref: unknown): string | null => {
  if (typeof ref === 'string') return ref.length > 0 ? ref : null
  if (ref && typeof ref === 'object' && 'id' in ref && typeof ref.id === 'string') return ref.id
  return null
}

function collectAffectedOrderIds(...sources: OrderIdSource[]): string[] {
  const ids = new Set<string>()
  for (const source of sources) {
    const values = Array.isArray(source) ? source : [source]
    for (const value of values) {
      if (typeof value === 'string' && value.length > 0) ids.add(value.toLowerCase())
    }
  }
  return Array.from(ids).sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
}

const snapshotOrderIds = (snapshot: PaymentSnapshot | null | undefined): string[] =>
  snapshot ? collectAffectedOrderIds(snapshot.orderId, snapshot.allocations.map((allocation) => allocation.orderId)) : []

async function loadAllocationOrderIds(em: EntityManager, payment: SalesPayment | string, scope: PaymentScope): Promise<string[]> {
  const allocations = await findWithDecryption(
    em,
    SalesPaymentAllocation,
    { payment, organizationId: scope.organizationId, tenantId: scope.tenantId },
    {},
    scope,
  )
  return collectAffectedOrderIds(allocations.map((allocation) => resolveRefId(allocation.order)))
}

// Every order whose payment projections a mutation can change is locked up front, in
// ascending id order, so concurrent payment mutations touching overlapping order sets
// always acquire row locks in the same sequence. Orders outside the payment scope are
// never locked (#2111); callers keep their own scope validation for user input.
async function lockOrdersForPaymentProjection(
  tx: EntityManager,
  orderIds: OrderIdSource,
  scope: PaymentScope,
  locked: Map<string, SalesOrder>,
): Promise<Map<string, SalesOrder>> {
  for (const orderId of collectAffectedOrderIds(orderIds)) {
    if (locked.has(orderId)) continue
    const order = await findOneWithDecryption(
      tx,
      SalesOrder,
      { id: orderId, organizationId: scope.organizationId, tenantId: scope.tenantId },
      { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
      scope,
    )
    if (!order) continue
    ensureSameScope(order, scope.organizationId, scope.tenantId)
    locked.set(order.id, order)
  }
  return locked
}

async function lockPaymentOrders(
  tx: EntityManager,
  payment: SalesPayment,
  knownOrderIds: OrderIdSource[],
  scope: PaymentScope,
): Promise<Map<string, SalesOrder>> {
  const initialOrderIds = collectAffectedOrderIds(...knownOrderIds, await loadAllocationOrderIds(tx, payment, scope))
  const locked = await lockOrdersForPaymentProjection(tx, initialOrderIds, scope, new Map())
  const attempted = new Set(initialOrderIds)
  const addedOrderIds = (await loadAllocationOrderIds(tx, payment, scope)).filter((orderId) => !attempted.has(orderId))
  return lockOrdersForPaymentProjection(tx, addedOrderIds, scope, locked)
}

async function recomputeLockedOrders(
  tx: EntityManager,
  locked: Map<string, SalesOrder>,
): Promise<Map<string, OrderPaymentTotals>> {
  await tx.flush()
  const totals = new Map<string, OrderPaymentTotals>()
  for (const [orderId, order] of locked) {
    totals.set(orderId, await recomputeOrderPaymentTotals(tx, order))
  }
  await tx.flush()
  return totals
}

async function invalidateOrderCaches(container: Parameters<typeof invalidateCrudCache>[0], orders: Iterable<SalesOrder>, tenantId: string | null) {
  for (const order of orders) {
    await invalidateOrderCache(container, order, tenantId)
  }
}

async function restorePaymentWithOrderProjections(
  em: EntityManager,
  snapshot: PaymentSnapshot,
  options: { orderIds?: OrderIdSource[]; beforeRecompute?: (tx: EntityManager, locked: Map<string, SalesOrder>) => Promise<void> } = {},
): Promise<{ lockedOrders: Map<string, SalesOrder>; totals: Map<string, OrderPaymentTotals> }> {
  const scope: PaymentScope = { tenantId: snapshot.tenantId, organizationId: snapshot.organizationId }
  return em.transactional(async (tx) => {
    const live = await findOneWithDecryption(
      tx,
      SalesPayment,
      { id: snapshot.id, organizationId: scope.organizationId, tenantId: scope.tenantId },
      {},
      scope,
    )
    const knownOrderIds = [snapshotOrderIds(snapshot), ...(options.orderIds ?? [])]
    const lockedOrders = live
      ? await lockPaymentOrders(tx, live, [resolveRefId(live.order), ...knownOrderIds], scope)
      : await lockOrdersForPaymentProjection(tx, collectAffectedOrderIds(...knownOrderIds), scope, new Map())
    await restorePaymentSnapshot(tx, snapshot)
    await tx.flush()
    if (options.beforeRecompute) await options.beforeRecompute(tx, lockedOrders)
    const totals = await recomputeLockedOrders(tx, lockedOrders)
    return { lockedOrders, totals }
  })
}

type Translate = (key: string, fallback: string) => string

type OperationKeyRequest = PaymentScope & { orderId: string; operationKey: string; amount: string; currencyCode: string }

type OperationKeyCurrency = { currency: Currency | null; failure?: unknown }

// Resolved before the transaction opens: a lookup while the order row lock is held
// would need a second pooled connection per waiting create. Only a fresh create
// needs it, so the outcome is kept and acted on there.
async function resolveOperationKeyCurrency(
  container: Parameters<typeof resolveCurrency>[0],
  scope: PaymentScope,
  currencyCode: string,
): Promise<OperationKeyCurrency> {
  try {
    return { currency: await resolveCurrency(container, { ...scope, code: currencyCode }) }
  } catch (error) {
    // A lookup that failed (it carries a cause) may succeed on a retry; an unknown or
    // inactive currency will not.
    const failed = Boolean(error && typeof error === 'object' && (error as { cause?: unknown }).cause !== undefined)
    return failed ? { currency: null, failure: error } : { currency: null }
  }
}

function assertOperationKeyCurrency(resolved: OperationKeyCurrency | null, translate: Translate): Currency {
  if (resolved?.currency) return resolved.currency
  if (resolved?.failure !== undefined) throw resolved.failure
  throw new CrudHttpError(400, {
    error: translate('sales.payments.operation_key_currency_unresolved', 'The payment currency is not configured for this organization.'),
    code: 'payment_operation_key_currency_unresolved',
  })
}

function operationKeyConflict(request: OperationKeyRequest, translate: Translate): CrudHttpError {
  const conflict = new CrudHttpError(409, {
    error: translate('sales.payments.operation_key_conflict', 'This operation key was already used for a payment with a different amount or currency.'),
    code: 'payment_operation_key_conflict',
  })
  reportTelemetryError(conflict, {
    module: 'sales',
    code: 'sales.payment_operation_key_conflict',
    attributes: { tenantId: request.tenantId, organizationId: request.organizationId, orderId: request.orderId },
  })
  return conflict
}

function answerRecordedOperationKey(
  recorded: SalesPaymentOperationKey,
  request: OperationKeyRequest,
  translate: Translate,
): string {
  const replay = resolvePaymentOperationKeyReplay(recorded, request)
  if (replay === 'duplicate' && recorded.paymentId) return recorded.paymentId
  if (replay === 'retired') {
    throw new CrudHttpError(409, {
      error: translate('sales.payments.operation_key_retired', 'This operation key belongs to a payment that was removed and cannot be used again.'),
      code: 'payment_operation_key_retired',
    })
  }
  throw operationKeyConflict(request, translate)
}

const createPaymentCommand: CommandHandler<
  PaymentCreateInput,
  { paymentId: string; orderTotals?: { paidTotalAmount: number; refundedTotalAmount: number; outstandingAmount: number }; orderPaymentMethodIdBefore?: string | null; orderPaymentMethodCodeBefore?: string | null; duplicate?: boolean }
> = {
  id: 'sales.payments.create',
  replayAuthorization: { features: ['sales.payments.manage'] },
  async execute(rawInput, ctx) {
    const input = withExactAmounts(paymentCreateSchema.parse(rawInput ?? {}), rawInput, PAYMENT_EXACT_AMOUNT_FIELDS)
    ensureTenantScope(ctx, input.tenantId)
    ensureOrganizationScope(ctx, input.organizationId)
    if (input.documentStatusEntryId !== undefined || input.lineStatusEntryId !== undefined) {
      await ensureOrderStatusWritePermission(ctx, { tenantId: input.tenantId, organizationId: input.organizationId })
    }
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const { translate } = await resolveTranslations()
    const { orderId } = input
    if (!orderId) {
      throw new CrudHttpError(400, { error: translate('sales.payments.order_required', 'Order is required for payments.') })
    }

    const scope: PaymentScope = { tenantId: input.tenantId, organizationId: input.organizationId }
    const allocationInputs = resolveAllocationInputs(input.allocations, rawInput)
    assertPaymentAllocationsValid(
      allocationInputs,
      exactAmountString(input.amountExact, input.amount) ?? '0',
      input.currencyCode,
      translate,
    )
    const operationKey = input.operationKey ?? null
    const operationKeyRequest: OperationKeyRequest | null = operationKey
      ? {
          ...scope,
          orderId,
          operationKey,
          amount: exactAmountString(input.amountExact, input.amount) ?? '0',
          currencyCode: input.currencyCode,
        }
      : null
    const operationKeyCurrency = operationKey
      ? await resolveOperationKeyCurrency(ctx.container, scope, input.currencyCode)
      : null
    let statusTransition = null as OrderStatusTransition | null
    let createdNotificationOrder = null as SalesOrder | null
    const committed = await em.transactional(async (tx) => {
      const order = assertFound(
        await findOneWithDecryption(tx, SalesOrder, { id: orderId }, {}, scope),
        'sales.payments.order_not_found'
      )
      ensureSameScope(order, input.organizationId, input.tenantId)
      const resolvePaymentStatus = async () => {
        const resolved = await resolveDictionaryEntryValue(tx, input.statusEntryId ?? null, scope)
        if (input.statusEntryId && !resolved) {
          throw new CrudHttpError(400, { error: translate('sales.documents.detail.statusInvalid', 'Selected status could not be found.') })
        }
        return resolved
      }
      const unkeyedStatus = operationKeyRequest ? null : await resolvePaymentStatus()
      const lockedOrders = await lockOrdersForPaymentProjection(
        tx,
        collectAffectedOrderIds(order.id, allocationInputs.map((allocation) => allocation.orderId)),
        scope,
        new Map(),
      )
      if (order.deletedAt) {
        throw notFound('sales.payments.order_not_found')
      }
      if (operationKeyRequest) {
        // A fast path only: the two unique indexes are the guard.
        const recorded = await findPaymentOperationKey(tx, { ...scope, orderId: order.id, operationKey: operationKeyRequest.operationKey })
        if (recorded) return { recordedPaymentId: answerRecordedOperationKey(recorded, operationKeyRequest, translate) }
      }
      const status = operationKeyRequest ? await resolvePaymentStatus() : unkeyedStatus
      // Guard the parent order's aggregate version (Gap A): a payment mutation
      // recalculates the order totals, so a stale parent must 409 before we touch it.
      await enforceSalesDocumentOptimisticLock(ctx, order, SALES_RESOURCE_KIND_ORDER)
      if (input.documentStatusEntryId) {
        const requestedStatus = await resolveDictionaryEntryValue(tx, input.documentStatusEntryId, { tenantId: input.tenantId })
        if (requestedStatus !== (order.status ?? null)) {
          await assertRecurringOrderStatusAllowed(tx, order, requestedStatus)
        }
      }
      if (input.documentStatusEntryId && !isCancelledOrderStatus(order.status)) {
        const requestedOrderStatus = await resolveDictionaryEntryValue(tx, input.documentStatusEntryId, { tenantId: input.tenantId, organizationId: input.organizationId })
        if (isCancelledOrderStatus(requestedOrderStatus)) {
          await assertOrderCanBeCancelled(tx, order, {
            payment: {
              status,
              amount: input.amount,
              capturedAmount: input.capturedAmount,
              refundedAmount: input.refundedAmount,
            },
          })
        }
      }
      if (
        order.currencyCode &&
        input.currencyCode &&
        order.currencyCode.toUpperCase() !== input.currencyCode.toUpperCase()
      ) {
        throw new CrudHttpError(400, {
          error: translate('sales.payments.currency_mismatch', 'Payment currency must match the order currency.'),
        })
      }
      const ledgerCurrency = operationKeyRequest ? assertOperationKeyCurrency(operationKeyCurrency, translate) : null
      let paymentMethod: SalesPaymentMethod | null = null
      if (input.paymentMethodId) {
        const method = await findOneWithDecryption(tx, SalesPaymentMethod, { id: input.paymentMethodId, ...scope, deletedAt: null }, {}, scope)
        if (!method) {
          throw new CrudHttpError(400, { error: translate('sales.documents.detail.paymentMethodInvalid', 'Selected payment method could not be found.') })
        }
        ensureSameScope(method, input.organizationId, input.tenantId)
        paymentMethod = method
      }
      const orderPaymentMethodIdBefore = order.paymentMethodId ?? null
      const orderPaymentMethodCodeBefore = order.paymentMethodCode ?? null
      if (paymentMethod && !order.paymentMethodId && !(await hasRecurringPeriods(tx, order))) {
        order.paymentMethodId = paymentMethod.id
        order.paymentMethodCode = paymentMethod.code ?? null
        order.updatedAt = new Date()
        tx.persist(order)
      }
      if (input.documentStatusEntryId !== undefined) {
        const orderStatus = await resolveDictionaryEntryValue(tx, input.documentStatusEntryId ?? null, { tenantId: input.tenantId, organizationId: input.organizationId })
        if (input.documentStatusEntryId && !orderStatus) {
          throw new CrudHttpError(400, {
            error: translate('sales.documents.detail.statusInvalid', 'Selected status could not be found.'),
          })
        }
        statusTransition = { order, previousStatus: order.status ?? null }
        order.statusEntryId = input.documentStatusEntryId ?? null
        order.status = orderStatus
        if (applyOrderStatusTransitionState(order, { previousStatus: statusTransition.previousStatus, nextStatus: orderStatus }).notifyCreated) {
          createdNotificationOrder = order
        }
        order.updatedAt = new Date()
        tx.persist(order)
      }
      if (input.lineStatusEntryId !== undefined) {
        const lineStatus = await resolveDictionaryEntryValue(tx, input.lineStatusEntryId ?? null, { tenantId: input.tenantId, organizationId: input.organizationId })
        if (input.lineStatusEntryId && !lineStatus) {
          throw new CrudHttpError(400, {
            error: translate('sales.documents.detail.statusInvalid', 'Selected status could not be found.'),
          })
        }
        const orderLines = await findWithDecryption(tx, SalesOrderLine, { order }, {}, { tenantId: input.tenantId, organizationId: input.organizationId })
        orderLines.forEach((line) => {
          line.statusEntryId = input.lineStatusEntryId ?? null
          line.status = lineStatus
          line.updatedAt = new Date()
        })
        orderLines.forEach((line) => tx.persist(line))
      }
      const payment = tx.create<SalesPaymentWithTimestampDefaults>(SalesPayment, {
        organizationId: input.organizationId,
        tenantId: input.tenantId,
        order,
        paymentMethod,
        paymentReference: input.paymentReference ?? null,
        operationKey,
        statusEntryId: input.statusEntryId ?? null,
        status,
        amount: exactAmountString(input.amountExact, input.amount) ?? '0',
        currencyCode: input.currencyCode,
        capturedAmount: exactAmountString(input.capturedAmountExact, input.capturedAmount) ?? '0',
        refundedAmount: exactAmountString(input.refundedAmountExact, input.refundedAmount) ?? '0',
        receivedAt: input.receivedAt ?? null,
        capturedAt: input.capturedAt ?? null,
        metadata: input.metadata ? cloneJson(input.metadata) : null,
        customFieldSetId: input.customFieldSetId ?? null,
      })
      const allocations = allocationInputs.length
        ? allocationInputs
        : [
            {
              orderId,
              invoiceId: null,
              amount: input.amount,
              amountExact: input.amountExact,
              currencyCode: input.currencyCode,
              metadata: null,
              customFields: undefined,
            },
          ]
      const orderCache = new Map<string, SalesOrder>([[order.id, order]])
      const invoiceCache = new Map<string, SalesInvoice>()
      const allocationCustomFieldEntries: Array<{ recordId: string; values: PaymentCustomFields }> = []
      for (const allocation of allocations) {
        let allocationOrder: SalesOrder | null = null
        if (allocation.orderId) {
          allocationOrder = orderCache.get(allocation.orderId) ?? null
          if (!allocationOrder) {
            allocationOrder = assertFound(
              await findOneWithDecryption(
                tx,
                SalesOrder,
                { id: allocation.orderId },
                {},
                { tenantId: input.tenantId, organizationId: input.organizationId },
              ),
              'sales.payments.order_not_found',
            )
            ensureSameScope(allocationOrder, input.organizationId, input.tenantId)
            orderCache.set(allocation.orderId, allocationOrder)
          }
        }
        if (allocationOrder) {
          assertAllocationCurrencyMatches(allocation.currencyCode, allocationOrder.currencyCode, translate)
        }
        let allocationInvoice: SalesInvoice | null = null
        if (allocation.invoiceId) {
          allocationInvoice = invoiceCache.get(allocation.invoiceId) ?? null
          if (!allocationInvoice) {
            allocationInvoice = assertFound(
              await findOneWithDecryption(
                tx,
                SalesInvoice,
                { id: allocation.invoiceId },
                {},
                { tenantId: input.tenantId, organizationId: input.organizationId },
              ),
              'sales.payments.invoice_not_found',
            )
            ensureSameScope(allocationInvoice, input.organizationId, input.tenantId)
            invoiceCache.set(allocation.invoiceId, allocationInvoice)
          }
        }
        if (allocationInvoice) {
          assertAllocationCurrencyMatches(allocation.currencyCode, allocationInvoice.currencyCode, translate)
        }
        const entity = tx.create(SalesPaymentAllocation, {
          id: randomUUID(),
          payment,
          order: allocationOrder,
          invoice: allocationInvoice,
          organizationId: input.organizationId,
          tenantId: input.tenantId,
          amount: exactAmountString(allocation.amountExact, allocation.amount) ?? '0',
          currencyCode: allocation.currencyCode,
          metadata: allocation.metadata ? cloneJson(allocation.metadata) : null,
        })
        tx.persist(entity)
        const rawAllocationCustomFields = allocation.customFields
        if (rawAllocationCustomFields !== undefined && rawAllocationCustomFields !== null) {
          allocationCustomFieldEntries.push({
            recordId: entity.id,
            values: normalizeCustomFieldsInput(normalizeCustomFieldValues(normalizeCustomFieldsInput(rawAllocationCustomFields))),
          })
        }
      }
      // ONE definition lookup and ONE flush for every allocation's custom fields,
      // instead of N (#10904 review / #10912).
      if (allocationCustomFieldEntries.length) {
        await setRecordCustomFieldsBatch(tx, {
          entityId: E.sales.sales_payment_allocation,
          organizationId: input.organizationId,
          tenantId: input.tenantId,
          items: allocationCustomFieldEntries,
        })
      }
      tx.persist(payment)
      if (input.customFields !== undefined) {
        if (!payment.id) {
          await tx.flush()
        }
        await setRecordCustomFields(tx, {
          entityId: E.sales.sales_payment,
          recordId: payment.id,
          organizationId: input.organizationId,
          tenantId: input.tenantId,
          values: normalizeCustomFieldsInput(input.customFields),
        })
      }
      if (operationKeyRequest && ledgerCurrency) {
        if (!payment.id) await tx.flush()
        tx.persist(
          tx.create(SalesPaymentOperationKey, {
            tenantId: input.tenantId,
            organizationId: input.organizationId,
            orderId: order.id,
            operationKey: operationKeyRequest.operationKey,
            paymentId: payment.id,
            originalPaymentId: payment.id,
            amount: moneyToColumns(createMoney(operationKeyRequest.amount, ledgerCurrency)),
          }),
        )
      }
      const orderTotals = await recomputeLockedOrders(tx, lockedOrders)
      const totals = orderTotals.get(order.id)
      return { payment, order, totals, lockedOrders, orderPaymentMethodIdBefore, orderPaymentMethodCodeBefore }
    }).catch(async (err: unknown) => {
      // Nothing committed: a status change made inside the rolled-back transaction must never emit.
      statusTransition = null
      if (!operationKeyRequest || !isPaymentOperationKeyViolation(err)) throw err
      const fresh = (ctx.container.resolve('em') as EntityManager).fork()
      const recorded = await findPaymentOperationKey(fresh, { ...scope, orderId: operationKeyRequest.orderId, operationKey: operationKeyRequest.operationKey })
      if (recorded) return { recordedPaymentId: answerRecordedOperationKey(recorded, operationKeyRequest, translate) }
      // The order already holds a payment with this key that sales.payments.update moved
      // here from the order that recorded it; this order has no ledger row of its own.
      if (isUniqueViolation(err, PAYMENT_OPERATION_KEY_INDEX)) throw operationKeyConflict(operationKeyRequest, translate)
      throw err
    })
    if ('recordedPaymentId' in committed && typeof committed.recordedPaymentId === 'string') {
      statusTransition = null
      return { paymentId: committed.recordedPaymentId, duplicate: true }
    }
    const { payment, order, totals, lockedOrders, orderPaymentMethodIdBefore, orderPaymentMethodCodeBefore } = committed

    if (statusTransition) await emitOrderLifecycleEventsForTransition(statusTransition)
    if (statusTransition && createdNotificationOrder) await notifyStaffOfCreatedOrder(ctx, createdNotificationOrder)
    await invalidateOrderCaches(ctx.container, lockedOrders.values(), ctx.auth?.tenantId ?? null)

    const dataEngine = ctx.container.resolve('dataEngine') as DataEngine
    await emitCrudSideEffects({
      dataEngine,
      action: 'created',
      entity: payment,
      identifiers: {
        id: payment.id,
        organizationId: payment.organizationId,
        tenantId: payment.tenantId,
      },
      indexer: { entityType: E.sales.sales_payment },
      events: paymentCrudEvents,
    })

    // Create notification for payment received
    try {
      const notificationService = resolveNotificationService(ctx.container)
      const typeDef = notificationTypes.find((type) => type.type === 'sales.payment.received')
      if (typeDef) {
        const amountDisplay = payment.amount && payment.currencyCode
          ? `${payment.currencyCode} ${payment.amount}`
          : ''
        const notificationInput = buildFeatureNotificationFromType(typeDef, {
          requiredFeature: 'sales.orders.manage',
          bodyVariables: {
            orderNumber: order.orderNumber ?? '',
            amount: amountDisplay,
          },
          sourceEntityType: 'sales:order',
          sourceEntityId: order.id,
          linkHref: `/backend/sales/orders/${order.id}`,
        })

        // Bulk-import backfills opt out of the per-record notification fan-out (and its inline
        // e-mail delivery); interactive creates are unaffected.
        if (!ctx.bulkImport?.skipNotifications) {
          await notificationService.createForFeature(notificationInput, {
            tenantId: payment.tenantId,
            organizationId: payment.organizationId ?? null,
          })
        }
      }
    } catch (err) {
      // Notification creation is non-critical, don't fail the command
      logger.error('sales.payments.create Failed to create notification', { err })
    }

    return { paymentId: payment.id, orderTotals: totals, orderPaymentMethodIdBefore, orderPaymentMethodCodeBefore }
  },
  captureAfter: async (_input, result, ctx) => {
    if (result?.duplicate) return null
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const scope = ctx.auth?.tenantId ? { tenantId: ctx.auth.tenantId, organizationId: ctx.auth?.orgId ?? null } : undefined
    return result?.paymentId ? loadPaymentSnapshot(em, result.paymentId, scope) : null
  },
  buildLog: async ({ result, snapshots }) => {
    // A replay created nothing: an audit entry would carry an undo that deletes the original payment.
    if (result?.duplicate) return { skipLog: true }
    const after = snapshots.after as PaymentSnapshot | undefined
    if (!after) return null
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('sales.audit.payments.create', 'Create payment'),
      resourceKind: 'sales.payment',
      resourceId: result.paymentId,
      parentResourceKind: 'sales.order',
      parentResourceId: after.orderId ?? null,
      tenantId: after.tenantId,
      organizationId: after.organizationId,
      snapshotAfter: after,
      payload: { undo: { after, orderPaymentMethodIdBefore: result.orderPaymentMethodIdBefore ?? null, orderPaymentMethodCodeBefore: result.orderPaymentMethodCodeBefore ?? null } satisfies PaymentUndoPayload },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<PaymentUndoPayload>(logEntry)
    const after = payload?.after
    if (!after) return
    const scope: PaymentScope = { tenantId: after.tenantId, organizationId: after.organizationId }
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const lockedOrders = await em.transactional(async (tx) => {
      const existing = await findOneWithDecryption(tx, SalesPayment, { id: after.id }, {}, scope)
      if (!existing) return null
      const lockedOrders = await lockPaymentOrders(tx, existing, [resolveRefId(existing.order), snapshotOrderIds(after)], scope)
      if (existing.operationKey) await retirePaymentOperationKeys(tx, { ...scope, paymentIds: [existing.id] })
      const allocations = await findWithDecryption(tx, SalesPaymentAllocation, { payment: existing }, {}, scope)
      await purgeRecordCustomFieldValues(
        tx,
        E.sales.sales_payment_allocation,
        allocations.map((allocation) => allocation.id),
        existing.tenantId,
      )
      allocations.forEach((allocation) => tx.remove(allocation))
      tx.remove(existing)
      await tx.flush()
      const primaryOrder = after.orderId ? lockedOrders.get(after.orderId.toLowerCase()) : undefined
      if (
        primaryOrder &&
        'orderPaymentMethodIdBefore' in (payload ?? {}) &&
        !(await hasRecurringPeriods(tx, primaryOrder))
      ) {
        primaryOrder.paymentMethodId = payload.orderPaymentMethodIdBefore ?? null
        primaryOrder.paymentMethodCode = payload.orderPaymentMethodCodeBefore ?? null
        primaryOrder.updatedAt = new Date()
      }
      await recomputeLockedOrders(tx, lockedOrders)
      return lockedOrders
    })
    if (lockedOrders) {
      await invalidateOrderCaches(ctx.container, lockedOrders.values(), ctx.auth?.tenantId ?? null)
    }
  },
  redo: async ({ ctx, logEntry }) => {
    const after = resolveRedoSnapshot<PaymentSnapshot>(logEntry)
    const paymentId = after?.id ?? logEntry.resourceId ?? null
    if (!after || !paymentId) {
      throw new CrudHttpError(400, { error: '[internal] redo snapshot unavailable for sales.payments.create' })
    }
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const primaryOrderId = after.orderId ? after.orderId.toLowerCase() : null
    const { lockedOrders, totals: orderTotals } = await restorePaymentWithOrderProjections(em, after, {
      beforeRecompute: async (tx, locked) => {
        const order = primaryOrderId ? locked.get(primaryOrderId) : undefined
        if (!order || !after.paymentMethodId || order.paymentMethodId) return
        if (await hasRecurringPeriods(tx, order)) return
        const method = await findOneWithDecryption(
          tx,
          SalesPaymentMethod,
          { id: after.paymentMethodId },
          {},
          { tenantId: after.tenantId, organizationId: after.organizationId },
        )
        order.paymentMethodId = method?.id ?? after.paymentMethodId
        order.paymentMethodCode = method?.code ?? null
        order.updatedAt = new Date()
      },
    })
    await invalidateOrderCaches(ctx.container, lockedOrders.values(), ctx.auth?.tenantId ?? null)
    const totals = (primaryOrderId ? orderTotals.get(primaryOrderId) : undefined) ?? orderTotals.values().next().value

    const payment = await findOneWithDecryption(em, SalesPayment, { id: after.id }, {}, { tenantId: after.tenantId, organizationId: after.organizationId })
    const dataEngine = ctx.container.resolve('dataEngine') as DataEngine
    await emitCrudSideEffects({
      dataEngine,
      action: 'created',
      entity: payment,
      identifiers: {
        id: after.id,
        organizationId: after.organizationId,
        tenantId: after.tenantId,
      },
      indexer: { entityType: E.sales.sales_payment },
      events: paymentCrudEvents,
    })

    return { paymentId: after.id, orderTotals: totals }
  },
}

const updatePaymentCommand: CommandHandler<
  PaymentUpdateInput,
  { paymentId: string; orderTotals?: { paidTotalAmount: number; refundedTotalAmount: number; outstandingAmount: number } }
> = {
  id: 'sales.payments.update',
  replayAuthorization: { features: ['sales.payments.manage'] },
  async prepare(rawInput, ctx) {
    const parsed = paymentUpdateSchema.parse(rawInput ?? {})
    const requestsOrderStatusWrite =
      parsed.documentStatusEntryId !== undefined || parsed.lineStatusEntryId !== undefined
    if (requestsOrderStatusWrite && parsed.tenantId && parsed.organizationId) {
      ensureTenantScope(ctx, parsed.tenantId, 'sales.payments.not_found')
      ensureOrganizationScope(ctx, parsed.organizationId)
      await ensureOrderStatusWritePermission(ctx, {
        tenantId: parsed.tenantId,
        organizationId: parsed.organizationId,
      })
    }
    if (!parsed.id) return {}
    const em = ctx.container.resolve('em') as EntityManager
    const scope = ctx.auth?.tenantId ? { tenantId: ctx.auth.tenantId, organizationId: ctx.auth?.orgId ?? null } : undefined
    const snapshot = await loadPaymentSnapshot(em, parsed.id, scope)
    if (snapshot) {
      ensureTenantScope(ctx, snapshot.tenantId, 'sales.payments.not_found')
      ensureOrganizationScope(ctx, snapshot.organizationId)
    }
    return snapshot ? { before: snapshot } : {}
  },
  async execute(rawInput, ctx) {
    const input = withExactAmounts(paymentUpdateSchema.parse(rawInput ?? {}), rawInput, PAYMENT_EXACT_AMOUNT_FIELDS)
    const requestsOrderStatusWrite =
      input.documentStatusEntryId !== undefined || input.lineStatusEntryId !== undefined
    if (requestsOrderStatusWrite && input.tenantId && input.organizationId) {
      ensureTenantScope(ctx, input.tenantId, 'sales.payments.not_found')
      ensureOrganizationScope(ctx, input.organizationId)
      await ensureOrderStatusWritePermission(ctx, {
        tenantId: input.tenantId,
        organizationId: input.organizationId,
      })
    }
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const { translate } = await resolveTranslations()
    const scopeSeed = assertFound(
      await findOneWithDecryption(em, SalesPayment, { id: input.id }, {}, { tenantId: input.tenantId, organizationId: input.organizationId }),
      'sales.payments.not_found'
    )
    const resolvedTenantId = input.tenantId ?? scopeSeed.tenantId
    const resolvedOrganizationId = input.organizationId ?? scopeSeed.organizationId
    ensureTenantScope(ctx, resolvedTenantId, 'sales.payments.not_found')
    ensureOrganizationScope(ctx, resolvedOrganizationId)
    if (requestsOrderStatusWrite && (!input.tenantId || !input.organizationId)) {
      await ensureOrderStatusWritePermission(ctx, {
        tenantId: resolvedTenantId,
        organizationId: resolvedOrganizationId,
      })
    }
    const payment = assertFound(
      await findOneWithDecryption(
        em,
        SalesPayment,
        { id: input.id },
        { populate: ['order'] },
        { tenantId: resolvedTenantId, organizationId: resolvedOrganizationId },
      ),
      'sales.payments.not_found'
    )
    ensureSameScope(payment, resolvedOrganizationId, resolvedTenantId)
    const previousOrder = payment.order
    const previousOrderId = resolveRefId(previousOrder)
    if (input.documentStatusEntryId) {
      await enforceSalesDocumentOptimisticLock(ctx, previousOrder, SALES_RESOURCE_KIND_ORDER)
      const targetOrder =
        input.orderId && input.orderId !== previousOrder?.id
          ? await findOneWithDecryption(em, SalesOrder, { id: input.orderId }, {}, { tenantId: resolvedTenantId, organizationId: resolvedOrganizationId })
          : previousOrder
      const requestedOrderStatus = await resolveDictionaryEntryValue(em, input.documentStatusEntryId, { tenantId: resolvedTenantId, organizationId: resolvedOrganizationId })
      if (targetOrder && !isCancelledOrderStatus(targetOrder.status) && isCancelledOrderStatus(requestedOrderStatus)) {
        await assertOrderCanBeCancelled(em, targetOrder, {
          payment: {
            id: payment.id,
            status: input.statusEntryId !== undefined
              ? await resolveDictionaryEntryValue(em, input.statusEntryId ?? null, { tenantId: resolvedTenantId, organizationId: resolvedOrganizationId })
              : payment.status ?? null,
            amount: input.amount !== undefined ? input.amount : payment.amount,
            capturedAmount: input.capturedAmount !== undefined ? input.capturedAmount : payment.capturedAmount,
            refundedAmount: input.refundedAmount !== undefined ? input.refundedAmount : payment.refundedAmount,
          },
        })
      }
    }
    // Apply payment scalar fields, order/line status changes and the
    // allocations rebuild in one transaction so a mid-write failure cannot
    // leave the payment and its allocations partially committed (#2336).
    const scope: PaymentScope = { tenantId: payment.tenantId, organizationId: payment.organizationId }
    let statusTransition = null as OrderStatusTransition | null
    let createdNotificationOrder = null as SalesOrder | null
    const { lockedOrders, orderTotals } = await em.transactional(async (tx) => {
      const lockedOrders = await lockPaymentOrders(
        tx,
        payment,
        [
          previousOrderId,
          input.orderId,
          (input.allocations ?? []).map((allocation) => allocation.orderId),
        ],
        scope,
      )
      const lockedPreviousOrder = previousOrderId ? lockedOrders.get(previousOrderId) : null
      await enforceSalesDocumentOptimisticLock(ctx, lockedPreviousOrder, SALES_RESOURCE_KIND_ORDER)
      const orderVersions = Array.from(lockedOrders.values(), (order) => ({ order, version: order.updatedAt.getTime() }))
      const status = input.statusEntryId !== undefined
        ? await resolveDictionaryEntryValue(tx, input.statusEntryId ?? null, scope)
        : undefined
      if (input.statusEntryId && !status) {
        throw new CrudHttpError(400, { error: translate('sales.documents.detail.statusInvalid', 'Selected status could not be found.') })
      }
      if (input.orderId !== undefined) {
        if (!input.orderId) {
          payment.order = null
        } else {
          const order = assertFound(
            await findOneWithDecryption(tx, SalesOrder, { id: input.orderId }, {}, { tenantId: resolvedTenantId, organizationId: resolvedOrganizationId }),
            'sales.payments.order_not_found'
          )
          ensureSameScope(order, resolvedOrganizationId, resolvedTenantId)
          if (
            order.currencyCode &&
            input.currencyCode &&
            order.currencyCode.toUpperCase() !== input.currencyCode.toUpperCase()
          ) {
            throw new CrudHttpError(400, {
              error: translate('sales.payments.currency_mismatch', 'Payment currency must match the order currency.'),
            })
          }
          payment.order = order
        }
      }
      if (input.paymentMethodId !== undefined) {
        if (!input.paymentMethodId) {
          payment.paymentMethod = null
        } else {
          const method = await findOneWithDecryption(tx, SalesPaymentMethod, { id: input.paymentMethodId, ...scope, deletedAt: null }, {}, scope)
          if (!method) {
            throw new CrudHttpError(400, { error: translate('sales.documents.detail.paymentMethodInvalid', 'Selected payment method could not be found.') })
          }
          ensureSameScope(method, resolvedOrganizationId, resolvedTenantId)
          payment.paymentMethod = method
        }
      }
      const currentOrder = payment.order
      const nextPaymentCurrencyCode = input.currencyCode ?? payment.currencyCode
      if (
        input.currencyCode !== undefined &&
        currentOrder &&
        currentOrder.currencyCode &&
        currentOrder.currencyCode.trim().toUpperCase() !== nextPaymentCurrencyCode.trim().toUpperCase()
      ) {
        throw new CrudHttpError(400, {
          error: translate('sales.payments.currency_mismatch', 'Payment currency must match the order currency.'),
        })
      }
      if ((input.documentStatusEntryId !== undefined || input.lineStatusEntryId !== undefined) && !currentOrder) {
        throw new CrudHttpError(400, { error: translate('sales.payments.order_required', 'Order is required for payments.') })
      }
      if (currentOrder && input.documentStatusEntryId !== undefined) {
        const orderStatus = await resolveDictionaryEntryValue(tx, input.documentStatusEntryId ?? null, { tenantId: resolvedTenantId, organizationId: resolvedOrganizationId })
        if (input.documentStatusEntryId && !orderStatus) {
          throw new CrudHttpError(400, {
            error: translate('sales.documents.detail.statusInvalid', 'Selected status could not be found.'),
          })
        }
        const lockedOrderStatus = lockedOrders.get(currentOrder.id)?.status ?? currentOrder.status ?? null
        if (orderStatus !== lockedOrderStatus) {
          await assertRecurringOrderStatusAllowed(tx, currentOrder, orderStatus)
        }
        statusTransition = { order: currentOrder, previousStatus: lockedOrderStatus }
        currentOrder.statusEntryId = input.documentStatusEntryId ?? null
        currentOrder.status = orderStatus
        if (applyOrderStatusTransitionState(currentOrder, { previousStatus: lockedOrderStatus, nextStatus: orderStatus }).notifyCreated) {
          createdNotificationOrder = currentOrder
        }
        currentOrder.updatedAt = new Date()
        tx.persist(currentOrder)
      }
      if (currentOrder && input.lineStatusEntryId !== undefined) {
        const lineStatus = await resolveDictionaryEntryValue(tx, input.lineStatusEntryId ?? null, { tenantId: resolvedTenantId, organizationId: resolvedOrganizationId })
        if (input.lineStatusEntryId && !lineStatus) {
          throw new CrudHttpError(400, {
            error: translate('sales.documents.detail.statusInvalid', 'Selected status could not be found.'),
          })
        }
        const orderLines = await findWithDecryption(tx, SalesOrderLine, { order: currentOrder }, {}, { tenantId: resolvedTenantId, organizationId: resolvedOrganizationId })
        orderLines.forEach((line) => {
          line.statusEntryId = input.lineStatusEntryId ?? null
          line.status = lineStatus
          line.updatedAt = new Date()
        })
        orderLines.forEach((line) => tx.persist(line))
      }
      if (input.paymentReference !== undefined) payment.paymentReference = input.paymentReference ?? null
      if (input.statusEntryId !== undefined) {
        payment.statusEntryId = input.statusEntryId ?? null
        payment.status = status ?? null
      }
      if (input.amount !== undefined) payment.amount = exactAmountString(input.amountExact, input.amount) ?? '0'
      if (input.currencyCode !== undefined) payment.currencyCode = input.currencyCode
      if (input.capturedAmount !== undefined) {
        payment.capturedAmount = exactAmountString(input.capturedAmountExact, input.capturedAmount) ?? '0'
      }
      if (input.refundedAmount !== undefined) {
        payment.refundedAmount = exactAmountString(input.refundedAmountExact, input.refundedAmount) ?? '0'
      }
      if (input.receivedAt !== undefined) payment.receivedAt = input.receivedAt ?? null
      if (input.capturedAt !== undefined) payment.capturedAt = input.capturedAt ?? null
      if (input.metadata !== undefined) {
        payment.metadata = input.metadata ? cloneJson(input.metadata) : null
      }
      if (input.customFieldSetId !== undefined) {
        payment.customFieldSetId = input.customFieldSetId ?? null
      }
      if (input.customFields !== undefined) {
        if (!payment.id) {
          await tx.flush()
        }
        await setRecordCustomFields(tx, {
          entityId: E.sales.sales_payment,
          recordId: payment.id,
          organizationId: payment.organizationId,
          tenantId: payment.tenantId,
          values: normalizeCustomFieldsInput(input.customFields),
        })
      }
      payment.updatedAt = new Date()

      // Persist the payment scalar changes before any allocation query below.
      // MikroORM discards pending scalar mutations when a find() runs on the
      // same EntityManager before they are flushed, which would otherwise drop
      // the updated amount/reference when allocations are (re)synced.
      await tx.flush()

      if (input.allocations !== undefined) {
        const allocationInputs = resolveAllocationInputs(input.allocations, rawInput)
        assertPaymentAllocationsValid(
          allocationInputs,
          exactAmountString(payment.amount, payment.amount) ?? '0',
          payment.currencyCode,
          translate,
        )
        const existingAllocations = await findWithDecryption(tx, SalesPaymentAllocation, { payment }, {}, { tenantId: payment.tenantId, organizationId: payment.organizationId })
        await purgeRecordCustomFieldValues(
          tx,
          E.sales.sales_payment_allocation,
          existingAllocations.map((allocation) => allocation.id),
          payment.tenantId,
        )
        existingAllocations.forEach((allocation) => tx.remove(allocation))
        const paymentOrderId =
          (typeof payment.order === 'string' ? payment.order : payment.order?.id) ?? null
        const orderCache = new Map<string, SalesOrder>()
        if (currentOrder) orderCache.set(currentOrder.id, currentOrder)
        const invoiceCache = new Map<string, SalesInvoice>()
        const allocationCustomFieldEntries: Array<{ recordId: string; values: PaymentCustomFields }> = []
        for (const allocation of allocationInputs) {
          const orderId = allocation.orderId ?? paymentOrderId
          let order: SalesOrder | null = null
          if (orderId && typeof orderId === 'string') {
            order = orderCache.get(orderId) ?? null
            if (!order) {
              order = assertFound(
                await findOneWithDecryption(
                  tx,
                  SalesOrder,
                  { id: orderId },
                  {},
                  { tenantId: payment.tenantId, organizationId: payment.organizationId },
                ),
                'sales.payments.order_not_found',
              )
              ensureSameScope(order, payment.organizationId, payment.tenantId)
              orderCache.set(orderId, order)
            }
          }
          let invoice: SalesInvoice | null = null
          if (allocation.invoiceId) {
            invoice = invoiceCache.get(allocation.invoiceId) ?? null
            if (!invoice) {
              invoice = assertFound(
                await findOneWithDecryption(
                  tx,
                  SalesInvoice,
                  { id: allocation.invoiceId },
                  {},
                  { tenantId: payment.tenantId, organizationId: payment.organizationId },
                ),
                'sales.payments.invoice_not_found',
              )
              ensureSameScope(invoice, payment.organizationId, payment.tenantId)
              invoiceCache.set(allocation.invoiceId, invoice)
            }
          }
          if (order) assertAllocationCurrencyMatches(allocation.currencyCode, order.currencyCode, translate)
          if (invoice) assertAllocationCurrencyMatches(allocation.currencyCode, invoice.currencyCode, translate)
          const entity = tx.create(SalesPaymentAllocation, {
            id: randomUUID(),
            payment,
            order,
            invoice,
            organizationId: payment.organizationId,
            tenantId: payment.tenantId,
            amount: exactAmountString(allocation.amountExact, allocation.amount) ?? '0',
            currencyCode: allocation.currencyCode,
            metadata: allocation.metadata ? cloneJson(allocation.metadata) : null,
          })
          tx.persist(entity)
          const rawAllocationCustomFields = allocation.customFields
          if (rawAllocationCustomFields !== undefined && rawAllocationCustomFields !== null) {
            allocationCustomFieldEntries.push({
              recordId: entity.id,
              values: normalizeCustomFieldsInput(normalizeCustomFieldValues(normalizeCustomFieldsInput(rawAllocationCustomFields))),
            })
          }
        }
        // ONE definition lookup and ONE flush for every allocation's custom
        // fields, instead of N (#10904 review / #10912).
        if (allocationCustomFieldEntries.length) {
          await setRecordCustomFieldsBatch(tx, {
            entityId: E.sales.sales_payment_allocation,
            organizationId: payment.organizationId,
            tenantId: payment.tenantId,
            items: allocationCustomFieldEntries,
          })
        }
        if (!allocationInputs.length && currentOrder) {
          assertAllocationCurrencyMatches(payment.currencyCode, currentOrder.currencyCode, translate)
          const entity = tx.create(SalesPaymentAllocation, {
            payment,
            order: currentOrder,
            invoice: null,
            organizationId: payment.organizationId,
            tenantId: payment.tenantId,
            amount: toNumericString(payment.amount) ?? '0',
            currencyCode: payment.currencyCode,
            metadata: null,
          })
          tx.persist(entity)
        }
      } else if (input.amount !== undefined || input.currencyCode !== undefined) {
        // The caller changed the payment amount/currency without managing
        // allocations explicitly. A simple payment carries a single
        // auto-created allocation covering the full amount (see create); keep
        // it in sync so recomputeOrderPaymentTotals — which sums allocations in
        // preference to the payment amount — does not report a stale paid total
        // after a payment edit (#2455).
        const existingAllocations = await findWithDecryption(tx, SalesPaymentAllocation, { payment }, {}, { tenantId: payment.tenantId, organizationId: payment.organizationId })
        const paymentOrderId =
          (typeof payment.order === 'string' ? payment.order : payment.order?.id) ?? null
        const isDefaultAllocation = (allocation: SalesPaymentAllocation): boolean => {
          const allocationOrderId =
            typeof allocation.order === 'string' ? allocation.order : allocation.order?.id ?? null
          const allocationInvoiceId =
            typeof allocation.invoice === 'string' ? allocation.invoice : allocation.invoice?.id ?? null
          return allocationInvoiceId === null && allocationOrderId === paymentOrderId
        }
        if (existingAllocations.length === 1 && isDefaultAllocation(existingAllocations[0])) {
          const [allocation] = existingAllocations
          allocation.amount = toNumericString(payment.amount) ?? '0'
          allocation.currencyCode = payment.currencyCode
          if (currentOrder) {
            assertAllocationCurrencyMatches(allocation.currencyCode, currentOrder.currencyCode, translate)
          }
          assertPaymentAllocationsValid(
            [{ amount: allocation.amount, amountExact: allocation.amount, currencyCode: allocation.currencyCode }],
            exactAmountString(payment.amount, payment.amount) ?? '0',
            payment.currencyCode,
            translate,
          )
          tx.persist(allocation)
        } else {
          assertPaymentAllocationsValid(
            existingAllocations.map((allocation) => ({
              amount: allocation.amount,
              amountExact: allocation.amount,
              currencyCode: allocation.currencyCode,
            })),
            exactAmountString(payment.amount, payment.amount) ?? '0',
            payment.currencyCode,
            translate,
          )
          for (const allocation of existingAllocations) {
            const allocationOrderId =
              typeof allocation.order === 'string' ? allocation.order : allocation.order?.id ?? null
            const allocationInvoiceId =
              typeof allocation.invoice === 'string' ? allocation.invoice : allocation.invoice?.id ?? null
            if (allocationOrderId) {
              const order = allocationOrderId === currentOrder?.id
                ? currentOrder
                : assertFound(
                    await findOneWithDecryption(
                      tx,
                      SalesOrder,
                      { id: allocationOrderId },
                      {},
                      { tenantId: payment.tenantId, organizationId: payment.organizationId },
                    ),
                    'sales.payments.order_not_found',
                  )
              ensureSameScope(order, payment.organizationId, payment.tenantId)
              assertAllocationCurrencyMatches(allocation.currencyCode, order.currencyCode, translate)
            }
            if (allocationInvoiceId) {
              const invoice = assertFound(
                await findOneWithDecryption(
                  tx,
                  SalesInvoice,
                  { id: allocationInvoiceId },
                  {},
                  { tenantId: payment.tenantId, organizationId: payment.organizationId },
                ),
                'sales.payments.invoice_not_found',
              )
              ensureSameScope(invoice, payment.organizationId, payment.tenantId)
              assertAllocationCurrencyMatches(allocation.currencyCode, invoice.currencyCode, translate)
            }
          }
        }
      }
      const orderTotals = await recomputeLockedOrders(tx, lockedOrders)
      for (const { order, version } of orderVersions) {
        if (order.updatedAt.getTime() > version) continue
        await tx.nativeUpdate(SalesOrder, { id: order.id, ...scope }, {
          updatedAt: new Date(Math.max(Date.now(), version + 1)),
        })
      }
      return { lockedOrders, orderTotals }
    })
    if (statusTransition) await emitOrderLifecycleEventsForTransition(statusTransition)
    if (statusTransition && createdNotificationOrder) await notifyStaffOfCreatedOrder(ctx, createdNotificationOrder)
    await invalidateOrderCaches(ctx.container, lockedOrders.values(), ctx.auth?.tenantId ?? null)

    const nextOrderId = resolveRefId(payment.order)
    const totals = nextOrderId ? orderTotals.get(nextOrderId) : undefined

    const dataEngine = ctx.container.resolve('dataEngine') as DataEngine
    await emitCrudSideEffects({
      dataEngine,
      action: 'updated',
      entity: payment,
      identifiers: {
        id: payment.id,
        organizationId: payment.organizationId,
        tenantId: payment.tenantId,
      },
      indexer: { entityType: E.sales.sales_payment },
      events: paymentCrudEvents,
    })

    return { paymentId: payment.id, orderTotals: totals }
  },
  captureAfter: async (_input, result, ctx) => {
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const scope = ctx.auth?.tenantId ? { tenantId: ctx.auth.tenantId, organizationId: ctx.auth?.orgId ?? null } : undefined
    return result?.paymentId ? loadPaymentSnapshot(em, result.paymentId, scope) : null
  },
  buildLog: async ({ snapshots, result }) => {
    const { translate } = await resolveTranslations()
    const before = snapshots.before as PaymentSnapshot | undefined
    const after = snapshots.after as PaymentSnapshot | undefined
    return {
      actionLabel: translate('sales.audit.payments.update', 'Update payment'),
      resourceKind: 'sales.payment',
      resourceId: result.paymentId,
      parentResourceKind: 'sales.order',
      parentResourceId: after?.orderId ?? before?.orderId ?? null,
      tenantId: after?.tenantId ?? before?.tenantId ?? null,
      organizationId: after?.organizationId ?? before?.organizationId ?? null,
      snapshotBefore: before ?? null,
      snapshotAfter: after ?? null,
      payload: { undo: { before, after } satisfies PaymentUndoPayload },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<PaymentUndoPayload>(logEntry)
    const before = payload?.before
    if (!before) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const { lockedOrders } = await restorePaymentWithOrderProjections(em, before, {
      orderIds: [snapshotOrderIds(payload?.after)],
    })
    await invalidateOrderCaches(ctx.container, lockedOrders.values(), ctx.auth?.tenantId ?? null)
  },
}

const deletePaymentCommand: CommandHandler<
  { id: string; orderId?: string | null; organizationId: string; tenantId: string },
  { paymentId: string; orderTotals?: { paidTotalAmount: number; refundedTotalAmount: number; outstandingAmount: number } }
> = {
  id: 'sales.payments.delete',
  replayAuthorization: { features: ['sales.payments.manage'] },
  async prepare(rawInput, ctx) {
    const parsed = paymentUpdateSchema.parse(rawInput ?? {})
    if (!parsed.id) return {}
    const em = ctx.container.resolve('em') as EntityManager
    const scope = ctx.auth?.tenantId ? { tenantId: ctx.auth.tenantId, organizationId: ctx.auth?.orgId ?? null } : undefined
    const snapshot = await loadPaymentSnapshot(em, parsed.id, scope)
    if (snapshot) {
      ensureTenantScope(ctx, snapshot.tenantId, 'sales.payments.not_found')
      ensureOrganizationScope(ctx, snapshot.organizationId)
    }
    return snapshot ? { before: snapshot } : {}
  },
  async execute(rawInput, ctx) {
    const { id, tenantId, organizationId } = paymentUpdateSchema.parse(rawInput ?? {})
    if (!tenantId || !organizationId) throw forbidden()
    ensureTenantScope(ctx, tenantId)
    ensureOrganizationScope(ctx, organizationId)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const payment = assertFound(
      await findOneWithDecryption(
        em,
        SalesPayment,
        { id },
        { populate: ['order'] },
        { tenantId, organizationId },
      ),
      'sales.payments.not_found'
    )
    ensureSameScope(payment, organizationId, tenantId)
    const order = payment.order
    // Guard the parent order's aggregate version (Gap A): deleting a payment
    // recalculates the order totals, so a stale parent must 409 before mutating.
    await enforceSalesDocumentOptimisticLock(ctx, order, SALES_RESOURCE_KIND_ORDER)
    const scope: PaymentScope = { tenantId: payment.tenantId, organizationId: payment.organizationId }
    const primaryOrderId = resolveRefId(order)
    // Remove the allocations and the payment in one transaction so a failure
    // between the two deletes cannot leave orphaned allocations committed
    // without their payment (#2336).
    const { allocations, lockedOrders, orderTotals } = await em.transactional(async (tx) => {
      const lockedOrders = await lockPaymentOrders(tx, payment, [primaryOrderId], scope)
      if (payment.operationKey) await retirePaymentOperationKeys(tx, { ...scope, paymentIds: [payment.id] })
      const allocations = await findWithDecryption(tx, SalesPaymentAllocation, { payment }, {}, scope)
      await purgeRecordCustomFieldValues(
        tx,
        E.sales.sales_payment_allocation,
        allocations.map((allocation) => allocation.id),
        payment.tenantId,
      )
      allocations.forEach((allocation) => tx.remove(allocation))
      tx.remove(payment)
      const orderTotals = await recomputeLockedOrders(tx, lockedOrders)
      return { allocations, lockedOrders, orderTotals }
    })
    await invalidateOrderCaches(ctx.container, lockedOrders.values(), ctx.auth?.tenantId ?? null)
    const totals = (primaryOrderId ? orderTotals.get(primaryOrderId) : undefined) ?? orderTotals.values().next().value
    const dataEngine = ctx.container.resolve('dataEngine') as DataEngine
    await emitCrudSideEffects({
      dataEngine,
      action: 'deleted',
      entity: payment,
      identifiers: {
        id: payment.id,
        organizationId: payment.organizationId,
        tenantId: payment.tenantId,
      },
      indexer: { entityType: E.sales.sales_payment },
      events: paymentCrudEvents,
    })
    if (allocations.length) {
      await Promise.all(
        allocations.map((allocation) =>
          emitCrudSideEffects({
            dataEngine,
            action: 'deleted',
            entity: allocation,
            identifiers: {
              id: allocation.id,
              organizationId: allocation.organizationId ?? null,
              tenantId: allocation.tenantId ?? null,
            },
            indexer: { entityType: E.sales.sales_payment_allocation },
          })
        )
      )
    }
    return { paymentId: payment.id, orderTotals: totals }
  },
  buildLog: async ({ snapshots, result }) => {
    const { translate } = await resolveTranslations()
    const before = snapshots.before as PaymentSnapshot | undefined
    return {
      actionLabel: translate('sales.audit.payments.delete', 'Delete payment'),
      resourceKind: 'sales.payment',
      resourceId: result.paymentId,
      parentResourceKind: 'sales.order',
      parentResourceId: before?.orderId ?? null,
      tenantId: before?.tenantId ?? null,
      organizationId: before?.organizationId ?? null,
      snapshotBefore: before ?? null,
      payload: { undo: { before } satisfies PaymentUndoPayload },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<PaymentUndoPayload>(logEntry)
    const before = payload?.before
    if (!before) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const { lockedOrders } = await restorePaymentWithOrderProjections(em, before)
    await invalidateOrderCaches(ctx.container, lockedOrders.values(), ctx.auth?.tenantId ?? null)
  },
}

export const paymentCommands = [createPaymentCommand, updatePaymentCommand, deletePaymentCommand]

registerCommand(createPaymentCommand)
registerCommand(updatePaymentCommand)
registerCommand(deletePaymentCommand)
