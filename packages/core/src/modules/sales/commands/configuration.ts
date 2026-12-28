import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { CommandHandler, CommandRuntimeContext, CommandUndoLogEntry } from '@open-mercato/shared/lib/commands'
import {
  buildChanges,
  requireId,
  parseWithCustomFields,
  setCustomFieldsIfAny,
  emitCrudSideEffects,
  emitCrudUndoSideEffects,
} from '@open-mercato/shared/lib/commands/helpers'
import type { EntityManager } from '@mikro-orm/postgresql'
import { notFound } from '@open-mercato/shared/lib/crud/errors'
import { enforceCommandOptimisticLockWithGuards } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { loadCustomFieldSnapshot, buildCustomFieldResetMap } from '@open-mercato/shared/lib/commands/customFieldSnapshots'
import { makeCreateRedo } from '@open-mercato/shared/lib/commands/redo'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import type { ActionLogService } from '@open-mercato/core/modules/audit_logs/services/actionLogService'
import { z } from 'zod'
import { E } from '#generated/entities.ids.generated'
import type { CrudEventsConfig, CrudIndexerConfig } from '@open-mercato/shared/lib/crud/types'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import type { UndoPayload } from '@open-mercato/shared/lib/commands/undo'
import {
  SalesChannel,
  SalesDeliveryWindow,
  SalesPaymentMethod,
  SalesShippingMethod,
  SalesTaxRate,
} from '../data/entities'
import { resolveDictionaryEntryValue } from '../lib/dictionaries'
import {
  channelCreateSchema,
  channelUpdateSchema,
  deliveryWindowCreateSchema,
  deliveryWindowUpdateSchema,
  paymentMethodCreateSchema,
  paymentMethodUpdateSchema,
  shippingMethodCreateSchema,
  shippingMethodUpdateSchema,
  taxRateCreateSchema,
  taxRateUpdateSchema,
  type ChannelCreateInput,
  type ChannelUpdateInput,
  type DeliveryWindowCreateInput,
  type DeliveryWindowUpdateInput,
  type PaymentMethodCreateInput,
  type PaymentMethodUpdateInput,
  type ShippingMethodCreateInput,
  type ShippingMethodUpdateInput,
  type TaxRateCreateInput,
  type TaxRateUpdateInput,
} from '../data/validators'
import {
  assertFound,
  cloneJson,
  ensureOrganizationScope,
  ensureSameScope,
  ensureTenantScope,
  exactAmountString,
  extractUndoPayload,
  toNumericString,
} from './shared'
import { withExactAmounts } from '@open-mercato/shared/lib/decimal'
import { SHIPPING_METHOD_EXACT_AMOUNT_FIELDS } from '../lib/exactAmountFields'

type ChannelSnapshot = {
  id: string
  organizationId: string
  tenantId: string
  name: string
  code: string | null
  description: string | null
  statusEntryId: string | null
  status: string | null
  websiteUrl: string | null
  contactEmail: string | null
  contactPhone: string | null
  addressLine1: string | null
  addressLine2: string | null
  city: string | null
  region: string | null
  postalCode: string | null
  country: string | null
  latitude: string | null
  longitude: string | null
  metadata: Record<string, unknown> | null
  isActive: boolean
  custom: Record<string, unknown> | null
}

type DeliveryWindowSnapshot = {
  id: string
  organizationId: string
  tenantId: string
  name: string
  code: string
  description: string | null
  leadTimeDays: number | null
  cutoffTime: string | null
  timezone: string | null
  metadata: Record<string, unknown> | null
  isActive: boolean
  custom: Record<string, unknown> | null
}

type ShippingMethodSnapshot = {
  id: string
  organizationId: string
  tenantId: string
  name: string
  code: string
  description: string | null
  carrierCode: string | null
  providerKey: string | null
  serviceLevel: string | null
  estimatedTransitDays: number | null
  baseRateNet: string
  baseRateGross: string
  currencyCode: string | null
  metadata: Record<string, unknown> | null
  providerSettings: Record<string, unknown> | null
  isActive: boolean
  custom: Record<string, unknown> | null
}

type PaymentMethodSnapshot = {
  id: string
  organizationId: string
  tenantId: string
  name: string
  code: string
  description: string | null
  providerKey: string | null
  terms: string | null
  metadata: Record<string, unknown> | null
  providerSettings: Record<string, unknown> | null
  isActive: boolean
  custom: Record<string, unknown> | null
}

type TaxRateSnapshot = {
  id: string
  organizationId: string
  tenantId: string
  name: string
  code: string
  rate: string
  countryCode: string | null
  regionCode: string | null
  postalCode: string | null
  city: string | null
  customerGroupId: string | null
  productCategoryId: string | null
  channelId: string | null
  priority: number
  isCompound: boolean
  isDefault: boolean
  metadata: Record<string, unknown> | null
  startsAt: string | null
  endsAt: string | null
  custom: Record<string, unknown> | null
}

type TaxRateScope = Pick<TaxRateSnapshot, 'tenantId' | 'organizationId'>

const displacedTaxRateSchema = z.object({ id: z.uuid(), updatedAt: z.iso.datetime() })
const displacedTaxRatesSchema = z.array(displacedTaxRateSchema)
type DisplacedTaxRate = z.infer<typeof displacedTaxRateSchema>
type TaxRateAudit = Pick<ActionLogService, 'log' | 'updateTransactionalContext'>
const taxRateIndexer: CrudIndexerConfig = { entityType: E.sales.sales_tax_rate }

function mergeProviderSettings(
  metadata: Record<string, unknown> | null | undefined,
  settings: Record<string, unknown> | null | undefined
) {
  const base =
    metadata && typeof metadata === 'object'
      ? cloneJson(metadata)
      : {}
  if (settings && typeof settings === 'object' && Object.keys(settings).length > 0) {
    return { ...base, providerSettings: cloneJson(settings) }
  }
  return Object.keys(base).length ? base : null
}

function readProviderSettings(metadata: Record<string, unknown> | null | undefined) {
  if (!metadata || typeof metadata !== 'object') return null
  const raw = (metadata as Record<string, unknown>).providerSettings
  if (raw && typeof raw === 'object') {
    return cloneJson(raw as Record<string, unknown>)
  }
  return null
}


const channelCrudEvents: CrudEventsConfig<SalesChannel> = {
  module: 'sales',
  entity: 'channel',
  persistent: true,
  buildPayload: (ctx) => ({
    id: ctx.identifiers.id,
    organizationId: ctx.identifiers.organizationId,
    tenantId: ctx.identifiers.tenantId,
  }),
}

const channelCrudIndexer: CrudIndexerConfig<SalesChannel> = {
  entityType: E.sales.sales_channel,
}

async function loadChannelSnapshot(em: EntityManager, id: string): Promise<ChannelSnapshot | null> {
  const channel = await findOneWithDecryption(em, SalesChannel, { id, deletedAt: null }, {})
  if (!channel) return null
  const custom = await loadCustomFieldSnapshot(em, {
    entityId: E.sales.sales_channel,
    recordId: channel.id,
    tenantId: channel.tenantId,
    organizationId: channel.organizationId,
  })
  return {
    id: channel.id,
    organizationId: channel.organizationId,
    tenantId: channel.tenantId,
    name: channel.name,
    code: channel.code ?? null,
    description: channel.description ?? null,
    statusEntryId: channel.statusEntryId ?? null,
    status: channel.status ?? null,
    websiteUrl: channel.websiteUrl ?? null,
    contactEmail: channel.contactEmail ?? null,
    contactPhone: channel.contactPhone ?? null,
    addressLine1: channel.addressLine1 ?? null,
    addressLine2: channel.addressLine2 ?? null,
    city: channel.city ?? null,
    region: channel.region ?? null,
    postalCode: channel.postalCode ?? null,
    country: channel.country ?? null,
    latitude: channel.latitude ?? null,
    longitude: channel.longitude ?? null,
    metadata: channel.metadata ? cloneJson(channel.metadata) : null,
    isActive: channel.isActive,
    custom: Object.keys(custom).length ? custom : null,
  }
}

function channelSeedFromSnapshot(snapshot: ChannelSnapshot) {
  return {
    id: snapshot.id,
    organizationId: snapshot.organizationId,
    tenantId: snapshot.tenantId,
    name: snapshot.name,
    code: snapshot.code ?? null,
    description: snapshot.description ?? null,
    statusEntryId: snapshot.statusEntryId ?? null,
    status: snapshot.status ?? null,
    websiteUrl: snapshot.websiteUrl ?? null,
    contactEmail: snapshot.contactEmail ?? null,
    contactPhone: snapshot.contactPhone ?? null,
    addressLine1: snapshot.addressLine1 ?? null,
    addressLine2: snapshot.addressLine2 ?? null,
    city: snapshot.city ?? null,
    region: snapshot.region ?? null,
    postalCode: snapshot.postalCode ?? null,
    country: snapshot.country ?? null,
    latitude: snapshot.latitude ?? null,
    longitude: snapshot.longitude ?? null,
    metadata: snapshot.metadata ? cloneJson(snapshot.metadata) : null,
    isActive: snapshot.isActive,
    createdAt: new Date(),
    updatedAt: new Date(),
  }
}

function deliveryWindowSeedFromSnapshot(snapshot: DeliveryWindowSnapshot) {
  return {
    id: snapshot.id,
    organizationId: snapshot.organizationId,
    tenantId: snapshot.tenantId,
    name: snapshot.name,
    code: snapshot.code,
    description: snapshot.description ?? null,
    leadTimeDays: snapshot.leadTimeDays ?? null,
    cutoffTime: snapshot.cutoffTime ?? null,
    timezone: snapshot.timezone ?? null,
    metadata: snapshot.metadata ? cloneJson(snapshot.metadata) : null,
    isActive: snapshot.isActive,
    createdAt: new Date(),
    updatedAt: new Date(),
  }
}

function shippingMethodSeedFromSnapshot(snapshot: ShippingMethodSnapshot) {
  return {
    id: snapshot.id,
    organizationId: snapshot.organizationId,
    tenantId: snapshot.tenantId,
    name: snapshot.name,
    code: snapshot.code,
    description: snapshot.description ?? null,
    carrierCode: snapshot.carrierCode ?? null,
    providerKey: snapshot.providerKey ?? null,
    serviceLevel: snapshot.serviceLevel ?? null,
    estimatedTransitDays: snapshot.estimatedTransitDays ?? null,
    baseRateNet: snapshot.baseRateNet,
    baseRateGross: snapshot.baseRateGross,
    currencyCode: snapshot.currencyCode ?? null,
    metadata: mergeProviderSettings(snapshot.metadata, snapshot.providerSettings),
    isActive: snapshot.isActive,
    createdAt: new Date(),
    updatedAt: new Date(),
  }
}

function paymentMethodSeedFromSnapshot(snapshot: PaymentMethodSnapshot) {
  return {
    id: snapshot.id,
    organizationId: snapshot.organizationId,
    tenantId: snapshot.tenantId,
    name: snapshot.name,
    code: snapshot.code,
    description: snapshot.description ?? null,
    providerKey: snapshot.providerKey ?? null,
    terms: snapshot.terms ?? null,
    metadata: mergeProviderSettings(snapshot.metadata, snapshot.providerSettings),
    isActive: snapshot.isActive,
    createdAt: new Date(),
    updatedAt: new Date(),
  }
}

function taxRateSeedFromSnapshot(snapshot: TaxRateSnapshot) {
  return {
    id: snapshot.id,
    organizationId: snapshot.organizationId,
    tenantId: snapshot.tenantId,
    name: snapshot.name,
    code: snapshot.code,
    rate: snapshot.rate,
    countryCode: snapshot.countryCode ?? null,
    regionCode: snapshot.regionCode ?? null,
    postalCode: snapshot.postalCode ?? null,
    city: snapshot.city ?? null,
    customerGroupId: snapshot.customerGroupId ?? null,
    productCategoryId: snapshot.productCategoryId ?? null,
    channelId: snapshot.channelId ?? null,
    priority: snapshot.priority,
    isCompound: snapshot.isCompound,
    isDefault: snapshot.isDefault,
    metadata: snapshot.metadata ? cloneJson(snapshot.metadata) : null,
    startsAt: snapshot.startsAt ? new Date(snapshot.startsAt) : null,
    endsAt: snapshot.endsAt ? new Date(snapshot.endsAt) : null,
    createdAt: new Date(),
    updatedAt: new Date(),
  }
}

async function loadDeliveryWindowSnapshot(
  em: EntityManager,
  id: string
): Promise<DeliveryWindowSnapshot | null> {
  const record = await em.findOne(SalesDeliveryWindow, { id, deletedAt: null })
  if (!record) return null
  const custom = await loadCustomFieldSnapshot(em, {
    entityId: E.sales.sales_delivery_window,
    recordId: record.id,
    tenantId: record.tenantId,
    organizationId: record.organizationId,
  })
  return {
    id: record.id,
    organizationId: record.organizationId,
    tenantId: record.tenantId,
    name: record.name,
    code: record.code,
    description: record.description ?? null,
    leadTimeDays: record.leadTimeDays ?? null,
    cutoffTime: record.cutoffTime ?? null,
    timezone: record.timezone ?? null,
    metadata: record.metadata ? cloneJson(record.metadata) : null,
    isActive: record.isActive,
    custom: Object.keys(custom).length ? custom : null,
  }
}

async function loadShippingMethodSnapshot(
  em: EntityManager,
  id: string
): Promise<ShippingMethodSnapshot | null> {
  const record = await em.findOne(SalesShippingMethod, { id, deletedAt: null })
  if (!record) return null
  const custom = await loadCustomFieldSnapshot(em, {
    entityId: E.sales.sales_shipping_method,
    recordId: record.id,
    tenantId: record.tenantId,
    organizationId: record.organizationId,
  })
  return {
    id: record.id,
    organizationId: record.organizationId,
    tenantId: record.tenantId,
    name: record.name,
    code: record.code,
    description: record.description ?? null,
    carrierCode: record.carrierCode ?? null,
    providerKey: record.providerKey ?? null,
    serviceLevel: record.serviceLevel ?? null,
    estimatedTransitDays: record.estimatedTransitDays ?? null,
    baseRateNet: record.baseRateNet,
    baseRateGross: record.baseRateGross,
    currencyCode: record.currencyCode ?? null,
    metadata: record.metadata ? cloneJson(record.metadata) : null,
    providerSettings:
      record.metadata && typeof record.metadata === 'object' && record.metadata.providerSettings
        ? cloneJson(record.metadata.providerSettings as Record<string, unknown>)
        : null,
    isActive: record.isActive,
    custom: Object.keys(custom).length ? custom : null,
  }
}

async function loadPaymentMethodSnapshot(
  em: EntityManager,
  id: string
): Promise<PaymentMethodSnapshot | null> {
  const record = await em.findOne(SalesPaymentMethod, { id, deletedAt: null })
  if (!record) return null
  const custom = await loadCustomFieldSnapshot(em, {
    entityId: E.sales.sales_payment_method,
    recordId: record.id,
    tenantId: record.tenantId,
    organizationId: record.organizationId,
  })
  return {
    id: record.id,
    organizationId: record.organizationId,
    tenantId: record.tenantId,
    name: record.name,
    code: record.code,
    description: record.description ?? null,
    providerKey: record.providerKey ?? null,
    terms: record.terms ?? null,
    metadata: record.metadata ? cloneJson(record.metadata) : null,
    providerSettings:
      record.metadata && typeof record.metadata === 'object' && record.metadata.providerSettings
        ? cloneJson(record.metadata.providerSettings as Record<string, unknown>)
        : null,
    isActive: record.isActive,
    custom: Object.keys(custom).length ? custom : null,
  }
}

async function findTaxRateForCommand(em: EntityManager, ctx: CommandRuntimeContext, id: string) {
  const tenantId = ctx.auth?.tenantId
  const allowedIds = ctx.organizationScope?.allowedIds
  const currentOrg = ctx.selectedOrganizationId ?? ctx.auth?.orgId
  const organizationIds = ctx.organizationScope ? allowedIds : currentOrg ? [currentOrg] : null
  const record = await findOneWithDecryption(em, SalesTaxRate, {
    id,
    deletedAt: null,
    ...(tenantId ? { tenantId } : {}),
    ...(organizationIds && !ctx.auth?.isSuperAdmin ? { organizationId: { $in: organizationIds } } : {}),
  }, undefined, { tenantId })
  if (record) {
    ensureTenantScope(ctx, record.tenantId)
    ensureOrganizationScope(ctx, record.organizationId)
  }
  return record
}

async function loadTaxRateSnapshot(em: EntityManager, ctx: CommandRuntimeContext, id: string, scope?: TaxRateScope): Promise<TaxRateSnapshot | null> {
  const record = scope
    ? await findOneWithDecryption(em, SalesTaxRate, { ...scope, id, deletedAt: null }, { refresh: true }, scope)
    : await findTaxRateForCommand(em, ctx, id)
  if (!record) return null
  const custom = await loadCustomFieldSnapshot(em, {
    entityId: E.sales.sales_tax_rate,
    recordId: record.id,
    tenantId: record.tenantId,
    organizationId: record.organizationId,
  })
  return {
    id: record.id,
    organizationId: record.organizationId,
    tenantId: record.tenantId,
    name: record.name,
    code: record.code,
    rate: record.rate,
    countryCode: record.countryCode ?? null,
    regionCode: record.regionCode ?? null,
    postalCode: record.postalCode ?? null,
    city: record.city ?? null,
    customerGroupId: record.customerGroupId ?? null,
    productCategoryId: record.productCategoryId ?? null,
    channelId: record.channelId ?? null,
    priority: record.priority,
    isCompound: record.isCompound,
    isDefault: record.isDefault,
    metadata: record.metadata ? cloneJson(record.metadata) : null,
    startsAt: record.startsAt ? record.startsAt.toISOString() : null,
    endsAt: record.endsAt ? record.endsAt.toISOString() : null,
    custom: Object.keys(custom).length ? custom : null,
  }
}

function applyChannelSnapshot(record: SalesChannel, snapshot: ChannelSnapshot): void {
  record.organizationId = snapshot.organizationId
  record.tenantId = snapshot.tenantId
  record.name = snapshot.name
  record.code = snapshot.code ?? null
  record.description = snapshot.description ?? null
  record.statusEntryId = snapshot.statusEntryId ?? null
  record.status = snapshot.status ?? null
  record.websiteUrl = snapshot.websiteUrl ?? null
  record.contactEmail = snapshot.contactEmail ?? null
  record.contactPhone = snapshot.contactPhone ?? null
  record.addressLine1 = snapshot.addressLine1 ?? null
  record.addressLine2 = snapshot.addressLine2 ?? null
  record.city = snapshot.city ?? null
  record.region = snapshot.region ?? null
  record.postalCode = snapshot.postalCode ?? null
  record.country = snapshot.country ?? null
  record.latitude = snapshot.latitude ?? null
  record.longitude = snapshot.longitude ?? null
  record.metadata = snapshot.metadata ? cloneJson(snapshot.metadata) : null
  record.isActive = snapshot.isActive
}

function applyDeliveryWindowSnapshot(
  record: SalesDeliveryWindow,
  snapshot: DeliveryWindowSnapshot
): void {
  record.organizationId = snapshot.organizationId
  record.tenantId = snapshot.tenantId
  record.name = snapshot.name
  record.code = snapshot.code
  record.description = snapshot.description ?? null
  record.leadTimeDays = snapshot.leadTimeDays ?? null
  record.cutoffTime = snapshot.cutoffTime ?? null
  record.timezone = snapshot.timezone ?? null
  record.metadata = snapshot.metadata ? cloneJson(snapshot.metadata) : null
  record.isActive = snapshot.isActive
}

function applyShippingMethodSnapshot(
  record: SalesShippingMethod,
  snapshot: ShippingMethodSnapshot
): void {
  record.organizationId = snapshot.organizationId
  record.tenantId = snapshot.tenantId
  record.name = snapshot.name
  record.code = snapshot.code
  record.description = snapshot.description ?? null
  record.carrierCode = snapshot.carrierCode ?? null
  record.providerKey = snapshot.providerKey ?? null
  record.serviceLevel = snapshot.serviceLevel ?? null
  record.estimatedTransitDays = snapshot.estimatedTransitDays ?? null
  record.baseRateNet = snapshot.baseRateNet
  record.baseRateGross = snapshot.baseRateGross
  record.currencyCode = snapshot.currencyCode ?? null
  record.metadata = mergeProviderSettings(snapshot.metadata, snapshot.providerSettings)
  record.isActive = snapshot.isActive
}

function applyPaymentMethodSnapshot(
  record: SalesPaymentMethod,
  snapshot: PaymentMethodSnapshot
): void {
  record.organizationId = snapshot.organizationId
  record.tenantId = snapshot.tenantId
  record.name = snapshot.name
  record.code = snapshot.code
  record.description = snapshot.description ?? null
  record.providerKey = snapshot.providerKey ?? null
  record.terms = snapshot.terms ?? null
  record.metadata = mergeProviderSettings(snapshot.metadata, snapshot.providerSettings)
  record.isActive = snapshot.isActive
}

function applyTaxRateSnapshot(record: SalesTaxRate, snapshot: TaxRateSnapshot): void {
  record.organizationId = snapshot.organizationId
  record.tenantId = snapshot.tenantId
  record.name = snapshot.name
  record.code = snapshot.code
  record.rate = snapshot.rate
  record.countryCode = snapshot.countryCode ?? null
  record.regionCode = snapshot.regionCode ?? null
  record.postalCode = snapshot.postalCode ?? null
  record.city = snapshot.city ?? null
  record.customerGroupId = snapshot.customerGroupId ?? null
  record.productCategoryId = snapshot.productCategoryId ?? null
  record.channelId = snapshot.channelId ?? null
  record.priority = snapshot.priority
  record.isCompound = snapshot.isCompound
  record.isDefault = snapshot.isDefault
  record.metadata = snapshot.metadata ? cloneJson(snapshot.metadata) : null
  record.startsAt = snapshot.startsAt ? new Date(snapshot.startsAt) : null
  record.endsAt = snapshot.endsAt ? new Date(snapshot.endsAt) : null
}

async function translateChannelNotFound(): Promise<string> {
  const { translate } = await resolveTranslations()
  return translate('sales.errors.channelNotFound', 'Channel not found')
}

async function translateDeliveryWindowNotFound(): Promise<string> {
  const { translate } = await resolveTranslations()
  return translate('sales.errors.deliveryWindowNotFound', 'Delivery window not found')
}

async function translateShippingMethodNotFound(): Promise<string> {
  const { translate } = await resolveTranslations()
  return translate('sales.errors.shippingMethodNotFound', 'Shipping method not found')
}

async function translatePaymentMethodNotFound(): Promise<string> {
  const { translate } = await resolveTranslations()
  return translate('sales.errors.paymentMethodNotFound', 'Payment method not found')
}

async function translateTaxRateNotFound(): Promise<string> {
  const { translate } = await resolveTranslations()
  return translate('sales.errors.taxRateNotFound', 'Tax rate not found')
}

function resolveScopeFromUpdate<T extends { organizationId: string; tenantId: string }>(
  entity: T,
  patch: { organizationId?: string; tenantId?: string },
  ctx: Parameters<typeof ensureTenantScope>[0],
  notFoundMessage?: string,
): { organizationId: string; tenantId: string } {
  const organizationId = patch.organizationId ?? entity.organizationId
  const tenantId = patch.tenantId ?? entity.tenantId
  ensureTenantScope(ctx, tenantId, notFoundMessage)
  ensureOrganizationScope(ctx, organizationId)
  ensureSameScope(entity, organizationId, tenantId)
  return { organizationId, tenantId }
}

async function runTaxRateWrite(
  ctx: CommandRuntimeContext,
  write: (bound: CommandRuntimeContext) => Promise<{ taxRateId: string }>,
): Promise<{ taxRateId: string }> {
  const em = getTaxRateEntityManager(ctx)
  let result!: { taxRateId: string }
  await withAtomicFlush(em, [async () => {
    result = await write({ ...ctx, transactionalEm: em })
  }], { transaction: true })
  return result
}

function getTaxRateEntityManager(ctx: CommandRuntimeContext): EntityManager {
  return ctx.transactionalEm ?? (ctx.container.resolve('em') as EntityManager).fork()
}

function taxRateScope(record: TaxRateScope): TaxRateScope {
  return { organizationId: record.organizationId, tenantId: record.tenantId }
}

async function lockTaxRateDefaults(em: EntityManager, scope: TaxRateScope): Promise<void> {
  await em.execute('select pg_advisory_xact_lock(hashtextextended(?, 0))', [
    `sales.tax-rates.default:${scope.tenantId}:${scope.organizationId}`,
  ])
}

async function enforceTaxRateVersion(ctx: CommandRuntimeContext, record: SalesTaxRate): Promise<void> {
  await enforceCommandOptimisticLockWithGuards(ctx.container, {
    resourceKind: 'sales.tax.rate',
    resourceId: record.id,
    current: record.updatedAt,
    request: ctx.request,
  })
}

async function queueTaxRateIndexChange(
  ctx: CommandRuntimeContext,
  action: 'created' | 'updated' | 'deleted',
  record: Pick<SalesTaxRate, 'id' | 'tenantId' | 'organizationId'>,
): Promise<void> {
  await emitCrudSideEffects({
    dataEngine: ctx.container.resolve('dataEngine'),
    action,
    entity: record,
    identifiers: { ...taxRateScope(record), id: record.id },
    indexer: taxRateIndexer,
  })
}

async function logTaxRateDefaultChange(
  audit: TaxRateAudit | undefined,
  em: EntityManager,
  ctx: CommandRuntimeContext,
  record: Pick<SalesTaxRate, 'id' | 'tenantId' | 'organizationId'>,
  affectedId: string,
  isDefault: boolean,
): Promise<void> {
  if (!audit) return
  const { translate } = await resolveTranslations()
  await audit.log({
    ...taxRateScope(record),
    actorUserId: ctx.auth?.sub ?? null,
    commandId: 'sales.tax-rates.default.update',
    actionLabel: isDefault
      ? translate('sales.audit.tax-rates.restoreDefault', 'Restore default tax rate')
      : translate('sales.audit.tax-rates.demoteDefault', 'Remove default from tax rate'),
    resourceKind: 'sales.tax-rate',
    resourceId: affectedId,
    relatedResourceKind: 'sales.tax-rate',
    relatedResourceId: record.id,
    changes: buildChanges({ isDefault: !isDefault }, { isDefault }, ['isDefault']),
  }, em)
}

async function deactivateOtherDefaultTaxRates(
  em: EntityManager,
  record: SalesTaxRate,
  ctx: CommandRuntimeContext,
): Promise<DisplacedTaxRate[]> {
  const scope = taxRateScope(record)
  const where = { ...scope, deletedAt: null, isDefault: true, id: { $ne: record.id } }
  const defaults = await findWithDecryption(em, SalesTaxRate, where, { orderBy: { updatedAt: 'DESC', id: 'ASC' } }, scope)
  const updatedAt = new Date(Math.max(Date.now(), ...defaults.map((previous) => previous.updatedAt.getTime() + 1)))
  await em.nativeUpdate(
    SalesTaxRate,
    where,
    { isDefault: false, updatedAt },
  )
  const audit = tryResolve<TaxRateAudit>(ctx.container, 'actionLogService')
  for (const previous of defaults) {
    await logTaxRateDefaultChange(audit, em, ctx, record, previous.id, false)
    await queueTaxRateIndexChange(ctx, 'updated', previous)
  }
  return defaults.map((previous) => ({ id: previous.id, updatedAt: updatedAt.toISOString() }))
}

async function restoreDisplacedTaxRateOnRedo(
  ctx: CommandRuntimeContext,
  logEntry: CommandUndoLogEntry,
  record: Pick<SalesTaxRate, 'id' | 'tenantId' | 'organizationId'>,
): Promise<void> {
  const displaced = displacedTaxRatesSchema.safeParse(logEntry.contextJson?.displacedTaxRateDefaults)
  if (!displaced.success || displaced.data.length === 0) return

  const em = getTaxRateEntityManager(ctx)
  const scope = taxRateScope(record)
  const activeDefault = await findOneWithDecryption(em, SalesTaxRate, { ...scope, isDefault: true, deletedAt: null }, {}, scope)
  if (activeDefault) return

  for (const previous of displaced.data) {
    const previousVersion = new Date(previous.updatedAt)
    const restored = await em.nativeUpdate(
      SalesTaxRate,
      { ...scope, id: previous.id, isDefault: false, deletedAt: null, updatedAt: previousVersion },
      { isDefault: true, updatedAt: new Date(Math.max(Date.now(), previousVersion.getTime() + 1)) },
    )
    if (restored) {
      const audit = tryResolve<TaxRateAudit>(ctx.container, 'actionLogService')
      await logTaxRateDefaultChange(audit, em, ctx, record, previous.id, true)
      await queueTaxRateIndexChange(ctx, 'updated', { ...scope, id: previous.id })
      return
    }
  }
}

async function restoreTaxRateFromSnapshot(
  ctx: CommandRuntimeContext,
  logEntry: CommandUndoLogEntry,
  before: TaxRateSnapshot,
  options: { keepCurrentIsDefault: boolean; replaceCustomFields: Record<string, unknown> },
) {
  const em = getTaxRateEntityManager(ctx)
  const restore = async (tx: EntityManager) => {
    const scope = taxRateScope(before)
    await lockTaxRateDefaults(tx, scope)
    let record = await findOneWithDecryption(
      tx,
      SalesTaxRate,
      { id: before.id, tenantId: before.tenantId, organizationId: before.organizationId },
      {},
      scope,
    )
    const existed = Boolean(record)
    if (!record) {
      record = tx.create(SalesTaxRate, taxRateSeedFromSnapshot(before))
      tx.persist(record)
    }
    const currentIsDefault = record.isDefault
    applyTaxRateSnapshot(record, before)
    if (options.keepCurrentIsDefault) {
      record.isDefault = currentIsDefault
    }
    await tx.flush()
    const displaced = record.isDefault ? await deactivateOtherDefaultTaxRates(tx, record, ctx) : []
    const { displacedTaxRateDefaults: previousDisplacement, ...otherContext } = logEntry.contextJson ?? {}
    if (logEntry.id && (displaced.length || previousDisplacement !== undefined)) {
      const audit = tryResolve<TaxRateAudit>(ctx.container, 'actionLogService')
      if (!await audit?.updateTransactionalContext({
        id: logEntry.id,
        ...scope,
        context: displaced.length ? { ...otherContext, displacedTaxRateDefaults: displaced } : otherContext,
      }, tx)) {
        throw new Error('[internal] Could not record displaced tax rates for redo')
      }
    }
    if (Object.keys(options.replaceCustomFields).length) {
      await setCustomFieldsIfAny({
        transactionalEm: tx,
        dataEngine: ctx.container.resolve('dataEngine'),
        entityId: E.sales.sales_tax_rate,
        recordId: before.id,
        ...scope,
        values: options.replaceCustomFields,
      })
    }
    await queueTaxRateIndexChange(ctx, existed ? 'updated' : 'created', record)
  }
  if (ctx.transactionalEm) await restore(ctx.transactionalEm)
  else await em.transactional(restore)
}

const createChannelCommand: CommandHandler<ChannelCreateInput, { channelId: string }> = {
  id: 'sales.channels.create',
  async execute(rawInput, ctx) {
    const { parsed, custom } = parseWithCustomFields(channelCreateSchema, rawInput)
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const statusValue = await resolveDictionaryEntryValue(em, parsed.statusEntryId ?? null, { tenantId: parsed.tenantId })
    const record = em.create(SalesChannel, {
      organizationId: parsed.organizationId,
      tenantId: parsed.tenantId,
      name: parsed.name,
      code: parsed.code ?? null,
      description: parsed.description ?? null,
      statusEntryId: parsed.statusEntryId ?? null,
      status: statusValue,
      websiteUrl: parsed.websiteUrl ?? null,
      contactEmail: parsed.contactEmail ?? null,
      contactPhone: parsed.contactPhone ?? null,
      addressLine1: parsed.addressLine1 ?? null,
      addressLine2: parsed.addressLine2 ?? null,
      city: parsed.city ?? null,
      region: parsed.region ?? null,
      postalCode: parsed.postalCode ?? null,
      country: parsed.country ?? null,
      latitude: toNumericString(parsed.latitude),
      longitude: toNumericString(parsed.longitude),
      metadata: parsed.metadata ? cloneJson(parsed.metadata) : null,
      isActive: parsed.isActive ?? true,
      createdAt: new Date(),
      updatedAt: new Date(),
    })
    em.persist(record)
    await em.flush()
    const dataEngine = ctx.container.resolve('dataEngine') as DataEngine
    await setCustomFieldsIfAny({
      dataEngine,
      entityId: E.sales.sales_channel,
      recordId: record.id,
      organizationId: record.organizationId,
      tenantId: record.tenantId,
      values: custom,
    })
    await emitCrudSideEffects({
      dataEngine,
      action: 'created',
      entity: record,
      identifiers: {
        id: record.id,
        organizationId: record.organizationId,
        tenantId: record.tenantId,
      },
      events: channelCrudEvents,
      indexer: channelCrudIndexer,
    })
    return { channelId: record.id }
  },
  captureAfter: async (_input, result, ctx) => {
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    return loadChannelSnapshot(em, result.channelId)
  },
  buildLog: async ({ result, snapshots }) => {
    const after = snapshots.after as ChannelSnapshot | undefined
    if (!after) return null
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('sales.audit.channels.create', 'Create sales channel'),
      resourceKind: 'sales.channel',
      resourceId: result.channelId,
      tenantId: after.tenantId,
      organizationId: after.organizationId,
      snapshotAfter: after,
      payload: {
        undo: {
          after,
        } satisfies UndoPayload<ChannelSnapshot>,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<UndoPayload<ChannelSnapshot>>(logEntry)
    const after = payload?.after
    if (!after) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const record = await findOneWithDecryption(em, SalesChannel, { id: after.id }, {}, { tenantId: after.tenantId, organizationId: after.organizationId })
    if (!record) return
    ensureTenantScope(ctx, record.tenantId)
    ensureOrganizationScope(ctx, record.organizationId)
    em.remove(record)
    await em.flush()
    const dataEngine = ctx.container.resolve('dataEngine') as DataEngine
    const resetValues = buildCustomFieldResetMap(undefined, after.custom ?? undefined)
    if (Object.keys(resetValues).length) {
      await setCustomFieldsIfAny({
        dataEngine,
        entityId: E.sales.sales_channel,
        recordId: after.id,
        organizationId: after.organizationId,
        tenantId: after.tenantId,
        values: resetValues,
      })
    }
    await emitCrudUndoSideEffects({
      dataEngine,
      action: 'deleted',
      entity: record,
      identifiers: {
        id: record.id,
        organizationId: record.organizationId,
        tenantId: record.tenantId,
      },
      events: channelCrudEvents,
      indexer: channelCrudIndexer,
    })
  },
  redo: makeCreateRedo<SalesChannel, ChannelSnapshot, ChannelCreateInput, { channelId: string }>({
    entityClass: SalesChannel,
    getSnapshotId: (snapshot) => snapshot.id,
    seedFromSnapshot: channelSeedFromSnapshot,
    findRow: ({ em, id, snapshot }) =>
      findOneWithDecryption(
        em,
        SalesChannel,
        { id },
        undefined,
        { tenantId: snapshot.tenantId, organizationId: snapshot.organizationId },
      ),
    buildResult: (entity) => ({ channelId: entity.id }),
    events: channelCrudEvents,
    indexer: channelCrudIndexer,
    afterRestore: async ({ ctx, snapshot }) => {
      if (snapshot.custom && Object.keys(snapshot.custom).length) {
        await setCustomFieldsIfAny({
          dataEngine: ctx.container.resolve('dataEngine'),
          entityId: E.sales.sales_channel,
          recordId: snapshot.id,
          organizationId: snapshot.organizationId,
          tenantId: snapshot.tenantId,
          values: snapshot.custom,
        })
      }
    },
  }),
}

const updateChannelCommand: CommandHandler<ChannelUpdateInput, { channelId: string }> = {
  id: 'sales.channels.update',
  async prepare(input, ctx) {
    const id = requireId(input, 'Channel id is required')
    const em = (ctx.container.resolve('em') as EntityManager)
    const snapshot = await loadChannelSnapshot(em, id)
    if (snapshot) {
      ensureTenantScope(ctx, snapshot.tenantId, await translateChannelNotFound())
      ensureOrganizationScope(ctx, snapshot.organizationId)
    }
    return snapshot ? { before: snapshot } : {}
  },
  async execute(rawInput, ctx) {
    const { parsed, custom } = parseWithCustomFields(channelUpdateSchema, rawInput)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const record = await findOneWithDecryption(em, SalesChannel, { id: parsed.id, deletedAt: null }, {}, { tenantId: parsed.tenantId, organizationId: parsed.organizationId })
    const notFoundMsg = await translateChannelNotFound()
    if (!record) throw notFound(notFoundMsg)
    const dataEngine = ctx.container.resolve('dataEngine') as DataEngine
    const scope = resolveScopeFromUpdate(record, parsed, ctx, notFoundMsg)

    if (parsed.name !== undefined) record.name = parsed.name
    if (parsed.code !== undefined) record.code = parsed.code ?? null
    if (parsed.description !== undefined) record.description = parsed.description ?? null
    if (parsed.statusEntryId !== undefined) {
      record.statusEntryId = parsed.statusEntryId ?? null
      record.status = await resolveDictionaryEntryValue(em, parsed.statusEntryId ?? null, { tenantId: scope.tenantId })
    }
    if (parsed.websiteUrl !== undefined) record.websiteUrl = parsed.websiteUrl ?? null
    if (parsed.contactEmail !== undefined) record.contactEmail = parsed.contactEmail ?? null
    if (parsed.contactPhone !== undefined) record.contactPhone = parsed.contactPhone ?? null
    if (parsed.addressLine1 !== undefined) record.addressLine1 = parsed.addressLine1 ?? null
    if (parsed.addressLine2 !== undefined) record.addressLine2 = parsed.addressLine2 ?? null
    if (parsed.city !== undefined) record.city = parsed.city ?? null
    if (parsed.region !== undefined) record.region = parsed.region ?? null
    if (parsed.postalCode !== undefined) record.postalCode = parsed.postalCode ?? null
    if (parsed.country !== undefined) record.country = parsed.country ?? null
    if (Object.prototype.hasOwnProperty.call(parsed, 'latitude')) {
      record.latitude = toNumericString(parsed.latitude)
    }
    if (Object.prototype.hasOwnProperty.call(parsed, 'longitude')) {
      record.longitude = toNumericString(parsed.longitude)
    }
    if (parsed.metadata !== undefined) {
      record.metadata = parsed.metadata ? cloneJson(parsed.metadata) : null
    }
    if (parsed.isActive !== undefined) record.isActive = parsed.isActive
    record.organizationId = scope.organizationId
    record.tenantId = scope.tenantId
    await em.flush()
    if (custom && Object.keys(custom).length) {
      await setCustomFieldsIfAny({
        dataEngine,
        entityId: E.sales.sales_channel,
        recordId: record.id,
        organizationId: record.organizationId,
        tenantId: record.tenantId,
        values: custom,
      })
    }
    await emitCrudSideEffects({
      dataEngine,
      action: 'updated',
      entity: record,
      identifiers: {
        id: record.id,
        organizationId: record.organizationId,
        tenantId: record.tenantId,
      },
      events: channelCrudEvents,
      indexer: channelCrudIndexer,
    })
    return { channelId: record.id }
  },
  captureAfter: async (_input, result, ctx) => {
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    return loadChannelSnapshot(em, result.channelId)
  },
  buildLog: async ({ snapshots, ctx }) => {
    const before = snapshots.before as ChannelSnapshot | undefined
    const after = snapshots.after as ChannelSnapshot | undefined
    if (!before || !after) return null
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('sales.audit.channels.update', 'Update sales channel'),
      resourceKind: 'sales.channel',
      resourceId: before.id,
      tenantId: before.tenantId,
      organizationId: before.organizationId,
      snapshotBefore: before,
      snapshotAfter: after,
      changes: buildChanges(
        before as Record<string, unknown>,
        after as Record<string, unknown>,
        Object.keys({ ...(before ?? {}), ...(after ?? {}) }),
      ),
      payload: {
        undo: {
          before,
          after,
        } satisfies UndoPayload<ChannelSnapshot>,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<UndoPayload<ChannelSnapshot>>(logEntry)
    const before = payload?.before
    if (!before) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    let record = await findOneWithDecryption(em, SalesChannel, { id: before.id }, {}, { tenantId: before.tenantId, organizationId: before.organizationId })
    if (!record) {
      record = em.create(SalesChannel, channelSeedFromSnapshot(before))
      em.persist(record)
    }
    ensureTenantScope(ctx, before.tenantId)
    ensureOrganizationScope(ctx, before.organizationId)
    applyChannelSnapshot(record, before)
    await em.flush()
    const dataEngine = ctx.container.resolve('dataEngine') as DataEngine
    const after = payload?.after
    const resetValues = buildCustomFieldResetMap(before.custom ?? undefined, after?.custom ?? undefined)
    if (Object.keys(resetValues).length) {
      await setCustomFieldsIfAny({
        dataEngine,
        entityId: E.sales.sales_channel,
        recordId: before.id,
        organizationId: before.organizationId,
        tenantId: before.tenantId,
        values: resetValues,
      })
    }
    await emitCrudUndoSideEffects({
      dataEngine,
      action: 'updated',
      entity: record,
      identifiers: {
        id: record.id,
        organizationId: record.organizationId,
        tenantId: record.tenantId,
      },
      events: channelCrudEvents,
      indexer: channelCrudIndexer,
    })
  },
}

const deleteChannelCommand: CommandHandler<
  { body?: Record<string, unknown>; query?: Record<string, unknown> },
  { channelId: string }
> = {
  id: 'sales.channels.delete',
  async prepare(input, ctx) {
    const id = requireId(input, 'Channel id is required')
    const em = (ctx.container.resolve('em') as EntityManager)
    const snapshot = await loadChannelSnapshot(em, id)
    if (snapshot) {
      ensureTenantScope(ctx, snapshot.tenantId, await translateChannelNotFound())
      ensureOrganizationScope(ctx, snapshot.organizationId)
    }
    return snapshot ? { before: snapshot } : {}
  },
  async execute(input, ctx) {
    const id = requireId(input, 'Channel id is required')
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const record = await findOneWithDecryption(em, SalesChannel, { id }, {})
    const notFoundMsg = await translateChannelNotFound()
    if (!record) throw notFound(notFoundMsg)
    ensureTenantScope(ctx, record.tenantId, notFoundMsg)
    ensureOrganizationScope(ctx, record.organizationId)
    em.remove(record)
    await em.flush()
    const dataEngine = ctx.container.resolve('dataEngine') as DataEngine
    await emitCrudSideEffects({
      dataEngine,
      action: 'deleted',
      entity: record,
      identifiers: {
        id: record.id,
        organizationId: record.organizationId,
        tenantId: record.tenantId,
      },
      events: channelCrudEvents,
      indexer: channelCrudIndexer,
    })
    return { channelId: id }
  },
  buildLog: async ({ snapshots }) => {
    const before = snapshots.before as ChannelSnapshot | undefined
    if (!before) return null
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('sales.audit.channels.delete', 'Delete sales channel'),
      resourceKind: 'sales.channel',
      resourceId: before.id,
      tenantId: before.tenantId,
      organizationId: before.organizationId,
      snapshotBefore: before,
      payload: {
        undo: {
          before,
        } satisfies UndoPayload<ChannelSnapshot>,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<UndoPayload<ChannelSnapshot>>(logEntry)
    const before = payload?.before
    if (!before) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    let record = await findOneWithDecryption(em, SalesChannel, { id: before.id }, {}, { tenantId: before.tenantId, organizationId: before.organizationId })
    if (!record) {
      record = em.create(SalesChannel, channelSeedFromSnapshot(before))
      em.persist(record)
    }
    ensureTenantScope(ctx, before.tenantId)
    ensureOrganizationScope(ctx, before.organizationId)
    applyChannelSnapshot(record, before)
    await em.flush()
    const dataEngine = ctx.container.resolve('dataEngine') as DataEngine
    if (before.custom && Object.keys(before.custom).length) {
      await setCustomFieldsIfAny({
        dataEngine,
        entityId: E.sales.sales_channel,
        recordId: before.id,
        organizationId: before.organizationId,
        tenantId: before.tenantId,
        values: before.custom,
      })
    }
    await emitCrudUndoSideEffects({
      dataEngine,
      action: 'created',
      entity: record,
      identifiers: {
        id: record.id,
        organizationId: record.organizationId,
        tenantId: record.tenantId,
      },
      events: channelCrudEvents,
      indexer: channelCrudIndexer,
    })
  },
}

const createDeliveryWindowCommand: CommandHandler<
  DeliveryWindowCreateInput,
  { deliveryWindowId: string }
> = {
  id: 'sales.delivery-windows.create',
  async execute(rawInput, ctx) {
    const { parsed, custom } = parseWithCustomFields(deliveryWindowCreateSchema, rawInput)
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const record = em.create(SalesDeliveryWindow, {
      organizationId: parsed.organizationId,
      tenantId: parsed.tenantId,
      name: parsed.name,
      code: parsed.code,
      description: parsed.description ?? null,
      leadTimeDays: parsed.leadTimeDays ?? null,
      cutoffTime: parsed.cutoffTime ?? null,
      timezone: parsed.timezone ?? null,
      metadata: parsed.metadata ? cloneJson(parsed.metadata) : null,
      isActive: parsed.isActive ?? true,
      createdAt: new Date(),
      updatedAt: new Date(),
    })
    em.persist(record)
    await em.flush()
    await setCustomFieldsIfAny({
      dataEngine: ctx.container.resolve('dataEngine'),
      entityId: E.sales.sales_delivery_window,
      recordId: record.id,
      organizationId: record.organizationId,
      tenantId: record.tenantId,
      values: custom,
    })
    return { deliveryWindowId: record.id }
  },
  captureAfter: async (_input, result, ctx) => {
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    return loadDeliveryWindowSnapshot(em, result.deliveryWindowId)
  },
  buildLog: async ({ result, snapshots }) => {
    const after = snapshots.after as DeliveryWindowSnapshot | undefined
    if (!after) return null
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('sales.audit.delivery-windows.create', 'Create delivery window'),
      resourceKind: 'sales.delivery-window',
      resourceId: result.deliveryWindowId,
      tenantId: after.tenantId,
      organizationId: after.organizationId,
      snapshotAfter: after,
      payload: {
        undo: {
          after,
        } satisfies UndoPayload<DeliveryWindowSnapshot>,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<UndoPayload<DeliveryWindowSnapshot>>(logEntry)
    const after = payload?.after
    if (!after) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const record = await em.findOne(SalesDeliveryWindow, { id: after.id })
    if (!record) return
    ensureTenantScope(ctx, record.tenantId)
    ensureOrganizationScope(ctx, record.organizationId)
    em.remove(record)
    await em.flush()
    const resetValues = buildCustomFieldResetMap(undefined, after.custom ?? undefined)
    if (Object.keys(resetValues).length) {
      await setCustomFieldsIfAny({
        dataEngine: ctx.container.resolve('dataEngine'),
        entityId: E.sales.sales_delivery_window,
        recordId: after.id,
        organizationId: after.organizationId,
        tenantId: after.tenantId,
        values: resetValues,
      })
    }
  },
  redo: makeCreateRedo<SalesDeliveryWindow, DeliveryWindowSnapshot, DeliveryWindowCreateInput, { deliveryWindowId: string }>({
    entityClass: SalesDeliveryWindow,
    getSnapshotId: (snapshot) => snapshot.id,
    seedFromSnapshot: deliveryWindowSeedFromSnapshot,
    buildResult: (entity) => ({ deliveryWindowId: entity.id }),
    afterRestore: async ({ ctx, snapshot }) => {
      if (snapshot.custom && Object.keys(snapshot.custom).length) {
        await setCustomFieldsIfAny({
          dataEngine: ctx.container.resolve('dataEngine'),
          entityId: E.sales.sales_delivery_window,
          recordId: snapshot.id,
          organizationId: snapshot.organizationId,
          tenantId: snapshot.tenantId,
          values: snapshot.custom,
        })
      }
    },
  }),
}

const updateDeliveryWindowCommand: CommandHandler<
  DeliveryWindowUpdateInput,
  { deliveryWindowId: string }
> = {
  id: 'sales.delivery-windows.update',
  async prepare(input, ctx) {
    const id = requireId(input, 'Delivery window id is required')
    const em = (ctx.container.resolve('em') as EntityManager)
    const snapshot = await loadDeliveryWindowSnapshot(em, id)
    if (snapshot) {
      ensureTenantScope(ctx, snapshot.tenantId, await translateDeliveryWindowNotFound())
      ensureOrganizationScope(ctx, snapshot.organizationId)
    }
    return snapshot ? { before: snapshot } : {}
  },
  async execute(rawInput, ctx) {
    const { parsed, custom } = parseWithCustomFields(deliveryWindowUpdateSchema, rawInput)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const record = await em.findOne(SalesDeliveryWindow, { id: parsed.id, deletedAt: null })
    const notFoundMsg = await translateDeliveryWindowNotFound()
    if (!record) throw notFound(notFoundMsg)
    const scope = resolveScopeFromUpdate(record, parsed, ctx, notFoundMsg)
    record.organizationId = scope.organizationId
    record.tenantId = scope.tenantId
    if (parsed.name !== undefined) record.name = parsed.name
    if (parsed.code !== undefined) record.code = parsed.code
    if (parsed.description !== undefined) record.description = parsed.description ?? null
    if (parsed.leadTimeDays !== undefined) record.leadTimeDays = parsed.leadTimeDays ?? null
    if (parsed.cutoffTime !== undefined) record.cutoffTime = parsed.cutoffTime ?? null
    if (parsed.timezone !== undefined) record.timezone = parsed.timezone ?? null
    if (parsed.metadata !== undefined) {
      record.metadata = parsed.metadata ? cloneJson(parsed.metadata) : null
    }
    if (parsed.isActive !== undefined) record.isActive = parsed.isActive
    await em.flush()
    if (custom && Object.keys(custom).length) {
      await setCustomFieldsIfAny({
        dataEngine: ctx.container.resolve('dataEngine'),
        entityId: E.sales.sales_delivery_window,
        recordId: record.id,
        organizationId: record.organizationId,
        tenantId: record.tenantId,
        values: custom,
      })
    }
    return { deliveryWindowId: record.id }
  },
  captureAfter: async (_input, result, ctx) => {
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    return loadDeliveryWindowSnapshot(em, result.deliveryWindowId)
  },
  buildLog: async ({ snapshots }) => {
    const before = snapshots.before as DeliveryWindowSnapshot | undefined
    const after = snapshots.after as DeliveryWindowSnapshot | undefined
    if (!before || !after) return null
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('sales.audit.delivery-windows.update', 'Update delivery window'),
      resourceKind: 'sales.delivery-window',
      resourceId: before.id,
      tenantId: before.tenantId,
      organizationId: before.organizationId,
      snapshotBefore: before,
      snapshotAfter: after,
      changes: buildChanges(
        before as Record<string, unknown>,
        after as Record<string, unknown>,
        Object.keys({ ...(before ?? {}), ...(after ?? {}) }),
      ),
      payload: {
        undo: {
          before,
          after,
        } satisfies UndoPayload<DeliveryWindowSnapshot>,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<UndoPayload<DeliveryWindowSnapshot>>(logEntry)
    const before = payload?.before
    if (!before) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    let record = await em.findOne(SalesDeliveryWindow, { id: before.id })
    if (!record) {
      record = em.create(SalesDeliveryWindow, deliveryWindowSeedFromSnapshot(before))
      em.persist(record)
    }
    ensureTenantScope(ctx, before.tenantId)
    ensureOrganizationScope(ctx, before.organizationId)
    applyDeliveryWindowSnapshot(record, before)
    await em.flush()
    const resetValues = buildCustomFieldResetMap(before.custom ?? undefined, payload?.after?.custom ?? undefined)
    if (Object.keys(resetValues).length) {
      await setCustomFieldsIfAny({
        dataEngine: ctx.container.resolve('dataEngine'),
        entityId: E.sales.sales_delivery_window,
        recordId: before.id,
        organizationId: before.organizationId,
        tenantId: before.tenantId,
        values: resetValues,
      })
    }
  },
}

const deleteDeliveryWindowCommand: CommandHandler<
  { body?: Record<string, unknown>; query?: Record<string, unknown> },
  { deliveryWindowId: string }
> = {
  id: 'sales.delivery-windows.delete',
  async prepare(input, ctx) {
    const id = requireId(input, 'Delivery window id is required')
    const em = (ctx.container.resolve('em') as EntityManager)
    const snapshot = await loadDeliveryWindowSnapshot(em, id)
    if (snapshot) {
      ensureTenantScope(ctx, snapshot.tenantId, await translateDeliveryWindowNotFound())
      ensureOrganizationScope(ctx, snapshot.organizationId)
    }
    return snapshot ? { before: snapshot } : {}
  },
  async execute(input, ctx) {
    const id = requireId(input, 'Delivery window id is required')
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const record = await em.findOne(SalesDeliveryWindow, { id })
    const notFoundMsg = await translateDeliveryWindowNotFound()
    if (!record) throw notFound(notFoundMsg)
    ensureTenantScope(ctx, record.tenantId, notFoundMsg)
    ensureOrganizationScope(ctx, record.organizationId)
    em.remove(record)
    await em.flush()
    return { deliveryWindowId: id }
  },
  buildLog: async ({ snapshots }) => {
    const before = snapshots.before as DeliveryWindowSnapshot | undefined
    if (!before) return null
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('sales.audit.delivery-windows.delete', 'Delete delivery window'),
      resourceKind: 'sales.delivery-window',
      resourceId: before.id,
      tenantId: before.tenantId,
      organizationId: before.organizationId,
      snapshotBefore: before,
      payload: {
        undo: {
          before,
        } satisfies UndoPayload<DeliveryWindowSnapshot>,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<UndoPayload<DeliveryWindowSnapshot>>(logEntry)
    const before = payload?.before
    if (!before) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    let record = await em.findOne(SalesDeliveryWindow, { id: before.id })
    if (!record) {
      record = em.create(SalesDeliveryWindow, deliveryWindowSeedFromSnapshot(before))
      em.persist(record)
    }
    ensureTenantScope(ctx, before.tenantId)
    ensureOrganizationScope(ctx, before.organizationId)
    applyDeliveryWindowSnapshot(record, before)
    await em.flush()
    if (before.custom && Object.keys(before.custom).length) {
      await setCustomFieldsIfAny({
        dataEngine: ctx.container.resolve('dataEngine'),
        entityId: E.sales.sales_delivery_window,
        recordId: before.id,
        organizationId: before.organizationId,
        tenantId: before.tenantId,
        values: before.custom,
      })
    }
  },
}

const createShippingMethodCommand: CommandHandler<
  ShippingMethodCreateInput,
  { shippingMethodId: string }
> = {
  id: 'sales.shipping-methods.create',
  async execute(rawInput, ctx) {
    const { parsed: parsedInput, custom } = parseWithCustomFields(shippingMethodCreateSchema, rawInput)
    const parsed = withExactAmounts(parsedInput, rawInput, SHIPPING_METHOD_EXACT_AMOUNT_FIELDS)
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const record = em.create(SalesShippingMethod, {
      organizationId: parsed.organizationId,
      tenantId: parsed.tenantId,
      name: parsed.name,
      code: parsed.code,
      description: parsed.description ?? null,
      carrierCode: parsed.carrierCode ?? null,
      providerKey: parsed.providerKey ?? null,
      serviceLevel: parsed.serviceLevel ?? null,
      estimatedTransitDays: parsed.estimatedTransitDays ?? null,
      baseRateNet: exactAmountString(parsed.baseRateNetExact, parsed.baseRateNet) ?? '0',
      baseRateGross: exactAmountString(parsed.baseRateGrossExact, parsed.baseRateGross) ?? '0',
      currencyCode: parsed.currencyCode ?? null,
      metadata: mergeProviderSettings(parsed.metadata, parsed.providerSettings),
      isActive: parsed.isActive ?? true,
      createdAt: new Date(),
      updatedAt: new Date(),
    })
    em.persist(record)
    await em.flush()
    await setCustomFieldsIfAny({
      dataEngine: ctx.container.resolve('dataEngine'),
      entityId: E.sales.sales_shipping_method,
      recordId: record.id,
      organizationId: record.organizationId,
      tenantId: record.tenantId,
      values: custom,
    })
    return { shippingMethodId: record.id }
  },
  captureAfter: async (_input, result, ctx) => {
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    return loadShippingMethodSnapshot(em, result.shippingMethodId)
  },
  buildLog: async ({ result, snapshots }) => {
    const after = snapshots.after as ShippingMethodSnapshot | undefined
    if (!after) return null
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('sales.audit.shipping-methods.create', 'Create shipping method'),
      resourceKind: 'sales.shipping-method',
      resourceId: result.shippingMethodId,
      tenantId: after.tenantId,
      organizationId: after.organizationId,
      snapshotAfter: after,
      payload: {
        undo: {
          after,
        } satisfies UndoPayload<ShippingMethodSnapshot>,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<UndoPayload<ShippingMethodSnapshot>>(logEntry)
    const after = payload?.after
    if (!after) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const record = await em.findOne(SalesShippingMethod, { id: after.id })
    if (!record) return
    ensureTenantScope(ctx, record.tenantId)
    ensureOrganizationScope(ctx, record.organizationId)
    em.remove(record)
    await em.flush()
    const resetValues = buildCustomFieldResetMap(undefined, after.custom ?? undefined)
    if (Object.keys(resetValues).length) {
      await setCustomFieldsIfAny({
        dataEngine: ctx.container.resolve('dataEngine'),
        entityId: E.sales.sales_shipping_method,
        recordId: after.id,
        organizationId: after.organizationId,
        tenantId: after.tenantId,
        values: resetValues,
      })
    }
  },
  redo: makeCreateRedo<SalesShippingMethod, ShippingMethodSnapshot, ShippingMethodCreateInput, { shippingMethodId: string }>({
    entityClass: SalesShippingMethod,
    getSnapshotId: (snapshot) => snapshot.id,
    seedFromSnapshot: shippingMethodSeedFromSnapshot,
    buildResult: (entity) => ({ shippingMethodId: entity.id }),
    afterRestore: async ({ ctx, snapshot }) => {
      if (snapshot.custom && Object.keys(snapshot.custom).length) {
        await setCustomFieldsIfAny({
          dataEngine: ctx.container.resolve('dataEngine'),
          entityId: E.sales.sales_shipping_method,
          recordId: snapshot.id,
          organizationId: snapshot.organizationId,
          tenantId: snapshot.tenantId,
          values: snapshot.custom,
        })
      }
    },
  }),
}

const updateShippingMethodCommand: CommandHandler<
  ShippingMethodUpdateInput,
  { shippingMethodId: string }
> = {
  id: 'sales.shipping-methods.update',
  async prepare(input, ctx) {
    const id = requireId(input, 'Shipping method id is required')
    const em = (ctx.container.resolve('em') as EntityManager)
    const snapshot = await loadShippingMethodSnapshot(em, id)
    if (snapshot) {
      ensureTenantScope(ctx, snapshot.tenantId, await translateShippingMethodNotFound())
      ensureOrganizationScope(ctx, snapshot.organizationId)
    }
    return snapshot ? { before: snapshot } : {}
  },
  async execute(rawInput, ctx) {
    const { parsed: parsedInput, custom } = parseWithCustomFields(shippingMethodUpdateSchema, rawInput)
    const parsed = withExactAmounts(parsedInput, rawInput, SHIPPING_METHOD_EXACT_AMOUNT_FIELDS)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const record = await em.findOne(SalesShippingMethod, { id: parsed.id, deletedAt: null })
    const notFoundMsg = await translateShippingMethodNotFound()
    if (!record) throw notFound(notFoundMsg)
    const scope = resolveScopeFromUpdate(record, parsed, ctx, notFoundMsg)
    record.organizationId = scope.organizationId
    record.tenantId = scope.tenantId
    if (parsed.name !== undefined) record.name = parsed.name
    if (parsed.code !== undefined) record.code = parsed.code
    if (parsed.description !== undefined) record.description = parsed.description ?? null
    if (parsed.carrierCode !== undefined) record.carrierCode = parsed.carrierCode ?? null
    if (parsed.providerKey !== undefined) record.providerKey = parsed.providerKey ?? null
    if (parsed.serviceLevel !== undefined) record.serviceLevel = parsed.serviceLevel ?? null
    if (parsed.estimatedTransitDays !== undefined) {
      record.estimatedTransitDays = parsed.estimatedTransitDays ?? null
    }
    if (Object.prototype.hasOwnProperty.call(parsed, 'baseRateNet')) {
      record.baseRateNet = exactAmountString(parsed.baseRateNetExact, parsed.baseRateNet) ?? '0'
    }
    if (Object.prototype.hasOwnProperty.call(parsed, 'baseRateGross')) {
      record.baseRateGross = exactAmountString(parsed.baseRateGrossExact, parsed.baseRateGross) ?? '0'
    }
    if (parsed.currencyCode !== undefined) record.currencyCode = parsed.currencyCode ?? null
    if (parsed.metadata !== undefined || parsed.providerSettings !== undefined) {
      const baseMeta =
        parsed.metadata !== undefined
          ? parsed.metadata
            ? cloneJson(parsed.metadata)
            : null
          : record.metadata
      const settings =
        parsed.providerSettings !== undefined
          ? (parsed.providerSettings ?? null)
          : readProviderSettings(record.metadata)
      record.metadata = mergeProviderSettings(baseMeta, settings)
    }
    if (parsed.isActive !== undefined) record.isActive = parsed.isActive
    await em.flush()
    if (custom && Object.keys(custom).length) {
      await setCustomFieldsIfAny({
        dataEngine: ctx.container.resolve('dataEngine'),
        entityId: E.sales.sales_shipping_method,
        recordId: record.id,
        organizationId: record.organizationId,
        tenantId: record.tenantId,
        values: custom,
      })
    }
    return { shippingMethodId: record.id }
  },
  captureAfter: async (_input, result, ctx) => {
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    return loadShippingMethodSnapshot(em, result.shippingMethodId)
  },
  buildLog: async ({ snapshots }) => {
    const before = snapshots.before as ShippingMethodSnapshot | undefined
    const after = snapshots.after as ShippingMethodSnapshot | undefined
    if (!before || !after) return null
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('sales.audit.shipping-methods.update', 'Update shipping method'),
      resourceKind: 'sales.shipping-method',
      resourceId: before.id,
      tenantId: before.tenantId,
      organizationId: before.organizationId,
      snapshotBefore: before,
      snapshotAfter: after,
      changes: buildChanges(
        before as Record<string, unknown>,
        after as Record<string, unknown>,
        Object.keys({ ...(before ?? {}), ...(after ?? {}) }),
      ),
      payload: {
        undo: {
          before,
          after,
        } satisfies UndoPayload<ShippingMethodSnapshot>,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<UndoPayload<ShippingMethodSnapshot>>(logEntry)
    const before = payload?.before
    if (!before) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    let record = await em.findOne(SalesShippingMethod, { id: before.id })
    if (!record) {
      record = em.create(SalesShippingMethod, shippingMethodSeedFromSnapshot(before))
      em.persist(record)
    }
    ensureTenantScope(ctx, before.tenantId)
    ensureOrganizationScope(ctx, before.organizationId)
    applyShippingMethodSnapshot(record, before)
    await em.flush()
    const resetValues = buildCustomFieldResetMap(before.custom ?? undefined, payload?.after?.custom ?? undefined)
    if (Object.keys(resetValues).length) {
      await setCustomFieldsIfAny({
        dataEngine: ctx.container.resolve('dataEngine'),
        entityId: E.sales.sales_shipping_method,
        recordId: before.id,
        organizationId: before.organizationId,
        tenantId: before.tenantId,
        values: resetValues,
      })
    }
  },
}

const deleteShippingMethodCommand: CommandHandler<
  { body?: Record<string, unknown>; query?: Record<string, unknown> },
  { shippingMethodId: string }
> = {
  id: 'sales.shipping-methods.delete',
  async prepare(input, ctx) {
    const id = requireId(input, 'Shipping method id is required')
    const em = (ctx.container.resolve('em') as EntityManager)
    const snapshot = await loadShippingMethodSnapshot(em, id)
    if (snapshot) {
      ensureTenantScope(ctx, snapshot.tenantId, await translateShippingMethodNotFound())
      ensureOrganizationScope(ctx, snapshot.organizationId)
    }
    return snapshot ? { before: snapshot } : {}
  },
  async execute(input, ctx) {
    const id = requireId(input, 'Shipping method id is required')
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const record = await em.findOne(SalesShippingMethod, { id })
    const notFoundMsg = await translateShippingMethodNotFound()
    if (!record) throw notFound(notFoundMsg)
    ensureTenantScope(ctx, record.tenantId, notFoundMsg)
    ensureOrganizationScope(ctx, record.organizationId)
    em.remove(record)
    await em.flush()
    return { shippingMethodId: id }
  },
  buildLog: async ({ snapshots }) => {
    const before = snapshots.before as ShippingMethodSnapshot | undefined
    if (!before) return null
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('sales.audit.shipping-methods.delete', 'Delete shipping method'),
      resourceKind: 'sales.shipping-method',
      resourceId: before.id,
      tenantId: before.tenantId,
      organizationId: before.organizationId,
      snapshotBefore: before,
      payload: {
        undo: {
          before,
        } satisfies UndoPayload<ShippingMethodSnapshot>,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<UndoPayload<ShippingMethodSnapshot>>(logEntry)
    const before = payload?.before
    if (!before) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    let record = await em.findOne(SalesShippingMethod, { id: before.id })
    if (!record) {
      record = em.create(SalesShippingMethod, shippingMethodSeedFromSnapshot(before))
      em.persist(record)
    }
    ensureTenantScope(ctx, before.tenantId)
    ensureOrganizationScope(ctx, before.organizationId)
    applyShippingMethodSnapshot(record, before)
    await em.flush()
    if (before.custom && Object.keys(before.custom).length) {
      await setCustomFieldsIfAny({
        dataEngine: ctx.container.resolve('dataEngine'),
        entityId: E.sales.sales_shipping_method,
        recordId: before.id,
        organizationId: before.organizationId,
        tenantId: before.tenantId,
        values: before.custom,
      })
    }
  },
}

const createPaymentMethodCommand: CommandHandler<
  PaymentMethodCreateInput,
  { paymentMethodId: string }
> = {
  id: 'sales.payment-methods.create',
  async execute(rawInput, ctx) {
    const { parsed, custom } = parseWithCustomFields(paymentMethodCreateSchema, rawInput)
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const record = em.create(SalesPaymentMethod, {
      organizationId: parsed.organizationId,
      tenantId: parsed.tenantId,
      name: parsed.name,
      code: parsed.code,
      description: parsed.description ?? null,
      providerKey: parsed.providerKey ?? null,
      terms: parsed.terms ?? null,
      metadata: mergeProviderSettings(parsed.metadata, parsed.providerSettings),
      isActive: parsed.isActive ?? true,
      createdAt: new Date(),
      updatedAt: new Date(),
    })
    em.persist(record)
    await em.flush()
    await setCustomFieldsIfAny({
      dataEngine: ctx.container.resolve('dataEngine'),
      entityId: E.sales.sales_payment_method,
      recordId: record.id,
      organizationId: record.organizationId,
      tenantId: record.tenantId,
      values: custom,
    })
    return { paymentMethodId: record.id }
  },
  captureAfter: async (_input, result, ctx) => {
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    return loadPaymentMethodSnapshot(em, result.paymentMethodId)
  },
  buildLog: async ({ result, snapshots }) => {
    const after = snapshots.after as PaymentMethodSnapshot | undefined
    if (!after) return null
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('sales.audit.payment-methods.create', 'Create payment method'),
      resourceKind: 'sales.payment-method',
      resourceId: result.paymentMethodId,
      tenantId: after.tenantId,
      organizationId: after.organizationId,
      snapshotAfter: after,
      payload: {
        undo: {
          after,
        } satisfies UndoPayload<PaymentMethodSnapshot>,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<UndoPayload<PaymentMethodSnapshot>>(logEntry)
    const after = payload?.after
    if (!after) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const record = await em.findOne(SalesPaymentMethod, { id: after.id })
    if (!record) return
    ensureTenantScope(ctx, record.tenantId)
    ensureOrganizationScope(ctx, record.organizationId)
    em.remove(record)
    await em.flush()
    const resetValues = buildCustomFieldResetMap(undefined, after.custom ?? undefined)
    if (Object.keys(resetValues).length) {
      await setCustomFieldsIfAny({
        dataEngine: ctx.container.resolve('dataEngine'),
        entityId: E.sales.sales_payment_method,
        recordId: after.id,
        organizationId: after.organizationId,
        tenantId: after.tenantId,
        values: resetValues,
      })
    }
  },
  redo: makeCreateRedo<SalesPaymentMethod, PaymentMethodSnapshot, PaymentMethodCreateInput, { paymentMethodId: string }>({
    entityClass: SalesPaymentMethod,
    getSnapshotId: (snapshot) => snapshot.id,
    seedFromSnapshot: paymentMethodSeedFromSnapshot,
    buildResult: (entity) => ({ paymentMethodId: entity.id }),
    afterRestore: async ({ ctx, snapshot }) => {
      if (snapshot.custom && Object.keys(snapshot.custom).length) {
        await setCustomFieldsIfAny({
          dataEngine: ctx.container.resolve('dataEngine'),
          entityId: E.sales.sales_payment_method,
          recordId: snapshot.id,
          organizationId: snapshot.organizationId,
          tenantId: snapshot.tenantId,
          values: snapshot.custom,
        })
      }
    },
  }),
}

const updatePaymentMethodCommand: CommandHandler<
  PaymentMethodUpdateInput,
  { paymentMethodId: string }
> = {
  id: 'sales.payment-methods.update',
  async prepare(input, ctx) {
    const id = requireId(input, 'Payment method id is required')
    const em = (ctx.container.resolve('em') as EntityManager)
    const snapshot = await loadPaymentMethodSnapshot(em, id)
    if (snapshot) {
      ensureTenantScope(ctx, snapshot.tenantId, await translatePaymentMethodNotFound())
      ensureOrganizationScope(ctx, snapshot.organizationId)
    }
    return snapshot ? { before: snapshot } : {}
  },
  async execute(rawInput, ctx) {
    const { parsed, custom } = parseWithCustomFields(paymentMethodUpdateSchema, rawInput)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const record = await em.findOne(SalesPaymentMethod, { id: parsed.id, deletedAt: null })
    const notFoundMsg = await translatePaymentMethodNotFound()
    if (!record) throw notFound(notFoundMsg)
    const scope = resolveScopeFromUpdate(record, parsed, ctx, notFoundMsg)
    record.organizationId = scope.organizationId
    record.tenantId = scope.tenantId
    if (parsed.name !== undefined) record.name = parsed.name
    if (parsed.code !== undefined) record.code = parsed.code
    if (parsed.description !== undefined) record.description = parsed.description ?? null
    if (parsed.providerKey !== undefined) record.providerKey = parsed.providerKey ?? null
    if (parsed.terms !== undefined) record.terms = parsed.terms ?? null
    if (parsed.metadata !== undefined || parsed.providerSettings !== undefined) {
      const baseMeta =
        parsed.metadata !== undefined
          ? parsed.metadata
            ? cloneJson(parsed.metadata)
            : null
          : record.metadata
      const settings =
        parsed.providerSettings !== undefined
          ? (parsed.providerSettings ?? null)
          : readProviderSettings(record.metadata)
      record.metadata = mergeProviderSettings(baseMeta, settings)
    }
    if (parsed.isActive !== undefined) record.isActive = parsed.isActive
    await em.flush()
    if (custom && Object.keys(custom).length) {
      await setCustomFieldsIfAny({
        dataEngine: ctx.container.resolve('dataEngine'),
        entityId: E.sales.sales_payment_method,
        recordId: record.id,
        organizationId: record.organizationId,
        tenantId: record.tenantId,
        values: custom,
      })
    }
    return { paymentMethodId: record.id }
  },
  captureAfter: async (_input, result, ctx) => {
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    return loadPaymentMethodSnapshot(em, result.paymentMethodId)
  },
  buildLog: async ({ snapshots }) => {
    const before = snapshots.before as PaymentMethodSnapshot | undefined
    const after = snapshots.after as PaymentMethodSnapshot | undefined
    if (!before || !after) return null
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('sales.audit.payment-methods.update', 'Update payment method'),
      resourceKind: 'sales.payment-method',
      resourceId: before.id,
      tenantId: before.tenantId,
      organizationId: before.organizationId,
      snapshotBefore: before,
      snapshotAfter: after,
      changes: buildChanges(
        before as Record<string, unknown>,
        after as Record<string, unknown>,
        Object.keys({ ...(before ?? {}), ...(after ?? {}) }),
      ),
      payload: {
        undo: {
          before,
          after,
        } satisfies UndoPayload<PaymentMethodSnapshot>,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<UndoPayload<PaymentMethodSnapshot>>(logEntry)
    const before = payload?.before
    if (!before) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    let record = await em.findOne(SalesPaymentMethod, { id: before.id })
    if (!record) {
      record = em.create(SalesPaymentMethod, paymentMethodSeedFromSnapshot(before))
      em.persist(record)
    }
    ensureTenantScope(ctx, before.tenantId)
    ensureOrganizationScope(ctx, before.organizationId)
    applyPaymentMethodSnapshot(record, before)
    await em.flush()
    const resetValues = buildCustomFieldResetMap(before.custom ?? undefined, payload?.after?.custom ?? undefined)
    if (Object.keys(resetValues).length) {
      await setCustomFieldsIfAny({
        dataEngine: ctx.container.resolve('dataEngine'),
        entityId: E.sales.sales_payment_method,
        recordId: before.id,
        organizationId: before.organizationId,
        tenantId: before.tenantId,
        values: resetValues,
      })
    }
  },
}

const deletePaymentMethodCommand: CommandHandler<
  { body?: Record<string, unknown>; query?: Record<string, unknown> },
  { paymentMethodId: string }
> = {
  id: 'sales.payment-methods.delete',
  async prepare(input, ctx) {
    const id = requireId(input, 'Payment method id is required')
    const em = (ctx.container.resolve('em') as EntityManager)
    const snapshot = await loadPaymentMethodSnapshot(em, id)
    if (snapshot) {
      ensureTenantScope(ctx, snapshot.tenantId, await translatePaymentMethodNotFound())
      ensureOrganizationScope(ctx, snapshot.organizationId)
    }
    return snapshot ? { before: snapshot } : {}
  },
  async execute(input, ctx) {
    const id = requireId(input, 'Payment method id is required')
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const record = await em.findOne(SalesPaymentMethod, { id })
    const notFoundMsg = await translatePaymentMethodNotFound()
    if (!record) throw notFound(notFoundMsg)
    ensureTenantScope(ctx, record.tenantId, notFoundMsg)
    ensureOrganizationScope(ctx, record.organizationId)
    em.remove(record)
    await em.flush()
    return { paymentMethodId: id }
  },
  buildLog: async ({ snapshots }) => {
    const before = snapshots.before as PaymentMethodSnapshot | undefined
    if (!before) return null
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('sales.audit.payment-methods.delete', 'Delete payment method'),
      resourceKind: 'sales.payment-method',
      resourceId: before.id,
      tenantId: before.tenantId,
      organizationId: before.organizationId,
      snapshotBefore: before,
      payload: {
        undo: {
          before,
        } satisfies UndoPayload<PaymentMethodSnapshot>,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<UndoPayload<PaymentMethodSnapshot>>(logEntry)
    const before = payload?.before
    if (!before) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    let record = await em.findOne(SalesPaymentMethod, { id: before.id })
    if (!record) {
      record = em.create(SalesPaymentMethod, paymentMethodSeedFromSnapshot(before))
      em.persist(record)
    }
    ensureTenantScope(ctx, before.tenantId)
    ensureOrganizationScope(ctx, before.organizationId)
    applyPaymentMethodSnapshot(record, before)
    await em.flush()
    if (before.custom && Object.keys(before.custom).length) {
      await setCustomFieldsIfAny({
        dataEngine: ctx.container.resolve('dataEngine'),
        entityId: E.sales.sales_payment_method,
        recordId: before.id,
        organizationId: before.organizationId,
        tenantId: before.tenantId,
        values: before.custom,
      })
    }
  },
}

const createTaxRateCommand: CommandHandler<TaxRateCreateInput, { taxRateId: string }> = {
  id: 'sales.tax-rates.create',
  atomicReplay: true,
  async execute(rawInput, ctx): Promise<{ taxRateId: string }> {
    if (!ctx.transactionalEm) {
      return runTaxRateWrite(ctx, async (bound) => createTaxRateCommand.execute(rawInput, bound))
    }
    const { parsed, custom } = parseWithCustomFields(taxRateCreateSchema, rawInput)
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)
    const em = getTaxRateEntityManager(ctx)
    await lockTaxRateDefaults(em, parsed)
    await ctx.beforeTransactionalWrite?.(em, rawInput)
    if (parsed.channelId) {
      const channel = await findOneWithDecryption(em, SalesChannel, { id: parsed.channelId, deletedAt: null }, {}, { tenantId: parsed.tenantId, organizationId: parsed.organizationId })
      const channelInScope = assertFound(channel, 'Channel not found for tax rate')
      ensureSameScope(channelInScope, parsed.organizationId, parsed.tenantId)
    }
    const record = em.create(SalesTaxRate, {
      organizationId: parsed.organizationId,
      tenantId: parsed.tenantId,
      name: parsed.name,
      code: parsed.code,
      rate: toNumericString(parsed.rate) ?? '0',
      countryCode: parsed.countryCode ?? null,
      regionCode: parsed.regionCode ?? null,
      postalCode: parsed.postalCode ?? null,
      city: parsed.city ?? null,
      customerGroupId: parsed.customerGroupId ?? null,
      productCategoryId: parsed.productCategoryId ?? null,
      channelId: parsed.channelId ?? null,
      priority: parsed.priority ?? 0,
      isCompound: parsed.isCompound ?? false,
      isDefault: parsed.isDefault ?? false,
      metadata: parsed.metadata ? cloneJson(parsed.metadata) : null,
      startsAt: parsed.startsAt ?? null,
      endsAt: parsed.endsAt ?? null,
      createdAt: new Date(),
      updatedAt: new Date(),
    })
    em.persist(record)
    await em.flush()
    if (record.isDefault) {
      await deactivateOtherDefaultTaxRates(em, record, ctx)
    }
    await setCustomFieldsIfAny({
      dataEngine: ctx.container.resolve('dataEngine'),
      entityId: E.sales.sales_tax_rate,
      recordId: record.id,
      organizationId: record.organizationId,
      tenantId: record.tenantId,
      values: custom,
      transactionalEm: ctx.transactionalEm,
    })
    await queueTaxRateIndexChange(ctx, 'created', record)
    return { taxRateId: record.id }
  },
  captureAfter: async (_input, result, ctx) => {
    return loadTaxRateSnapshot(getTaxRateEntityManager(ctx), ctx, result.taxRateId)
  },
  buildLog: async ({ result, snapshots }) => {
    const after = snapshots.after as TaxRateSnapshot | undefined
    if (!after) return null
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('sales.audit.tax-rates.create', 'Create tax rate'),
      resourceKind: 'sales.tax-rate',
      resourceId: result.taxRateId,
      tenantId: after.tenantId,
      organizationId: after.organizationId,
      snapshotAfter: after,
      payload: {
        undo: {
          after,
        } satisfies UndoPayload<TaxRateSnapshot>,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<UndoPayload<TaxRateSnapshot>>(logEntry)
    const after = payload?.after
    if (!after) return
    const scope = taxRateScope(after)
    ensureTenantScope(ctx, scope.tenantId)
    ensureOrganizationScope(ctx, scope.organizationId)
    const em = getTaxRateEntityManager(ctx)
    await lockTaxRateDefaults(em, scope)
    const record = await findOneWithDecryption(em, SalesTaxRate, { ...scope, id: after.id }, {}, scope)
    if (!record) return
    em.remove(record)
    await em.flush()
    const resetValues = buildCustomFieldResetMap(undefined, after.custom ?? undefined)
    if (Object.keys(resetValues).length) {
      await setCustomFieldsIfAny({
        dataEngine: ctx.container.resolve('dataEngine'),
        entityId: E.sales.sales_tax_rate,
        recordId: after.id,
        organizationId: after.organizationId,
        tenantId: after.tenantId,
        values: resetValues,
        transactionalEm: ctx.transactionalEm,
      })
    }
    await queueTaxRateIndexChange(ctx, 'deleted', record)
  },
  redo: makeCreateRedo<SalesTaxRate, TaxRateSnapshot, TaxRateCreateInput, { taxRateId: string }>({
    entityClass: SalesTaxRate,
    getSnapshotId: (snapshot) => snapshot.id,
    seedFromSnapshot: taxRateSeedFromSnapshot,
    buildResult: (entity) => ({ taxRateId: entity.id }),
    indexer: taxRateIndexer,
    beforeRestore: async ({ em, ctx, snapshot }) => {
      ensureTenantScope(ctx, snapshot.tenantId)
      ensureOrganizationScope(ctx, snapshot.organizationId)
      await lockTaxRateDefaults(em, snapshot)
    },
    afterRestore: async ({ em, ctx, entity, snapshot }) => {
      if (entity.isDefault) {
        await deactivateOtherDefaultTaxRates(em, entity, ctx)
      }
      if (snapshot.custom && Object.keys(snapshot.custom).length) {
        await setCustomFieldsIfAny({
          dataEngine: ctx.container.resolve('dataEngine'),
          entityId: E.sales.sales_tax_rate,
          recordId: snapshot.id,
          organizationId: snapshot.organizationId,
          tenantId: snapshot.tenantId,
          values: snapshot.custom,
          transactionalEm: ctx.transactionalEm,
        })
      }
    },
  }),
}

const updateTaxRateCommand = {
  id: 'sales.tax-rates.update',
  atomicReplay: true,
  prepareSnapshotInsideTransaction: true,
  async prepare(input, ctx) {
    const id = requireId(input, 'Tax rate id is required')
    const em = getTaxRateEntityManager(ctx)
    const snapshot = await loadTaxRateSnapshot(em, ctx, id)
    if (snapshot) {
      ensureTenantScope(ctx, snapshot.tenantId, await translateTaxRateNotFound())
      ensureOrganizationScope(ctx, snapshot.organizationId)
    }
    return snapshot ? { before: snapshot } : {}
  },
  async execute(rawInput: TaxRateUpdateInput, ctx: CommandRuntimeContext, restoreFrom?: CommandUndoLogEntry): Promise<{ taxRateId: string }> {
    if (!ctx.transactionalEm) {
      return runTaxRateWrite(ctx, (bound) => updateTaxRateCommand.execute(rawInput, bound, restoreFrom))
    }
    const { parsed, custom } = parseWithCustomFields(taxRateUpdateSchema, rawInput)
    const em = getTaxRateEntityManager(ctx)
<<<<<<< HEAD
    const target = await findTaxRateForCommand(em, ctx, parsed.id)
    if (!target) throw notFound('Tax rate not found')
    const scope = resolveScopeFromUpdate(target, parsed, ctx)
=======
    const target = await em.findOne(SalesTaxRate, { id: parsed.id, deletedAt: null })
    const notFoundMsg = await translateTaxRateNotFound()
    if (!target) throw notFound(notFoundMsg)
    const scope = resolveScopeFromUpdate(target, parsed, ctx, notFoundMsg)
>>>>>>> 540d45783e (fix(shared,auth): return 404 on cross-tenant write scope mismatch and unknown user ACL (#13964) (#14598))
    await lockTaxRateDefaults(em, scope)
    const record = await findOneWithDecryption(em, SalesTaxRate, { ...scope, id: parsed.id, deletedAt: null }, { refresh: true }, scope)
    if (!record) throw notFound(notFoundMsg)
    await enforceTaxRateVersion(ctx, record)
    await ctx.beforeTransactionalWrite?.(em, rawInput)
    const clearsDefault = record.isDefault && parsed.isDefault === false
    if (parsed.channelId !== undefined && parsed.channelId !== null) {
      const channel = await findOneWithDecryption(em, SalesChannel, { id: parsed.channelId, deletedAt: null }, {}, { tenantId: record.tenantId, organizationId: record.organizationId })
      const channelInScope = assertFound(channel, 'Channel not found for tax rate')
      ensureSameScope(channelInScope, record.organizationId, record.tenantId)
    }

    if (parsed.name !== undefined) record.name = parsed.name
    if (parsed.code !== undefined) record.code = parsed.code
    if (Object.prototype.hasOwnProperty.call(parsed, 'rate')) {
      record.rate = toNumericString(parsed.rate) ?? record.rate
    }
    if (parsed.countryCode !== undefined) record.countryCode = parsed.countryCode ?? null
    if (parsed.regionCode !== undefined) record.regionCode = parsed.regionCode ?? null
    if (parsed.postalCode !== undefined) record.postalCode = parsed.postalCode ?? null
    if (parsed.city !== undefined) record.city = parsed.city ?? null
    if (parsed.customerGroupId !== undefined) {
      record.customerGroupId = parsed.customerGroupId ?? null
    }
    if (parsed.productCategoryId !== undefined) {
      record.productCategoryId = parsed.productCategoryId ?? null
    }
    if (parsed.channelId !== undefined) record.channelId = parsed.channelId ?? null
    if (parsed.priority !== undefined) record.priority = parsed.priority ?? 0
    if (parsed.isCompound !== undefined) record.isCompound = parsed.isCompound
    if (parsed.isDefault !== undefined) record.isDefault = parsed.isDefault
    if (parsed.metadata !== undefined) {
      record.metadata = parsed.metadata ? cloneJson(parsed.metadata) : null
    }
    if (Object.prototype.hasOwnProperty.call(parsed, 'startsAt')) {
      record.startsAt = parsed.startsAt ?? null
    }
    if (Object.prototype.hasOwnProperty.call(parsed, 'endsAt')) {
      record.endsAt = parsed.endsAt ?? null
    }
    await em.flush()
    if (record.isDefault) {
      await deactivateOtherDefaultTaxRates(em, record, ctx)
    }
    if (restoreFrom && clearsDefault) await restoreDisplacedTaxRateOnRedo(ctx, restoreFrom, record)
    if (custom && Object.keys(custom).length) {
      await setCustomFieldsIfAny({
        dataEngine: ctx.container.resolve('dataEngine'),
        entityId: E.sales.sales_tax_rate,
        recordId: record.id,
        organizationId: record.organizationId,
        tenantId: record.tenantId,
        values: custom,
        transactionalEm: ctx.transactionalEm,
      })
    }
    await queueTaxRateIndexChange(ctx, 'updated', record)
    return { taxRateId: record.id }
  },
  captureAfter: async (_input, result, ctx) => {
    return loadTaxRateSnapshot(getTaxRateEntityManager(ctx), ctx, result.taxRateId)
  },
  buildLog: async ({ snapshots }) => {
    const before = snapshots.before as TaxRateSnapshot | undefined
    const after = snapshots.after as TaxRateSnapshot | undefined
    if (!before || !after) return null
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('sales.audit.tax-rates.update', 'Update tax rate'),
      resourceKind: 'sales.tax-rate',
      resourceId: before.id,
      tenantId: before.tenantId,
      organizationId: before.organizationId,
      snapshotBefore: before,
      snapshotAfter: after,
      changes: buildChanges(
        before as Record<string, unknown>,
        after as Record<string, unknown>,
        Object.keys({ ...(before ?? {}), ...(after ?? {}) }),
      ),
      payload: {
        undo: {
          before,
          after,
        } satisfies UndoPayload<TaxRateSnapshot>,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<UndoPayload<TaxRateSnapshot>>(logEntry)
    const before = payload?.before
    if (!before) return
    ensureTenantScope(ctx, before.tenantId)
    ensureOrganizationScope(ctx, before.organizationId)
    await restoreTaxRateFromSnapshot(ctx, logEntry, before, {
      keepCurrentIsDefault: Boolean(payload?.after && payload.after.isDefault === before.isDefault),
      replaceCustomFields: buildCustomFieldResetMap(before.custom ?? undefined, payload?.after?.custom ?? undefined),
    })
  },
  async redo({ input, ctx, logEntry }): Promise<{ taxRateId: string }> {
    const snapshots = extractUndoPayload<UndoPayload<TaxRateSnapshot>>(logEntry)
    const before = snapshots?.before
    const after = snapshots?.after
    if (before && after && before.isDefault === after.isDefault) {
      const { isDefault: _unchanged, ...replayedInput } = input
      return updateTaxRateCommand.execute(replayedInput, ctx)
    }
    const restoreFrom = before?.isDefault && after?.isDefault === false ? logEntry : undefined
    return updateTaxRateCommand.execute(input, ctx, restoreFrom)
  },
} satisfies CommandHandler<TaxRateUpdateInput, { taxRateId: string }>

type TaxRateDeleteInput = { body?: Record<string, unknown>; query?: Record<string, unknown> }

const deleteTaxRateCommand = {
  id: 'sales.tax-rates.delete',
  atomicReplay: true,
  prepareSnapshotInsideTransaction: true,
  async prepare(input, ctx) {
    const id = requireId(input, 'Tax rate id is required')
    const em = getTaxRateEntityManager(ctx)
    const snapshot = await loadTaxRateSnapshot(em, ctx, id)
    if (snapshot) {
      ensureTenantScope(ctx, snapshot.tenantId, await translateTaxRateNotFound())
      ensureOrganizationScope(ctx, snapshot.organizationId)
    }
    return snapshot ? { before: snapshot } : {}
  },
  async execute(input: TaxRateDeleteInput, ctx: CommandRuntimeContext, restoreFrom?: CommandUndoLogEntry): Promise<{ taxRateId: string }> {
    if (!ctx.transactionalEm) {
      return runTaxRateWrite(ctx, (bound) => deleteTaxRateCommand.execute(input, bound, restoreFrom))
    }
    const id = requireId(input, 'Tax rate id is required')
    const em = getTaxRateEntityManager(ctx)
<<<<<<< HEAD
    const target = await findTaxRateForCommand(em, ctx, id)
    if (!target) throw notFound('Tax rate not found')
    const scope = resolveScopeFromUpdate(target, {}, ctx)
=======
    const target = await em.findOne(SalesTaxRate, { id })
    const notFoundMsg = await translateTaxRateNotFound()
    if (!target) throw notFound(notFoundMsg)
    const scope = resolveScopeFromUpdate(target, {}, ctx, notFoundMsg)
>>>>>>> 540d45783e (fix(shared,auth): return 404 on cross-tenant write scope mismatch and unknown user ACL (#13964) (#14598))
    await lockTaxRateDefaults(em, scope)
    const record = await findOneWithDecryption(em, SalesTaxRate, { ...scope, id }, { refresh: true }, scope)
    if (!record) throw notFound(notFoundMsg)
    await enforceTaxRateVersion(ctx, record)
    await ctx.beforeTransactionalWrite?.(em, input)
    const snapshot = await loadTaxRateSnapshot(em, ctx, id, scope)
    const deletesDefault = record.isDefault
    em.remove(record)
    await em.flush()
    if (restoreFrom && deletesDefault) await restoreDisplacedTaxRateOnRedo(ctx, restoreFrom, record)
    if (snapshot?.custom && Object.keys(snapshot.custom).length) {
      const resetValues = buildCustomFieldResetMap(snapshot.custom, undefined)
      if (Object.keys(resetValues).length) {
        await setCustomFieldsIfAny({
          dataEngine: ctx.container.resolve('dataEngine'),
          entityId: E.sales.sales_tax_rate,
          recordId: id,
          organizationId: record.organizationId,
          tenantId: record.tenantId,
          values: resetValues,
          transactionalEm: ctx.transactionalEm,
        })
      }
    }
    await queueTaxRateIndexChange(ctx, 'deleted', record)
    return { taxRateId: id }
  },
  buildLog: async ({ snapshots }) => {
    const before = snapshots.before as TaxRateSnapshot | undefined
    if (!before) return null
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('sales.audit.tax-rates.delete', 'Delete tax rate'),
      resourceKind: 'sales.tax-rate',
      resourceId: before.id,
      tenantId: before.tenantId,
      organizationId: before.organizationId,
      snapshotBefore: before,
      payload: {
        undo: {
          before,
        } satisfies UndoPayload<TaxRateSnapshot>,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<UndoPayload<TaxRateSnapshot>>(logEntry)
    const before = payload?.before
    if (!before) return
    ensureTenantScope(ctx, before.tenantId)
    ensureOrganizationScope(ctx, before.organizationId)
    await restoreTaxRateFromSnapshot(ctx, logEntry, before, {
      keepCurrentIsDefault: false,
      replaceCustomFields: before.custom ?? {},
    })
  },
  async redo({ input, ctx, logEntry }): Promise<{ taxRateId: string }> {
    const before = extractUndoPayload<UndoPayload<TaxRateSnapshot>>(logEntry)?.before
    return deleteTaxRateCommand.execute(input, ctx, before?.isDefault ? logEntry : undefined)
  },
} satisfies CommandHandler<TaxRateDeleteInput, { taxRateId: string }>

registerCommand(createChannelCommand)
registerCommand(updateChannelCommand)
registerCommand(deleteChannelCommand)

registerCommand(createDeliveryWindowCommand)
registerCommand(updateDeliveryWindowCommand)
registerCommand(deleteDeliveryWindowCommand)

registerCommand(createShippingMethodCommand)
registerCommand(updateShippingMethodCommand)
registerCommand(deleteShippingMethodCommand)

registerCommand(createPaymentMethodCommand)
registerCommand(updatePaymentMethodCommand)
registerCommand(deletePaymentMethodCommand)

registerCommand(createTaxRateCommand)
registerCommand(updateTaxRateCommand)
registerCommand(deleteTaxRateCommand)
