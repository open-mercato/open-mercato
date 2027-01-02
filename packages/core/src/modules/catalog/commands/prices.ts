import { isDeepStrictEqual } from 'node:util'
import { LockMode } from '@mikro-orm/core'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { enforceCommandOptimisticLockWithGuards, readOptimisticLockExpected } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { deferAfterTransactionCommit } from '@open-mercato/shared/lib/db/afterCommit'
import { buildChanges, requireId, parseWithCustomFields, setCustomFieldsIfAny, emitCrudSideEffects, emitCrudUndoSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import type { EntityManager } from '@mikro-orm/postgresql'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { CatalogOffer, CatalogProduct, CatalogProductPrice, CatalogProductVariant, CatalogPriceKind, CatalogPriceHistoryEntry } from '../data/entities'
import { loadCustomFieldSnapshot, buildCustomFieldResetMap } from '@open-mercato/shared/lib/commands/customFieldSnapshots'
import { E } from '#generated/entities.ids.generated'
import {
  priceCreateSchema,
  priceUpdateSchema,
  type PriceCreateInput,
  type PriceUpdateInput,
} from '../data/validators'
import type { TaxCalculationService } from '@open-mercato/core/modules/sales/services/taxCalculationService'
import {
  cloneJson,
  commandActorScope,
  commandScopeWhere,
  ensureOrganizationScope,
  ensureSameScope,
  ensureSameTenant,
  ensureTenantScope,
  extractUndoPayload,
  requireVariant,
  requireProduct,
  requireOffer,
  requirePriceKind,
  toNumericString,
} from './shared'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { makeCreateRedo } from '@open-mercato/shared/lib/commands/redo'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import { decimalsEqual, parseDecimal, resolveExactDecimal, withExactAmounts } from '@open-mercato/shared/lib/decimal'
import { resolveCurrencyAmountDecimalPlaces } from '@open-mercato/shared/lib/currencyPrecision'
import {
  capturePriceHistoryEntry,
  hasPriceHistoryRelevantChange,
  priceHistoryInputFromRecord,
} from '../lib/omnibus'
import { calculatePriceUnitAmounts } from '../lib/priceUnitAmounts'
import { resolveOmnibusCache } from '../lib/omnibusCache'
import { priceCrudEvents, priceCrudIndexer } from './priceSideEffects'
import { nextCatalogVersion } from '../lib/recordVersion'

type PriceWriteResult = { priceId: string; updatedAt?: string }

const versionedPriceAfterSnapshots = new WeakMap<PriceWriteResult, PriceSnapshot | null>()

async function withPriceWriteManager<Result>(
  ctx: CommandRuntimeContext,
  label: string,
  write: (em: EntityManager, locked: boolean) => Promise<Result>,
): Promise<Result> {
  if (ctx.transactionalEm) return write(ctx.transactionalEm, true)
  const em = ctx.container.resolve<EntityManager>('em').fork()
  if (!readOptimisticLockExpected(ctx.request)) return write(em, false)

  let result!: Result
  await withAtomicFlush(em, [async () => {
    result = await write(em, true)
  }], { transaction: true, label })
  return result
}

async function emitPriceWriteEffects(
  ctx: CommandRuntimeContext,
  em: EntityManager,
  locked: boolean,
  options: Parameters<typeof emitCrudSideEffects<CatalogProductPrice>>[0],
) {
  const emit = () => emitCrudSideEffects(options)
  if (locked && !ctx.transactionalEm) await deferAfterTransactionCommit(em, emit)
  else await emit()
}

function priceWriteScopeWhere(ctx: CommandRuntimeContext): Record<string, unknown> {
  const scope = commandScopeWhere(ctx)
  if (ctx.transactionalEm && ctx.selectedOrganizationId) {
    return { ...scope, organizationId: ctx.selectedOrganizationId }
  }
  return scope
}

async function assertPriceWriteVersion(ctx: CommandRuntimeContext, record: CatalogProductPrice) {
  await enforceCommandOptimisticLockWithGuards(ctx.container, {
    resourceKind: 'catalog.price',
    resourceId: record.id,
    current: record.updatedAt,
    request: ctx.request,
  })
}

type PriceSnapshot = {
  id: string
  variantId: string | null
  productId: string | null
  offerId: string | null
  organizationId: string
  tenantId: string
  currencyCode: string
  priceKindId: string
  priceKindCode: string
  kind: string
  minQuantity: number
  maxQuantity: number | null
  unitPriceNet: string | null
  unitPriceGross: string | null
  taxRate: string | null
  taxAmount: string | null
  channelId: string | null
  userId: string | null
  userGroupId: string | null
  customerId: string | null
  customerGroupId: string | null
  metadata: Record<string, unknown> | null
  startsAt: string | null
  endsAt: string | null
  createdAt: string
  updatedAt: string
  custom: Record<string, unknown> | null
  omnibusAnnounced?: false
}

type PriceUndoPayload = {
  before?: PriceSnapshot | null
  after?: PriceSnapshot | null
}

const PRICE_CHANGE_KEYS = [
  'currencyCode',
  'priceKindId',
  'kind',
  'minQuantity',
  'maxQuantity',
  'unitPriceNet',
  'unitPriceGross',
  'taxRate',
  'taxAmount',
  'channelId',
  'userId',
  'userGroupId',
  'customerId',
  'customerGroupId',
  'metadata',
  'startsAt',
  'endsAt',
] as const satisfies readonly string[]

async function resolveSnapshotAssociations(
  em: EntityManager,
  snapshot: PriceSnapshot
): Promise<{
  variant: CatalogProductVariant | null
  product: CatalogProduct
  offer: CatalogOffer | null
}> {
  const scope = { tenantId: snapshot.tenantId, organizationId: snapshot.organizationId }
  let variant: CatalogProductVariant | null = null
  if (snapshot.variantId) {
    variant = await requireVariant(em, snapshot.variantId, scope)
  }
  let product: CatalogProduct | null = null
  if (snapshot.productId) {
    product = await requireProduct(em, snapshot.productId, scope)
  } else if (variant) {
    product =
      typeof variant.product === 'string'
        ? await requireProduct(em, variant.product, scope)
        : variant.product
  }
  if (!product) {
    throw new CrudHttpError(400, { error: 'Price snapshot missing product association.' })
  }
  let offer: CatalogOffer | null = null
  if (snapshot.offerId) {
    offer = await requireOffer(em, snapshot.offerId, scope)
  }
  return { variant, product, offer }
}

async function loadPriceSnapshot(
  em: EntityManager,
  id: string,
  scopeWhere: Record<string, unknown> = {},
  captureAnnouncement = false,
): Promise<PriceSnapshot | null> {
  const record = await findOneWithDecryption(
    em,
    CatalogProductPrice,
    { id, ...scopeWhere },
    { populate: ['priceKind', 'product', 'variant', 'offer'] },
  )
  if (!record) return null
  const variantId =
    typeof record.variant === 'string'
      ? record.variant
      : record.variant
        ? record.variant.id
        : null
  const productRef = record.product
    ? record.product
    : typeof record.variant === 'object' && record.variant
      ? record.variant.product
      : null
  const productId =
    typeof productRef === 'string'
      ? productRef
      : productRef
        ? productRef.id
        : null
  const custom = await loadCustomFieldSnapshot(em, {
    entityId: E.catalog.catalog_product_price,
    recordId: record.id,
    tenantId: record.tenantId,
    organizationId: record.organizationId,
  })
  const priceKind = record.priceKind
  const priceKindId =
    typeof priceKind === 'string'
      ? priceKind
      : priceKind
        ? priceKind.id
        : null
  if (!priceKindId) {
    throw new CrudHttpError(400, { error: 'Price is missing price kind metadata.' })
  }
  const priceKindCode =
    typeof priceKind === 'object' && priceKind ? priceKind.code : record.kind
  const offerId = typeof record.offer === 'string' ? record.offer : record.offer?.id ?? null
  const scope = { tenantId: record.tenantId, organizationId: record.organizationId }
  const latestHistory = captureAnnouncement && offerId
    ? await findOneWithDecryption(
      em,
      CatalogPriceHistoryEntry,
      { priceId: record.id, ...scope },
      { orderBy: { recordedAt: 'desc', id: 'desc' } },
      scope,
    )
    : null
  return {
    id: record.id,
    variantId,
    productId,
    offerId,
    ...(latestHistory?.offerId === offerId && latestHistory?.isAnnounced === false
      ? { omnibusAnnounced: false as const }
      : {}),
    organizationId: record.organizationId,
    tenantId: record.tenantId,
    currencyCode: record.currencyCode,
    priceKindId,
    priceKindCode,
    kind: record.kind,
    minQuantity: record.minQuantity,
    maxQuantity: record.maxQuantity ?? null,
    unitPriceNet: record.unitPriceNet ?? null,
    unitPriceGross: record.unitPriceGross ?? null,
    taxRate: record.taxRate ?? null,
    taxAmount: record.taxAmount ?? null,
    channelId: record.channelId ?? null,
    userId: record.userId ?? null,
    userGroupId: record.userGroupId ?? null,
    customerId: record.customerId ?? null,
    customerGroupId: record.customerGroupId ?? null,
    metadata: record.metadata ? cloneJson(record.metadata) : null,
    startsAt: record.startsAt ? record.startsAt.toISOString() : null,
    endsAt: record.endsAt ? record.endsAt.toISOString() : null,
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
    custom: Object.keys(custom).length ? custom : null,
  }
}

function applyPriceSnapshot(em: EntityManager, record: CatalogProductPrice, snapshot: PriceSnapshot): void {
  record.organizationId = snapshot.organizationId
  record.tenantId = snapshot.tenantId
  record.currencyCode = snapshot.currencyCode
  record.priceKind = em.getReference(CatalogPriceKind, snapshot.priceKindId)
  record.kind = snapshot.priceKindCode || snapshot.kind
  record.minQuantity = snapshot.minQuantity
  record.maxQuantity = snapshot.maxQuantity ?? null
  record.unitPriceNet = snapshot.unitPriceNet ?? null
  record.unitPriceGross = snapshot.unitPriceGross ?? null
  record.taxRate = snapshot.taxRate ?? null
  record.taxAmount = snapshot.taxAmount ?? null
  record.channelId = snapshot.channelId ?? null
  record.userId = snapshot.userId ?? null
  record.userGroupId = snapshot.userGroupId ?? null
  record.customerId = snapshot.customerId ?? null
  record.customerGroupId = snapshot.customerGroupId ?? null
  record.metadata = snapshot.metadata ? cloneJson(snapshot.metadata) : null
  record.startsAt = snapshot.startsAt ? new Date(snapshot.startsAt) : null
  record.endsAt = snapshot.endsAt ? new Date(snapshot.endsAt) : null
  record.createdAt = new Date(snapshot.createdAt)
  record.updatedAt = new Date(snapshot.updatedAt)
}

function priceSeedFromSnapshot(snapshot: PriceSnapshot): Record<string, unknown> {
  return {
    id: snapshot.id,
    variant: snapshot.variantId ?? null,
    product: snapshot.productId ?? null,
    offer: snapshot.offerId ?? null,
    organizationId: snapshot.organizationId,
    tenantId: snapshot.tenantId,
    priceKind: snapshot.priceKindId,
    currencyCode: snapshot.currencyCode,
    kind: snapshot.priceKindCode || snapshot.kind,
    minQuantity: snapshot.minQuantity,
    maxQuantity: snapshot.maxQuantity ?? null,
    unitPriceNet: snapshot.unitPriceNet ?? null,
    unitPriceGross: snapshot.unitPriceGross ?? null,
    taxRate: snapshot.taxRate ?? null,
    taxAmount: snapshot.taxAmount ?? null,
    channelId: snapshot.channelId ?? null,
    userId: snapshot.userId ?? null,
    userGroupId: snapshot.userGroupId ?? null,
    customerId: snapshot.customerId ?? null,
    customerGroupId: snapshot.customerGroupId ?? null,
    metadata: snapshot.metadata ? cloneJson(snapshot.metadata) : null,
    startsAt: snapshot.startsAt ? new Date(snapshot.startsAt) : null,
    endsAt: snapshot.endsAt ? new Date(snapshot.endsAt) : null,
    createdAt: new Date(snapshot.createdAt),
    updatedAt: new Date(snapshot.updatedAt),
  }
}

type PriceAmountInput = {
  amount: number
  amountExact: string | null
  mode: 'net' | 'gross'
}

const PRICE_EXACT_AMOUNT_FIELDS = ['unitPriceNet', 'unitPriceGross'] as const

type ExactPriceInput = Partial<Pick<PriceCreateInput, 'unitPriceNet' | 'unitPriceGross'>> & {
  unitPriceNetExact?: string | null
  unitPriceGrossExact?: string | null
}

function resolveAmountInputFromParsed(parsed: ExactPriceInput): PriceAmountInput | null {
  if (typeof parsed.unitPriceNet === 'number' && Number.isFinite(parsed.unitPriceNet)) {
    return {
      amount: parsed.unitPriceNet,
      amountExact: resolveExactDecimal(parsed.unitPriceNetExact, parsed.unitPriceNet),
      mode: 'net',
    }
  }
  if (typeof parsed.unitPriceGross === 'number' && Number.isFinite(parsed.unitPriceGross)) {
    return {
      amount: parsed.unitPriceGross,
      amountExact: resolveExactDecimal(parsed.unitPriceGrossExact, parsed.unitPriceGross),
      mode: 'gross',
    }
  }
  return null
}

function changedAmountInput(
  incoming: number | null | undefined,
  incomingExact: string | null | undefined,
  current: string | null | undefined,
  mode: PriceAmountInput['mode'],
): PriceAmountInput | null {
  if (typeof incoming !== 'number' || !Number.isFinite(incoming)) return null
  const amountExact = resolveExactDecimal(incomingExact, incoming)
  const currentExact = parseDecimal(current)
  if (amountExact !== null && currentExact && decimalsEqual(amountExact, currentExact)) return null
  return { amount: incoming, amountExact, mode }
}

function resolveAmountInputForUpdate(
  parsed: ExactPriceInput,
  record: CatalogProductPrice
): PriceAmountInput | null {
  return (
    changedAmountInput(parsed.unitPriceNet, parsed.unitPriceNetExact, record.unitPriceNet, 'net') ??
    changedAmountInput(parsed.unitPriceGross, parsed.unitPriceGrossExact, record.unitPriceGross, 'gross') ??
    resolveAmountInputFromParsed(parsed)
  )
}

function resolveAmountInputFromRecord(record: CatalogProductPrice): PriceAmountInput | null {
  const net = numericStringToNumber(record.unitPriceNet)
  if (net !== null) return { amount: net, amountExact: toNumericString(record.unitPriceNet), mode: 'net' }
  const gross = numericStringToNumber(record.unitPriceGross)
  if (gross !== null) return { amount: gross, amountExact: toNumericString(record.unitPriceGross), mode: 'gross' }
  return null
}

function exactTaxAmount(exact: string | undefined, legacy: number | null): string | null {
  return resolveExactDecimal(exact, legacy)
}

async function throwPriceValidityWindowError(): Promise<never> {
  const { translate } = await resolveTranslations()
  const message = translate('catalog.prices.validation.validityWindow', 'End date must be after the start date.')
  throw new CrudHttpError(400, {
    error: message,
    fieldErrors: { endsAt: message },
    details: [{ path: ['endsAt'], message, code: 'custom', origin: 'validation' }],
  })
}

async function throwPriceQuantityRangeError(): Promise<never> {
  const { translate } = await resolveTranslations()
  const message = translate(
    'catalog.prices.validation.quantityRange',
    'Maximum quantity must be greater than or equal to the minimum quantity.',
  )
  throw new CrudHttpError(400, {
    error: message,
    fieldErrors: { maxQuantity: message },
    details: [{ path: ['maxQuantity'], message, code: 'custom', origin: 'validation' }],
  })
}

function numericStringToNumber(value: string | null | undefined): number | null {
  if (value === undefined || value === null) return null
  const numeric = Number(value)
  return Number.isFinite(numeric) ? numeric : null
}

async function throwPriceUndoError(key: 'undoRemoved' | 'undoStale'): Promise<never> {
  const { translate } = await resolveTranslations()
  const fallback =
    key === 'undoRemoved'
      ? 'This price was already removed, so the action cannot be undone.'
      : 'This price changed since the action you are undoing. Undo was refused.'
  throw new CrudHttpError(409, {
    error: translate(`catalog.prices.errors.${key}`, fallback),
    code: `catalog.prices.errors.${key}`,
  })
}

function toPriceContent(snapshot: PriceSnapshot): Record<string, unknown> {
  const { createdAt: _createdAt, updatedAt: _updatedAt, omnibusAnnounced: _announced, custom, ...content } = snapshot
  return {
    ...content,
    custom: custom && Object.keys(custom).length ? custom : null,
  }
}

function priceSnapshotsMatch(current: PriceSnapshot, expected: PriceSnapshot): boolean {
  const currentContent = toPriceContent(current)
  const expectedContent = toPriceContent(expected)
  for (const key of ['unitPriceNet', 'unitPriceGross', 'taxRate', 'taxAmount'] as const) {
    const left = currentContent[key] as string | null
    const right = expectedContent[key] as string | null
    if (left !== right && left != null && right != null) {
      const leftDecimal = parseDecimal(left)
      const rightDecimal = parseDecimal(right)
      if (leftDecimal && rightDecimal && decimalsEqual(leftDecimal, rightDecimal)) {
        currentContent[key] = right
      }
    }
  }
  return isDeepStrictEqual(currentContent, expectedContent)
}

async function lockPriceForUndo(
  em: EntityManager,
  expected: PriceSnapshot,
): Promise<CatalogProductPrice> {
  const scope = { tenantId: expected.tenantId, organizationId: expected.organizationId }
  // Lock only the price row (no populate) so PostgreSQL never applies FOR UPDATE to nullable outer joins.
  const record = await em.findOne(
    CatalogProductPrice,
    { id: expected.id, ...scope },
    { lockMode: LockMode.PESSIMISTIC_WRITE },
  )
  if (!record) return throwPriceUndoError('undoRemoved')
  const current = await loadPriceSnapshot(em, expected.id, scope)
  if (!current || !priceSnapshotsMatch(current, expected)) {
    return throwPriceUndoError('undoStale')
  }
  return record
}

const createPriceCommand: CommandHandler<PriceCreateInput, PriceWriteResult> = {
  id: 'catalog.prices.create',
  replayAuthorization: { features: ['catalog.pricing.manage'] },
  async execute(rawInput, ctx) {
    const { parsed: parsedInput, custom } = parseWithCustomFields(priceCreateSchema, rawInput)
    const parsed = withExactAmounts(parsedInput, rawInput, PRICE_EXACT_AMOUNT_FIELDS)
    const em = ctx.transactionalEm ?? ctx.container.resolve<EntityManager>('em').fork()
    await ctx.beforeTransactionalWrite?.(em, rawInput)
    const actorScope = ctx.transactionalEm && ctx.selectedOrganizationId
      ? {
          tenantId: ctx.auth?.tenantId ?? ctx.organizationScope?.tenantId ?? null,
          organizationId: ctx.selectedOrganizationId,
        }
      : commandActorScope(ctx)
    let variant: CatalogProductVariant | null = null
    let product: CatalogProduct | null = null
    if (parsed.variantId) {
      variant = await requireVariant(em, parsed.variantId, actorScope)
      product =
        typeof variant.product === 'string'
          ? await requireProduct(em, variant.product, {
              tenantId: variant.tenantId,
              organizationId: variant.organizationId,
            })
          : variant.product
    }
    if (parsed.productId) {
      const explicitProduct = await requireProduct(em, parsed.productId, actorScope)
      if (product && explicitProduct.id !== product.id) {
        throw new CrudHttpError(400, { error: 'Variant does not belong to the provided product.' })
      }
      product = explicitProduct
    }
    if (!variant && !product) {
      throw new CrudHttpError(400, { error: 'Provide either a variantId or productId for pricing.' })
    }
    const scopeSource = variant ?? product!
    ensureTenantScope(ctx, scopeSource.tenantId)
    ensureOrganizationScope(ctx, scopeSource.organizationId)
    const scopeSourceScope = {
      tenantId: scopeSource.tenantId,
      organizationId: scopeSource.organizationId,
    }

    const priceKind = await requirePriceKind(em, parsed.priceKindId, scopeSourceScope)
    ensureSameTenant(priceKind, scopeSource.tenantId)

    let offer: CatalogOffer | null = null
    if (parsed.offerId) {
      offer = await requireOffer(em, parsed.offerId, scopeSourceScope)
      ensureSameScope(offer, scopeSource.organizationId, scopeSource.tenantId)
      const offerProduct =
        typeof offer.product === 'string'
          ? await requireProduct(em, offer.product, {
              tenantId: offer.tenantId,
              organizationId: offer.organizationId,
            })
          : offer.product
      if (product && offerProduct.id !== product.id) {
        throw new CrudHttpError(400, { error: 'Offer does not belong to the selected product.' })
      }
      product = offerProduct
    }
    const productEntity = product
    const channelId = parsed.channelId ?? (offer ? offer.channelId : null)
    const amountInput = resolveAmountInputFromParsed(parsed)
    let unitPriceNetValue = resolveExactDecimal(parsed.unitPriceNetExact, parsed.unitPriceNet)
    let unitPriceGrossValue = resolveExactDecimal(parsed.unitPriceGrossExact, parsed.unitPriceGross)
    let taxRateValue = toNumericString(parsed.taxRate)
    let taxAmountValue: string | null = null
    if (amountInput) {
      const calculation = await calculatePriceUnitAmounts(ctx.container, {
        amount: amountInput.amount,
        amountExact: amountInput.amountExact,
        amountDecimalPlaces: await resolveCurrencyAmountDecimalPlaces(ctx.container, {
          code: parsed.currencyCode,
          tenantId: scopeSource.tenantId,
          organizationId: scopeSource.organizationId,
        }),
        mode: amountInput.mode,
        organizationId: scopeSource.organizationId,
        tenantId: scopeSource.tenantId,
        taxRateId: parsed.taxRateId ?? null,
        taxRate: parsed.taxRate ?? null,
      })
      unitPriceNetValue = exactTaxAmount(calculation.netAmountExact, calculation.netAmount)
      unitPriceGrossValue = exactTaxAmount(calculation.grossAmountExact, calculation.grossAmount)
      taxAmountValue = exactTaxAmount(calculation.taxAmountExact, calculation.taxAmount)
      taxRateValue = toNumericString(calculation.taxRate)
    }

    const now = new Date()
    const record = em.create(CatalogProductPrice, {
      organizationId: scopeSource.organizationId,
      tenantId: scopeSource.tenantId,
      variant,
      product: productEntity ?? undefined,
      offer: offer ?? undefined,
      priceKind,
      currencyCode: parsed.currencyCode,
      kind: priceKind.code,
      minQuantity: parsed.minQuantity ?? 1,
      maxQuantity: parsed.maxQuantity ?? null,
      unitPriceNet: unitPriceNetValue,
      unitPriceGross: unitPriceGrossValue,
      taxRate: taxRateValue,
      taxAmount: taxAmountValue,
      channelId,
      userId: parsed.userId ?? null,
      userGroupId: parsed.userGroupId ?? null,
      customerId: parsed.customerId ?? null,
      customerGroupId: parsed.customerGroupId ?? null,
      metadata: parsed.metadata ? cloneJson(parsed.metadata) : null,
      startsAt: parsed.startsAt ?? null,
      endsAt: parsed.endsAt ?? null,
      createdAt: now,
      updatedAt: now,
    })
    em.persist(record)
    await em.flush()
    await setCustomFieldsIfAny({
      dataEngine: ctx.container.resolve('dataEngine'),
      entityId: E.catalog.catalog_product_price,
      recordId: record.id,
      organizationId: record.organizationId,
      tenantId: record.tenantId,
      values: custom,
      ...(ctx.transactionalEm && { transactionalEm: em }),
    })
    const de = ctx.container.resolve('dataEngine') as DataEngine
    await emitCrudSideEffects({
      dataEngine: de,
      action: 'created',
      entity: record,
      identifiers: {
        id: record.id,
        organizationId: record.organizationId,
        tenantId: record.tenantId,
      },
      events: priceCrudEvents,
      ...(ctx.transactionalEm && { indexer: priceCrudIndexer }),
    })
    await capturePriceHistoryEntry(em, priceHistoryInputFromRecord(record), 'create', {
      cache: resolveOmnibusCache(ctx.container),
      ...(ctx.transactionalEm && { atomic: true }),
    })
    return { priceId: record.id, ...(ctx.transactionalEm && { updatedAt: record.updatedAt.toISOString() }) }
  },
  captureAfter: async (_input, result, ctx) => {
    const em = ctx.transactionalEm ?? ctx.container.resolve<EntityManager>('em').fork()
    return loadPriceSnapshot(em, result.priceId, priceWriteScopeWhere(ctx))
  },
  buildLog: async ({ result, snapshots }) => {
    const after = snapshots.after as PriceSnapshot | undefined
    if (!after) return null
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('catalog.audit.prices.create', 'Create product price'),
      resourceKind: 'catalog.price',
      resourceId: result.priceId,
      tenantId: after.tenantId,
      organizationId: after.organizationId,
      snapshotAfter: after,
      payload: {
        undo: {
          after,
        } satisfies PriceUndoPayload,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<PriceUndoPayload>(logEntry)
    const after = payload?.after
    if (!after) return
    ensureTenantScope(ctx, after.tenantId)
    ensureOrganizationScope(ctx, after.organizationId)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const record = await em.transactional(async (tx) => {
      const locked = await lockPriceForUndo(tx, after)
      tx.remove(locked)
      await tx.flush()
      return locked
    })
    await capturePriceHistoryEntry(em, after, 'undo', {
      metadata: { undoneCommand: 'catalog.prices.create' },
      cache: resolveOmnibusCache(ctx.container),
    })
    const dataEngine = ctx.container.resolve('dataEngine') as DataEngine
    const resetValues = buildCustomFieldResetMap(undefined, after.custom ?? undefined)
    if (Object.keys(resetValues).length) {
      await setCustomFieldsIfAny({
        dataEngine,
        entityId: E.catalog.catalog_product_price,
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
      identifiers: { id: record.id, organizationId: record.organizationId, tenantId: record.tenantId },
      events: priceCrudEvents,
      indexer: priceCrudIndexer,
    })
  },
  redo: makeCreateRedo<CatalogProductPrice, PriceSnapshot, PriceCreateInput, { priceId: string }>({
    entityClass: CatalogProductPrice,
    getSnapshotId: (snapshot) => snapshot.id,
    seedFromSnapshot: priceSeedFromSnapshot,
    buildResult: (entity) => ({ priceId: entity.id }),
    events: priceCrudEvents,
    indexer: priceCrudIndexer,
    afterRestore: async ({ em, ctx, entity, snapshot }) => {
      if (snapshot.custom && Object.keys(snapshot.custom).length) {
        await setCustomFieldsIfAny({
          dataEngine: ctx.container.resolve('dataEngine'),
          entityId: E.catalog.catalog_product_price,
          recordId: entity.id,
          organizationId: entity.organizationId,
          tenantId: entity.tenantId,
          values: snapshot.custom,
        })
      }
      await capturePriceHistoryEntry(em, snapshot, 'create', {
        metadata: { redoneCommand: 'catalog.prices.create' },
        cache: resolveOmnibusCache(ctx.container),
      })
    },
  }),
}

const updatePriceCommand: CommandHandler<PriceUpdateInput, PriceWriteResult> = {
  id: 'catalog.prices.update',
  replayAuthorization: { features: ['catalog.pricing.manage'] },
  prepareSnapshotInsideTransaction: true,
  async prepare(input, ctx) {
    const id = requireId(input, 'Price id is required')
    const em = ctx.transactionalEm ?? ctx.container.resolve<EntityManager>('em')
    const snapshot = await loadPriceSnapshot(em, id, ctx.transactionLifetime ? priceWriteScopeWhere(ctx) : commandScopeWhere(ctx), true)
    if (snapshot) {
      ensureTenantScope(ctx, snapshot.tenantId)
      ensureOrganizationScope(ctx, snapshot.organizationId)
    }
    return snapshot ? { before: snapshot } : {}
  },
  execute: (rawInput, ctx) => withPriceWriteManager(ctx, 'catalog.prices.update', async (em, locked) => {
    const { parsed: parsedInput, custom } = parseWithCustomFields(priceUpdateSchema, rawInput)
    const parsed = withExactAmounts(parsedInput, rawInput, PRICE_EXACT_AMOUNT_FIELDS)
    const record = await findOneWithDecryption(
      em,
      CatalogProductPrice,
      { id: parsed.id, ...priceWriteScopeWhere(ctx) },
      locked ? { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true } : { populate: ['priceKind', 'product'] },
      { tenantId: parsed.tenantId, organizationId: parsed.organizationId },
    )
    if (!record) throw new CrudHttpError(404, { error: 'Catalog price not found' })
    await ctx.beforeTransactionalWrite?.(em, rawInput)
    if (locked) {
      await assertPriceWriteVersion(ctx, record)
      await em.populate(record, ['priceKind', 'product'])
    }
    const recordScope = { tenantId: record.tenantId, organizationId: record.organizationId }
    const customInput = (rawInput as { customFields?: Record<string, unknown> }).customFields
    const clearCustom = ctx.transactionalEm && customInput && Object.keys(customInput).length === 0 && !Object.keys(custom).length
    const values = clearCustom
      ? buildCustomFieldResetMap(undefined, await loadCustomFieldSnapshot(em, {
          entityId: E.catalog.catalog_product_price,
          recordId: record.id,
          ...recordScope,
        }))
      : custom
    const currentVariantRef = record.variant
    let targetVariant: CatalogProductVariant | null = null
    if (typeof currentVariantRef === 'string') {
      targetVariant = await requireVariant(em, currentVariantRef, recordScope)
    } else if (currentVariantRef) {
      targetVariant = currentVariantRef
    }
    const currentProductRef = record.product ?? (targetVariant ? targetVariant.product : null)
    let targetProduct: CatalogProduct | null = null
    if (typeof currentProductRef === 'string') {
      targetProduct = await requireProduct(em, currentProductRef, recordScope)
    } else if (currentProductRef) {
      targetProduct = currentProductRef
    }
    const recordHistoryInput = priceHistoryInputFromRecord(record)
    const historyBefore = {
      ...recordHistoryInput,
      productId: recordHistoryInput.productId ?? targetProduct?.id ?? null,
    }

    if (parsed.variantId !== undefined) {
      if (!parsed.variantId) {
        targetVariant = null
      } else {
        targetVariant = await requireVariant(em, parsed.variantId, recordScope)
        targetProduct =
          typeof targetVariant.product === 'string'
            ? await requireProduct(em, targetVariant.product, recordScope)
            : targetVariant.product
      }
    }

    if (targetVariant && (targetVariant as CatalogProductVariant | null)?.product === undefined) {
      targetVariant = await requireVariant(em, targetVariant.id, recordScope)
    }

    if (parsed.productId !== undefined) {
      if (!parsed.productId) {
        targetProduct = null
      } else {
        const explicitProduct = await requireProduct(em, parsed.productId, recordScope)
        if (targetVariant) {
          const variantProductId =
            typeof targetVariant.product === 'string'
              ? targetVariant.product
              : targetVariant.product.id
          if (variantProductId !== explicitProduct.id) {
            throw new CrudHttpError(400, { error: 'Variant does not belong to the provided product.' })
          }
        }
        targetProduct = explicitProduct
      }
    }

    if (!targetVariant && !targetProduct) {
      throw new CrudHttpError(400, { error: 'Price must remain associated with a product or variant.' })
    }
    if (!targetProduct && targetVariant) {
      targetProduct =
        typeof targetVariant.product === 'string'
          ? await requireProduct(em, targetVariant.product, recordScope)
          : targetVariant.product
    }
    if (!targetProduct) {
      throw new CrudHttpError(400, { error: 'Unable to resolve product for price.' })
    }

    let targetOffer: CatalogOffer | null = null
    if (record.offer) {
      targetOffer =
        typeof record.offer === 'string'
          ? await requireOffer(em, record.offer, recordScope)
          : record.offer
    }
    if (parsed.offerId !== undefined) {
      if (!parsed.offerId) {
        targetOffer = null
      } else {
        const explicitOffer = await requireOffer(em, parsed.offerId, recordScope)
        ensureSameScope(explicitOffer, targetProduct.organizationId, targetProduct.tenantId)
        const offerProductId =
          typeof explicitOffer.product === 'string'
            ? explicitOffer.product
            : explicitOffer.product.id
        if (offerProductId !== targetProduct.id) {
          throw new CrudHttpError(400, { error: 'Offer does not belong to the selected product.' })
        }
        targetOffer = explicitOffer
      }
    }

    ensureTenantScope(ctx, targetProduct.tenantId)
    ensureOrganizationScope(ctx, targetProduct.organizationId)

    let targetPriceKind: CatalogPriceKind | null = null
    if (record.priceKind) {
      targetPriceKind =
        typeof record.priceKind === 'string'
          ? await requirePriceKind(em, record.priceKind, recordScope)
          : record.priceKind
    }
    if (parsed.priceKindId !== undefined) {
      if (!parsed.priceKindId) {
        throw new CrudHttpError(400, { error: 'Price kind is required.' })
      }
      targetPriceKind = await requirePriceKind(em, parsed.priceKindId, recordScope)
    }
    if (!targetPriceKind) {
      throw new CrudHttpError(400, { error: 'Price kind is required.' })
    }
    ensureSameTenant(targetPriceKind, targetProduct.tenantId)

    const hasStartsAtInput = Object.prototype.hasOwnProperty.call(parsed, 'startsAt')
    const hasEndsAtInput = Object.prototype.hasOwnProperty.call(parsed, 'endsAt')
    if (hasStartsAtInput || hasEndsAtInput) {
      const effectiveStartsAt = hasStartsAtInput ? parsed.startsAt ?? null : record.startsAt ?? null
      const effectiveEndsAt = hasEndsAtInput ? parsed.endsAt ?? null : record.endsAt ?? null
      if (effectiveStartsAt && effectiveEndsAt && effectiveEndsAt < effectiveStartsAt) {
        await throwPriceValidityWindowError()
      }
    }

    const hasMinQuantityInput = Object.prototype.hasOwnProperty.call(parsed, 'minQuantity')
    const hasMaxQuantityInput = Object.prototype.hasOwnProperty.call(parsed, 'maxQuantity')
    if (hasMinQuantityInput || hasMaxQuantityInput) {
      const effectiveMinQuantity = hasMinQuantityInput ? parsed.minQuantity ?? 1 : record.minQuantity ?? 1
      const effectiveMaxQuantity = hasMaxQuantityInput ? parsed.maxQuantity ?? null : record.maxQuantity ?? null
      if (
        effectiveMinQuantity != null &&
        effectiveMaxQuantity != null &&
        effectiveMaxQuantity < effectiveMinQuantity
      ) {
        await throwPriceQuantityRangeError()
      }
    }

    const amountInput = resolveAmountInputForUpdate(parsed, record)
    const hasNetInput = Object.prototype.hasOwnProperty.call(parsed, 'unitPriceNet')
    const hasGrossInput = Object.prototype.hasOwnProperty.call(parsed, 'unitPriceGross')
    const hasTaxRateInput = Object.prototype.hasOwnProperty.call(parsed, 'taxRate')
    const hasTaxRateIdInput = Object.prototype.hasOwnProperty.call(parsed, 'taxRateId')
    let taxCalculationResult: Awaited<ReturnType<TaxCalculationService['calculateUnitAmounts']>> | null = null
    let calculationBase = amountInput
    if (!calculationBase && (hasTaxRateInput || hasTaxRateIdInput)) {
      calculationBase = resolveAmountInputFromRecord(record)
    }
    if (calculationBase) {
      const taxRateIdForCalculation = hasTaxRateIdInput ? parsed.taxRateId ?? null : undefined
      const taxRateForCalculation = hasTaxRateInput
        ? parsed.taxRate ?? null
        : taxRateIdForCalculation === null
          ? null
          : record.taxRate ?? null
      taxCalculationResult = await calculatePriceUnitAmounts(ctx.container, {
        amount: calculationBase.amount,
        amountExact: calculationBase.amountExact,
        amountDecimalPlaces: await resolveCurrencyAmountDecimalPlaces(ctx.container, {
          code: parsed.currencyCode ?? record.currencyCode,
          tenantId: targetProduct.tenantId,
          organizationId: targetProduct.organizationId,
        }),
        mode: calculationBase.mode,
        organizationId: targetProduct.organizationId,
        tenantId: targetProduct.tenantId,
        taxRateId: taxRateIdForCalculation,
        taxRate: taxRateForCalculation,
      })
    }

    record.variant = targetVariant
    record.product = targetProduct
    record.offer = targetOffer
    record.organizationId = targetProduct.organizationId
    record.tenantId = targetProduct.tenantId
    record.priceKind = targetPriceKind
    record.kind = targetPriceKind.code

    if (parsed.currencyCode !== undefined) record.currencyCode = parsed.currencyCode
    if (parsed.minQuantity !== undefined) record.minQuantity = parsed.minQuantity ?? 1
    if (parsed.maxQuantity !== undefined) record.maxQuantity = parsed.maxQuantity ?? null
    if (taxCalculationResult) {
      record.unitPriceNet = exactTaxAmount(taxCalculationResult.netAmountExact, taxCalculationResult.netAmount)
      record.unitPriceGross = exactTaxAmount(taxCalculationResult.grossAmountExact, taxCalculationResult.grossAmount)
      record.taxRate = toNumericString(taxCalculationResult.taxRate)
      record.taxAmount = exactTaxAmount(taxCalculationResult.taxAmountExact, taxCalculationResult.taxAmount)
    } else {
      if (hasNetInput) {
        record.unitPriceNet = resolveExactDecimal(parsed.unitPriceNetExact, parsed.unitPriceNet)
      }
      if (hasGrossInput) {
        record.unitPriceGross = resolveExactDecimal(parsed.unitPriceGrossExact, parsed.unitPriceGross)
      }
      if (hasTaxRateInput) {
        record.taxRate = toNumericString(parsed.taxRate)
        if (parsed.taxRate == null) {
          record.taxAmount = null
        }
      } else if (hasTaxRateIdInput && parsed.taxRateId === null) {
        record.taxRate = null
        record.taxAmount = null
      }
    }
    if (parsed.channelId !== undefined) {
      record.channelId = parsed.channelId ?? null
    } else if (parsed.offerId !== undefined && targetOffer) {
      record.channelId = targetOffer.channelId
    }
    if (parsed.userId !== undefined) record.userId = parsed.userId ?? null
    if (parsed.userGroupId !== undefined) record.userGroupId = parsed.userGroupId ?? null
    if (parsed.customerId !== undefined) record.customerId = parsed.customerId ?? null
    if (parsed.customerGroupId !== undefined) record.customerGroupId = parsed.customerGroupId ?? null
    if (parsed.metadata !== undefined) {
      record.metadata = parsed.metadata ? cloneJson(parsed.metadata) : null
    }
    if (Object.prototype.hasOwnProperty.call(parsed, 'startsAt')) {
      record.startsAt = parsed.startsAt ?? null
    }
    if (Object.prototype.hasOwnProperty.call(parsed, 'endsAt')) {
      record.endsAt = parsed.endsAt ?? null
    }
    if (locked) {
      record.updatedAt = nextCatalogVersion(record.updatedAt)
    }
    await em.flush()
    await setCustomFieldsIfAny({
      dataEngine: ctx.container.resolve('dataEngine'),
      entityId: E.catalog.catalog_product_price,
      recordId: record.id,
      ...recordScope,
      values,
      ...(locked && { transactionalEm: em }),
    })
    const de = ctx.container.resolve('dataEngine') as DataEngine
    await emitPriceWriteEffects(ctx, em, locked, {
      dataEngine: de,
      action: 'updated',
      entity: record,
      identifiers: {
        id: record.id,
        organizationId: record.organizationId,
        tenantId: record.tenantId,
      },
      events: priceCrudEvents,
      ...(ctx.transactionalEm && { indexer: priceCrudIndexer }),
    })
    const historyAfter = priceHistoryInputFromRecord(record)
    if (hasPriceHistoryRelevantChange(historyBefore, historyAfter)) {
      await capturePriceHistoryEntry(em, historyAfter, 'update', {
        announce: parsed.announce === false && targetPriceKind.isPromotion ? undefined : parsed.announce,
        cache: resolveOmnibusCache(ctx.container),
        invalidatePrices: [historyBefore],
        previous: historyBefore,
        ...(locked && { atomic: true }),
      })
    }
    const result = { priceId: record.id, ...(ctx.transactionalEm && { updatedAt: record.updatedAt.toISOString() }) }
    if (locked && !ctx.transactionalEm) {
      versionedPriceAfterSnapshots.set(result, await loadPriceSnapshot(em, record.id, priceWriteScopeWhere(ctx)))
    }
    return result
  }),
  captureAfter: async (_input, result, ctx) => {
    if (versionedPriceAfterSnapshots.has(result)) return versionedPriceAfterSnapshots.get(result)
    const em = ctx.transactionalEm ?? ctx.container.resolve<EntityManager>('em').fork()
    return loadPriceSnapshot(em, result.priceId, priceWriteScopeWhere(ctx))
  },
  buildLog: async ({ snapshots }) => {
    const before = snapshots.before as PriceSnapshot | undefined
    const after = snapshots.after as PriceSnapshot | undefined
    if (!before || !after) return null
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('catalog.audit.prices.update', 'Update product price'),
      resourceKind: 'catalog.price',
      resourceId: before.id,
      tenantId: before.tenantId,
      organizationId: before.organizationId,
      snapshotBefore: before,
      snapshotAfter: after,
      changes: buildChanges(
        before as Record<string, unknown>,
        after as Record<string, unknown>,
        PRICE_CHANGE_KEYS
      ),
      payload: {
        undo: {
          before,
          after,
        } satisfies PriceUndoPayload,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<PriceUndoPayload>(logEntry)
    const before = payload?.before
    if (!before) return
    const after = payload?.after
    ensureTenantScope(ctx, before.tenantId)
    ensureOrganizationScope(ctx, before.organizationId)
    if (
      after &&
      (after.id !== before.id || after.tenantId !== before.tenantId || after.organizationId !== before.organizationId)
    ) {
      await throwPriceUndoError('undoStale')
    }
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const restoredPrice = await em.transactional(async (tx) => {
      const record = after
        ? await lockPriceForUndo(tx, after)
        : await tx.findOne(
            CatalogProductPrice,
            { id: before.id, tenantId: before.tenantId, organizationId: before.organizationId },
            { lockMode: LockMode.PESSIMISTIC_WRITE },
          )
      if (!record) return throwPriceUndoError('undoRemoved')
      const current = after ?? priceHistoryInputFromRecord(record)
      if (before.productId !== current.productId || before.variantId !== current.variantId || before.offerId !== current.offerId) {
        const { product, variant, offer } = await resolveSnapshotAssociations(tx, before)
        record.product = product
        record.variant = variant
        record.offer = offer
      }
      const updatedAt = nextCatalogVersion(record.updatedAt)
      applyPriceSnapshot(tx, record, before)
      record.updatedAt = updatedAt
      await tx.flush()
      return record
    })
    await capturePriceHistoryEntry(em, before, 'undo', {
      announce: before.omnibusAnnounced,
      metadata: { undoneCommand: 'catalog.prices.update' },
      cache: resolveOmnibusCache(ctx.container),
      invalidatePrices: [after],
      previous: after,
    })
    const dataEngine = ctx.container.resolve<DataEngine>('dataEngine')
    const resetValues = buildCustomFieldResetMap(
      before.custom ?? undefined,
      after?.custom ?? undefined
    )
    if (Object.keys(resetValues).length) {
      await setCustomFieldsIfAny({
        dataEngine,
        entityId: E.catalog.catalog_product_price,
        recordId: before.id,
        organizationId: before.organizationId,
        tenantId: before.tenantId,
        values: resetValues,
      })
    }
    await emitCrudUndoSideEffects({
      dataEngine,
      action: 'updated',
      entity: restoredPrice,
      identifiers: { id: restoredPrice.id, organizationId: restoredPrice.organizationId, tenantId: restoredPrice.tenantId },
      events: priceCrudEvents,
      indexer: priceCrudIndexer,
    })
  },
}

const deletePriceCommand: CommandHandler<
  { body?: Record<string, unknown>; query?: Record<string, unknown> },
  { priceId: string }
> = {
  id: 'catalog.prices.delete',
  replayAuthorization: { features: ['catalog.pricing.manage'] },
  prepareSnapshotInsideTransaction: true,
  async prepare(input, ctx) {
    const id = requireId(input, 'Price id is required')
    const em = ctx.transactionalEm ?? ctx.container.resolve<EntityManager>('em')
    const snapshot = await loadPriceSnapshot(em, id, ctx.transactionLifetime ? priceWriteScopeWhere(ctx) : commandScopeWhere(ctx), true)
    if (snapshot) {
      ensureTenantScope(ctx, snapshot.tenantId)
      ensureOrganizationScope(ctx, snapshot.organizationId)
    }
    return snapshot ? { before: snapshot } : {}
  },
  execute: (input, ctx) => withPriceWriteManager(ctx, 'catalog.prices.delete', async (em, locked) => {
    const id = requireId(input, 'Price id is required')
    const record = await findOneWithDecryption(
      em,
      CatalogProductPrice,
      { id, ...priceWriteScopeWhere(ctx) },
      locked ? { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true } : undefined,
    )
    if (!record) throw new CrudHttpError(404, { error: 'Catalog price not found' })
    ensureTenantScope(ctx, record.tenantId)
    ensureOrganizationScope(ctx, record.organizationId)
    await ctx.beforeTransactionalWrite?.(em, input)
    if (locked) await assertPriceWriteVersion(ctx, record)
    await resolvePriceRecordAssociations(em, record)

    const snapshotEm = locked ? em : ctx.container.resolve<EntityManager>('em')
    const snapshot = await loadPriceSnapshot(snapshotEm, id, priceWriteScopeWhere(ctx))

    const deletedPrice = snapshot ?? priceHistoryInputFromRecord(record)
    em.remove(record)
    await em.flush()
    await capturePriceHistoryEntry(em, deletedPrice, 'delete', {
      cache: resolveOmnibusCache(ctx.container),
      ...(locked && { atomic: true }),
    })
    if (snapshot?.custom && Object.keys(snapshot.custom).length) {
      const resetValues = ctx.transactionalEm
        ? buildCustomFieldResetMap(undefined, snapshot.custom)
        : buildCustomFieldResetMap(snapshot.custom, undefined)
      if (Object.keys(resetValues).length) {
        await setCustomFieldsIfAny({
          dataEngine: ctx.container.resolve('dataEngine'),
          entityId: E.catalog.catalog_product_price,
          recordId: id,
          organizationId: snapshot.organizationId,
          tenantId: snapshot.tenantId,
          values: resetValues,
          ...(locked && { transactionalEm: em }),
        })
      }
    }
    const de = ctx.container.resolve('dataEngine') as DataEngine
    await emitPriceWriteEffects(ctx, em, locked, {
      dataEngine: de,
      action: 'deleted',
      entity: record,
      identifiers: {
        id,
        organizationId: snapshot?.organizationId ?? record.organizationId,
        tenantId: snapshot?.tenantId ?? record.tenantId,
      },
      events: priceCrudEvents,
      indexer: priceCrudIndexer,
    })
    return { priceId: id }
  }),
  buildLog: async ({ snapshots }) => {
    const before = snapshots.before as PriceSnapshot | undefined
    if (!before) return null
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('catalog.audit.prices.delete', 'Delete product price'),
      resourceKind: 'catalog.price',
      resourceId: before.id,
      tenantId: before.tenantId,
      organizationId: before.organizationId,
      snapshotBefore: before,
      payload: {
        undo: {
          before,
        } satisfies PriceUndoPayload,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<PriceUndoPayload>(logEntry)
    const before = payload?.before
    if (!before) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    let record = await em.findOne(CatalogProductPrice, { id: before.id })
    if (!record) {
      const { variant, product, offer } = await resolveSnapshotAssociations(em, before)
      record = em.create(CatalogProductPrice, {
        id: before.id,
        variant,
        product,
        offer,
        organizationId: before.organizationId,
        tenantId: before.tenantId,
        currencyCode: before.currencyCode,
        priceKind: em.getReference(CatalogPriceKind, before.priceKindId),
        kind: before.priceKindCode || before.kind,
        minQuantity: before.minQuantity,
        maxQuantity: before.maxQuantity ?? null,
        unitPriceNet: before.unitPriceNet ?? null,
        unitPriceGross: before.unitPriceGross ?? null,
        taxRate: before.taxRate ?? null,
        taxAmount: before.taxAmount ?? null,
        channelId: before.channelId ?? null,
        userId: before.userId ?? null,
        userGroupId: before.userGroupId ?? null,
        customerId: before.customerId ?? null,
        customerGroupId: before.customerGroupId ?? null,
        metadata: before.metadata ? cloneJson(before.metadata) : null,
        startsAt: before.startsAt ? new Date(before.startsAt) : null,
        endsAt: before.endsAt ? new Date(before.endsAt) : null,
        createdAt: new Date(before.createdAt),
        updatedAt: new Date(before.updatedAt),
      })
      em.persist(record)
    }
    ensureTenantScope(ctx, before.tenantId)
    ensureOrganizationScope(ctx, before.organizationId)
    applyPriceSnapshot(em, record, before)
    await em.flush()
    await capturePriceHistoryEntry(em, before, 'undo', {
      announce: before.omnibusAnnounced,
      metadata: { undoneCommand: 'catalog.prices.delete' },
      cache: resolveOmnibusCache(ctx.container),
    })
    const dataEngine = ctx.container.resolve('dataEngine') as DataEngine
    if (before.custom && Object.keys(before.custom).length) {
      await setCustomFieldsIfAny({
        dataEngine,
        entityId: E.catalog.catalog_product_price,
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
      identifiers: { id: record.id, organizationId: record.organizationId, tenantId: record.tenantId },
      events: priceCrudEvents,
      indexer: priceCrudIndexer,
    })
  },
}

registerCommand(createPriceCommand)
registerCommand(updatePriceCommand)
registerCommand(deletePriceCommand)

async function resolvePriceRecordAssociations(
  em: EntityManager,
  record: CatalogProductPrice,
): Promise<{ product: CatalogProduct; variant: CatalogProductVariant | null }> {
  const scope = { tenantId: record.tenantId, organizationId: record.organizationId }
  const variant = record.variant
    ? (typeof record.variant === 'string'
        ? await requireVariant(em, record.variant, scope)
        : record.variant)
    : null
  if (record.product) {
    const product =
      typeof record.product === 'string'
        ? await requireProduct(em, record.product, scope)
        : record.product
    return { product, variant }
  }
  if (variant?.product) {
    const productRef = variant.product
    const product =
      typeof productRef === 'string'
        ? await requireProduct(em, productRef, scope)
        : productRef
    return { product, variant }
  }
  if (record.offer) {
    const offer =
      typeof record.offer === 'string'
        ? await requireOffer(em, record.offer, scope)
        : record.offer
    const productRef = offer?.product ?? null
    if (productRef) {
      const product =
        typeof productRef === 'string'
          ? await requireProduct(em, productRef, scope)
          : productRef
      return { product, variant }
    }
  }
  throw new CrudHttpError(400, { error: 'Catalog price is not linked to a product.' })
}
