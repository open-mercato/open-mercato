import type { EntityManager } from '@mikro-orm/postgresql'
import { decimalToString } from '@open-mercato/shared/lib/decimal'
import { moneyFromColumns, moneyToColumns } from '@open-mercato/shared/lib/db/moneyColumns'
import type { TranslateWithFallbackFn } from '@open-mercato/shared/lib/i18n/translate'
import { restoreMoney, serializeMoney, snapshotMoney, type MoneyInput, type MoneySnapshot } from '@open-mercato/shared/lib/money'
import type { CustomerDeal, CustomerDealValueMode } from '../data/entities'
import { DEAL_LINE_MAX_ACTIVE, fitsDealAmountDigits, normalizeDealCurrency } from '../lib/dealLineCalculator'
import { dealLineFieldError } from '../lib/dealLineErrors'
import type { CustomerKyselyDb } from '../lib/kysely'

export type DealValueState = {
  valueMode: CustomerDealValueMode
  valueAmount: string | null
  valueCurrency: string | null
  calculatedValue: MoneySnapshot | null
}

export type DealValueEnvelope = {
  valueMode: CustomerDealValueMode
  value: MoneyInput | null
  calculatedValue: MoneyInput | null
}

export type DealLineTotals = {
  count: number
  nextPosition: number
  total: MoneySnapshot | null
}

export const NO_DEAL_LINES: DealLineTotals = { count: 0, nextPosition: 0, total: null }

export type DealValueChange = {
  valueMode?: CustomerDealValueMode
  valueAmount?: string | null
  valueCurrency?: string | null
}

type DealValueFields = Pick<CustomerDeal, 'valueMode' | 'valueAmount' | 'valueCurrency' | 'calculatedValue'>

export function dealValueState(deal: DealValueFields): DealValueState {
  return {
    valueMode: deal.valueMode,
    valueAmount: deal.valueAmount == null ? null : decimalToString(deal.valueAmount),
    valueCurrency: deal.valueCurrency ?? null,
    calculatedValue: deal.calculatedValue ? snapshotMoney(moneyFromColumns(deal.calculatedValue)) : null,
  }
}

export function dealValueEnvelope(deal: DealValueFields): DealValueEnvelope {
  const { valueMode, valueAmount, calculatedValue } = dealValueState(deal)
  const currencyCode = normalizeDealCurrency(deal.valueCurrency)
  return {
    valueMode,
    value: valueAmount !== null && currencyCode ? { amount: valueAmount, currencyCode } : null,
    calculatedValue: calculatedValue ? serializeMoney(restoreMoney(calculatedValue)) : null,
  }
}

export async function loadDealLineTotals(
  em: EntityManager,
  deal: Pick<CustomerDeal, 'id' | 'tenantId' | 'organizationId'>,
): Promise<DealLineTotals> {
  const row = await em.getKysely<CustomerKyselyDb>()
    .selectFrom('customer_deal_line_items')
    .select(({ fn }) => [
      fn.countAll<string>().as('count'),
      fn.max('position').as('last_position'),
      fn.sum<string>('line_total_amount').as('total_amount'),
      fn.max('line_total_currency_code').as('currency_code'),
      fn.max('line_total_currency_decimal_places').as('currency_decimal_places'),
    ])
    .where('tenant_id', '=', deal.tenantId)
    .where('organization_id', '=', deal.organizationId)
    .where('deal_id', '=', deal.id)
    .where('deleted_at', 'is', null)
    .executeTakeFirstOrThrow()
  const count = Number(row.count)
  if (count === 0) return NO_DEAL_LINES
  return {
    count,
    nextPosition: Number(row.last_position) + 1,
    total: snapshotMoney(restoreMoney({
      amount: String(row.total_amount),
      currencyCode: String(row.currency_code),
      currencyDecimalPlaces: Number(row.currency_decimal_places),
    })),
  }
}

export function applyDealValue(
  deal: DealValueFields,
  totals: DealLineTotals,
  change: DealValueChange,
  translate: TranslateWithFallbackFn,
): void {
  if (totals.count > DEAL_LINE_MAX_ACTIVE) throw dealLineFieldError(translate, 'tooManyLines', 'name')
  if (totals.total && !fitsDealAmountDigits(totals.total.amount)) {
    throw dealLineFieldError(translate, 'totalTooLarge', 'unitPrice')
  }
  const valueMode = change.valueMode ?? (change.valueAmount === undefined ? deal.valueMode : 'manual')
  if (valueMode === 'line_items' && change.valueAmount !== undefined) {
    throw dealLineFieldError(translate, 'amountIsCalculated', 'valueAmount')
  }
  const valueCurrency = change.valueCurrency === undefined ? deal.valueCurrency ?? null : change.valueCurrency
  if (totals.total && normalizeDealCurrency(valueCurrency) !== totals.total.currencyCode) {
    throw dealLineFieldError(translate, 'currencyMismatch', 'valueCurrency')
  }
  deal.valueMode = valueMode
  deal.valueCurrency = valueCurrency
  deal.calculatedValue = restoredCalculatedValue(totals.total)
  if (valueMode === 'line_items') deal.valueAmount = totals.total?.amount ?? '0'
  else if (change.valueAmount !== undefined) deal.valueAmount = change.valueAmount
}

export function initialDealValue(change: DealValueChange, translate: TranslateWithFallbackFn): DealValueFields {
  const value: DealValueFields = { valueMode: 'manual', valueAmount: null, valueCurrency: null, calculatedValue: null }
  applyDealValue(value, NO_DEAL_LINES, change, translate)
  return value
}

export function restoredCalculatedValue(snapshot: MoneySnapshot | null | undefined) {
  return snapshot ? moneyToColumns(restoreMoney(snapshot)) : null
}

export function advanceDealVersion(deal: Pick<CustomerDeal, 'updatedAt'>): void {
  deal.updatedAt = new Date(Math.max(Date.now(), deal.updatedAt.getTime() + 1))
}
