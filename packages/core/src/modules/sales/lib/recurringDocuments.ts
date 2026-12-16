import type { EntityManager } from '@mikro-orm/postgresql'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { decimalToNumber, decimalToString, parseDecimal, toDecimal } from '@open-mercato/shared/lib/decimal'
import { SalesOrderAdjustment, SalesOrderLine, type SalesOrder } from '../data/entities'
import type { SalesCalculationService } from '../services/salesCalculationService'
import type {
  SalesAdjustmentDraft,
  SalesDocumentCalculationResult,
  SalesLineCalculationResult,
  SalesLineSnapshot,
} from './types'
import { mapOrderLineEntityToSnapshot } from './lineSnapshots'
import { cloneJson } from './json'
import { isExternalAmountsMode } from './calculations'
import { readPersistedHeaderTotals } from './externalAmounts'

type Resolver = { resolve: <T = unknown>(name: string) => T }

export type RecurringDocumentKind = 'invoice' | 'credit_memo'

export type RecurringDocumentLineInput = {
  orderLineId?: string
  lineNumber: number
  kind: SalesLineSnapshot['kind']
  serviceId: string | null
  name?: string
  description?: string
  quantity: string
  quantityUnit?: string
  normalizedQuantity?: string
  normalizedUnit: string | null
  uomSnapshot: Record<string, unknown> | null
  currencyCode: string
  unitPriceNet: string
  unitPriceGross: string
  discountAmount?: string
  discountPercent?: number
  taxRate: number
  taxAmount: string
  totalNetAmount: string
  totalGrossAmount: string
  metadata?: Record<string, unknown>
}

export type RecurringDocumentInput = {
  currencyCode: string
  lines: RecurringDocumentLineInput[]
  subtotalNetAmount: string
  subtotalGrossAmount: string
  discountTotalAmount: string
  taxTotalAmount: string
  grandTotalNetAmount: string
  grandTotalGrossAmount: string
}

const FULL_FACTOR = '1'

function scaleExact(value: string | null | undefined, factor: string): string | null {
  const parsed = parseDecimal(value)
  if (!parsed) return value ?? null
  return decimalToString(parsed.times(factor))
}

function scaleNumber(value: number | null | undefined, factor: string): number | null {
  if (value === null || value === undefined) return value ?? null
  return decimalToNumber(toDecimal(value).times(factor))
}

function isFullFactor(factor: string): boolean {
  return toDecimal(factor).eq(1)
}

/**
 * Scales one period's order line to a share of the period. Quantities and the stored
 * line-total amounts are multiplied by the factor; unit prices and rates stay as they are, so
 * the calculation service derives the prorated line from them.
 */
export function scaleLineSnapshot(line: SalesLineSnapshot, factor: string): SalesLineSnapshot {
  if (isFullFactor(factor)) return line
  return {
    ...line,
    quantity: scaleNumber(line.quantity, factor) ?? 0,
    normalizedQuantity: scaleNumber(line.normalizedQuantity, factor),
    discountAmount: line.discountAmountFromStoredRow ? scaleNumber(line.discountAmount, factor) : line.discountAmount,
    discountAmountExact: line.discountAmountFromStoredRow ? scaleExact(line.discountAmountExact, factor) : line.discountAmountExact,
    taxAmount: scaleNumber(line.taxAmount, factor),
    taxAmountExact: scaleExact(line.taxAmountExact, factor),
    totalNetAmount: scaleNumber(line.totalNetAmount, factor),
    totalNetAmountExact: scaleExact(line.totalNetAmountExact, factor),
    totalGrossAmount: scaleNumber(line.totalGrossAmount, factor),
    totalGrossAmountExact: scaleExact(line.totalGrossAmountExact, factor),
  }
}

/** Fixed order-level amounts (shipping, flat discounts, surcharges) scale with the period share; rates do not. */
export function scaleAdjustmentDraft(adjustment: SalesAdjustmentDraft, factor: string): SalesAdjustmentDraft {
  if (isFullFactor(factor)) return adjustment
  return {
    ...adjustment,
    amountNet: scaleNumber(adjustment.amountNet, factor),
    amountNetExact: scaleExact(adjustment.amountNetExact, factor),
    amountGross: scaleNumber(adjustment.amountGross, factor),
    amountGrossExact: scaleExact(adjustment.amountGrossExact, factor),
  }
}

function toNumeric(value: unknown): number | null {
  const parsed = parseDecimal(value)
  return parsed ? decimalToNumber(parsed) : null
}

function mapAdjustment(adjustment: SalesOrderAdjustment): SalesAdjustmentDraft {
  return {
    id: adjustment.id,
    scope: adjustment.scope ?? 'order',
    kind: adjustment.kind,
    code: adjustment.code ?? null,
    label: adjustment.label ?? null,
    calculatorKey: adjustment.calculatorKey ?? null,
    promotionId: adjustment.promotionId ?? null,
    rate: toNumeric(adjustment.rate),
    amountNet: toNumeric(adjustment.amountNet),
    amountNetExact: decimalToString(parseDecimal(adjustment.amountNet) ?? 0),
    amountGross: toNumeric(adjustment.amountGross),
    amountGrossExact: decimalToString(parseDecimal(adjustment.amountGross) ?? 0),
    currencyCode: adjustment.currencyCode ?? null,
    metadata: adjustment.metadata ? cloneJson(adjustment.metadata) : null,
    position: adjustment.position ?? 0,
  }
}

function amount(exact: string | null | undefined, legacy: number | null | undefined): string {
  const parsed = parseDecimal(exact) ?? parseDecimal(legacy)
  return parsed ? decimalToString(parsed.lt(0) ? parsed.neg() : parsed) : '0'
}

function mapLine(result: SalesLineCalculationResult, kind: RecurringDocumentKind, index: number): RecurringDocumentLineInput {
  const line = result.line
  const base: RecurringDocumentLineInput = {
    ...(line.id ? { orderLineId: line.id } : {}),
    lineNumber: line.lineNumber ?? index + 1,
    kind: line.kind ?? 'product',
    serviceId: line.serviceId ?? null,
    ...(line.name ? { name: line.name } : {}),
    ...(line.description ? { description: line.description } : {}),
    quantity: decimalToString(toDecimal(line.quantity ?? 0)),
    ...(line.quantityUnit ? { quantityUnit: line.quantityUnit } : {}),
    ...(line.normalizedQuantity !== null && line.normalizedQuantity !== undefined
      ? { normalizedQuantity: decimalToString(toDecimal(line.normalizedQuantity)) }
      : {}),
    normalizedUnit: line.normalizedUnit ?? null,
    uomSnapshot: line.uomSnapshot ? (cloneJson(line.uomSnapshot) as Record<string, unknown>) : null,
    currencyCode: line.currencyCode,
    unitPriceNet: amount(line.unitPriceNetExact, line.unitPriceNet),
    unitPriceGross: amount(line.unitPriceGrossExact, line.unitPriceGross),
    taxRate: line.taxRate ?? 0,
    taxAmount: amount(result.taxAmountExact, result.taxAmount),
    totalNetAmount: amount(result.netAmountExact, result.netAmount),
    totalGrossAmount: amount(result.grossAmountExact, result.grossAmount),
    ...(line.metadata ? { metadata: cloneJson(line.metadata) } : {}),
  }
  if (kind === 'invoice') {
    base.discountAmount = amount(result.discountAmountExact, result.discountAmount)
    if (line.discountPercent !== null && line.discountPercent !== undefined) base.discountPercent = line.discountPercent
  }
  return base
}

function mapTotals(calculation: SalesDocumentCalculationResult): Omit<RecurringDocumentInput, 'currencyCode' | 'lines'> {
  const totals = calculation.totals
  return {
    subtotalNetAmount: amount(totals.subtotalNetAmountExact, totals.subtotalNetAmount),
    subtotalGrossAmount: amount(totals.subtotalGrossAmountExact, totals.subtotalGrossAmount),
    discountTotalAmount: amount(totals.discountTotalAmountExact, totals.discountTotalAmount),
    taxTotalAmount: amount(totals.taxTotalAmountExact, totals.taxTotalAmount),
    grandTotalNetAmount: amount(totals.grandTotalNetAmountExact, totals.grandTotalNetAmount),
    grandTotalGrossAmount: amount(totals.grandTotalGrossAmountExact, totals.grandTotalGrossAmount),
  }
}

/**
 * Builds a recurring invoice or credit memo for `factor` of one period of the order (R2, R4, R9):
 * every order line and order-level adjustment, scaled to the factor, through
 * `salesCalculationService` with the document's own kind. An order whose header totals are
 * externally supplied keeps them for a whole period.
 */
export async function buildRecurringDocumentInput(params: {
  em: EntityManager
  container: Resolver
  order: SalesOrder
  factor?: string
  documentKind: RecurringDocumentKind
}): Promise<RecurringDocumentInput> {
  const { em, container, order, documentKind } = params
  const factor = params.factor ?? FULL_FACTOR
  const scope = { tenantId: order.tenantId, organizationId: order.organizationId }
  const [orderLines, adjustments] = await Promise.all([
    findWithDecryption(em, SalesOrderLine, { order: order.id, ...scope, deletedAt: null }, { orderBy: { lineNumber: 'asc' } }, scope),
    findWithDecryption(em, SalesOrderAdjustment, { order: order.id, ...scope, deletedAt: null }, { orderBy: { position: 'asc' } }, scope),
  ])
  const totalsMode = order.totalsMode ?? 'computed'
  const external = isExternalAmountsMode(totalsMode) && isFullFactor(factor)
  const calculationService = container.resolve<SalesCalculationService>('salesCalculationService')
  const calculation = await calculationService.calculateDocumentTotals({
    documentKind,
    lines: orderLines.map((line) => scaleLineSnapshot(mapOrderLineEntityToSnapshot(line), factor)),
    adjustments: adjustments.map((adjustment) => scaleAdjustmentDraft(mapAdjustment(adjustment), factor)),
    context: {
      tenantId: order.tenantId,
      organizationId: order.organizationId,
      currencyCode: order.currencyCode,
      metadata: {
        shippingMethod: order.shippingMethodSnapshot ? cloneJson(order.shippingMethodSnapshot as Record<string, unknown>) : null,
        paymentMethod: order.paymentMethodSnapshot ? cloneJson(order.paymentMethodSnapshot as Record<string, unknown>) : null,
      },
    },
    ...(external ? { totalsMode, suppliedTotals: readPersistedHeaderTotals(order) } : {}),
  })
  return {
    currencyCode: order.currencyCode,
    lines: calculation.lines.map((result, index) => mapLine(result, documentKind, index)),
    ...mapTotals(calculation),
  }
}
