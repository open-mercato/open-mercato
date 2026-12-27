import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createHmac, timingSafeEqual } from 'crypto'
import bcrypt from 'bcryptjs'
import { slugify } from '@open-mercato/shared/lib/slugify'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import {
  decimalToNumber,
  decimalToString,
  parseDecimal,
  resolveExactDecimal,
  withExactAmounts,
  type WithExactAmounts,
} from '@open-mercato/shared/lib/decimal'
import { normalizeCustomFieldResponse } from '@open-mercato/shared/lib/custom-fields/normalize'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { parseDecryptedFieldValue } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import type { EntityManager } from '@mikro-orm/postgresql'
import { getPaymentGatewayDescriptor } from '@open-mercato/shared/modules/payment_gateways/types'
import { moneyFromColumns, moneyToColumns, type MoneyColumns } from '@open-mercato/shared/lib/db/moneyColumns'
import {
  CurrencyNotResolvedError,
  fitsCurrencyPrecision,
  InvalidMoneyInputError,
  resolveMoney,
  serializeMoney,
  type MoneyInput,
} from '@open-mercato/shared/lib/money'
import { CheckoutLink, CheckoutLinkSlugOwner, CheckoutLinkTemplate, CheckoutTransaction } from '../data/entities'
import { buildCheckoutAttachmentPreviewUrl, normalizeOptionalString } from './client-utils'
import {
  assertExactCustomAmountRange,
  type CreateLinkInput,
  type CreateTemplateInput,
  type PublicSubmitInput,
  type UpdateLinkInput,
  type UpdateTemplateInput,
} from '../data/validators'
import { CHECKOUT_PASSWORD_COOKIE, CHECKOUT_TERMINAL_STATUSES } from './constants'
export {
  getCheckoutCustomerFieldSemanticType,
  isValidCheckoutEmail,
  isValidCheckoutPhone,
  validateCheckoutCustomerData,
} from './customerDataValidation'

export type CheckoutScope = {
  organizationId: string
  tenantId: string
}

export type CheckoutLinkStatus = 'draft' | 'active' | 'inactive'

export const CHECKOUT_MONEY_FIELDS = [
  'fixedPriceAmount',
  'fixedPriceOriginalAmount',
  'customAmountMin',
  'customAmountMax',
  'amount',
] as const

export type CheckoutMoneyField = (typeof CHECKOUT_MONEY_FIELDS)[number]

export type CheckoutPayloadWithCustomFields<TInput> = {
  parsed: WithExactAmounts<TInput, CheckoutMoneyField>
  customFields: Record<string, unknown>
}

type TemplateOrLinkInput =
  | CreateTemplateInput
  | UpdateTemplateInput
  | CreateLinkInput
  | UpdateLinkInput

type TemplateOrLinkMutationInput = Omit<CreateLinkInput, 'password'> & {
  password?: string | null
  fixedPriceAmountExact?: string | null
  fixedPriceOriginalAmountExact?: string | null
  customAmountMinExact?: string | null
  customAmountMaxExact?: string | null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function isCheckoutLinkRecord(record: CheckoutLinkTemplate | CheckoutLink): record is CheckoutLink {
  return typeof (record as { slug?: unknown }).slug === 'string'
}

function normalizeMaybeStringifiedJsonObject(value: unknown): Record<string, unknown> {
  if (isRecord(value)) return value
  if (typeof value !== 'string') return {}

  const parsed = parseDecryptedFieldValue(value)
  return isRecord(parsed) ? parsed : {}
}

export function pickExplicitParsedOverrides<TInput extends Record<string, unknown>>(
  rawInput: unknown,
  parsed: TInput,
): Partial<TInput> {
  if (!isRecord(rawInput)) return {}

  const overrides: Partial<TInput> = {}
  for (const key of Object.keys(parsed) as Array<keyof TInput & string>) {
    const sourceKey = key.endsWith('Exact') ? key.slice(0, -'Exact'.length) : key
    if (!Object.prototype.hasOwnProperty.call(rawInput, key) && !Object.prototype.hasOwnProperty.call(rawInput, sourceKey)) continue
    overrides[key] = parsed[key]
  }

  return overrides
}

export function requireCheckoutScope(input: { auth?: { orgId?: string | null; tenantId?: string | null } | null }): CheckoutScope {
  const organizationId = input.auth?.orgId ?? null
  const tenantId = input.auth?.tenantId ?? null
  if (!organizationId || !tenantId) {
    throw new CrudHttpError(401, { error: 'Unauthorized' })
  }
  return { organizationId, tenantId }
}

export function parseCheckoutInput<TInput>(raw: unknown, parser: (value: unknown) => TInput): CheckoutPayloadWithCustomFields<TInput> {
  const source = isRecord(raw) ? { ...raw } : {}
  const customFields = isRecord(source.customFields) ? source.customFields : {}
  delete source.customFields
  const parsed = withExactAmounts(parser(source) as TInput & object, source, CHECKOUT_MONEY_FIELDS)
  const items = (parsed as { priceListItems?: unknown }).priceListItems
  if (Array.isArray(items)) {
    const rawItems = Array.isArray(source.priceListItems) ? source.priceListItems : []
    ;(parsed as { priceListItems?: unknown }).priceListItems = items.map((item, index) =>
      isRecord(item) ? withExactAmounts(item, rawItems[index], ['amount'] as const) : item,
    )
  }
  assertExactCustomAmountRange(parsed)
  return { parsed, customFields }
}

export function resolveLoadedCheckoutCustomFields(
  values: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  return normalizeCustomFieldResponse(values) ?? {}
}

export function toIsoString(value: unknown): string | null {
  if (!value) return null
  if (value instanceof Date) return value.toISOString()
  const parsed = new Date(value as string | number)
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString()
}

export function toMoneyNumber(value: string | number | null | undefined): number | null {
  if (value == null) return null
  const numeric = Number(value)
  return Number.isFinite(numeric) ? numeric : null
}

/** Exact decimal string for a money column (no rounding, no padding), or `null`. */
export function toMoneyString(value: string | number | null | undefined): string | null {
  const parsed = parseDecimal(value)
  return parsed ? decimalToString(parsed) : null
}

export { normalizeOptionalString, buildCheckoutAttachmentPreviewUrl, buildCheckoutPublicLogoUrl } from './client-utils'

function normalizeJsonRecord(value: unknown): Record<string, unknown> {
  if (!value) return {}
  if (typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>
  if (typeof value !== 'string') return {}
  try {
    const parsed = JSON.parse(value)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {}
  } catch {
    return {}
  }
}

export function deriveConfiguredCurrencies(input: TemplateOrLinkInput): string[] {
  const currencies = new Set<string>()
  if (input.flatRateShipping) currencies.add(input.flatRateShipping.currencyCode)
  if (input.checkoutType === 'simple_checkout') return Array.from(currencies)
  if (input.pricingMode === 'fixed' && input.fixedPriceCurrencyCode) currencies.add(input.fixedPriceCurrencyCode)
  if (input.pricingMode === 'custom_amount' && input.customAmountCurrencyCode) currencies.add(input.customAmountCurrencyCode)
  if (input.pricingMode === 'price_list') {
    for (const item of input.priceListItems ?? []) currencies.add(item.currencyCode)
  }
  return Array.from(currencies)
}

export function serializeFlatRateShipping(columns: MoneyColumns | null | undefined): MoneyInput | null {
  return columns ? serializeMoney(moneyFromColumns(columns)) : null
}

type MoneyContainer = Parameters<typeof resolveMoney>[0]

/**
 * Resolves the link flat rate against the organization's currencies; `undefined` means
 * the field was not sent. An unknown or inactive currency, or more decimals than the
 * currency allows, answers 400.
 */
export async function resolveFlatRateShipping(
  container: MoneyContainer,
  scope: CheckoutScope,
  input: MoneyInput | null | undefined,
): Promise<MoneyColumns | null | undefined> {
  return resolveMoneyColumnsInput(container, scope, input, {
    field: 'flatRateShipping',
    message: 'checkout.validation.flatRateShipping.invalid',
  })
}

export async function resolveMoneyColumnsInput(
  container: MoneyContainer,
  scope: CheckoutScope,
  input: MoneyInput | null | undefined,
  fieldError: { field: string; message: string },
): Promise<MoneyColumns | null | undefined> {
  if (input === undefined || input === null) return input
  const invalid = async () => {
    const { translate } = await resolveTranslations()
    return new CrudHttpError(400, {
      error: translate('checkout.validation.failed', 'Validation failed'),
      fieldErrors: { [fieldError.field]: fieldError.message },
    })
  }
  let money
  try {
    money = await resolveMoney(container, scope, input)
  } catch (error) {
    if (error instanceof CurrencyNotResolvedError || error instanceof InvalidMoneyInputError) throw await invalid()
    throw error
  }
  if (!fitsCurrencyPrecision(money)) throw await invalid()
  return moneyToColumns(money)
}

export function toTemplateOrLinkMutationInput(
  record: CheckoutLinkTemplate | CheckoutLink,
  overrides: Partial<TemplateOrLinkMutationInput> = {},
): TemplateOrLinkMutationInput {
  return {
    name: record.name,
    title: record.title ?? null,
    subtitle: record.subtitle ?? null,
    description: record.description ?? null,
    logoAttachmentId: record.logoAttachmentId ?? null,
    logoUrl: record.logoUrl ?? null,
    primaryColor: record.primaryColor ?? null,
    secondaryColor: record.secondaryColor ?? null,
    backgroundColor: record.backgroundColor ?? null,
    themeMode: record.themeMode,
    pricingMode: record.pricingMode,
    fixedPriceAmount: toMoneyNumber(record.fixedPriceAmount),
    fixedPriceAmountExact: toMoneyString(record.fixedPriceAmount),
    fixedPriceCurrencyCode: record.fixedPriceCurrencyCode ?? null,
    fixedPriceIncludesTax: record.fixedPriceIncludesTax,
    fixedPriceOriginalAmount: toMoneyNumber(record.fixedPriceOriginalAmount),
    fixedPriceOriginalAmountExact: toMoneyString(record.fixedPriceOriginalAmount),
    customAmountMin: toMoneyNumber(record.customAmountMin),
    customAmountMinExact: toMoneyString(record.customAmountMin),
    customAmountMax: toMoneyNumber(record.customAmountMax),
    customAmountMaxExact: toMoneyString(record.customAmountMax),
    customAmountCurrencyCode: record.customAmountCurrencyCode ?? null,
    priceListItems: record.priceListItems ?? null,
    gatewayProviderKey: record.gatewayProviderKey ?? '',
    gatewaySettings: normalizeJsonRecord(record.gatewaySettings),
    customFieldsetCode: record.customFieldsetCode ?? null,
    collectCustomerDetails: record.collectCustomerDetails,
    customerFieldsSchema: (record.customerFieldsSchema ?? []) as CreateTemplateInput['customerFieldsSchema'],
    legalDocuments: (record.legalDocuments ?? undefined) as CreateTemplateInput['legalDocuments'],
    displayCustomFieldsOnPage: record.displayCustomFieldsOnPage,
    successTitle: record.successTitle ?? null,
    successMessage: record.successMessage ?? null,
    cancelTitle: record.cancelTitle ?? null,
    cancelMessage: record.cancelMessage ?? null,
    errorTitle: record.errorTitle ?? null,
    errorMessage: record.errorMessage ?? null,
    successEmailSubject: record.successEmailSubject ?? null,
    successEmailBody: record.successEmailBody ?? null,
    sendSuccessEmail: record.sendSuccessEmail,
    errorEmailSubject: record.errorEmailSubject ?? null,
    errorEmailBody: record.errorEmailBody ?? null,
    sendErrorEmail: record.sendErrorEmail,
    startEmailSubject: record.startEmailSubject ?? null,
    startEmailBody: record.startEmailBody ?? null,
    sendStartEmail: record.sendStartEmail,
    password: undefined,
    maxCompletions: record.maxCompletions ?? null,
    status: record.status,
    checkoutType: record.checkoutType,
    salesChannelId: record.salesChannelId ?? null,
    flatRateShipping: serializeFlatRateShipping(record.flatRateShipping),
    flatRateShippingLabel: record.flatRateShippingLabel ?? null,
    flatRateShippingTaxRate: toMoneyString(record.flatRateShippingTaxRate),
    ...(isCheckoutLinkRecord(record) ? { slug: record.slug, templateId: record.templateId ?? null } : {}),
    ...overrides,
  }
}

export function validateDescriptorCurrencies(providerKey: string | null | undefined, currencies: string[]): void {
  if (!providerKey || currencies.length === 0) return
  const descriptor = getPaymentGatewayDescriptor(providerKey)
  const supported = descriptor?.sessionConfig?.supportedCurrencies
  if (!descriptor || !supported || supported === '*') return
  const unsupported = currencies.filter((currency) => !supported.includes(currency))
  if (unsupported.length > 0) {
    throw new CrudHttpError(422, {
      error: `Unsupported currency for provider ${providerKey}: ${unsupported.join(', ')}`,
    })
  }
}

/**
 * Generates a unique checkout link slug.
 *
 * Public checkout routes resolve slugs globally. A retired slug can be reused by its
 * owning organization, and an existing live link can keep its slug when edited.
 */
export async function ensureUniqueSlug(
  em: EntityManager,
  scope: CheckoutScope,
  requestedSlug: string | null | undefined,
  fallbackText: string,
  excludeId?: string | null,
): Promise<string> {
  const base = slugify(requestedSlug || fallbackText || 'pay-link') || 'pay-link'
  const batchSize = 32
  for (let firstSuffix = 1; ; firstSuffix += batchSize) {
    const candidates = Array.from({ length: batchSize }, (_, offset) => {
      const suffix = firstSuffix + offset
      return suffix === 1 ? base : `${base}-${suffix}`
    })
    const liveLinks = await findWithDecryption(em, CheckoutLink, {
      slug: { $in: candidates },
      deletedAt: null,
    }, { fields: ['id', 'slug', 'tenantId', 'organizationId'] }, scope)
    const liveBySlug = new Map(liveLinks.map((link) => [link.slug, link]))
    const retiredCandidates = candidates.filter((slug) => !liveBySlug.has(slug))
    const owners = retiredCandidates.length === 0 ? [] : await findWithDecryption(em, CheckoutLinkSlugOwner, {
      slug: { $in: retiredCandidates },
    }, { fields: ['slug', 'tenantId', 'organizationId'] }, scope)
    const ownerBySlug = new Map(owners.map((owner) => [owner.slug, owner]))

    for (const candidate of candidates) {
      const liveLink = liveBySlug.get(candidate)
      if (liveLink) {
        if (liveLink.id === excludeId && liveLink.tenantId === scope.tenantId && liveLink.organizationId === scope.organizationId) {
          return candidate
        }
        continue
      }
      const owner = ownerBySlug.get(candidate)
      if (!owner || (owner.tenantId === scope.tenantId && owner.organizationId === scope.organizationId)) {
        return candidate
      }
    }
  }
}

export async function hashCheckoutPassword(password: string | null | undefined): Promise<string | null> {
  const normalized = normalizeOptionalString(password)
  if (!normalized) return null
  return bcrypt.hash(normalized, 10)
}

export async function verifyCheckoutPassword(password: string, passwordHash: string | null | undefined): Promise<boolean> {
  if (!passwordHash) return false
  return bcrypt.compare(password, passwordHash)
}

function getCheckoutAccessTokenSecret(): string {
  const secret = process.env.AUTH_SECRET
    || process.env.NEXTAUTH_SECRET
    || process.env.JWT_SECRET
    || process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY
  if (!secret) {
    throw new Error(
      'Checkout password sessions require AUTH_SECRET, NEXTAUTH_SECRET, JWT_SECRET, or TENANT_DATA_ENCRYPTION_FALLBACK_KEY',
    )
  }
  return secret
}

function normalizeCheckoutAccessSessionVersion(value: Date | string | null | undefined): string | null {
  if (!value) return null
  return value instanceof Date ? value.toISOString() : value
}

// Derive a non-reversible cookie-safe representation of `sessionVersion`
// so the embedded payload never exposes the raw input (typically the
// checkout link's bcrypt passwordHash — see #2675). The HMAC keeps
// rotation semantics intact: any change to the input produces a fresh
// digest, invalidating outstanding cookies.
function deriveCheckoutAccessSessionVersion(value: Date | string | null | undefined): string | null {
  const normalized = normalizeCheckoutAccessSessionVersion(value)
  if (normalized == null) return null
  return createHmac('sha256', getCheckoutAccessTokenSecret()).update(normalized).digest('base64url')
}

export function signCheckoutAccessToken(
  slug: string,
  options?: { linkId?: string | null; sessionVersion?: Date | string | null },
): string {
  const payload = Buffer.from(JSON.stringify({
    slug,
    linkId: options?.linkId ?? null,
    sessionVersion: deriveCheckoutAccessSessionVersion(options?.sessionVersion),
    exp: Date.now() + (60 * 60 * 1000),
  }), 'utf-8').toString('base64url')
  const signature = createHmac('sha256', getCheckoutAccessTokenSecret()).update(payload).digest('base64url')
  return `${payload}.${signature}`
}

export function readCheckoutAccessCookie(request: Request): string | null {
  const cookieHeader = request.headers.get('cookie') ?? ''
  const match = cookieHeader.match(new RegExp(`(?:^|;\\s*)${CHECKOUT_PASSWORD_COOKIE}=([^;]+)`))
  if (!match?.[1]) return null
  try {
    return decodeURIComponent(match[1])
  } catch {
    return match[1]
  }
}

export function verifyCheckoutAccessToken(
  token: string | null | undefined,
  slug: string,
  options?: { linkId?: string | null; sessionVersion?: Date | string | null },
): boolean {
  if (!token) return false
  const [payload, signature] = token.split('.')
  if (!payload || !signature) return false
  const expected = createHmac('sha256', getCheckoutAccessTokenSecret()).update(payload).digest()
  const actual = Buffer.from(signature, 'base64url')
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return false
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf-8')) as {
      slug?: string
      linkId?: string | null
      sessionVersion?: string | null
      exp?: number
    }
    if (parsed.slug !== slug || typeof parsed.exp !== 'number' || parsed.exp <= Date.now()) return false
    if (options?.linkId && parsed.linkId !== options.linkId) return false
    if (options?.sessionVersion) {
      return parsed.sessionVersion === deriveCheckoutAccessSessionVersion(options.sessionVersion)
    }
    return true
  } catch {
    return false
  }
}

export function mapGatewayStatusToCheckoutStatus(status: string | null | undefined): CheckoutTransaction['status'] {
  if (status === 'captured' || status === 'authorized') return 'completed'
  if (status === 'cancelled' || status === 'refunded') return 'cancelled'
  if (status === 'expired') return 'expired'
  if (status === 'failed') return 'failed'
  return 'processing'
}

export function isTerminalCheckoutStatus(status: string | null | undefined): boolean {
  return typeof status === 'string' && CHECKOUT_TERMINAL_STATUSES.has(status)
}

export function isIdempotentCheckoutTransactionStatusConflict(err: unknown): boolean {
  if (!isCrudHttpError(err) || err.status !== 409) return false
  const code = err.body?.code
  if (code !== 'invalid_status_transition' && code !== 'concurrent_status_update') return false
  const currentStatus = err.body?.currentStatus
  return isTerminalCheckoutStatus(typeof currentStatus === 'string' ? currentStatus : null)
}

export function isCheckoutLinkPublic(status: CheckoutLinkStatus | string | null | undefined): boolean {
  return status === 'active'
}

export function applyTerminalTransactionState(
  link: Pick<CheckoutLink, 'activeReservationCount' | 'completionCount' | 'isLocked' | 'maxCompletions'>,
  status: CheckoutTransaction['status'],
): { usageLimitReached: boolean } {
  link.activeReservationCount = Math.max(0, link.activeReservationCount - 1)
  if (status === 'completed') {
    link.completionCount += 1
  }
  link.isLocked = link.activeReservationCount > 0
  return {
    usageLimitReached: status === 'completed'
      && link.maxCompletions != null
      && link.completionCount >= link.maxCompletions,
  }
}

// Security model: the consent proof is a GDPR/consent audit trail, so `markdownHash`
// must be tamper-evident. It is an HMAC keyed with the server-side checkout secret
// (never a public constant), which an attacker who can edit a stored consent row
// cannot recompute without the secret. The document key is folded into the HMAC
// message to namespace each document while keeping a single server-held key.
export function computeConsentMarkdownHash(documentKey: string, markdown: string): string {
  return createHmac('sha256', getCheckoutAccessTokenSecret())
    .update(`${documentKey}\n${markdown}`)
    .digest('hex')
}

export function buildConsentProof(link: CheckoutLink, acceptedLegalConsents: PublicSubmitInput['acceptedLegalConsents']) {
  const proof: Record<string, unknown> = {}
  const legalDocuments = link.legalDocuments && typeof link.legalDocuments === 'object'
    ? link.legalDocuments as Record<string, { title?: string; markdown?: string; required?: boolean }>
    : {}
  for (const key of ['terms', 'privacyPolicy']) {
    const document = legalDocuments[key]
    if (!document?.markdown) continue
    const accepted = acceptedLegalConsents?.[key as keyof PublicSubmitInput['acceptedLegalConsents']] === true
    if (!accepted) continue
    proof[key] = {
      title: document.title ?? key,
      required: document.required === true,
      acceptedAt: new Date().toISOString(),
      markdownHash: computeConsentMarkdownHash(key, document.markdown),
    }
  }
  return proof
}

/**
 * The amount a payer is charged, compared exactly against the link configuration.
 * `input.amountExact` (raw request digits) wins over the coerced float when present.
 */
export function resolveSubmittedAmount(
  link: CheckoutLink,
  input: PublicSubmitInput & { amountExact?: string | null },
): { amount: number; amountExact: string; currencyCode: string; selectedPriceItemId: string | null } {
  const submitted = input.amount == null ? null : parseDecimal(resolveExactDecimal(input.amountExact, input.amount))
  if (link.pricingMode === 'fixed') {
    const expected = parseDecimal(link.fixedPriceAmount)
    if (expected == null || !link.fixedPriceCurrencyCode) {
      throw new CrudHttpError(422, { error: 'checkout.payPage.errors.submit' })
    }
    if (input.amount != null && (!submitted || !submitted.eq(expected))) {
      throw new CrudHttpError(422, { error: 'checkout.payPage.errors.submit' })
    }
    return withAmount(expected, link.fixedPriceCurrencyCode, null)
  }
  if (link.pricingMode === 'custom_amount') {
    if (input.amount == null || !submitted || !link.customAmountCurrencyCode) {
      throw new CrudHttpError(422, {
        error: 'checkout.payPage.validation.fixErrors',
        fieldErrors: { amount: 'checkout.payPage.validation.amountRequired' },
      })
    }
    const min = parseDecimal(link.customAmountMin)
    const max = parseDecimal(link.customAmountMax)
    if ((min && submitted.lt(min)) || (!min && submitted.lt(0)) || (max && submitted.gt(max))) {
      throw new CrudHttpError(422, {
        error: 'checkout.payPage.validation.fixErrors',
        fieldErrors: { amount: 'checkout.payPage.errors.submit' },
      })
    }
    return withAmount(submitted, link.customAmountCurrencyCode, null)
  }
  const selectedPriceItem = (link.priceListItems ?? []).find((item) => item.id === input.selectedPriceItemId)
  if (!selectedPriceItem) {
    throw new CrudHttpError(422, {
      error: 'checkout.payPage.validation.fixErrors',
      fieldErrors: { selectedPriceItemId: 'checkout.payPage.validation.priceSelectionRequired' },
    })
  }
  const itemAmount = parseDecimal(resolveExactDecimal(selectedPriceItem.amountExact, selectedPriceItem.amount))
  if (!itemAmount || (input.amount != null && (!submitted || !submitted.eq(itemAmount)))) {
    throw new CrudHttpError(422, { error: 'checkout.payPage.errors.submit' })
  }
  return withAmount(itemAmount, selectedPriceItem.currencyCode, selectedPriceItem.id)
}

function withAmount(amount: NonNullable<ReturnType<typeof parseDecimal>>, currencyCode: string, selectedPriceItemId: string | null) {
  return {
    amount: decimalToNumber(amount),
    amountExact: decimalToString(amount),
    currencyCode,
    selectedPriceItemId,
  }
}

export function serializeTemplateOrLink(record: CheckoutLinkTemplate | CheckoutLink) {
  const logoPreviewUrl = buildCheckoutAttachmentPreviewUrl(record.logoAttachmentId) ?? record.logoUrl ?? null
  return {
    id: record.id,
    name: record.name,
    title: record.title ?? null,
    subtitle: record.subtitle ?? null,
    description: record.description ?? null,
    logoAttachmentId: record.logoAttachmentId ?? null,
    logoUrl: record.logoUrl ?? null,
    logoPreviewUrl,
    primaryColor: record.primaryColor ?? null,
    secondaryColor: record.secondaryColor ?? null,
    backgroundColor: record.backgroundColor ?? null,
    themeMode: record.themeMode,
    pricingMode: record.pricingMode,
    fixedPriceAmount: toMoneyNumber(record.fixedPriceAmount),
    fixedPriceAmountExact: toMoneyString(record.fixedPriceAmount),
    fixedPriceCurrencyCode: record.fixedPriceCurrencyCode ?? null,
    fixedPriceIncludesTax: record.fixedPriceIncludesTax,
    fixedPriceOriginalAmount: toMoneyNumber(record.fixedPriceOriginalAmount),
    fixedPriceOriginalAmountExact: toMoneyString(record.fixedPriceOriginalAmount),
    customAmountMin: toMoneyNumber(record.customAmountMin),
    customAmountMinExact: toMoneyString(record.customAmountMin),
    customAmountMax: toMoneyNumber(record.customAmountMax),
    customAmountMaxExact: toMoneyString(record.customAmountMax),
    customAmountCurrencyCode: record.customAmountCurrencyCode ?? null,
    priceListItems: record.priceListItems ?? [],
    gatewayProviderKey: record.gatewayProviderKey ?? null,
    gatewaySettings: normalizeJsonRecord(record.gatewaySettings),
    customFieldsetCode: record.customFieldsetCode ?? null,
    collectCustomerDetails: record.collectCustomerDetails,
    customerFieldsSchema: record.customerFieldsSchema ?? [],
    legalDocuments: record.legalDocuments ?? {},
    displayCustomFieldsOnPage: record.displayCustomFieldsOnPage,
    successTitle: record.successTitle ?? null,
    successMessage: record.successMessage ?? null,
    cancelTitle: record.cancelTitle ?? null,
    cancelMessage: record.cancelMessage ?? null,
    errorTitle: record.errorTitle ?? null,
    errorMessage: record.errorMessage ?? null,
    successEmailSubject: record.successEmailSubject ?? null,
    successEmailBody: record.successEmailBody ?? null,
    sendSuccessEmail: record.sendSuccessEmail,
    errorEmailSubject: record.errorEmailSubject ?? null,
    errorEmailBody: record.errorEmailBody ?? null,
    sendErrorEmail: record.sendErrorEmail,
    startEmailSubject: record.startEmailSubject ?? null,
    startEmailBody: record.startEmailBody ?? null,
    sendStartEmail: record.sendStartEmail,
    maxCompletions: record.maxCompletions ?? null,
    status: record.status,
    checkoutType: record.checkoutType,
    salesChannelId: record.salesChannelId ?? null,
    flatRateShipping: serializeFlatRateShipping(record.flatRateShipping),
    flatRateShippingLabel: record.flatRateShippingLabel ?? null,
    flatRateShippingTaxRate: toMoneyString(record.flatRateShippingTaxRate),
    createdAt: toIsoString(record.createdAt),
    updatedAt: toIsoString(record.updatedAt),
    ...(isCheckoutLinkRecord(record) ? {
      slug: record.slug,
      templateId: record.templateId ?? null,
      completionCount: record.completionCount,
      activeReservationCount: record.activeReservationCount,
      isLocked: record.isLocked,
    } : {}),
  }
}

export function serializePublicPayLink(record: CheckoutLink) {
  return {
    id: record.id,
    slug: record.slug,
    name: record.name,
    title: record.title ?? null,
    subtitle: record.subtitle ?? null,
    description: record.description ?? null,
    logoUrl: record.logoUrl ?? null,
    logoPreviewUrl: buildCheckoutAttachmentPreviewUrl(record.logoAttachmentId) ?? record.logoUrl ?? null,
    primaryColor: record.primaryColor ?? null,
    secondaryColor: record.secondaryColor ?? null,
    backgroundColor: record.backgroundColor ?? null,
    themeMode: record.themeMode,
    pricingMode: record.pricingMode,
    fixedPriceAmount: toMoneyNumber(record.fixedPriceAmount),
    fixedPriceAmountExact: toMoneyString(record.fixedPriceAmount),
    fixedPriceCurrencyCode: record.fixedPriceCurrencyCode ?? null,
    fixedPriceIncludesTax: record.fixedPriceIncludesTax,
    fixedPriceOriginalAmount: toMoneyNumber(record.fixedPriceOriginalAmount),
    fixedPriceOriginalAmountExact: toMoneyString(record.fixedPriceOriginalAmount),
    customAmountMin: toMoneyNumber(record.customAmountMin),
    customAmountMinExact: toMoneyString(record.customAmountMin),
    customAmountMax: toMoneyNumber(record.customAmountMax),
    customAmountMaxExact: toMoneyString(record.customAmountMax),
    customAmountCurrencyCode: record.customAmountCurrencyCode ?? null,
    priceListItems: record.priceListItems ?? [],
    gatewayProviderKey: record.gatewayProviderKey ?? null,
    collectCustomerDetails: record.collectCustomerDetails,
    customerFieldsSchema: record.customerFieldsSchema ?? [],
    legalDocuments: record.legalDocuments ?? {},
    displayCustomFieldsOnPage: record.displayCustomFieldsOnPage,
    successTitle: record.successTitle ?? null,
    successMessage: record.successMessage ?? null,
    cancelTitle: record.cancelTitle ?? null,
    cancelMessage: record.cancelMessage ?? null,
    errorTitle: record.errorTitle ?? null,
    errorMessage: record.errorMessage ?? null,
    status: record.status,
    checkoutType: record.checkoutType,
  }
}

export function serializeTransaction(record: CheckoutTransaction, link?: CheckoutLink | null, includePii = false) {
  return {
    id: record.id,
    linkId: record.linkId,
    linkName: link?.name ?? null,
    linkSlug: link?.slug ?? null,
    amount: toMoneyNumber(record.amount),
    amountExact: toMoneyString(record.amount),
    currencyCode: record.currencyCode,
    status: record.status,
    paymentStatus: record.paymentStatus ?? null,
    gatewayTransactionId: record.gatewayTransactionId ?? null,
    selectedPriceItemId: record.selectedPriceItemId ?? null,
    acceptedLegalConsents: includePii ? normalizeMaybeStringifiedJsonObject(record.acceptedLegalConsents) : null,
    customerData: includePii ? normalizeMaybeStringifiedJsonObject(record.customerData) : null,
    firstName: includePii ? (record.firstName ?? null) : null,
    lastName: includePii ? (record.lastName ?? null) : null,
    email: includePii ? (record.email ?? null) : null,
    phone: includePii ? (record.phone ?? null) : null,
    ipAddress: includePii ? (record.ipAddress ?? null) : null,
    userAgent: includePii ? (record.userAgent ?? null) : null,
    createdAt: toIsoString(record.createdAt),
    updatedAt: toIsoString(record.updatedAt),
  }
}
