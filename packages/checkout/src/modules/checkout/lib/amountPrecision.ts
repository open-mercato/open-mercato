import {
  decimalsEqual,
  decimalToNumber,
  decimalToString,
  parseDecimal,
  resolveExactDecimal,
  roundDecimal,
} from '@open-mercato/shared/lib/decimal'
import { findCurrencyAmountPrecisionError, resolveCurrencyDecimalPlaces } from '@open-mercato/shared/lib/currencyPrecision'
import { formatLocaleDecimalInput } from '@open-mercato/shared/lib/number'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createFallbackTranslator } from '@open-mercato/shared/lib/i18n/translate'
import enDictionary from '@open-mercato/checkout/modules/checkout/i18n/en.json'

export const DEFAULT_CHECKOUT_DECIMAL_PLACES = 2

type CurrencyContainer = Parameters<typeof resolveCurrencyDecimalPlaces>[0]

type CheckoutAmountScope = {
  tenantId: string
  organizationId: string
}

type ConfiguredPriceListItem = {
  amount: number
  amountExact?: string | null
  currencyCode: string
}

export type CheckoutConfiguredAmounts = {
  fixedPriceAmount?: number | null
  fixedPriceAmountExact?: string | null
  fixedPriceOriginalAmount?: number | null
  fixedPriceOriginalAmountExact?: string | null
  fixedPriceCurrencyCode?: string | null
  customAmountMin?: number | null
  customAmountMinExact?: string | null
  customAmountMax?: number | null
  customAmountMaxExact?: string | null
  customAmountCurrencyCode?: string | null
  priceListItems?: ReadonlyArray<ConfiguredPriceListItem> | null
}

const CONFIGURED_MONEY_FIELDS = [
  { field: 'fixedPriceAmount', exactField: 'fixedPriceAmountExact', currencyField: 'fixedPriceCurrencyCode' },
  { field: 'fixedPriceOriginalAmount', exactField: 'fixedPriceOriginalAmountExact', currencyField: 'fixedPriceCurrencyCode' },
  { field: 'customAmountMin', exactField: 'customAmountMinExact', currencyField: 'customAmountCurrencyCode' },
  { field: 'customAmountMax', exactField: 'customAmountMaxExact', currencyField: 'customAmountCurrencyCode' },
] as const

export type CheckoutRoundedAmount = {
  field: string
  from: string
  to: string
  currencyCode: string | null
  decimalPlaces: number
}

function roundMoneyPair(
  legacy: unknown,
  exact: unknown,
  decimalPlaces: number,
): { amount: number; amountExact: string; from: string; changed: boolean } | null {
  const resolved = resolveExactDecimal(exact, legacy)
  if (resolved == null) return null
  const rounded = roundDecimal(resolved, decimalPlaces)
  const amountExact = decimalToString(rounded)
  return {
    amount: decimalToNumber(rounded),
    amountExact,
    from: resolved,
    changed: !decimalsEqual(resolved, rounded),
  }
}

/**
 * Rounds configured checkout amounts half-up to the currency's own decimals and
 * reports every field whose numeric value changed during rounding.
 */
export async function roundCheckoutConfiguredAmountsWithReport<T extends CheckoutConfiguredAmounts>(
  container: CurrencyContainer,
  scope: CheckoutAmountScope,
  values: T,
): Promise<{ values: T; roundedAmounts: CheckoutRoundedAmount[] }> {
  const decimalPlacesByCurrency: Record<string, number> = {}
  const resolveDecimalPlaces = async (code: string | null | undefined): Promise<number> => {
    const normalizedCode = code?.trim().toUpperCase() ?? ''
    if (!(normalizedCode in decimalPlacesByCurrency)) {
      const resolved = await resolveCurrencyDecimalPlaces(container, {
        code: normalizedCode,
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
      })
      decimalPlacesByCurrency[normalizedCode] = resolved ?? DEFAULT_CHECKOUT_DECIMAL_PLACES
    }
    return decimalPlacesByCurrency[normalizedCode]
  }

  const next: CheckoutConfiguredAmounts = { ...values }
  const roundedAmounts: CheckoutRoundedAmount[] = []
  for (const { field, exactField, currencyField } of CONFIGURED_MONEY_FIELDS) {
    if (values[field] === undefined && values[exactField] === undefined) continue
    const rawCurrency = values[currencyField]
    const decimalPlaces = await resolveDecimalPlaces(rawCurrency)
    const rounded = roundMoneyPair(values[field], values[exactField], decimalPlaces)
    next[field] = rounded?.amount ?? null
    next[exactField] = rounded?.amountExact ?? null
    if (rounded?.changed) {
      roundedAmounts.push({
        field,
        from: rounded.from,
        to: rounded.amountExact,
        currencyCode: rawCurrency?.trim().toUpperCase() || null,
        decimalPlaces,
      })
    }
  }

  if (Array.isArray(values.priceListItems)) {
    const items: ConfiguredPriceListItem[] = []
    for (let index = 0; index < values.priceListItems.length; index += 1) {
      const item = values.priceListItems[index]
      const decimalPlaces = await resolveDecimalPlaces(item.currencyCode)
      const rounded = roundMoneyPair(item.amount, item.amountExact, decimalPlaces)
      items.push(rounded ? { ...item, amount: rounded.amount, amountExact: rounded.amountExact } : item)
      if (rounded?.changed) {
        roundedAmounts.push({
          field: `priceListItems[${index}].amount`,
          from: rounded.from,
          to: rounded.amountExact,
          currencyCode: item.currencyCode?.trim().toUpperCase() || null,
          decimalPlaces,
        })
      }
    }
    next.priceListItems = items
  }

  return { values: next as T, roundedAmounts }
}

/**
 * Rounds configured checkout amounts (fixed price, original price, custom amount
 * bounds and price-list items) half-up to the currency's own decimals, keeping
 * each `<field>` number and `<field>Exact` string in sync. Fields absent from
 * `values` are left untouched.
 */
export async function roundCheckoutConfiguredAmounts<T extends CheckoutConfiguredAmounts>(
  container: CurrencyContainer,
  scope: CheckoutAmountScope,
  values: T,
): Promise<T> {
  const { values: rounded } = await roundCheckoutConfiguredAmountsWithReport(container, scope, values)
  return rounded
}

/** Exact decimal strings for the configured money columns of a template or link. */
export function toStoredCheckoutAmounts(values: CheckoutConfiguredAmounts) {
  return {
    fixedPriceAmount: resolveExactDecimal(values.fixedPriceAmountExact, values.fixedPriceAmount),
    fixedPriceOriginalAmount: resolveExactDecimal(values.fixedPriceOriginalAmountExact, values.fixedPriceOriginalAmount),
    customAmountMin: resolveExactDecimal(values.customAmountMinExact, values.customAmountMin),
    customAmountMax: resolveExactDecimal(values.customAmountMaxExact, values.customAmountMax),
  }
}

/**
 * Checks a checkout charge against the precision payment providers charge in
 * without rounding it first, so amounts finer than the currency allows (such as
 * `12.345` PLN, `10.005` USD, or `1500.5` JPY) are rejected before a reservation
 * or provider session instead of being silently rounded.
 */
export async function findCheckoutChargePrecisionError(
  container: CurrencyContainer,
  scope: CheckoutAmountScope,
  input: { amount: string | number | null | undefined; currencyCode: string | null | undefined },
): Promise<{ error: string } | null> {
  const resolved = parseDecimal(input.amount)
  if (!resolved || !input.currencyCode) return null
  const decimalPlaces = (await resolveCurrencyDecimalPlaces(container, {
    code: input.currencyCode,
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
  })) ?? DEFAULT_CHECKOUT_DECIMAL_PLACES
  const precisionError = findCurrencyAmountPrecisionError({
    amount: decimalToString(resolved),
    currencyCode: input.currencyCode,
    decimalPlaces,
  })
  if (!precisionError) return null
  let translate = createFallbackTranslator(enDictionary)
  let locale: string | undefined
  try {
    const resolvedTranslations = await resolveTranslations()
    translate = resolvedTranslations.translate
    locale = resolvedTranslations.locale
  } catch {
    translate = createFallbackTranslator(enDictionary)
  }
  const formattedAmount = locale
    ? formatLocaleDecimalInput(precisionError.amount, locale)
    : precisionError.amount
  return {
    error: translate(
      'checkout.errors.amountPrecisionExceeded',
      enDictionary['checkout.errors.amountPrecisionExceeded'],
      {
        ...precisionError,
        amount: formattedAmount,
      },
    ),
  }
}
