"use client"

import { padDecimalPlaces, resolveCurrencyDisplayDecimalPlaces } from '@open-mercato/shared/lib/decimal'
import { resolveLocaleNumberSeparators } from '@open-mercato/shared/lib/number'
import type { ProductMediaItem } from './ProductMediaManager'
import { createLocalId, type PriceKindSummary, type TaxRateSummary } from './productForm'
import { validateCatalogPriceAmountInput } from '../../lib/priceValidation'
import {
  CATALOG_SKU_FORMAT_ERROR_KEY,
  CATALOG_SKU_FORMAT_FALLBACK,
  CATALOG_SKU_MAX_LENGTH,
  isCatalogSkuFormatValid,
  isUnchangedCatalogSku,
} from '../../data/types'

const DEFAULT_VARIANT_PRICE_FRACTION_DIGITS = 2

export type OptionDefinition = {
  id: string
  code: string
  label: string
  values: Array<{ id: string; label: string }>
}

export type VariantPriceDraft = {
  priceKindId: string
  priceId?: string
  amount: string
  currencyCode?: string | null
  displayMode: 'including-tax' | 'excluding-tax'
  /** The price row's version, for the per-price optimistic-lock check. */
  updatedAt?: string | null
}

export type VariantFormValues = {
  id?: string
  name: string
  sku: string
  barcode: string
  gtinType: string | null
  omnibusExempt: boolean | null
  hsCode: string
  isDefault: boolean
  isActive: boolean
  optionValues: Record<string, string>
  metadata?: Record<string, unknown> | null
  mediaDraftId: string
  mediaItems: ProductMediaItem[]
  defaultMediaId: string | null
  defaultMediaUrl: string
  prices: Record<string, VariantPriceDraft>
  taxRateId: string | null
  customFieldsetCode?: string | null
  updatedAt?: string | null
}

export const VARIANT_BASE_VALUES: VariantFormValues = {
  name: '',
  sku: '',
  barcode: '',
  gtinType: null,
  omnibusExempt: null,
  hsCode: '',
  isDefault: false,
  isActive: true,
  optionValues: {},
  metadata: {},
  mediaDraftId: '',
  mediaItems: [],
  defaultMediaId: null,
  defaultMediaUrl: '',
  prices: {},
  taxRateId: null,
  customFieldsetCode: null,
}

export const createVariantInitialValues = (): VariantFormValues => ({
  ...VARIANT_BASE_VALUES,
  mediaDraftId: createLocalId(),
})

export function normalizeOptionSchema(raw: unknown): OptionDefinition[] {
  if (!Array.isArray(raw)) return []
  return raw
    .map((entry) => normalizeOptionDefinition(entry))
    .filter((entry): entry is OptionDefinition => !!entry)
}

function normalizeOptionDefinition(entry: unknown): OptionDefinition | null {
  if (!entry || typeof entry !== 'object') return null
  const code = extractString((entry as any).code) || createLocalId()
  const label = extractString((entry as any).label) || code
  const values = Array.isArray((entry as any).values)
    ? (entry as any).values
        .map((value: any) => {
          const id = extractString(value?.id) || createLocalId()
          const valueLabel = extractString(value?.label) || id
          return { id, label: valueLabel }
        })
        .filter(
          (value: { id: string; label: string }): value is { id: string; label: string } =>
            value.label.length > 0,
        )
    : []
  return {
    id: extractString((entry as any).id) || createLocalId(),
    code,
    label,
    values,
  }
}

function extractString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

export function buildVariantMetadata(values: VariantFormValues): Record<string, unknown> {
  const metadata = typeof values.metadata === 'object' && values.metadata ? { ...values.metadata } : {}
  return metadata
}

export type VariantSkuValidationError = 'format' | 'maxLength'

export function validateVariantSkuInput(rawSku: string | null | undefined): VariantSkuValidationError | null {
  if (typeof rawSku !== 'string' || rawSku.length === 0) return null
  if (!isCatalogSkuFormatValid(rawSku)) return 'format'
  if (rawSku.trim().length > CATALOG_SKU_MAX_LENGTH) return 'maxLength'
  return null
}

export function resolveVariantSkuErrorMessage(
  error: VariantSkuValidationError,
  t: (key: string, fallback?: string, params?: Record<string, string | number>) => string,
): string {
  if (error === 'format') {
    return t(CATALOG_SKU_FORMAT_ERROR_KEY, CATALOG_SKU_FORMAT_FALLBACK)
  }
  return t(
    'catalog.products.validation.skuMaxLength',
    `SKU must be at most ${CATALOG_SKU_MAX_LENGTH} characters.`,
    { max: CATALOG_SKU_MAX_LENGTH },
  )
}

export function buildVariantSkuUpdateField(
  currentSku: string | null | undefined,
  initialSku: string | null | undefined,
): { sku?: string } {
  if (isUnchangedCatalogSku(currentSku, initialSku)) {
    return {}
  }
  const trimmed = typeof currentSku === 'string' ? currentSku.trim() : ''
  return trimmed.length ? { sku: trimmed } : {}
}

export function findInvalidVariantPriceKinds(
  priceKinds: PriceKindSummary[],
  priceDrafts: Record<string, VariantPriceDraft> | undefined,
): string[] {
  const invalid: string[] = []
  for (const kind of priceKinds) {
    const draft = priceDrafts?.[kind.id]
    const amount = typeof draft?.amount === 'string' ? draft.amount.trim() : ''
    if (!amount) continue
    if (resolveVariantPriceAmount(draft) === null) invalid.push(kind.id)
  }
  return invalid
}

export function resolveVariantPriceAmount(draft: VariantPriceDraft | null | undefined): string | null {
  const amount = typeof draft?.amount === 'string' ? draft.amount.trim() : ''
  if (!amount) return null
  const validation = validateCatalogPriceAmountInput(amount.replace(',', '.'))
  return validation.ok ? validation.exact : null
}

export function buildVariantPricePayloads({
  priceKinds,
  priceDrafts,
  productId,
  variantId,
  taxRates,
  taxRateId,
  productTaxRateId,
  productTaxRate,
}: {
  priceKinds: PriceKindSummary[]
  priceDrafts: Record<string, VariantPriceDraft>
  productId: string
  variantId: string
  taxRates: TaxRateSummary[]
  taxRateId: string | null
  productTaxRateId?: string | null
  productTaxRate?: number | null
}): Map<string, Record<string, unknown>> {
  const selectedTaxRate = taxRates.find((rate) => rate.id === taxRateId)
  const fallbackTaxRate = taxRates.find((rate) => rate.id === productTaxRateId)
  const taxRate = selectedTaxRate ?? fallbackTaxRate
  const payloads = new Map<string, Record<string, unknown>>()
  for (const kind of priceKinds) {
    const amount = resolveVariantPriceAmount(priceDrafts[kind.id])
    if (amount === null) continue
    const payload: Record<string, unknown> = {
      productId,
      variantId,
      priceKindId: kind.id,
      currencyCode: kind.currencyCode ?? undefined,
    }
    if (taxRate?.id) payload.taxRateId = taxRate.id
    else if (typeof productTaxRate === 'number' && Number.isFinite(productTaxRate)) payload.taxRate = productTaxRate
    if (kind.displayMode === 'including-tax') payload.unitPriceGross = amount
    else payload.unitPriceNet = amount
    payloads.set(kind.id, payload)
  }
  return payloads
}

function resolveVariantPriceFractionDigits(currencyCode?: string | null): number {
  const trimmed = typeof currencyCode === 'string' ? currencyCode.trim() : ''
  return resolveCurrencyDisplayDecimalPlaces(trimmed || null) ?? DEFAULT_VARIANT_PRICE_FRACTION_DIGITS
}

function formatCanonicalVariantPrice(
  canonical: string,
  currencyCode?: string | null,
  locale?: string,
): string {
  const padded = padDecimalPlaces(canonical, resolveVariantPriceFractionDigits(currencyCode))
  const { decimal } = resolveLocaleNumberSeparators(locale)
  return decimal === '.' ? padded : padded.replace('.', decimal)
}

export function formatVariantPricePlaceholder(
  currencyCode?: string | null,
  locale?: string,
): string {
  return formatCanonicalVariantPrice('0', currencyCode, locale)
}

export function formatVariantPriceDisplay(
  value: string,
  currencyCode?: string | null,
  locale?: string,
): string {
  const canonical = resolveVariantPriceAmount({
    priceKindId: '',
    amount: value,
    displayMode: 'excluding-tax',
  })
  return canonical === null ? value : formatCanonicalVariantPrice(canonical, currencyCode, locale)
}

export function mapPriceItemToDraft(
  item: Record<string, unknown>,
  kindDisplayModes: Map<string, 'including-tax' | 'excluding-tax'>,
): VariantPriceDraft | null {
  const kindId =
    typeof item.price_kind_id === 'string'
      ? item.price_kind_id
      : typeof item.priceKindId === 'string'
        ? item.priceKindId
        : null
  if (!kindId) return null
  const unitNet =
    typeof item.unit_price_net === 'string'
      ? item.unit_price_net
      : typeof item.unitPriceNet === 'string'
        ? item.unitPriceNet
        : null
  const unitGross =
    typeof item.unit_price_gross === 'string'
      ? item.unit_price_gross
      : typeof item.unitPriceGross === 'string'
        ? item.unitPriceGross
        : null
  const kindMode = kindDisplayModes.get(kindId) ?? (unitGross ? 'including-tax' : 'excluding-tax')
  const rawUpdatedAt = typeof item.updatedAt === 'string' ? item.updatedAt : item.updated_at
  const updatedAtMs = typeof rawUpdatedAt === 'string'
    ? Date.parse(rawUpdatedAt.trim().replace(' ', 'T').replace(/([+-]\d{2})$/, '$1:00'))
    : NaN
  return {
    priceKindId: kindId,
    priceId: typeof item.id === 'string' ? item.id : undefined,
    amount: kindMode === 'including-tax' ? (unitGross ?? unitNet ?? '') : (unitNet ?? unitGross ?? ''),
    currencyCode:
      typeof item.currency_code === 'string'
        ? item.currency_code
        : typeof item.currencyCode === 'string'
          ? item.currencyCode
          : null,
    displayMode: kindMode,
    updatedAt: Number.isFinite(updatedAtMs) ? new Date(updatedAtMs).toISOString() : null,
  }
}

function pickOptionalScopeString(item: Record<string, unknown>, snakeKey: string, camelKey: string): string | null {
  const value = item[snakeKey] ?? item[camelKey]
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length ? trimmed : null
}

function parsePriceTimestamp(value: unknown): number | null {
  if (value instanceof Date) {
    const time = value.getTime()
    return Number.isNaN(time) ? null : time
  }
  if (typeof value === 'string' && value.trim().length) {
    const time = Date.parse(value)
    return Number.isNaN(time) ? null : time
  }
  return null
}

/**
 * Mirrors the server's public Omnibus price eligibility on serialized `/api/catalog/prices` rows
 * so the single variant base-price input never displays or overwrites bulk or individualized rules.
 */
export function isPublicVariantPriceItem(item: Record<string, unknown>): boolean {
  if (
    pickOptionalScopeString(item, 'customer_id', 'customerId') ||
    pickOptionalScopeString(item, 'customer_group_id', 'customerGroupId') ||
    pickOptionalScopeString(item, 'user_id', 'userId') ||
    pickOptionalScopeString(item, 'user_group_id', 'userGroupId')
  ) {
    return false
  }
  const rawMinQuantity = item.min_quantity ?? item.minQuantity
  if (rawMinQuantity !== null && rawMinQuantity !== undefined && rawMinQuantity !== '') {
    const minQuantity = Number(rawMinQuantity)
    if (!Number.isFinite(minQuantity) || minQuantity > 1) return false
  }
  return true
}

function rankPublicVariantPriceItem(item: Record<string, unknown>, nowMs: number): [number, number, number] {
  const channelId = pickOptionalScopeString(item, 'channel_id', 'channelId')
  const offerId = pickOptionalScopeString(item, 'offer_id', 'offerId')
  const scopeRank = (channelId ? 1 : 0) + (offerId ? 2 : 0)
  const startsAt = parsePriceTimestamp(item.starts_at ?? item.startsAt)
  const endsAt = parsePriceTimestamp(item.ends_at ?? item.endsAt)
  const isActive = (startsAt === null || startsAt <= nowMs) && (endsAt === null || nowMs < endsAt)
  return [scopeRank, isActive ? 0 : 1, startsAt ?? 0]
}

function isPreferredVariantPriceRank(
  candidate: [number, number, number],
  current: [number, number, number],
): boolean {
  if (candidate[0] !== current[0]) return candidate[0] < current[0]
  if (candidate[1] !== current[1]) return candidate[1] < current[1]
  return candidate[2] >= current[2]
}

export function selectPublicVariantPriceDrafts(
  items: Array<Record<string, unknown>>,
  kindDisplayModes: Map<string, 'including-tax' | 'excluding-tax'>,
  now: Date = new Date(),
): Record<string, VariantPriceDraft> {
  const nowMs = now.getTime()
  const drafts: Record<string, VariantPriceDraft> = {}
  const ranks = new Map<string, [number, number, number]>()
  for (const item of items) {
    if (!isPublicVariantPriceItem(item)) continue
    const draft = mapPriceItemToDraft(item, kindDisplayModes)
    if (!draft) continue
    const candidateRank = rankPublicVariantPriceItem(item, nowMs)
    const currentRank = ranks.get(draft.priceKindId)
    if (!currentRank || isPreferredVariantPriceRank(candidateRank, currentRank)) {
      drafts[draft.priceKindId] = draft
      ranks.set(draft.priceKindId, candidateRank)
    }
  }
  return drafts
}
