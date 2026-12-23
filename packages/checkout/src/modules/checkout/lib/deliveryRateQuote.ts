import type { EntityManager } from '@mikro-orm/postgresql'
import { z } from 'zod'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { isDecimalInput, isNegativeDecimal } from '@open-mercato/shared/lib/decimal'
import { tryResolve, type SoftResolver } from '@open-mercato/shared/lib/di/tryResolve'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createLogger } from '@open-mercato/shared/lib/logger'
import {
  createMoney,
  fitsCurrencyPrecision,
  isNegativeMoney,
  moneySnapshotSchema,
  resolveCurrency,
  restoreMoney,
  roundMoney,
  type Currency,
  type Money,
  type MoneySnapshot,
} from '@open-mercato/shared/lib/money'
import { getAllIntegrations } from '@open-mercato/shared/modules/integrations/types'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { CheckoutLink } from '../data/entities'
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

/** One quoted option: net `cost` as `Money` at the session currency's places, the label key untranslated. */
export type QuotedDeliveryOption = {
  deliveryMethodCode: string
  providerKey: string | null
  serviceCode: string | null
  label: string
  labelKey: string | null
  cost: Money
  estimatedDays: number | null
  source: DeliveryOptionSource
  taxRate: string | null
}

export type DeliveryQuoteSession = {
  id: string
  tenantId: string
  organizationId: string
  storeId: string | null
  linkId?: string | null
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
  resolveEnabledStates?(
    integrationIds: readonly string[],
    scope: { tenantId: string; organizationId: string },
  ): Promise<Map<string, boolean>>
}

type QuoteScope = { tenantId: string; organizationId: string }

const storeShippingSettingsSchema = z.object({
  shipping: z
    .object({
      flatRate: moneySnapshotSchema.nullable().optional(),
      taxRate: z.string().nullable().optional(),
    })
    .optional(),
})

type StoreShippingSettings = z.infer<typeof storeShippingSettingsSchema>['shipping']

type SessionShipping = {
  origin: 'store' | 'link'
  flatRate: MoneySnapshot | null
  taxRate: string | null
  label: string | null
}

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

function reportIntegrationStateFailure(error: unknown, integrationIds: string[], session: DeliveryQuoteSession): void {
  const integrationId = integrationIds.join(',')
  reportTelemetryError(error, {
    module: 'checkout',
    code: 'checkout.delivery_integration_state_failed',
    attributes: { integrationId, sessionId: session.id },
  })
  logger.warn('[internal] the shipping integration state could not be read; the provider is skipped', {
    err: error,
    integrationId,
    sessionId: session.id,
  })
}

async function readEnabledStates(
  stateService: IntegrationStateReader,
  integrationIds: string[],
  session: DeliveryQuoteSession,
  scope: QuoteScope,
): Promise<Map<string, boolean>> {
  if (typeof stateService.resolveEnabledStates === 'function') {
    try {
      return await stateService.resolveEnabledStates(integrationIds, scope)
    } catch (error) {
      reportIntegrationStateFailure(error, integrationIds, session)
      return new Map()
    }
  }
  const entries = await Promise.all(
    integrationIds.map(async (integrationId): Promise<[string, boolean]> => {
      try {
        return [integrationId, await stateService.isEnabled(integrationId, scope)]
      } catch (error) {
        reportIntegrationStateFailure(error, [integrationId], session)
        return [integrationId, false]
      }
    }),
  )
  return new Map(entries)
}

async function listEnabledShippingProviders(container: SoftResolver, session: DeliveryQuoteSession, scope: QuoteScope): Promise<string[]> {
  const stateService = tryResolve<IntegrationStateReader>(container, 'integrationStateService')
  if (!stateService || typeof stateService.isEnabled !== 'function') return []
  const candidates = getAllIntegrations().filter(
    (definition): definition is typeof definition & { providerKey: string } =>
      definition.hub === SHIPPING_CARRIERS_HUB && Boolean(definition.providerKey),
  )
  if (candidates.length === 0) return []
  const enabledById = await readEnabledStates(stateService, candidates.map((definition) => definition.id), session, scope)
  const providerKeys: string[] = []
  for (const definition of candidates) {
    if (enabledById.get(definition.id) === true && !providerKeys.includes(definition.providerKey)) {
      providerKeys.push(definition.providerKey)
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
    cost,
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

function readTaxRate(value: unknown): string | null {
  if (typeof value !== 'string' || !isDecimalInput(value) || isNegativeDecimal(value)) return null
  return value.trim()
}

function readSessionStoreShipping(session: DeliveryQuoteSession, storeContext: CheckoutStoreContext | null): SessionShipping {
  const none: SessionShipping = { origin: 'store', flatRate: null, taxRate: null, label: null }
  if (!session.storeId || !storeContext || storeContext.store?.id !== session.storeId) return none
  const parsed = storeShippingSettingsSchema.safeParse(storeContext.store.settings ?? {})
  if (!parsed.success) return none
  const shipping: StoreShippingSettings | null = parsed.data.shipping ?? null
  return { ...none, flatRate: shipping?.flatRate ?? null, taxRate: readTaxRate(shipping?.taxRate) }
}

async function readSessionLinkShipping(container: SoftResolver, session: DeliveryQuoteSession, linkId: string): Promise<SessionShipping> {
  const scope: QuoteScope = { tenantId: session.tenantId, organizationId: session.organizationId }
  const em = container.resolve('em') as EntityManager
  const link = await findOneWithDecryption(em, CheckoutLink, { id: linkId, ...scope, deletedAt: null }, undefined, scope)
  const flatRate = moneySnapshotSchema.safeParse(link?.flatRateShipping ? { ...link.flatRateShipping } : null)
  const label = link?.flatRateShippingLabel?.trim()
  return {
    origin: 'link',
    flatRate: flatRate.success ? flatRate.data : null,
    taxRate: readTaxRate(link?.flatRateShippingTaxRate),
    label: label ? label : null,
  }
}

function resolveFlatRateOption(shipping: SessionShipping, currency: Currency, session: DeliveryQuoteSession): QuotedDeliveryOption | null {
  const { flatRate, origin } = shipping
  if (!flatRate) return null
  if (flatRate.currencyCode !== currency.code) {
    logger.warn('[internal] the flat rate is in another currency than the session and is dropped', {
      flatRateOrigin: origin,
      flatRateCurrencyCode: flatRate.currencyCode,
      sessionCurrencyCode: currency.code,
      sessionId: session.id,
    })
    return null
  }
  const stored = restoreMoney(flatRate)
  if (isNegativeMoney(stored)) {
    logger.warn('[internal] the flat rate amount is negative and is dropped', { flatRateOrigin: origin, sessionId: session.id })
    return null
  }
  const cost = createMoney(stored.amount, currency)
  if (!fitsCurrencyPrecision(cost)) {
    logger.warn('[internal] the flat rate has more decimal places than its currency allows and is dropped', {
      flatRateOrigin: origin,
      currencyCode: currency.code,
      sessionId: session.id,
    })
    return null
  }
  return {
    deliveryMethodCode: CHECKOUT_FLAT_RATE_DELIVERY_METHOD_CODE,
    providerKey: null,
    serviceCode: null,
    label: shipping.label ?? CHECKOUT_FLAT_RATE_LABEL_KEY,
    labelKey: CHECKOUT_FLAT_RATE_LABEL_KEY,
    cost,
    estimatedDays: null,
    source: 'flat_rate',
    taxRate: shipping.taxRate,
  }
}

/** The buyer-facing label: a translation key is translated unless a merchant label replaced it. */
export function resolveDeliveryOptionLabel(
  option: Pick<QuotedDeliveryOption, 'label' | 'labelKey'>,
  translate: (key: string, fallback?: string) => string,
): string {
  return option.labelKey && option.label === option.labelKey ? translate(option.labelKey, option.labelKey) : option.label
}

/**
 * §5.3: carrier rates from the organization's enabled shipping integrations, quoted from the
 * primary warehouse to the shipping address with one default parcel; otherwise the flat rate of
 * the session's own store, or of its link for a link session (which never reads store settings;
 * the link's tax rate and label apply to every option). A rate or flat rate in another currency
 * is dropped, and one carrier's failure never fails the quote. Nothing left answers
 * `422 delivery_unavailable`.
 */
export async function computeDeliveryOptions(container: SoftResolver, input: DeliveryQuoteInput): Promise<QuotedDeliveryOption[]> {
  const { session, storeContext } = input
  const currency = await resolveSessionCurrency(container, session)
  const shipping = session.linkId
    ? await readSessionLinkShipping(container, session, session.linkId)
    : readSessionStoreShipping(session, storeContext)
  const carrierOptions = await quoteCarriers(container, session, currency, shipping.taxRate)
  if (carrierOptions.length > 0) return carrierOptions
  const flatRate = resolveFlatRateOption(shipping, currency, session)
  if (flatRate) return [flatRate]
  throw deliveryUnavailableError()
}
