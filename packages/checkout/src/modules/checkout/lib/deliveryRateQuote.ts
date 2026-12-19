import { z } from 'zod'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { isDecimalInput, isNegativeDecimal } from '@open-mercato/shared/lib/decimal'
import { tryResolve, type SoftResolver } from '@open-mercato/shared/lib/di/tryResolve'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { createMoney, fitsCurrencyPrecision, resolveCurrency, roundMoney, type Currency, type Money } from '@open-mercato/shared/lib/money'
import { getAllIntegrations } from '@open-mercato/shared/modules/integrations/types'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import type { CheckoutSessionAddress } from '../data/validators'
import type { CheckoutStoreContext } from './cartSessionConsistency'
import {
  CHECKOUT_DEFAULT_PACKAGE_HEIGHT_CM,
  CHECKOUT_DEFAULT_PACKAGE_LENGTH_CM,
  CHECKOUT_DEFAULT_PACKAGE_WEIGHT_KG,
  CHECKOUT_DEFAULT_PACKAGE_WIDTH_CM,
  CHECKOUT_FLAT_RATE_DELIVERY_METHOD_CODE,
} from './constants'
import { toCarrierAddress, type CarrierAddress } from './deliveryAddress'

const logger = createLogger('checkout')

const SHIPPING_CARRIERS_HUB = 'shipping_carriers'

export const CHECKOUT_FLAT_RATE_LABEL_KEY = 'checkout.delivery.flatRateLabel'

export type DeliveryOptionSource = 'carrier' | 'flat_rate'

/** One quoted option as the 5-minute cache keeps it: net `cost` at the currency's places, the label key untranslated. */
export type QuotedDeliveryOption = {
  deliveryMethodCode: string
  providerKey: string | null
  serviceCode: string | null
  label: string
  labelKey: string | null
  cost: string
  currencyCode: string
  estimatedDays: number | null
  source: DeliveryOptionSource
  taxRate: string | null
}

export type DeliveryQuoteSession = {
  id: string
  tenantId: string
  organizationId: string
  storeId: string | null
  currencyCode: string
  shippingAddress: CheckoutSessionAddress | null
}

export type DeliveryQuoteInput = {
  session: DeliveryQuoteSession
  storeContext: CheckoutStoreContext | null
}

type CarrierPackage = { weightKg: number; lengthCm: number; widthCm: number; heightCm: number }

type CarrierRate = {
  serviceCode: string
  serviceName: string
  amount: number
  currencyCode: string
  estimatedDays?: number
}

type ShippingCarrierRateService = {
  calculateRates(input: {
    providerKey: string
    origin: CarrierAddress
    destination: CarrierAddress
    packages: CarrierPackage[]
    organizationId: string
    tenantId: string
  }): Promise<CarrierRate[]>
}

type WarehouseLookupService = {
  getPrimaryWarehouseAddress(scope: { tenantId: string; organizationId: string }): Promise<{
    addressLine1: string
    city: string
    postalCode: string
    country: string
  } | null>
}

type IntegrationStateReader = {
  isEnabled(integrationId: string, scope: { tenantId: string; organizationId: string }): Promise<boolean>
}

type QuoteScope = { tenantId: string; organizationId: string }

const storeShippingSettingsSchema = z.object({
  shipping: z
    .object({
      flatRate: z.object({ amount: z.string(), currencyCode: z.string() }).nullable().optional(),
      taxRate: z.string().nullable().optional(),
    })
    .optional(),
})

type StoreShippingSettings = z.infer<typeof storeShippingSettingsSchema>['shipping']

export const CHECKOUT_DEFAULT_PACKAGES: readonly CarrierPackage[] = Object.freeze([
  Object.freeze({
    weightKg: CHECKOUT_DEFAULT_PACKAGE_WEIGHT_KG,
    lengthCm: CHECKOUT_DEFAULT_PACKAGE_LENGTH_CM,
    widthCm: CHECKOUT_DEFAULT_PACKAGE_WIDTH_CM,
    heightCm: CHECKOUT_DEFAULT_PACKAGE_HEIGHT_CM,
  }),
])

export function deliveryUnavailableError(): CrudHttpError {
  return new CrudHttpError(422, {
    error: '[internal] no delivery rate is available for this checkout session',
    code: 'delivery_unavailable',
  })
}

function toMoneyResolver(container: SoftResolver): { resolve<T = unknown>(name: string): T } {
  return {
    resolve<T = unknown>(name: string): T {
      return container.resolve(name) as T
    },
  }
}

async function resolveSessionCurrency(container: SoftResolver, session: DeliveryQuoteSession): Promise<Currency> {
  try {
    return await resolveCurrency(toMoneyResolver(container), {
      code: session.currencyCode,
      tenantId: session.tenantId,
      organizationId: session.organizationId,
    })
  } catch (error) {
    reportTelemetryError(error, {
      module: 'checkout',
      code: 'checkout.delivery_currency_unresolved',
      attributes: { sessionId: session.id, currencyCode: session.currencyCode },
    })
    throw deliveryUnavailableError()
  }
}

function formatCost(money: Money): string {
  return money.amount.toFixed(money.currency.decimalPlaces)
}

async function resolveOrigin(container: SoftResolver, session: DeliveryQuoteSession, scope: QuoteScope): Promise<CarrierAddress | null> {
  try {
    const lookup = tryResolve<WarehouseLookupService>(container, 'wmsWarehouseLookupService')
    if (!lookup || typeof lookup.getPrimaryWarehouseAddress !== 'function') return null
    const address = await lookup.getPrimaryWarehouseAddress(scope)
    return address ? toCarrierAddress(address) : null
  } catch (error) {
    reportTelemetryError(error, { module: 'checkout', code: 'checkout.delivery_origin_read_failed', attributes: { sessionId: session.id } })
    logger.warn('[internal] the primary warehouse address could not be read; carriers are not quoted', {
      err: error,
      sessionId: session.id,
    })
    return null
  }
}

async function listEnabledShippingProviders(container: SoftResolver, session: DeliveryQuoteSession, scope: QuoteScope): Promise<string[]> {
  const stateService = tryResolve<IntegrationStateReader>(container, 'integrationStateService')
  if (!stateService || typeof stateService.isEnabled !== 'function') return []
  const providerKeys: string[] = []
  for (const definition of getAllIntegrations()) {
    if (definition.hub !== SHIPPING_CARRIERS_HUB || !definition.providerKey) continue
    if (providerKeys.includes(definition.providerKey)) continue
    try {
      if (await stateService.isEnabled(definition.id, scope)) providerKeys.push(definition.providerKey)
    } catch (error) {
      reportTelemetryError(error, {
        module: 'checkout',
        code: 'checkout.delivery_integration_state_failed',
        attributes: { integrationId: definition.id, sessionId: session.id },
      })
      logger.warn('[internal] the shipping integration state could not be read; the provider is skipped', {
        err: error,
        integrationId: definition.id,
        sessionId: session.id,
      })
    }
  }
  return providerKeys
}

function toCarrierOption(
  providerKey: string,
  rate: CarrierRate,
  currency: Currency,
  taxRate: string | null,
  session: DeliveryQuoteSession,
): QuotedDeliveryOption | null {
  const rateCurrency = typeof rate.currencyCode === 'string' ? rate.currencyCode.trim().toUpperCase() : ''
  if (rateCurrency !== currency.code) {
    logger.warn('[internal] a carrier rate in another currency than the session is dropped', {
      providerKey,
      serviceCode: rate.serviceCode,
      rateCurrencyCode: rate.currencyCode,
      sessionCurrencyCode: currency.code,
      sessionId: session.id,
    })
    return null
  }
  if (typeof rate.amount !== 'number' || !Number.isFinite(rate.amount) || rate.amount < 0 || !rate.serviceCode) {
    logger.warn('[internal] a carrier rate without a usable amount or service code is dropped', {
      providerKey,
      serviceCode: rate.serviceCode,
      sessionId: session.id,
    })
    return null
  }
  const cost = roundMoney(createMoney(rate.amount, currency), { decimalPlaces: currency.decimalPlaces, mode: 'halfUp' })
  return {
    deliveryMethodCode: `${providerKey}:${rate.serviceCode}`,
    providerKey,
    serviceCode: rate.serviceCode,
    label: typeof rate.serviceName === 'string' && rate.serviceName.trim() ? rate.serviceName : rate.serviceCode,
    labelKey: null,
    cost: formatCost(cost),
    currencyCode: currency.code,
    estimatedDays: typeof rate.estimatedDays === 'number' && Number.isFinite(rate.estimatedDays) ? rate.estimatedDays : null,
    source: 'carrier',
    taxRate,
  }
}

async function quoteCarriers(
  container: SoftResolver,
  session: DeliveryQuoteSession,
  currency: Currency,
  taxRate: string | null,
): Promise<QuotedDeliveryOption[]> {
  const scope: QuoteScope = { tenantId: session.tenantId, organizationId: session.organizationId }
  const destination = toCarrierAddress(session.shippingAddress)
  if (!destination) return []
  const shippingCarrierService = tryResolve<ShippingCarrierRateService>(container, 'shippingCarrierService')
  if (!shippingCarrierService || typeof shippingCarrierService.calculateRates !== 'function') return []
  const origin = await resolveOrigin(container, session, scope)
  if (!origin) return []
  const providerKeys = await listEnabledShippingProviders(container, session, scope)
  const options: QuotedDeliveryOption[] = []
  for (const providerKey of providerKeys) {
    let rates: CarrierRate[]
    try {
      rates = await shippingCarrierService.calculateRates({
        providerKey,
        origin,
        destination,
        packages: CHECKOUT_DEFAULT_PACKAGES.map((entry) => ({ ...entry })),
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
      })
    } catch (error) {
      reportTelemetryError(error, {
        module: 'checkout',
        code: 'checkout.delivery_carrier_quote_failed',
        attributes: { providerKey, sessionId: session.id },
      })
      logger.warn('[internal] a shipping carrier rate quote failed; the other providers and the flat rate still apply', {
        err: error,
        providerKey,
        sessionId: session.id,
      })
      continue
    }
    for (const rate of Array.isArray(rates) ? rates : []) {
      const option = toCarrierOption(providerKey, rate, currency, taxRate, session)
      if (option) options.push(option)
    }
  }
  return options
}

function readSessionStoreShipping(session: DeliveryQuoteSession, storeContext: CheckoutStoreContext | null): StoreShippingSettings | null {
  if (!session.storeId || !storeContext || storeContext.store?.id !== session.storeId) return null
  const parsed = storeShippingSettingsSchema.safeParse(storeContext.store.settings ?? {})
  if (!parsed.success) return null
  return parsed.data.shipping ?? null
}

function readTaxRate(shipping: StoreShippingSettings | null): string | null {
  const value = shipping?.taxRate
  if (typeof value !== 'string' || !isDecimalInput(value) || isNegativeDecimal(value)) return null
  return value.trim()
}

function resolveFlatRateOption(
  shipping: StoreShippingSettings | null,
  currency: Currency,
  taxRate: string | null,
  session: DeliveryQuoteSession,
): QuotedDeliveryOption | null {
  const flatRate = shipping?.flatRate
  if (!flatRate) return null
  if (flatRate.currencyCode.trim().toUpperCase() !== currency.code) {
    logger.warn('[internal] the store flat rate is in another currency than the session and is dropped', {
      flatRateCurrencyCode: flatRate.currencyCode,
      sessionCurrencyCode: currency.code,
      sessionId: session.id,
    })
    return null
  }
  if (!isDecimalInput(flatRate.amount) || isNegativeDecimal(flatRate.amount)) {
    logger.warn('[internal] the store flat rate amount is not a non-negative decimal and is dropped', { sessionId: session.id })
    return null
  }
  const cost = createMoney(flatRate.amount, currency)
  if (!fitsCurrencyPrecision(cost)) {
    logger.warn('[internal] the store flat rate has more decimal places than its currency allows and is dropped', {
      currencyCode: currency.code,
      sessionId: session.id,
    })
    return null
  }
  return {
    deliveryMethodCode: CHECKOUT_FLAT_RATE_DELIVERY_METHOD_CODE,
    providerKey: null,
    serviceCode: null,
    label: CHECKOUT_FLAT_RATE_LABEL_KEY,
    labelKey: CHECKOUT_FLAT_RATE_LABEL_KEY,
    cost: formatCost(cost),
    currencyCode: currency.code,
    estimatedDays: null,
    source: 'flat_rate',
    taxRate,
  }
}

/**
 * §5.3: carrier rates from the organization's enabled shipping integrations, quoted from the
 * primary warehouse to the shipping address with one default parcel; otherwise the store flat
 * rate of the session's own store. A rate or flat rate in another currency is dropped, and one
 * carrier's failure never fails the quote. Nothing left answers `422 delivery_unavailable`.
 */
export async function computeDeliveryOptions(container: SoftResolver, input: DeliveryQuoteInput): Promise<QuotedDeliveryOption[]> {
  const { session, storeContext } = input
  const currency = await resolveSessionCurrency(container, session)
  const shipping = readSessionStoreShipping(session, storeContext)
  const taxRate = readTaxRate(shipping)
  const carrierOptions = await quoteCarriers(container, session, currency, taxRate)
  if (carrierOptions.length > 0) return carrierOptions
  const flatRate = resolveFlatRateOption(shipping, currency, taxRate, session)
  if (flatRate) return [flatRate]
  throw deliveryUnavailableError()
}
