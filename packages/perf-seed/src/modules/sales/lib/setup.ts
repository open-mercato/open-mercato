import type { EntityManager } from '@mikro-orm/postgresql'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import { Dictionary, DictionaryEntry } from '@open-mercato/core/modules/dictionaries/data/entities'
import { normalizeDictionaryValue } from '@open-mercato/core/modules/dictionaries/lib/utils'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { isDatabaseRuntimeEnabled } from '@open-mercato/shared/lib/db/runtime'
import {
  SalesChannel,
  SalesDeliveryWindow,
  SalesDocumentSequence,
  SalesDocumentTag,
  SalesPaymentMethod,
  SalesSettings,
  SalesShippingMethod,
  SalesTaxRate,
} from '@open-mercato/core/modules/sales/data/entities'
import {
  getSalesDictionaryDefinition,
  seedSalesDictionaries,
  type SalesDictionaryKind,
} from '@open-mercato/core/modules/sales/lib/dictionaries'
import { DEFAULT_ORDER_NUMBER_FORMAT, DEFAULT_QUOTE_NUMBER_FORMAT } from '@open-mercato/core/modules/sales/lib/documentNumberTokens'
import { seedSalesChannelsToggle } from '@open-mercato/core/modules/sales/lib/salesChannelsToggleSeed'
import { seedSalesTaxRates } from '@open-mercato/core/modules/sales/lib/seeds'
import { ensureExamplePaymentMethods, ensureExampleShippingMethods } from '@open-mercato/core/modules/sales/seed/examples-data'
import { createDocumentSequence } from '@open-mercato/core/modules/sales/services/salesDocumentNumberGenerator'
import { uuidV5 } from './prng'
import {
  TAG_ADJECTIVES,
  TAG_COLORS,
  TAG_NOUNS,
  type PerfProfile,
} from './profile'
import type {
  ChannelRef,
  DeliveryWindowRef,
  PaymentMethodRef,
  SeedRefs,
  SeedScope,
  ShippingMethodRef,
  StatusDictionaries,
  StatusEntryRef,
  TagRef,
  TaxRateRef,
} from './types'

export async function validatePerfSeedScope(
  em: EntityManager,
  scope: SeedScope,
  owners: readonly string[],
): Promise<string | null> {
  const organization = await findOneWithDecryption(
    em,
    Organization,
    { id: scope.organizationId, tenant: scope.tenantId, isActive: true, deletedAt: null },
    { fields: ['id'] },
    scope,
  )
  if (!organization) return 'The organization must be active and belong to the selected tenant.'

  const uniqueOwners = Array.from(new Set(owners))
  if (uniqueOwners.length > 0) {
    const users = await findWithDecryption(
      em,
      User,
      { id: { $in: uniqueOwners }, tenantId: scope.tenantId, deletedAt: null },
      { fields: ['id'] },
      scope,
    )
    if (users.length !== uniqueOwners.length) {
      return 'Every owner must be an existing user of the selected tenant.'
    }
  }
  return null
}

export function perfTagSpecs(profile: PerfProfile): Array<{ slug: string; label: string; color: string; description: string }> {
  return Array.from({ length: profile.tagCount }, (_, index) => {
    const adj = TAG_ADJECTIVES[Math.floor(index / TAG_NOUNS.length) % TAG_ADJECTIVES.length]
    const noun = TAG_NOUNS[index % TAG_NOUNS.length]
    const cycle = Math.floor(index / (TAG_ADJECTIVES.length * TAG_NOUNS.length))
    const label = cycle > 0 ? `${adj} ${noun} ${cycle + 1}` : `${adj} ${noun}`
    return {
      slug: `perf-sales-tag-${String(index + 1).padStart(2, '0')}`,
      label,
      color: TAG_COLORS[index % TAG_COLORS.length],
      description: `Performance benchmark tag: ${label}.`,
    }
  })
}

export function perfChannelCodes(profile: PerfProfile): string[] {
  return profile.channels.map((entry) => entry.code)
}

export function perfShippingMethodCodes(profile: PerfProfile): string[] {
  return profile.shippingMethods.map((entry) => entry.code)
}

export function perfDeliveryWindowCodes(profile: PerfProfile): string[] {
  return profile.deliveryWindows.map((entry) => entry.code)
}

export function perfPaymentMethodCodes(profile: PerfProfile): string[] {
  return profile.paymentMethods.map((entry) => entry.code)
}

export function perfTaxRateCodes(profile: PerfProfile): string[] {
  return profile.taxRates.map((entry) => entry.code)
}

export function perfTagSlugs(profile: PerfProfile): string[] {
  return perfTagSpecs(profile).map((entry) => entry.slug)
}

async function ensureSalesSettingsAndSequences(em: EntityManager, scope: SeedScope, now: Date): Promise<string[]> {
  const existingSettings = await em.findOne(SalesSettings, {
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
  })
  if (!existingSettings) {
    em.persist(
      em.create(SalesSettings, {
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        orderNumberFormat: DEFAULT_ORDER_NUMBER_FORMAT,
        quoteNumberFormat: DEFAULT_QUOTE_NUMBER_FORMAT,
        createdAt: now,
        updatedAt: now,
      }),
    )
  }

  const usesCounter = isDatabaseRuntimeEnabled()
  const sequencesToEnsure: SalesDocumentSequence[] = []
  for (const kind of ['order', 'quote', 'return', 'invoice', 'credit_memo'] as const) {
    let seq = await em.findOne(SalesDocumentSequence, {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      documentKind: kind,
    })
    if (!seq) {
      seq = em.create(SalesDocumentSequence, {
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        documentKind: kind,
        currentValue: 0,
        usesCounter,
        createdAt: now,
        updatedAt: now,
      })
      em.persist(seq)
    }
    if (!seq.usesCounter) sequencesToEnsure.push(seq)
  }
  await em.flush()
  return sequencesToEnsure.map((seq) => seq.id)
}

async function ensurePerfChannels(em: EntityManager, scope: SeedScope, profile: PerfProfile, now: Date): Promise<ChannelRef[]> {
  const existing = await findWithDecryption(
    em,
    SalesChannel,
    { tenantId: scope.tenantId, organizationId: scope.organizationId, deletedAt: null },
    {},
    scope,
  )
  const byCode = new Map<string, SalesChannel>()
  for (const row of existing) {
    if (row.code) byCode.set(row.code.toLowerCase(), row)
  }
  const records: Array<{ record: SalesChannel; fallbackCode: string }> = []
  for (const spec of profile.channels) {
    let record = byCode.get(spec.code.toLowerCase())
    if (!record) {
      record = em.create(SalesChannel, {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        name: spec.name,
        code: spec.code,
        description: spec.description,
        status: spec.status,
        websiteUrl: spec.websiteUrl,
        contactEmail: spec.contactEmail,
        contactPhone: spec.contactPhone,
        addressLine1: spec.addressLine1,
        city: spec.city,
        region: spec.region,
        postalCode: spec.postalCode,
        country: spec.country,
        isActive: true,
        metadata: { seed: 'sales.perf' },
        createdAt: now,
        updatedAt: now,
      })
      em.persist(record)
      byCode.set(spec.code.toLowerCase(), record)
    }
    records.push({ record, fallbackCode: spec.code })
  }
  await em.flush()
  return records.map(({ record, fallbackCode }) => ({
    id: record.id,
    code: record.code ?? fallbackCode,
    name: record.name,
  }))
}

async function ensurePerfShippingMethods(
  em: EntityManager,
  scope: SeedScope,
  profile: PerfProfile,
  now: Date,
): Promise<ShippingMethodRef[]> {
  await ensureExampleShippingMethods(em, scope, { skipFlush: true })
  const existing = await em.find(SalesShippingMethod, {
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    deletedAt: null,
  })
  const byCode = new Map<string, SalesShippingMethod>()
  for (const row of existing) byCode.set(row.code.toLowerCase(), row)
  const records: Array<{ record: SalesShippingMethod; fallbackCurrency: string }> = []
  for (const spec of profile.shippingMethods) {
    let record = byCode.get(spec.code.toLowerCase())
    if (!record) {
      record = em.create(SalesShippingMethod, {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        name: spec.name,
        code: spec.code,
        description: spec.description,
        carrierCode: spec.carrierCode,
        providerKey: spec.providerKey,
        serviceLevel: spec.serviceLevel,
        estimatedTransitDays: spec.estimatedTransitDays,
        baseRateNet: spec.baseRateNet,
        baseRateGross: spec.baseRateGross,
        currencyCode: spec.currencyCode,
        isActive: true,
        metadata: { seed: 'sales.perf' },
        createdAt: now,
        updatedAt: now,
      })
      em.persist(record)
      byCode.set(spec.code.toLowerCase(), record)
    }
    records.push({ record, fallbackCurrency: spec.currencyCode })
  }
  await em.flush()
  return records.map(({ record, fallbackCurrency }) => ({
    id: record.id,
    code: record.code,
    name: record.name,
    carrierCode: record.carrierCode ?? null,
    serviceLevel: record.serviceLevel ?? null,
    baseRateNet: record.baseRateNet,
    baseRateGross: record.baseRateGross,
    currencyCode: record.currencyCode ?? fallbackCurrency,
  }))
}

async function ensurePerfDeliveryWindows(
  em: EntityManager,
  scope: SeedScope,
  profile: PerfProfile,
  now: Date,
): Promise<DeliveryWindowRef[]> {
  const existing = await em.find(SalesDeliveryWindow, {
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    deletedAt: null,
  })
  const byCode = new Map<string, SalesDeliveryWindow>()
  for (const row of existing) byCode.set(row.code.toLowerCase(), row)
  const records: SalesDeliveryWindow[] = []
  for (const spec of profile.deliveryWindows) {
    let record = byCode.get(spec.code.toLowerCase())
    if (!record) {
      record = em.create(SalesDeliveryWindow, {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        name: spec.name,
        code: spec.code,
        description: spec.description,
        leadTimeDays: spec.leadTimeDays,
        cutoffTime: spec.cutoffTime,
        timezone: spec.timezone,
        isActive: true,
        metadata: { seed: 'sales.perf' },
        createdAt: now,
        updatedAt: now,
      })
      em.persist(record)
      byCode.set(spec.code.toLowerCase(), record)
    }
    records.push(record)
  }
  await em.flush()
  return records.map((record) => ({
    id: record.id,
    code: record.code,
    name: record.name,
    leadTimeDays: record.leadTimeDays ?? null,
    cutoffTime: record.cutoffTime ?? null,
    timezone: record.timezone ?? null,
  }))
}

async function ensurePerfPaymentMethods(
  em: EntityManager,
  scope: SeedScope,
  profile: PerfProfile,
  now: Date,
): Promise<PaymentMethodRef[]> {
  await ensureExamplePaymentMethods(em, scope, { skipFlush: true })
  const existing = await em.find(SalesPaymentMethod, {
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    deletedAt: null,
  })
  const byCode = new Map<string, SalesPaymentMethod>()
  for (const row of existing) byCode.set(row.code.toLowerCase(), row)
  const records: SalesPaymentMethod[] = []
  for (const spec of profile.paymentMethods) {
    let record = byCode.get(spec.code.toLowerCase())
    if (!record) {
      record = em.create(SalesPaymentMethod, {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        name: spec.name,
        code: spec.code,
        description: spec.description,
        providerKey: spec.providerKey,
        terms: spec.terms,
        isActive: true,
        metadata: { seed: 'sales.perf' },
        createdAt: now,
        updatedAt: now,
      })
      em.persist(record)
      byCode.set(spec.code.toLowerCase(), record)
    }
    records.push(record)
  }
  await em.flush()
  return records.map((record) => ({
    id: record.id,
    code: record.code,
    name: record.name,
    providerKey: record.providerKey ?? null,
    terms: record.terms ?? null,
  }))
}

async function ensurePerfTaxRates(
  em: EntityManager,
  scope: SeedScope,
  profile: PerfProfile,
  now: Date,
): Promise<TaxRateRef[]> {
  await seedSalesTaxRates(em, scope)
  await em.flush()
  const existing = await em.find(SalesTaxRate, {
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    deletedAt: null,
  })
  const byCode = new Map<string, SalesTaxRate>()
  for (const row of existing) byCode.set(row.code.toLowerCase(), row)
  const records: SalesTaxRate[] = []
  for (const spec of profile.taxRates) {
    let record = byCode.get(spec.code.toLowerCase())
    if (!record) {
      record = em.create(SalesTaxRate, {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        name: spec.name,
        code: spec.code,
        rate: spec.rate,
        countryCode: spec.countryCode,
        priority: spec.priority,
        isCompound: false,
        isDefault: spec.isDefault,
        metadata: { seed: 'sales.perf' },
        createdAt: now,
        updatedAt: now,
      })
      em.persist(record)
      byCode.set(spec.code.toLowerCase(), record)
    }
    records.push(record)
  }
  await em.flush()
  return records.map((record) => ({
    id: record.id,
    code: record.code,
    name: record.name,
    rate: record.rate,
    countryCode: record.countryCode ?? null,
  }))
}

async function ensurePerfTags(
  em: EntityManager,
  scope: SeedScope,
  profile: PerfProfile,
  now: Date,
): Promise<TagRef[]> {
  const existing = await em.find(SalesDocumentTag, {
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
  })
  const bySlug = new Map<string, SalesDocumentTag>()
  for (const row of existing) bySlug.set(row.slug.toLowerCase(), row)
  const records: SalesDocumentTag[] = []
  for (const spec of perfTagSpecs(profile)) {
    let record = bySlug.get(spec.slug.toLowerCase())
    if (!record) {
      record = em.create(SalesDocumentTag, {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        slug: spec.slug,
        label: spec.label,
        color: spec.color,
        description: spec.description,
        createdAt: now,
        updatedAt: now,
      })
      em.persist(record)
      bySlug.set(spec.slug.toLowerCase(), record)
    }
    records.push(record)
  }
  await em.flush()
  return records.map((record) => ({ id: record.id, slug: record.slug, label: record.label }))
}

async function loadStatusEntries(
  em: EntityManager,
  scope: SeedScope,
  kind: SalesDictionaryKind,
): Promise<StatusEntryRef[]> {
  const def = getSalesDictionaryDefinition(kind)
  const dictionary = await em.findOne(Dictionary, {
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    key: def.key,
    deletedAt: null,
  })
  if (!dictionary) return []
  const entries = await findWithDecryption(
    em,
    DictionaryEntry,
    { dictionary, tenantId: scope.tenantId, organizationId: scope.organizationId },
    { orderBy: { value: 'ASC' } },
    scope,
  )
  return entries.map((entry) => ({ id: entry.id, value: entry.value, label: entry.label }))
}

export async function loadStatusDictionaries(em: EntityManager, scope: SeedScope): Promise<StatusDictionaries> {
  const [order, orderLine, shipment, payment] = await Promise.all([
    loadStatusEntries(em, scope, 'order-status'),
    loadStatusEntries(em, scope, 'order-line-status'),
    loadStatusEntries(em, scope, 'shipment-status'),
    loadStatusEntries(em, scope, 'payment-status'),
  ])
  return { order, orderLine, shipment, payment }
}

export const PERF_UNIT_DICTIONARY_KEYS = ['unit', 'units', 'measurement_units'] as const

export const PERF_UNITS = [
  { value: 'pcs', label: 'Pieces (piece)' },
  { value: 'box', label: 'Box (piece)' },
] as const

export async function ensurePerfUnits(
  em: EntityManager,
  scope: SeedScope,
  now: Date,
): Promise<void> {
  let dictionary = await em.findOne(
    Dictionary,
    {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      key: { $in: [...PERF_UNIT_DICTIONARY_KEYS] },
      deletedAt: null,
      isActive: true,
    },
    { orderBy: { createdAt: 'asc' } },
  )
  if (!dictionary) {
    const existingUnitDictionary = await em.findOne(Dictionary, {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      key: 'unit',
    })
    if (existingUnitDictionary) {
      existingUnitDictionary.deletedAt = null
      existingUnitDictionary.isActive = true
      existingUnitDictionary.updatedAt = now
      em.persist(existingUnitDictionary)
      dictionary = existingUnitDictionary
    } else {
      dictionary = em.create(Dictionary, {
        key: 'unit',
        name: 'Units of measure',
        description: 'Reusable units for catalog products and pricing.',
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        isSystem: true,
        isActive: true,
        managerVisibility: 'default',
        createdAt: now,
        updatedAt: now,
      })
      em.persist(dictionary)
    }
    await em.flush()
  }

  const existingEntries = await em.find(DictionaryEntry, {
    dictionary,
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
  })
  const existingNormalized = new Set<string>()
  for (const entry of existingEntries) {
    if (entry.normalizedValue) existingNormalized.add(entry.normalizedValue.trim().toLowerCase())
    if (entry.value) existingNormalized.add(normalizeDictionaryValue(entry.value))
  }

  let createdAny = false
  for (const unit of PERF_UNITS) {
    const normalizedValue = normalizeDictionaryValue(unit.value)
    if (existingNormalized.has(normalizedValue)) continue
    em.persist(
      em.create(DictionaryEntry, {
        dictionary,
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        value: unit.value,
        normalizedValue,
        label: unit.label,
        color: null,
        icon: null,
        createdAt: now,
        updatedAt: now,
      }),
    )
    existingNormalized.add(normalizedValue)
    createdAny = true
  }
  if (createdAny) {
    await em.flush()
  }
}

export async function ensurePerfSetup(
  em: EntityManager,
  scope: SeedScope,
  profile: PerfProfile,
  owners: readonly string[],
  now: Date,
): Promise<{ refs: SeedRefs; sequenceIdsToCreate: string[] }> {
  await seedSalesDictionaries(em, scope)
  await em.flush()
  await ensurePerfUnits(em, scope, now)
  const sequenceIdsToCreate = await ensureSalesSettingsAndSequences(em, scope, now)
  await seedSalesChannelsToggle(em)
  const channels = await ensurePerfChannels(em, scope, profile, now)
  const shippingMethods = await ensurePerfShippingMethods(em, scope, profile, now)
  const deliveryWindows = await ensurePerfDeliveryWindows(em, scope, profile, now)
  const paymentMethods = await ensurePerfPaymentMethods(em, scope, profile, now)
  const taxRates = await ensurePerfTaxRates(em, scope, profile, now)
  const tags = await ensurePerfTags(em, scope, profile, now)
  const statuses = await loadStatusDictionaries(em, scope)
  return {
    refs: {
      owners: [...owners],
      channels,
      shippingMethods,
      deliveryWindows,
      paymentMethods,
      taxRates,
      tags,
      statuses,
    },
    sequenceIdsToCreate,
  }
}

export async function ensureBackingDocumentSequences(em: EntityManager, sequenceIds: readonly string[]): Promise<void> {
  if (isDatabaseRuntimeEnabled()) return
  for (const id of sequenceIds) {
    await createDocumentSequence(em, id)
  }
}

export function defaultStatusDictionaries(namespace: string): StatusDictionaries {
  const make = (kind: string, values: readonly string[]): StatusEntryRef[] =>
    values.map((value) => ({ id: uuidV5(namespace, `status:${kind}:${value}`), value, label: value }))
  return {
    order: make('order', ['draft', 'pending_approval', 'approved', 'rejected', 'sent', 'confirmed', 'in_fulfillment', 'fulfilled', 'on_hold', 'canceled']),
    orderLine: make('order-line', ['pending', 'allocated', 'picking', 'packed', 'shipped', 'delivered', 'backordered', 'returned', 'canceled']),
    shipment: make('shipment', ['pending', 'packed', 'shipped', 'in_transit', 'delivered', 'canceled', 'returned']),
    payment: make('payment', ['pending', 'authorized', 'captured', 'received', 'refunded', 'failed', 'canceled']),
  }
}

export function buildPlaceholderRefs(namespace: string, profile: PerfProfile, owners: readonly string[]): SeedRefs {
  return {
    owners: [...owners],
    channels: profile.channels.map((spec) => ({
      id: uuidV5(namespace, `channel:${spec.code}`),
      code: spec.code,
      name: spec.name,
    })),
    shippingMethods: profile.shippingMethods.map((spec) => ({
      id: uuidV5(namespace, `shipping:${spec.code}`),
      code: spec.code,
      name: spec.name,
      carrierCode: spec.carrierCode,
      serviceLevel: spec.serviceLevel,
      baseRateNet: spec.baseRateNet,
      baseRateGross: spec.baseRateGross,
      currencyCode: spec.currencyCode,
    })),
    deliveryWindows: profile.deliveryWindows.map((spec) => ({
      id: uuidV5(namespace, `delivery-window:${spec.code}`),
      code: spec.code,
      name: spec.name,
      leadTimeDays: spec.leadTimeDays,
      cutoffTime: spec.cutoffTime,
      timezone: spec.timezone,
    })),
    paymentMethods: profile.paymentMethods.map((spec) => ({
      id: uuidV5(namespace, `payment-method:${spec.code}`),
      code: spec.code,
      name: spec.name,
      providerKey: spec.providerKey,
      terms: spec.terms,
    })),
    taxRates: profile.taxRates.map((spec) => ({
      id: uuidV5(namespace, `tax-rate:${spec.code}`),
      code: spec.code,
      name: spec.name,
      rate: spec.rate,
      countryCode: spec.countryCode,
    })),
    tags: perfTagSpecs(profile).map((spec) => ({
      id: uuidV5(namespace, `tag:${spec.slug}`),
      slug: spec.slug,
      label: spec.label,
    })),
    statuses: defaultStatusDictionaries(namespace),
  }
}
