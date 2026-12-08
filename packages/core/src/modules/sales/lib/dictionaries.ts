import type { EntityManager } from '@mikro-orm/postgresql'
import { Dictionary, DictionaryEntry } from '@open-mercato/core/modules/dictionaries/data/entities'
import {
  normalizeDictionaryValue,
  sanitizeDictionaryColor,
  sanitizeDictionaryIcon,
} from '@open-mercato/core/modules/dictionaries/lib/utils'
import { runWithCacheTenant } from '@open-mercato/cache'
import type { CacheStrategy } from '@open-mercato/cache'
import { buildRecordTag, isCrudCacheEnabled } from '@open-mercato/shared/lib/crud/cache'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'

export type SalesDictionaryKind =
  | 'order-status'
  | 'order-line-status'
  | 'shipment-status'
  | 'payment-status'
  | 'deal-loss-reasons'
  | 'adjustment-kind'

type SalesDictionaryDefinition = {
  key: string
  name: string
  singular: string
  description: string
  resourceKind: string
  commandPrefix: string
}

const DEFINITIONS: Record<SalesDictionaryKind, SalesDictionaryDefinition> = {
  'order-status': {
    key: 'sales.order_status',
    name: 'Sales order statuses',
    singular: 'Sales order status',
    description: 'Configurable set of statuses used by sales orders.',
    resourceKind: 'sales.order-status',
    commandPrefix: 'sales.order-statuses',
  },
  'order-line-status': {
    key: 'sales.order_line_status',
    name: 'Sales order line statuses',
    singular: 'Sales order line status',
    description: 'Configurable set of statuses used by sales order lines.',
    resourceKind: 'sales.order-line-status',
    commandPrefix: 'sales.order-line-statuses',
  },
  'shipment-status': {
    key: 'sales.shipment_status',
    name: 'Shipment statuses',
    singular: 'Shipment status',
    description: 'Configurable set of statuses used by shipments.',
    resourceKind: 'sales.shipment-status',
    commandPrefix: 'sales.shipment-statuses',
  },
  'payment-status': {
    key: 'sales.payment_status',
    name: 'Payment statuses',
    singular: 'Payment status',
    description: 'Configurable set of statuses used by payments.',
    resourceKind: 'sales.payment-status',
    commandPrefix: 'sales.payment-statuses',
  },
  'deal-loss-reasons': {
    key: 'sales.deal_loss_reason',
    name: 'Deal loss reasons',
    singular: 'Deal loss reason',
    description: 'Reusable reasons used when closing deals as lost.',
    resourceKind: 'sales.deal-loss-reason',
    commandPrefix: 'sales.deal-loss-reasons',
  },
  'adjustment-kind': {
    key: 'sales.adjustment_kind',
    name: 'Sales adjustment kinds',
    singular: 'Sales adjustment kind',
    description: 'Reusable adjustment kinds applied to sales documents.',
    resourceKind: 'sales.adjustment-kind',
    commandPrefix: 'sales.adjustment-kinds',
  },
}

export function getSalesDictionaryDefinition(kind: SalesDictionaryKind): SalesDictionaryDefinition {
  return DEFINITIONS[kind]
}

export async function ensureSalesDictionary(params: {
  em: EntityManager
  tenantId: string
  organizationId: string
  kind: SalesDictionaryKind
}): Promise<Dictionary> {
  const { em, tenantId, organizationId, kind } = params
  const def = getSalesDictionaryDefinition(kind)
  let dictionary = await em.findOne(Dictionary, {
    tenantId,
    organizationId,
    key: def.key,
    deletedAt: null,
  })
  if (!dictionary) {
    dictionary = em.create(Dictionary, {
      tenantId,
      organizationId,
      key: def.key,
      name: def.name,
      description: def.description,
      isSystem: true,
      isActive: true,
      managerVisibility: 'hidden',
      createdAt: new Date(),
      updatedAt: new Date(),
    })
    em.persist(dictionary)
    await em.flush()
  }
  return dictionary
}

export async function resolveDictionaryEntryValue(
  em: EntityManager,
  entryId: string | null | undefined,
  scope: { tenantId: string; organizationId?: string }
): Promise<string | null> {
  if (!entryId) return null
  const entry = await findOneWithDecryption(em, DictionaryEntry, {
    id: entryId,
    tenantId: scope.tenantId,
    ...(scope.organizationId !== undefined ? { organizationId: scope.organizationId } : {}),
  }, {}, scope)
  return entry?.value?.trim() || null
}

// Read-through cache in front of `resolveDictionaryEntryValue`, for the hot order-write path: the same
// few status / fulfillment / payment entry ids are re-resolved for EVERY order, so a bulk import
// re-reads them per order — a measured N+1 that dominates once the aggregate write itself is cheap.
// The value is non-PII config, tenant-scoped via `runWithCacheTenant` and short-TTL'd. It is tagged with
// generic and Sales dictionary resource tags so entry commands evict the value when it changes.
// Callers pass the (soft-resolved) cache; `undefined` reads straight through.
const DICTIONARY_ENTRY_VALUE_CACHE_TTL_MS = 60_000
const DICTIONARY_ENTRY_RESOURCE_KIND = 'dictionaries.entry'
const dictionaryEntryValueCacheKey = (entryId: string, organizationId?: string): string =>
  organizationId ? `sales:dictionary-entry-value:${organizationId}:${entryId}` : `sales:dictionary-entry-value:${entryId}`
const salesDictionaryResourceKinds = Object.values(DEFINITIONS).map(({ resourceKind }) => resourceKind)
const dictionaryEntryValueCacheTags = (entryId: string, tenantId: string, organizationId?: string): string[] => [
  DICTIONARY_ENTRY_RESOURCE_KIND,
  ...(organizationId === undefined ? [] : salesDictionaryResourceKinds),
].map((resourceKind) => buildRecordTag(resourceKind, tenantId, entryId))

export async function resolveCachedDictionaryEntryValue(
  em: EntityManager,
  entryId: string | null | undefined,
  scope: { tenantId: string; organizationId?: string },
  cache: CacheStrategy | undefined
): Promise<string | null> {
  if (!entryId) return null
  if (!cache) return resolveDictionaryEntryValue(em, entryId, scope)
  return runWithCacheTenant(scope.tenantId, async () => {
    const cacheKey = dictionaryEntryValueCacheKey(entryId, scope.organizationId)
    const cached = await cache.get(cacheKey)
    if (typeof cached === 'string') return cached
    const value = await resolveDictionaryEntryValue(em, entryId, scope)
    if (value != null) {
      await cache.set(cacheKey, value, {
        ttl: DICTIONARY_ENTRY_VALUE_CACHE_TTL_MS,
        tags: dictionaryEntryValueCacheTags(entryId, scope.tenantId, scope.organizationId),
      })
    }
    return value
  })
}

export async function resolveSalesStatusValue(
  em: EntityManager,
  entryId: string | null | undefined,
  scope: { tenantId: string; organizationId: string },
  cache?: CacheStrategy,
): Promise<string | null> {
  const value = await resolveCachedDictionaryEntryValue(em, entryId, scope, cache && isCrudCacheEnabled() ? cache : undefined)
  return requireSalesStatusValue(entryId, value)
}

export async function requireSalesStatusValue(
  entryId: string | null | undefined,
  value: string | null,
): Promise<string | null> {
  if (entryId && !value) {
    const { translate } = await resolveTranslations()
    throw new CrudHttpError(400, {
      error: translate('sales.documents.detail.statusInvalid', 'Selected status could not be found.'),
    })
  }
  return value
}

export { normalizeDictionaryValue, sanitizeDictionaryColor, sanitizeDictionaryIcon }

type SalesDictionarySeed = {
  value: string
  label: string
  color?: string | null
  icon?: string | null
}

type SeedScope = { tenantId: string; organizationId: string }

export type BackfillDealLossReasonDictionaryResult = {
  dictionaryId: string
  createdDictionary: boolean
  copiedLegacyEntries: number
  seededDefaultEntries: number
  existingEntries: number
}

const ORDER_STATUS_DEFAULTS: SalesDictionarySeed[] = [
  { value: 'draft', label: 'Draft', color: '#94a3b8', icon: 'lucide:file-pen-line' },
  { value: 'pending_approval', label: 'Pending Approval', color: '#f59e0b', icon: 'lucide:hourglass' },
  { value: 'approved', label: 'Approved', color: '#16a34a', icon: 'lucide:check-circle' },
  { value: 'rejected', label: 'Rejected', color: '#ef4444', icon: 'lucide:x-circle' },
  { value: 'sent', label: 'Sent', color: '#0ea5e9', icon: 'lucide:send' },
  { value: 'confirmed', label: 'Confirmed', color: '#2563eb', icon: 'lucide:badge-check' },
  { value: 'in_fulfillment', label: 'In fulfillment', color: '#f59e0b', icon: 'lucide:loader-2' },
  { value: 'fulfilled', label: 'Fulfilled', color: '#16a34a', icon: 'lucide:check-circle-2' },
  { value: 'on_hold', label: 'On hold', color: '#a855f7', icon: 'lucide:pause-circle' },
  { value: 'canceled', label: 'Canceled', color: '#ef4444', icon: 'lucide:x-circle' },
]

const ORDER_LINE_STATUS_DEFAULTS: SalesDictionarySeed[] = [
  { value: 'pending', label: 'Pending', color: '#94a3b8', icon: 'lucide:clock' },
  { value: 'allocated', label: 'Allocated', color: '#6366f1', icon: 'lucide:inbox' },
  { value: 'picking', label: 'Picking', color: '#f59e0b', icon: 'lucide:hand' },
  { value: 'packed', label: 'Packed', color: '#0ea5e9', icon: 'lucide:package' },
  { value: 'shipped', label: 'Shipped', color: '#2563eb', icon: 'lucide:truck' },
  { value: 'delivered', label: 'Delivered', color: '#16a34a', icon: 'lucide:check-circle-2' },
  { value: 'backordered', label: 'Backordered', color: '#d946ef', icon: 'lucide:alert-octagon' },
  { value: 'returned', label: 'Returned', color: '#0d9488', icon: 'lucide:undo-2' },
  { value: 'canceled', label: 'Canceled', color: '#ef4444', icon: 'lucide:x-circle' },
]

const SHIPMENT_STATUS_DEFAULTS: SalesDictionarySeed[] = [
  { value: 'pending', label: 'Pending', color: '#94a3b8', icon: 'lucide:clock-3' },
  { value: 'packed', label: 'Packed', color: '#22c55e', icon: 'lucide:package-check' },
  { value: 'shipped', label: 'Shipped', color: '#2563eb', icon: 'lucide:truck' },
  { value: 'in_transit', label: 'In transit', color: '#0ea5e9', icon: 'lucide:loader' },
  { value: 'delivered', label: 'Delivered', color: '#16a34a', icon: 'lucide:check-circle-2' },
  { value: 'canceled', label: 'Canceled', color: '#ef4444', icon: 'lucide:x-circle' },
  { value: 'returned', label: 'Returned', color: '#0d9488', icon: 'lucide:undo-2' },
]

const PAYMENT_STATUS_DEFAULTS: SalesDictionarySeed[] = [
  { value: 'pending', label: 'Pending', color: '#94a3b8', icon: 'lucide:clock-3' },
  { value: 'authorized', label: 'Authorized', color: '#6366f1', icon: 'lucide:badge-check' },
  { value: 'captured', label: 'Captured', color: '#0ea5e9', icon: 'lucide:banknote' },
  { value: 'received', label: 'Received', color: '#16a34a', icon: 'lucide:check' },
  { value: 'refunded', label: 'Refunded', color: '#f59e0b', icon: 'lucide:rotate-ccw' },
  { value: 'failed', label: 'Failed', color: '#ef4444', icon: 'lucide:triangle-alert' },
  { value: 'canceled', label: 'Canceled', color: '#ef4444', icon: 'lucide:x-circle' },
]

const ADJUSTMENT_KIND_DEFAULTS: SalesDictionarySeed[] = [
  { value: 'discount', label: 'Discount' },
  { value: 'tax', label: 'Tax' },
  { value: 'shipping', label: 'Shipping' },
  { value: 'surcharge', label: 'Surcharge' },
  { value: 'return', label: 'Return' },
  { value: 'custom', label: 'Custom' },
]

async function ensureSalesDictionaryEntry(
  em: EntityManager,
  scope: SeedScope,
  kind: SalesDictionaryKind,
  seed: SalesDictionarySeed
): Promise<DictionaryEntry | null> {
  const value = seed.value?.trim()
  if (!value) return null
  const dictionary = await ensureSalesDictionary({
    em,
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    kind,
  })
  const normalizedValue = normalizeDictionaryValue(value)
  const color = seed.color === undefined ? undefined : sanitizeDictionaryColor(seed.color)
  const icon = seed.icon === undefined ? undefined : sanitizeDictionaryIcon(seed.icon)
  const existing = await em.findOne(DictionaryEntry, {
    dictionary,
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    normalizedValue,
  })
  if (existing) {
    let changed = false
    if (color !== undefined && existing.color !== color) {
      existing.color = color ?? null
      changed = true
    }
    if (icon !== undefined && existing.icon !== icon) {
      existing.icon = icon ?? null
      changed = true
    }
    if (changed) {
      existing.updatedAt = new Date()
      em.persist(existing)
    }
    return existing
  }
  const now = new Date()
  const entry = em.create(DictionaryEntry, {
    dictionary,
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
    value,
    label: seed.label?.trim() || value,
    normalizedValue,
    color: color ?? null,
    icon: icon ?? null,
    createdAt: now,
    updatedAt: now,
  })
  em.persist(entry)
  return entry
}

async function seedSalesDictionary(
  em: EntityManager,
  scope: SeedScope,
  kind: SalesDictionaryKind,
  defaults: SalesDictionarySeed[]
): Promise<void> {
  for (const seed of defaults) {
    await ensureSalesDictionaryEntry(em, scope, kind, seed)
  }
}

const DEAL_LOSS_REASON_DEFAULTS: SalesDictionarySeed[] = [
  { value: 'lost_to_competitor', label: 'Lost to competitor', color: '#ef4444', icon: 'lucide:users' },
  { value: 'no_budget', label: 'No budget', color: '#f59e0b', icon: 'lucide:wallet' },
  { value: 'no_decision', label: 'No decision made', color: '#94a3b8', icon: 'lucide:help-circle' },
  { value: 'timing', label: 'Bad timing', color: '#6366f1', icon: 'lucide:clock' },
  { value: 'other', label: 'Other', color: '#71717a', icon: 'lucide:minus-circle' },
]

export async function backfillDealLossReasonDictionary(
  em: EntityManager,
  scope: SeedScope
): Promise<BackfillDealLossReasonDictionaryResult> {
  const definition = getSalesDictionaryDefinition('deal-loss-reasons')
  const existingDictionary = await em.findOne(Dictionary, {
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    key: definition.key,
    deletedAt: null,
  })
  const dictionary = existingDictionary ?? await ensureSalesDictionary({
    em,
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    kind: 'deal-loss-reasons',
  })
  const targetEntries = await em.find(DictionaryEntry, {
    dictionary,
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
  })

  if (targetEntries.length > 0) {
    return {
      dictionaryId: dictionary.id,
      createdDictionary: !existingDictionary,
      copiedLegacyEntries: 0,
      seededDefaultEntries: 0,
      existingEntries: targetEntries.length,
    }
  }

  const legacyDictionary = await em.findOne(Dictionary, {
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    key: 'customer_lost_reason',
    deletedAt: null,
  })
  const legacyEntries = legacyDictionary
    ? await em.find(
      DictionaryEntry,
      {
        dictionary: legacyDictionary,
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
      },
      { orderBy: { position: 'asc', label: 'asc' } },
    )
    : []

  let copiedLegacyEntries = 0
  let seededDefaultEntries = 0
  const processedValues = new Set<string>()
  const seeds = legacyEntries.length
    ? legacyEntries.map((entry) => ({
      value: entry.value,
      label: entry.label,
      color: entry.color,
      icon: entry.icon,
    }))
    : DEAL_LOSS_REASON_DEFAULTS

  for (const seed of seeds) {
    const normalizedValue = normalizeDictionaryValue(seed.value ?? '')
    if (!normalizedValue || processedValues.has(normalizedValue)) continue
    const entry = await ensureSalesDictionaryEntry(em, scope, 'deal-loss-reasons', seed)
    if (!entry) continue
    processedValues.add(normalizedValue)
    if (legacyEntries.length) copiedLegacyEntries += 1
    else seededDefaultEntries += 1
  }

  return {
    dictionaryId: dictionary.id,
    createdDictionary: !existingDictionary,
    copiedLegacyEntries,
    seededDefaultEntries,
    existingEntries: 0,
  }
}

export async function seedSalesStatusDictionaries(
  em: EntityManager,
  scope: SeedScope
): Promise<void> {
  await seedSalesDictionary(em, scope, 'order-status', ORDER_STATUS_DEFAULTS)
  await seedSalesDictionary(em, scope, 'order-line-status', ORDER_LINE_STATUS_DEFAULTS)
  await seedSalesDictionary(em, scope, 'shipment-status', SHIPMENT_STATUS_DEFAULTS)
  await seedSalesDictionary(em, scope, 'payment-status', PAYMENT_STATUS_DEFAULTS)
  await seedSalesDictionary(em, scope, 'deal-loss-reasons', DEAL_LOSS_REASON_DEFAULTS)
}

export async function seedSalesAdjustmentKinds(
  em: EntityManager,
  scope: SeedScope
): Promise<void> {
  await seedSalesDictionary(em, scope, 'adjustment-kind', ADJUSTMENT_KIND_DEFAULTS)
}

export async function seedSalesDictionaries(
  em: EntityManager,
  scope: SeedScope
): Promise<void> {
  await seedSalesStatusDictionaries(em, scope)
  await seedSalesAdjustmentKinds(em, scope)
}

export const DEFAULT_ADJUSTMENT_KIND_VALUES = ADJUSTMENT_KIND_DEFAULTS.map((entry) => entry.value)
