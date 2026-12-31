import type { EntityManager } from '@mikro-orm/postgresql'
import { LockMode } from '@mikro-orm/core'
import { organizationEventScope } from '@open-mercato/shared/lib/events/organization-scope'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import { onTransactionLifetimeComplete } from '@open-mercato/shared/lib/commands/transaction-lifetime'
import { resolveRedoSnapshot } from '@open-mercato/shared/lib/commands/redo'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { MoneyColumns } from '@open-mercato/shared/lib/db/moneyColumns'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { MoneySnapshot } from '@open-mercato/shared/lib/money'
import { CheckoutLink, CheckoutLinkCartTemplate } from '../data/entities'
import {
  cartTemplateLineCreateSchema,
  cartTemplateLinesReorderSchema,
  cartTemplateLineUpdateSchema,
  type CheckoutLinkCartTemplateLineInput,
} from '../data/validators'
import { emitCheckoutEvent } from '../events'
import { findConflictingCartTemplatePriceIndexes } from '../lib/cartTemplatePricing'
import {
  assertFlatRateMatchesLineCurrency,
  CART_TEMPLATE_OVERRIDE_INVALID_MESSAGE,
  CART_TEMPLATE_SINGLE_CURRENCY_MESSAGE,
  loadLiveCartTemplateLines,
  parseCartTemplateInput,
} from '../lib/cartTemplateLines'
import { resolveMoneyColumnsInput, validateDescriptorCurrencies, type CheckoutScope } from '../lib/utils'
import { extractUndoPayload, readCommandId, resolveCommandScope, resolveUndoScope } from './shared'

export type CheckoutCartTemplateLineSnapshot = {
  id: string
  organizationId: string
  tenantId: string
  linkId: string
  productId: string | null
  variantId: string | null
  name: string
  description: string | null
  sku: string | null
  quantity: number
  unitPriceOverride: MoneySnapshot | null
  currencyCode: string
  imageUrl: string | null
  isQuantityEditable: boolean
  sortOrder: number
}

type CartTemplateLineUndoPayload = {
  before?: CheckoutCartTemplateLineSnapshot | null
  after?: CheckoutCartTemplateLineSnapshot | null
}

type CartTemplateOrderSnapshot = {
  linkId: string
  organizationId: string
  tenantId: string
  order: Array<{ id: string; sortOrder: number }>
}

type CartTemplateReorderUndoPayload = {
  before?: CartTemplateOrderSnapshot | null
  after?: CartTemplateOrderSnapshot | null
}

type CartTemplateLineResult = { id: string; linkId: string }

const LOCKED_LINK_MESSAGE = 'This link has active transactions and cannot be edited'

function resolveEm(ctx: CommandRuntimeContext): EntityManager {
  return ctx.transactionalEm ?? ctx.container.resolve('em') as EntityManager
}

async function lockedLinkError(): Promise<CrudHttpError> {
  const { translate } = await resolveTranslations()
  return new CrudHttpError(422, { error: translate('checkout.errors.links.lockedEdit', LOCKED_LINK_MESSAGE) })
}

async function loadLink(em: EntityManager, linkId: string, scope: CheckoutScope): Promise<CheckoutLink | null> {
  return findOneWithDecryption(em, CheckoutLink, {
    id: linkId,
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
    deletedAt: null,
  }, em.isInTransaction?.() ? { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true } : undefined, scope)
}

async function loadUnlockedLink(
  em: EntityManager,
  linkId: string,
  scope: CheckoutScope,
  options: { requireSimpleCheckout: boolean },
): Promise<CheckoutLink> {
  const link = await loadLink(em, linkId, scope)
  if (!link) {
    const { translate } = await resolveTranslations()
    throw new CrudHttpError(404, { error: translate('checkout.errors.cartTemplate.linkNotFound', 'Link not found') })
  }
  if (link.isLocked) throw await lockedLinkError()
  if (options.requireSimpleCheckout && link.checkoutType !== 'simple_checkout') {
    throw new CrudHttpError(422, { error: '[internal] Cart template lines belong only to simple checkout links' })
  }
  return link
}

async function loadLiveLine(em: EntityManager, id: string, scope: CheckoutScope): Promise<CheckoutLinkCartTemplate> {
  const row = await findOneWithDecryption(em, CheckoutLinkCartTemplate, {
    id,
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
    deletedAt: null,
  }, undefined, scope)
  if (!row) {
    const { translate } = await resolveTranslations()
    throw new CrudHttpError(404, { error: translate('checkout.errors.cartTemplate.lineNotFound', 'Cart template line not found') })
  }
  return row
}

async function refreshLiveLineAfterParentLock(ctx: CommandRuntimeContext, row: CheckoutLinkCartTemplate, scope: CheckoutScope): Promise<void> {
  if (!ctx.transactionalEm) return
  const refreshed = await ctx.transactionalEm.refresh(row)
  if (!refreshed || row.deletedAt || row.tenantId !== scope.tenantId || row.organizationId !== scope.organizationId) {
    const { translate } = await resolveTranslations()
    throw new CrudHttpError(404, { error: translate('checkout.errors.cartTemplate.lineNotFound', 'Cart template line not found') })
  }
}

async function loadAnyLine(em: EntityManager, id: string, scope: CheckoutScope): Promise<CheckoutLinkCartTemplate | null> {
  return findOneWithDecryption(em, CheckoutLinkCartTemplate, {
    id,
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
  }, undefined, scope)
}

async function stabilizeCartTemplateParent(ctx: CommandRuntimeContext, linkId: string, scope: CheckoutScope): Promise<void> {
  const em = resolveEm(ctx)
  const link = await findOneWithDecryption(em, CheckoutLink, { id: linkId, ...scope },
    ctx.transactionalEm ? { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true } : undefined, scope)
  if (link?.isLocked) throw await lockedLinkError()
}

async function loadLinkForUndo(em: EntityManager, linkId: string, scope: CheckoutScope): Promise<CheckoutLink | null> {
  const link = await loadLink(em, linkId, scope)
  if (link?.isLocked) throw await lockedLinkError()
  return link
}

async function assertLineCurrency(link: CheckoutLink, siblings: CheckoutLinkCartTemplate[], input: CheckoutLinkCartTemplateLineInput): Promise<void> {
  const { currencyCode } = input
  const { translate } = await resolveTranslations()
  if (siblings.some((sibling) => sibling.currencyCode !== currencyCode)) {
    throw new CrudHttpError(422, {
      error: translate('checkout.validation.failed', 'Validation failed'),
      fieldErrors: { currencyCode: CART_TEMPLATE_SINGLE_CURRENCY_MESSAGE },
    })
  }
  if (findConflictingCartTemplatePriceIndexes([...siblings, input]).length > 0) {
    throw new CrudHttpError(422, {
      error: translate('checkout.validation.failed', 'Validation failed'),
      fieldErrors: { unitPriceOverride: 'checkout.validation.cartTemplateLines.conflictingPrices' },
    })
  }
  validateDescriptorCurrencies(link.gatewayProviderKey ?? null, [currencyCode])
  await assertFlatRateMatchesLineCurrency(link.flatRateShipping?.currencyCode, currencyCode)
}

async function resolveUnitPriceOverride(
  ctx: CommandRuntimeContext,
  scope: CheckoutScope,
  input: CheckoutLinkCartTemplateLineInput['unitPriceOverride'],
): Promise<MoneyColumns | null> {
  const columns = await resolveMoneyColumnsInput(ctx.container, scope, input ?? null, {
    field: 'unitPriceOverride',
    message: CART_TEMPLATE_OVERRIDE_INVALID_MESSAGE,
  })
  return columns ?? null
}

function lineFields(input: CheckoutLinkCartTemplateLineInput, unitPriceOverride: MoneyColumns | null) {
  return {
    productId: input.productId,
    variantId: input.variantId ?? null,
    name: input.name,
    description: input.description ?? null,
    sku: input.sku ?? null,
    quantity: input.quantity,
    unitPriceOverride,
    currencyCode: input.currencyCode,
    imageUrl: input.imageUrl ?? null,
    isQuantityEditable: input.isQuantityEditable ?? false,
  }
}

function touchLink(link: CheckoutLink | null): void {
  if (link) link.updatedAt = new Date(Math.max(Date.now(), (link.updatedAt?.getTime() ?? 0) + 1))
}

export function captureCartTemplateLineSnapshot(row: CheckoutLinkCartTemplate): CheckoutCartTemplateLineSnapshot {
  return {
    id: row.id,
    organizationId: row.organizationId,
    tenantId: row.tenantId,
    linkId: row.linkId,
    productId: row.productId ?? null,
    variantId: row.variantId ?? null,
    name: row.name,
    description: row.description ?? null,
    sku: row.sku ?? null,
    quantity: row.quantity,
    unitPriceOverride: row.unitPriceOverride
      ? {
          amount: row.unitPriceOverride.amount,
          currencyCode: row.unitPriceOverride.currencyCode,
          currencyDecimalPlaces: row.unitPriceOverride.currencyDecimalPlaces,
        }
      : null,
    currencyCode: row.currencyCode,
    imageUrl: row.imageUrl ?? null,
    isQuantityEditable: row.isQuantityEditable,
    sortOrder: row.sortOrder,
  }
}

function snapshotRowData(snapshot: CheckoutCartTemplateLineSnapshot) {
  return {
    linkId: snapshot.linkId,
    productId: snapshot.productId,
    variantId: snapshot.variantId,
    name: snapshot.name,
    description: snapshot.description,
    sku: snapshot.sku,
    quantity: snapshot.quantity,
    unitPriceOverride: snapshot.unitPriceOverride ? Object.assign(new MoneyColumns(), snapshot.unitPriceOverride) : null,
    currencyCode: snapshot.currencyCode,
    imageUrl: snapshot.imageUrl,
    isQuantityEditable: snapshot.isQuantityEditable,
    sortOrder: snapshot.sortOrder,
    deletedAt: null,
  }
}

function restoreLineFromSnapshot(em: EntityManager, row: CheckoutLinkCartTemplate | null, snapshot: CheckoutCartTemplateLineSnapshot) {
  if (row) {
    Object.assign(row, snapshotRowData(snapshot))
    return row
  }
  const created = em.create(CheckoutLinkCartTemplate, {
    id: snapshot.id,
    organizationId: snapshot.organizationId,
    tenantId: snapshot.tenantId,
    ...snapshotRowData(snapshot),
  })
  em.persist(created)
  return created
}

async function captureLineAfter(ctx: CommandRuntimeContext, id: string): Promise<CheckoutCartTemplateLineSnapshot | null> {
  const scope = resolveCommandScope(ctx)
  const em = resolveEm(ctx)
  const row = await loadAnyLine(ctx.transactionalEm ? em : em.fork(), id, scope)
  return row ? captureCartTemplateLineSnapshot(row) : null
}

async function afterCommit(ctx: CommandRuntimeContext, effect: () => Promise<unknown>): Promise<void> {
  if (ctx.transactionalEm && ctx.transactionLifetime) {
    onTransactionLifetimeComplete(ctx.transactionalEm, async (outcome) => {
      if (outcome === 'committed') await effect()
    })
    return
  }
  await effect()
}

async function emitLineEvent(
  ctx: CommandRuntimeContext,
  eventId: 'checkout.cartTemplate.created' | 'checkout.cartTemplate.updated' | 'checkout.cartTemplate.deleted',
  linkId: string,
  templateLineId: string,
  scope: CheckoutScope,
): Promise<void> {
  await afterCommit(ctx, () => emitCheckoutEvent(eventId, {
    linkId,
    templateLineId,
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
  }, organizationEventScope(scope)).catch(() => undefined))
}

function lineLogTarget(snapshot: CheckoutCartTemplateLineSnapshot | null | undefined, fallbackId: string | null) {
  return {
    resourceKind: 'checkout.cartTemplate',
    resourceId: snapshot?.id ?? fallbackId,
    parentResourceKind: 'checkout.link',
    parentResourceId: snapshot?.linkId ?? null,
    tenantId: snapshot?.tenantId ?? null,
    organizationId: snapshot?.organizationId ?? null,
  }
}

const createCartTemplateLineCommand: CommandHandler<Record<string, unknown>, CartTemplateLineResult> = {
  id: 'checkout.cartTemplate.create',
  replayAuthorization: { features: ['checkout.edit'] },
  stabilizeReplay: async ({ ctx, logEntry }) => {
    const saved = extractUndoPayload<CartTemplateLineUndoPayload>(logEntry)
    const snapshot = saved?.before ?? saved?.after
    if (snapshot) await stabilizeCartTemplateParent(ctx, snapshot.linkId, resolveUndoScope(ctx, snapshot))
  },
  atomicWrite: true,
  atomicReplay: true,
  prepareSnapshotInsideTransaction: true,
  async execute(rawInput, ctx) {
    const input = await parseCartTemplateInput(cartTemplateLineCreateSchema, rawInput)
    const scope = resolveCommandScope(ctx)
    const em = resolveEm(ctx)
    const link = await loadUnlockedLink(em, input.linkId, scope, { requireSimpleCheckout: true })
    const siblings = await loadLiveCartTemplateLines(em, link.id, scope)
    await assertLineCurrency(link, siblings, input)
    const unitPriceOverride = await resolveUnitPriceOverride(ctx, scope, input.unitPriceOverride)
    const sortOrder = input.sortOrder ?? siblings.reduce((max, sibling) => Math.max(max, sibling.sortOrder + 1), 0)
    await ctx.beforeTransactionalWrite?.(em, rawInput)
    const row = em.create(CheckoutLinkCartTemplate, {
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      linkId: link.id,
      ...lineFields(input, unitPriceOverride),
      sortOrder,
    })
    em.persist(row)
    touchLink(link)
    await em.flush()
    await emitLineEvent(ctx, 'checkout.cartTemplate.created', link.id, row.id, scope)
    return { id: row.id, linkId: link.id }
  },
  captureAfter: async (_input, result, ctx) => captureLineAfter(ctx, result.id),
  buildLog: async ({ result, snapshots }) => {
    const { translate } = await resolveTranslations()
    const after = snapshots.after as CheckoutCartTemplateLineSnapshot | null | undefined
    return {
      actionLabel: translate('checkout.audit.cartTemplate.create', 'Add link cart line'),
      ...lineLogTarget(after, result.id),
      snapshotAfter: after ?? null,
      payload: { undo: { after: after ?? null } satisfies CartTemplateLineUndoPayload },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const after = extractUndoPayload<CartTemplateLineUndoPayload>(logEntry)?.after
    if (!after) return
    const scope = resolveUndoScope(ctx, after)
    const em = resolveEm(ctx)
    const link = await loadLinkForUndo(em, after.linkId, scope)
    const row = await loadAnyLine(em, after.id, scope)
    if (!row || row.deletedAt) return
    row.deletedAt = new Date()
    touchLink(link)
    await em.flush()
    await emitLineEvent(ctx, 'checkout.cartTemplate.deleted', after.linkId, row.id, scope)
  },
  redo: async ({ logEntry, ctx }) => {
    const after = resolveRedoSnapshot<CheckoutCartTemplateLineSnapshot>(logEntry)
    if (!after) throw new CrudHttpError(400, { error: '[internal] redo snapshot unavailable for checkout cart template line create' })
    const scope = resolveUndoScope(ctx, after)
    const em = resolveEm(ctx)
    const link = await loadLinkForUndo(em, after.linkId, scope)
    const row = restoreLineFromSnapshot(em, await loadAnyLine(em, after.id, scope), after)
    touchLink(link)
    await em.flush()
    await emitLineEvent(ctx, 'checkout.cartTemplate.created', after.linkId, row.id, scope)
    return { id: row.id, linkId: after.linkId }
  },
}

const updateCartTemplateLineCommand: CommandHandler<Record<string, unknown>, CartTemplateLineResult> = {
  id: 'checkout.cartTemplate.update',
  replayAuthorization: { features: ['checkout.edit'] },
  stabilizeReplay: async ({ ctx, logEntry }) => {
    const saved = extractUndoPayload<CartTemplateLineUndoPayload>(logEntry)
    const snapshot = saved?.before ?? saved?.after
    if (snapshot) await stabilizeCartTemplateParent(ctx, snapshot.linkId, resolveUndoScope(ctx, snapshot))
  },
  atomicWrite: true,
  atomicReplay: true,
  prepareSnapshotInsideTransaction: true,
  async prepare(rawInput, ctx) {
    const scope = resolveCommandScope(ctx)
    const row = await loadAnyLine(resolveEm(ctx), readCommandId(rawInput, 'Cart template line id is required'), scope)
    return row && !row.deletedAt ? { before: captureCartTemplateLineSnapshot(row) } : {}
  },
  async execute(rawInput, ctx) {
    const input = await parseCartTemplateInput(cartTemplateLineUpdateSchema, rawInput)
    const scope = resolveCommandScope(ctx)
    const em = resolveEm(ctx)
    const row = await loadLiveLine(em, input.id, scope)
    const link = await loadUnlockedLink(em, row.linkId, scope, { requireSimpleCheckout: true })
    await refreshLiveLineAfterParentLock(ctx, row, scope)
    const siblings = (await loadLiveCartTemplateLines(em, link.id, scope)).filter((sibling) => sibling.id !== row.id)
    await assertLineCurrency(link, siblings, input)
    const unitPriceOverride = await resolveUnitPriceOverride(ctx, scope, input.unitPriceOverride)
    await ctx.beforeTransactionalWrite?.(em, rawInput)
    Object.assign(row, lineFields(input, unitPriceOverride))
    if (input.sortOrder !== undefined) row.sortOrder = input.sortOrder
    touchLink(link)
    await em.flush()
    await emitLineEvent(ctx, 'checkout.cartTemplate.updated', link.id, row.id, scope)
    return { id: row.id, linkId: link.id }
  },
  captureAfter: async (_input, result, ctx) => captureLineAfter(ctx, result.id),
  buildLog: async ({ result, snapshots }) => {
    const { translate } = await resolveTranslations()
    const before = snapshots.before as CheckoutCartTemplateLineSnapshot | null | undefined
    const after = snapshots.after as CheckoutCartTemplateLineSnapshot | null | undefined
    return {
      actionLabel: translate('checkout.audit.cartTemplate.update', 'Update link cart line'),
      ...lineLogTarget(after ?? before, result.id),
      snapshotBefore: before ?? null,
      snapshotAfter: after ?? null,
      payload: { undo: { before: before ?? null, after: after ?? null } satisfies CartTemplateLineUndoPayload },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const before = extractUndoPayload<CartTemplateLineUndoPayload>(logEntry)?.before
    if (!before) return
    const scope = resolveUndoScope(ctx, before)
    const em = resolveEm(ctx)
    const link = await loadLinkForUndo(em, before.linkId, scope)
    const row = await loadAnyLine(em, before.id, scope)
    if (!row || row.deletedAt) return
    Object.assign(row, snapshotRowData(before))
    touchLink(link)
    await em.flush()
    await emitLineEvent(ctx, 'checkout.cartTemplate.updated', before.linkId, row.id, scope)
  },
}

const deleteCartTemplateLineCommand: CommandHandler<Record<string, unknown>, CartTemplateLineResult> = {
  id: 'checkout.cartTemplate.delete',
  replayAuthorization: { features: ['checkout.edit'] },
  stabilizeReplay: async ({ ctx, logEntry }) => {
    const saved = extractUndoPayload<CartTemplateLineUndoPayload>(logEntry)
    const snapshot = saved?.before ?? saved?.after
    if (snapshot) await stabilizeCartTemplateParent(ctx, snapshot.linkId, resolveUndoScope(ctx, snapshot))
  },
  atomicWrite: true,
  atomicReplay: true,
  prepareSnapshotInsideTransaction: true,
  async prepare(rawInput, ctx) {
    const scope = resolveCommandScope(ctx)
    const row = await loadAnyLine(resolveEm(ctx), readCommandId(rawInput, 'Cart template line id is required'), scope)
    return row && !row.deletedAt ? { before: captureCartTemplateLineSnapshot(row) } : {}
  },
  async execute(rawInput, ctx) {
    const id = readCommandId(rawInput, 'Cart template line id is required')
    const scope = resolveCommandScope(ctx)
    const em = resolveEm(ctx)
    const row = await loadLiveLine(em, id, scope)
    const link = await loadUnlockedLink(em, row.linkId, scope, { requireSimpleCheckout: false })
    await refreshLiveLineAfterParentLock(ctx, row, scope)
    await ctx.beforeTransactionalWrite?.(em, rawInput)
    row.deletedAt = new Date()
    touchLink(link)
    await em.flush()
    await emitLineEvent(ctx, 'checkout.cartTemplate.deleted', link.id, row.id, scope)
    return { id: row.id, linkId: link.id }
  },
  buildLog: async ({ result, snapshots }) => {
    const { translate } = await resolveTranslations()
    const before = snapshots.before as CheckoutCartTemplateLineSnapshot | null | undefined
    return {
      actionLabel: translate('checkout.audit.cartTemplate.delete', 'Remove link cart line'),
      ...lineLogTarget(before, result.id),
      snapshotBefore: before ?? null,
      payload: { undo: { before: before ?? null } satisfies CartTemplateLineUndoPayload },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const before = extractUndoPayload<CartTemplateLineUndoPayload>(logEntry)?.before
    if (!before) return
    const scope = resolveUndoScope(ctx, before)
    const em = resolveEm(ctx)
    const link = await loadLinkForUndo(em, before.linkId, scope)
    const row = restoreLineFromSnapshot(em, await loadAnyLine(em, before.id, scope), before)
    touchLink(link)
    await em.flush()
    await emitLineEvent(ctx, 'checkout.cartTemplate.created', before.linkId, row.id, scope)
  },
}

function captureOrder(linkId: string, scope: CheckoutScope, rows: CheckoutLinkCartTemplate[]): CartTemplateOrderSnapshot {
  return {
    linkId,
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
    order: rows.map((row) => ({ id: row.id, sortOrder: row.sortOrder })),
  }
}

const reorderCartTemplateLinesCommand: CommandHandler<Record<string, unknown>, { linkId: string }> = {
  id: 'checkout.cartTemplate.reorder',
  replayAuthorization: { features: ['checkout.edit'] },
  stabilizeReplay: async ({ ctx, logEntry }) => {
    const saved = extractUndoPayload<CartTemplateReorderUndoPayload>(logEntry)
    const snapshot = saved?.before ?? saved?.after
    if (snapshot) await stabilizeCartTemplateParent(ctx, snapshot.linkId, resolveUndoScope(ctx, snapshot))
  },
  atomicWrite: true,
  atomicReplay: true,
  prepareSnapshotInsideTransaction: true,
  async prepare(rawInput, ctx) {
    const input = await parseCartTemplateInput(cartTemplateLinesReorderSchema, rawInput)
    const scope = resolveCommandScope(ctx)
    const rows = await loadLiveCartTemplateLines(resolveEm(ctx), input.linkId, scope)
    return { before: captureOrder(input.linkId, scope, rows) }
  },
  async execute(rawInput, ctx) {
    const input = await parseCartTemplateInput(cartTemplateLinesReorderSchema, rawInput)
    const scope = resolveCommandScope(ctx)
    const em = resolveEm(ctx)
    const link = await loadUnlockedLink(em, input.linkId, scope, { requireSimpleCheckout: true })
    const rows = await loadLiveCartTemplateLines(em, link.id, scope)
    const rowsById = new Map(rows.map((row) => [row.id, row]))
    const namesEveryRowOnce = input.orderedIds.length === rows.length
      && new Set(input.orderedIds).size === rows.length
      && input.orderedIds.every((id) => rowsById.has(id))
    if (!namesEveryRowOnce) {
      throw new CrudHttpError(422, { error: '[internal] orderedIds must name every live cart template line of the link once' })
    }
    await ctx.beforeTransactionalWrite?.(em, rawInput)
    input.orderedIds.forEach((id, index) => {
      const row = rowsById.get(id)
      if (row) row.sortOrder = index
    })
    touchLink(link)
    await em.flush()
    await afterCommit(ctx, () => emitCheckoutEvent('checkout.cartTemplate.reordered', {
      linkId: link.id,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
    }, organizationEventScope(scope)).catch(() => undefined))
    return { linkId: link.id }
  },
  captureAfter: async (_input, result, ctx) => {
    const scope = resolveCommandScope(ctx)
    const em = resolveEm(ctx)
    const rows = await loadLiveCartTemplateLines(ctx.transactionalEm ? em : em.fork(), result.linkId, scope)
    return captureOrder(result.linkId, scope, rows)
  },
  buildLog: async ({ result, snapshots }) => {
    const { translate } = await resolveTranslations()
    const before = snapshots.before as CartTemplateOrderSnapshot | null | undefined
    const after = snapshots.after as CartTemplateOrderSnapshot | null | undefined
    return {
      actionLabel: translate('checkout.audit.cartTemplate.reorder', 'Reorder link cart lines'),
      resourceKind: 'checkout.link',
      resourceId: result.linkId,
      tenantId: after?.tenantId ?? before?.tenantId ?? null,
      organizationId: after?.organizationId ?? before?.organizationId ?? null,
      snapshotBefore: before ?? null,
      snapshotAfter: after ?? null,
      payload: { undo: { before: before ?? null, after: after ?? null } satisfies CartTemplateReorderUndoPayload },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const before = extractUndoPayload<CartTemplateReorderUndoPayload>(logEntry)?.before
    if (!before) return
    const scope = resolveUndoScope(ctx, before)
    const em = resolveEm(ctx)
    const link = await loadLinkForUndo(em, before.linkId, scope)
    const previous = new Map(before.order.map((entry) => [entry.id, entry.sortOrder]))
    const rows = await loadLiveCartTemplateLines(em, before.linkId, scope)
    for (const row of rows) {
      const sortOrder = previous.get(row.id)
      if (sortOrder !== undefined) row.sortOrder = sortOrder
    }
    touchLink(link)
    await em.flush()
    await afterCommit(ctx, () => emitCheckoutEvent('checkout.cartTemplate.reordered', {
      linkId: before.linkId, tenantId: scope.tenantId, organizationId: scope.organizationId,
    }, organizationEventScope(scope)).catch(() => undefined))
  },
}

registerCommand(createCartTemplateLineCommand)
registerCommand(updateCartTemplateLineCommand)
registerCommand(deleteCartTemplateLineCommand)
registerCommand(reorderCartTemplateLinesCommand)
