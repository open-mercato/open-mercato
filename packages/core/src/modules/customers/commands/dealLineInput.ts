import { isDeepStrictEqual } from 'node:util'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import type { TranslateWithFallbackFn } from '@open-mercato/shared/lib/i18n/translate'
import {
  createMoney,
  resolveCurrency,
  restoreMoney,
  snapshotMoney,
  type Currency,
  type Money,
  type MoneyInput,
} from '@open-mercato/shared/lib/money'
import type { CustomerDeal, CustomerDealLineDiscountType } from '../data/entities'
import type { DealLineCreateInput, DealLineUpdateInput } from '../data/validators'
import { requireDealLineAccess } from '../lib/dealLineAccess'
import {
  calculateDealLineTotal,
  isDealCurrencyCode,
  normalizeDealCurrency,
  type DealLineDiscount,
} from '../lib/dealLineCalculator'
import { dealLineFieldError } from '../lib/dealLineErrors'
import { requireDealProductSource, type DealProductReference } from '../lib/dealLineSource'
import type { DealLineSnapshot, DealLineValues } from './dealLineRecords'

export type PreparedLineInput = {
  request?: Record<string, unknown>
  currency?: Currency | null
  failure?: unknown
}
type LineWrite =
  | { operation: 'create'; input: DealLineCreateInput }
  | { operation: 'update'; input: DealLineUpdateInput }
type LineAmounts = {
  quantity: string
  unitPrice: Money
  discountType: CustomerDealLineDiscountType
  discountPercent: string | null
  discountAmount: Money | null
}

function productReference(input: Partial<DealProductReference>, before?: Partial<DealProductReference> | null): DealProductReference {
  const { source = before?.source, productId = before?.productId, variantId = before?.variantId } = input
  return { source: source ?? null, productId: productId ?? null, variantId: variantId ?? null }
}

function canonicalRequest(input: DealLineCreateInput): Record<string, unknown> {
  return {
    dealId: input.dealId,
    expectedDealUpdatedAt: input.expectedDealUpdatedAt ? new Date(input.expectedDealUpdatedAt).toISOString() : null,
    name: input.name,
    sku: input.sku ?? null,
    quantity: input.quantity,
    unitPrice: input.unitPrice,
    discountType: input.discountType ?? 'none',
    discountPercent: input.discountPercent ?? null,
    discountAmount: input.discountAmount ?? null,
    valueMode: input.valueMode ?? null,
    position: input.position ?? null,
    ...productReference(input),
  }
}

async function loadCurrency(ctx: CommandRuntimeContext, deal: CustomerDeal, code: string): Promise<Currency | null> {
  try {
    return await resolveCurrency(ctx.container, { code, tenantId: deal.tenantId, organizationId: deal.organizationId })
  } catch (error) {
    if (error instanceof Error && error.name === 'CurrencyNotResolvedError' && error.cause === undefined) return null
    throw error
  }
}

export async function prepareLineInput(
  write: LineWrite,
  ctx: CommandRuntimeContext,
  em: EntityManager,
  translate: TranslateWithFallbackFn,
): Promise<PreparedLineInput> {
  const { input } = write
  const attachesSource = Boolean(input.source || input.productId || input.variantId)
  if (write.operation === 'update' && !attachesSource) return {}
  const { deal, line } = await requireDealLineAccess(em, ctx, {
    ...(write.operation === 'create' ? { dealId: write.input.dealId } : { id: write.input.id }), mode: 'manage',
  })
  const prepared: PreparedLineInput = write.operation === 'create' ? { request: canonicalRequest(write.input) } : {}
  const reference = productReference(input, line)
  try {
    if (write.operation === 'create') prepared.currency = await loadCurrency(ctx, deal, write.input.unitPrice.currencyCode)
    if (attachesSource && !isDeepStrictEqual(reference, productReference({}, line))) {
      await requireDealProductSource(ctx.container, translate, reference, {
        quantity: input.quantity ?? line?.quantity ?? '1',
        currency: normalizeDealCurrency(deal.valueCurrency),
      }, { tenantId: deal.tenantId, organizationId: deal.organizationId, userId: ctx.auth?.sub ?? null })
    }
  } catch (failure) {
    prepared.failure = failure
  }
  return prepared
}

function inputMoney(input: MoneyInput, currency: Currency, field: string, translate: TranslateWithFallbackFn): Money {
  if (input.currencyCode !== currency.code) throw dealLineFieldError(translate, 'currencyMismatch', field)
  return createMoney(input.amount, currency)
}

function lineDiscount(amounts: LineAmounts, translate: TranslateWithFallbackFn): DealLineDiscount {
  const { discountType, discountPercent, discountAmount } = amounts
  if (discountType !== 'percent' && discountPercent !== null) throw dealLineFieldError(translate, 'discountUnexpected', 'discountPercent')
  if (discountType !== 'fixed' && discountAmount !== null) throw dealLineFieldError(translate, 'discountUnexpected', 'discountAmount')
  if (discountType === 'none') return { type: 'none' }
  if (discountType === 'percent') {
    if (discountPercent === null) throw dealLineFieldError(translate, 'discountPercent', 'discountPercent')
    return { type: 'percent', percent: discountPercent }
  }
  if (discountAmount === null) throw dealLineFieldError(translate, 'discountAmount', 'discountAmount')
  return { type: 'fixed', amount: discountAmount }
}

function pricedValues(amounts: LineAmounts, translate: TranslateWithFallbackFn) {
  const total = calculateDealLineTotal(amounts.quantity, amounts.unitPrice, lineDiscount(amounts, translate))
  if ('reason' in total) throw dealLineFieldError(translate, total.reason, total.field)
  return {
    quantity: amounts.quantity,
    unitPrice: snapshotMoney(amounts.unitPrice),
    discountType: amounts.discountType,
    discountPercent: amounts.discountPercent,
    discountAmount: amounts.discountAmount ? snapshotMoney(amounts.discountAmount) : null,
    lineTotal: snapshotMoney(total.lineTotal),
  }
}

export function createdLineValues(
  input: DealLineCreateInput,
  deal: CustomerDeal,
  prepared: PreparedLineInput,
  translate: TranslateWithFallbackFn,
): Omit<DealLineValues, 'position'> {
  const dealCurrency = normalizeDealCurrency(deal.valueCurrency)
  if (!dealCurrency) throw dealLineFieldError(translate, 'currencyRequired', 'valueCurrency')
  if (!isDealCurrencyCode(dealCurrency)) throw dealLineFieldError(translate, 'currencyInvalid', 'valueCurrency')
  if (input.unitPrice.currencyCode !== dealCurrency) throw dealLineFieldError(translate, 'currencyMismatch', 'unitPrice')
  const { currency, failure } = prepared
  if (currency === null) throw dealLineFieldError(translate, 'currencyUnavailable', 'valueCurrency')
  if (failure || !currency) throw failure
  return {
    name: input.name,
    sku: input.sku ?? null,
    ...productReference(input),
    ...pricedValues({
      quantity: input.quantity,
      unitPrice: createMoney(input.unitPrice.amount, currency),
      discountType: input.discountType ?? 'none',
      discountPercent: input.discountPercent ?? null,
      discountAmount: input.discountAmount ? inputMoney(input.discountAmount, currency, 'discountAmount', translate) : null,
    }, translate),
  }
}

export function editedLineValues(
  before: DealLineSnapshot,
  input: DealLineUpdateInput,
  prepared: PreparedLineInput,
  translate: TranslateWithFallbackFn,
): DealLineValues {
  if (prepared.failure) throw prepared.failure
  const unitPrice = restoreMoney(before.unitPrice)
  const { currency } = unitPrice
  const discountType = input.discountType ?? before.discountType
  const { discountPercent, discountAmount } = input
  const storedPercent = discountType === 'percent' ? before.discountPercent ?? null : null
  const storedAmount = discountType === 'fixed' && before.discountAmount ? restoreMoney(before.discountAmount) : null
  return {
    name: input.name ?? before.name,
    sku: input.sku === undefined ? before.sku : input.sku,
    position: input.position ?? before.position,
    ...productReference(input, before),
    ...pricedValues({
      quantity: input.quantity ?? before.quantity,
      unitPrice: input.unitPrice ? inputMoney(input.unitPrice, currency, 'unitPrice', translate) : unitPrice,
      discountType,
      discountPercent: discountPercent === undefined ? storedPercent : discountPercent,
      discountAmount: discountAmount === undefined
        ? storedAmount
        : discountAmount && inputMoney(discountAmount, currency, 'discountAmount', translate),
    }, translate),
  }
}
