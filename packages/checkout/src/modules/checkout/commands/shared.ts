import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { ensureOrganizationScope, ensureTenantScope } from '@open-mercato/shared/lib/commands/scope'
import { extractUndoPayload } from '@open-mercato/shared/lib/commands/undo'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { CustomFieldSnapshot } from '@open-mercato/shared/lib/commands/customFieldSnapshots'
import { resolveExactDecimal } from '@open-mercato/shared/lib/decimal'
import { MoneyColumns } from '@open-mercato/shared/lib/db/moneyColumns'
import type { MoneySnapshot } from '@open-mercato/shared/lib/money'
import { CheckoutLink, CheckoutLinkTemplate } from '../data/entities'
import { findUncollectedPayerFields, resolveRequiredPayerFields } from '../lib/payerFieldRequirements'
import { requireCheckoutScope, type CheckoutScope } from '../lib/utils'
import { serializeTemplateOrLink } from '../lib/utils'
import type { CheckoutCartTemplateLineSnapshot } from './cartTemplates'

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

export function resolveCommandScope(ctx: CommandRuntimeContext): CheckoutScope {
  return requireCheckoutScope({ auth: ctx.auth })
}

export function resolveUndoScope(ctx: CommandRuntimeContext, snapshot: CheckoutScope): CheckoutScope {
  ensureTenantScope(ctx, snapshot.tenantId)
  ensureOrganizationScope(ctx, snapshot.organizationId)
  return { organizationId: snapshot.organizationId, tenantId: snapshot.tenantId }
}

export function readCommandId(input: unknown, message: string): string {
  if (typeof input === 'string' && input.trim()) return input
  if (isRecord(input)) {
    if (typeof input.id === 'string' && input.id.trim()) return input.id
    if (isRecord(input.body) && typeof input.body.id === 'string' && input.body.id.trim()) return input.body.id
  }
  throw new CrudHttpError(400, { error: message })
}

type CheckoutRecordView = ReturnType<typeof serializeTemplateOrLink>

export type CheckoutTemplateSnapshot = CheckoutRecordView & {
  organizationId: string
  tenantId: string
  passwordHash: string | null
  flatRateShippingSnapshot?: MoneySnapshot | null
  custom?: CustomFieldSnapshot
}

export type CheckoutLinkSnapshot = CheckoutTemplateSnapshot & {
  slug: string
  templateId: string | null
  completionCount: number
  activeReservationCount: number
  isLocked: boolean
  cartTemplateLines?: CheckoutCartTemplateLineSnapshot[]
}

const PROPAGATED_TEMPLATE_FIELD_KEYS = [
  'name',
  'title',
  'subtitle',
  'description',
  'logoAttachmentId',
  'logoUrl',
  'primaryColor',
  'secondaryColor',
  'backgroundColor',
  'themeMode',
  'pricingMode',
  'fixedPriceAmount',
  'fixedPriceCurrencyCode',
  'fixedPriceIncludesTax',
  'fixedPriceOriginalAmount',
  'customAmountMin',
  'customAmountMax',
  'customAmountCurrencyCode',
  'priceListItems',
  'gatewayProviderKey',
  'gatewaySettings',
  'customFieldsetCode',
  'collectCustomerDetails',
  'customerFieldsSchema',
  'legalDocuments',
  'displayCustomFieldsOnPage',
  'successTitle',
  'successMessage',
  'cancelTitle',
  'cancelMessage',
  'errorTitle',
  'errorMessage',
  'successEmailSubject',
  'successEmailBody',
  'sendSuccessEmail',
  'errorEmailSubject',
  'errorEmailBody',
  'sendErrorEmail',
  'startEmailSubject',
  'startEmailBody',
  'sendStartEmail',
  'passwordHash',
  'maxCompletions',
  'checkoutType',
  'salesChannelId',
  'flatRateShipping',
  'flatRateShippingLabel',
  'flatRateShippingTaxRate',
] as const satisfies ReadonlyArray<keyof CheckoutTemplateSnapshot>

type PropagatedTemplateFieldKey = (typeof PROPAGATED_TEMPLATE_FIELD_KEYS)[number]

const PROPAGATED_TEMPLATE_MONEY_FIELD_KEYS = [
  'fixedPriceAmount',
  'fixedPriceOriginalAmount',
  'customAmountMin',
  'customAmountMax',
] as const satisfies ReadonlyArray<PropagatedTemplateFieldKey>

type PropagatedTemplateMoneyFieldKey = (typeof PROPAGATED_TEMPLATE_MONEY_FIELD_KEYS)[number]

const PROPAGATED_TEMPLATE_EXACT_FIELD_KEYS = {
  fixedPriceAmount: 'fixedPriceAmountExact',
  fixedPriceOriginalAmount: 'fixedPriceOriginalAmountExact',
  customAmountMin: 'customAmountMinExact',
  customAmountMax: 'customAmountMaxExact',
} as const satisfies Record<PropagatedTemplateMoneyFieldKey, keyof CheckoutTemplateSnapshot>

function isPropagatedTemplateMoneyField(key: PropagatedTemplateFieldKey): key is PropagatedTemplateMoneyFieldKey {
  return (PROPAGATED_TEMPLATE_MONEY_FIELD_KEYS as ReadonlyArray<PropagatedTemplateFieldKey>).includes(key)
}

function readExactMoneyField(snapshot: CheckoutTemplateSnapshot, key: PropagatedTemplateMoneyFieldKey): string | null {
  return resolveExactDecimal(snapshot[PROPAGATED_TEMPLATE_EXACT_FIELD_KEYS[key]], snapshot[key])
}

function normalizePriceListItemsForComparison(items: unknown): unknown {
  if (!Array.isArray(items)) return items
  return items.map((item) => {
    if (!isRecord(item)) return item
    const { amountExact, ...rest } = item
    return { ...rest, amount: resolveExactDecimal(amountExact, rest.amount) }
  })
}

function readPropagatedTemplateField(snapshot: CheckoutTemplateSnapshot, key: PropagatedTemplateFieldKey): unknown {
  if (key === 'priceListItems') return normalizePriceListItemsForComparison(snapshot.priceListItems)
  return isPropagatedTemplateMoneyField(key) ? readExactMoneyField(snapshot, key) : snapshot[key]
}

function cloneJson<T>(value: T): T {
  if (value == null) return value
  return JSON.parse(JSON.stringify(value)) as T
}

function valuesEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((value, index) => valuesEqual(value, right[index]))
  }
  if (
    left &&
    right &&
    typeof left === 'object' &&
    typeof right === 'object' &&
    !Array.isArray(left) &&
    !Array.isArray(right)
  ) {
    const leftKeys = Object.keys(left as Record<string, unknown>).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    const rightKeys = Object.keys(right as Record<string, unknown>).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    if (!valuesEqual(leftKeys, rightKeys)) return false
    return leftKeys.every((key) => valuesEqual(
      (left as Record<string, unknown>)[key],
      (right as Record<string, unknown>)[key],
    ))
  }
  return false
}

function copyPropagatedTemplateField<K extends PropagatedTemplateFieldKey>(
  snapshot: CheckoutLinkSnapshot,
  nextTemplate: CheckoutTemplateSnapshot,
  key: K,
): void {
  snapshot[key] = cloneJson(nextTemplate[key]) as CheckoutLinkSnapshot[K]
}

function copyPropagatedExactMoneyField(
  snapshot: CheckoutLinkSnapshot,
  nextTemplate: CheckoutTemplateSnapshot,
  key: PropagatedTemplateMoneyFieldKey,
): void {
  snapshot[PROPAGATED_TEMPLATE_EXACT_FIELD_KEYS[key]] = readExactMoneyField(nextTemplate, key)
}

export function captureTemplateSnapshot(
  record: CheckoutLinkTemplate,
  custom?: CustomFieldSnapshot,
): CheckoutTemplateSnapshot {
  return {
    ...cloneJson(serializeTemplateOrLink(record)),
    organizationId: record.organizationId,
    tenantId: record.tenantId,
    passwordHash: record.passwordHash ?? null,
    flatRateShippingSnapshot: record.flatRateShipping
      ? {
          amount: record.flatRateShipping.amount,
          currencyCode: record.flatRateShipping.currencyCode,
          currencyDecimalPlaces: record.flatRateShipping.currencyDecimalPlaces,
        }
      : null,
    custom: custom ? cloneJson(custom) : undefined,
  }
}

function restoreFlatRateShippingColumns(snapshot: CheckoutTemplateSnapshot): MoneyColumns | null {
  const stored = snapshot.flatRateShippingSnapshot
  return stored ? Object.assign(new MoneyColumns(), stored) : null
}

export function captureLinkSnapshot(
  record: CheckoutLink,
  custom?: CustomFieldSnapshot,
): CheckoutLinkSnapshot {
  return {
    ...captureTemplateSnapshot(record, custom),
    slug: record.slug,
    templateId: record.templateId ?? null,
    completionCount: record.completionCount,
    activeReservationCount: record.activeReservationCount,
    isLocked: record.isLocked,
  }
}

export function buildSelectiveLinkedLinkSnapshot(
  current: CheckoutLinkSnapshot,
  previousTemplate: CheckoutTemplateSnapshot,
  nextTemplate: CheckoutTemplateSnapshot,
): { changed: boolean; snapshot: CheckoutLinkSnapshot } {
  const snapshot = cloneJson(current)

  for (const key of PROPAGATED_TEMPLATE_FIELD_KEYS) {
    const currentValue = readPropagatedTemplateField(current, key)
    if (!valuesEqual(currentValue, readPropagatedTemplateField(previousTemplate, key))) continue
    if (valuesEqual(currentValue, readPropagatedTemplateField(nextTemplate, key))) continue
    copyPropagatedTemplateField(snapshot, nextTemplate, key)
    if (isPropagatedTemplateMoneyField(key)) copyPropagatedExactMoneyField(snapshot, nextTemplate, key)
    if (key === 'flatRateShipping') snapshot.flatRateShippingSnapshot = cloneJson(nextTemplate.flatRateShippingSnapshot ?? null)
  }

  const missingPayerFields = findUncollectedPayerFields({
    requiredPayerFields: resolveRequiredPayerFields(snapshot.gatewayProviderKey),
    collectCustomerDetails: snapshot.collectCustomerDetails,
    customerFieldsSchema: snapshot.customerFieldsSchema,
  })
  if (missingPayerFields.length > 0) {
    for (const key of ['gatewayProviderKey', 'gatewaySettings', 'collectCustomerDetails', 'customerFieldsSchema'] as const) {
      copyPropagatedTemplateField(snapshot, current, key)
    }
  }

  return {
    changed: PROPAGATED_TEMPLATE_FIELD_KEYS.some((key) => !valuesEqual(
      readPropagatedTemplateField(current, key),
      readPropagatedTemplateField(snapshot, key),
    )),
    snapshot,
  }
}

export function buildSelectiveLinkedCustomFieldUpdates(
  current: CustomFieldSnapshot | undefined,
  previousTemplate: CustomFieldSnapshot | undefined,
  nextTemplate: CustomFieldSnapshot | undefined,
): Record<string, unknown> {
  const values: Record<string, unknown> = {}
  const keys = new Set<string>()
  if (current) for (const key of Object.keys(current)) keys.add(key)
  if (previousTemplate) for (const key of Object.keys(previousTemplate)) keys.add(key)
  if (nextTemplate) for (const key of Object.keys(nextTemplate)) keys.add(key)

  for (const key of keys) {
    const currentValue = current?.[key]
    const previousValue = previousTemplate?.[key]
    if (!valuesEqual(currentValue, previousValue)) continue

    const hasNextValue = Boolean(nextTemplate && Object.prototype.hasOwnProperty.call(nextTemplate, key))
    const nextValue = hasNextValue ? nextTemplate?.[key] : undefined
    if (valuesEqual(currentValue, nextValue)) continue

    values[key] = hasNextValue
      ? cloneJson(nextValue)
      : Array.isArray(previousValue) ? [] : null
  }

  return values
}

function buildTemplateSnapshotData(snapshot: CheckoutTemplateSnapshot) {
  return {
    organizationId: snapshot.organizationId,
    tenantId: snapshot.tenantId,
    name: snapshot.name,
    title: snapshot.title ?? null,
    subtitle: snapshot.subtitle ?? null,
    description: snapshot.description ?? null,
    logoAttachmentId: snapshot.logoAttachmentId ?? null,
    logoUrl: snapshot.logoUrl ?? null,
    primaryColor: snapshot.primaryColor ?? null,
    secondaryColor: snapshot.secondaryColor ?? null,
    backgroundColor: snapshot.backgroundColor ?? null,
    themeMode: snapshot.themeMode,
    pricingMode: snapshot.pricingMode,
    fixedPriceAmount: resolveExactDecimal(snapshot.fixedPriceAmountExact, snapshot.fixedPriceAmount),
    fixedPriceCurrencyCode: snapshot.fixedPriceCurrencyCode ?? null,
    fixedPriceIncludesTax: snapshot.fixedPriceIncludesTax,
    fixedPriceOriginalAmount: resolveExactDecimal(snapshot.fixedPriceOriginalAmountExact, snapshot.fixedPriceOriginalAmount),
    customAmountMin: resolveExactDecimal(snapshot.customAmountMinExact, snapshot.customAmountMin),
    customAmountMax: resolveExactDecimal(snapshot.customAmountMaxExact, snapshot.customAmountMax),
    customAmountCurrencyCode: snapshot.customAmountCurrencyCode ?? null,
    priceListItems: cloneJson(snapshot.priceListItems ?? []),
    gatewayProviderKey: snapshot.gatewayProviderKey ?? null,
    gatewaySettings: cloneJson(snapshot.gatewaySettings ?? {}),
    customFieldsetCode: snapshot.customFieldsetCode ?? null,
    collectCustomerDetails: snapshot.collectCustomerDetails,
    customerFieldsSchema: cloneJson(snapshot.customerFieldsSchema ?? []),
    legalDocuments: cloneJson(snapshot.legalDocuments ?? {}),
    displayCustomFieldsOnPage: snapshot.displayCustomFieldsOnPage,
    successTitle: snapshot.successTitle ?? null,
    successMessage: snapshot.successMessage ?? null,
    cancelTitle: snapshot.cancelTitle ?? null,
    cancelMessage: snapshot.cancelMessage ?? null,
    errorTitle: snapshot.errorTitle ?? null,
    errorMessage: snapshot.errorMessage ?? null,
    successEmailSubject: snapshot.successEmailSubject ?? null,
    successEmailBody: snapshot.successEmailBody ?? null,
    sendSuccessEmail: snapshot.sendSuccessEmail,
    errorEmailSubject: snapshot.errorEmailSubject ?? null,
    errorEmailBody: snapshot.errorEmailBody ?? null,
    sendErrorEmail: snapshot.sendErrorEmail,
    startEmailSubject: snapshot.startEmailSubject ?? null,
    startEmailBody: snapshot.startEmailBody ?? null,
    sendStartEmail: snapshot.sendStartEmail,
    passwordHash: snapshot.passwordHash ?? null,
    maxCompletions: snapshot.maxCompletions ?? null,
    status: snapshot.status,
    checkoutType: snapshot.checkoutType,
    salesChannelId: snapshot.salesChannelId ?? null,
    flatRateShipping: restoreFlatRateShippingColumns(snapshot),
    flatRateShippingLabel: snapshot.flatRateShippingLabel ?? null,
    flatRateShippingTaxRate: snapshot.flatRateShippingTaxRate ?? null,
    deletedAt: null,
  }
}

export function restoreTemplateFromSnapshot(
  target: CheckoutLinkTemplate,
  snapshot: CheckoutTemplateSnapshot,
): void {
  Object.assign(target, buildTemplateSnapshotData(snapshot))
}

/**
 * Restores configuration onto an existing link. The usage counters and lock flag are
 * owned by the link's transactions, so the live row keeps them: rewinding them to a
 * snapshot would drop payments made after it was taken and reopen sold-out links.
 */
export function restoreLinkFromSnapshot(
  target: CheckoutLink,
  snapshot: CheckoutLinkSnapshot,
): void {
  Object.assign(target, {
    ...buildTemplateSnapshotData(snapshot),
    slug: snapshot.slug,
    templateId: snapshot.templateId ?? null,
  })
}

export function createTemplateFromSnapshot(snapshot: CheckoutTemplateSnapshot) {
  return {
    id: snapshot.id,
    ...buildTemplateSnapshotData(snapshot),
  }
}

export function createLinkFromSnapshot(snapshot: CheckoutLinkSnapshot) {
  return {
    id: snapshot.id,
    ...buildTemplateSnapshotData(snapshot),
    slug: snapshot.slug,
    templateId: snapshot.templateId ?? null,
    completionCount: snapshot.completionCount,
    activeReservationCount: snapshot.activeReservationCount,
    isLocked: snapshot.isLocked,
  }
}

export function toCheckoutAuditSnapshot(
  snapshot: CheckoutTemplateSnapshot | CheckoutLinkSnapshot,
): Record<string, unknown> {
  const { passwordHash: _passwordHash, ...rest } = snapshot
  return cloneJson(rest) as Record<string, unknown>
}

export { extractUndoPayload }
