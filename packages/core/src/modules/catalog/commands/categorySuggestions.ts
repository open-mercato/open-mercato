import { z } from 'zod'
import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { CommandHandler } from '@open-mercato/shared/lib/commands'
import { emitCrudSideEffects, emitCrudUndoSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { extractUndoPayload } from '@open-mercato/shared/lib/commands/undo'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { enforceCommandOptimisticLockWithGuards } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { CrudEventsConfig, CrudIndexerConfig } from '@open-mercato/shared/lib/crud/types'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { E } from '#generated/entities.ids.generated'
import {
  CatalogProduct,
  CatalogProductCategory,
  CatalogProductCategoryAssignment,
  CatalogProductCategorySuggestion,
} from '../data/entities'
import { syncCategoryAssignments } from './products'
import { ensureOrganizationScope, ensureTenantScope } from './shared'
import { emitCatalogEvent } from '../events'

const acceptSuggestionInputSchema = z.object({
  id: z.string().uuid(),
  categoryId: z.string().uuid().optional(),
  makeMain: z.boolean().default(false),
  autoApplied: z.boolean().default(false),
})
type AcceptSuggestionInput = z.infer<typeof acceptSuggestionInputSchema>

const rejectSuggestionInputSchema = z.object({ id: z.string().uuid() })
type RejectSuggestionInput = z.infer<typeof rejectSuggestionInputSchema>

type AcceptSuggestionResult = {
  suggestionId: string
  productId: string
  tenantId: string
  organizationId: string
  categoryIdsBefore: string[]
  categoryIdsAfter: string[]
  product: { id: string; categoryIds: string[]; updatedAt: string }
}

type RejectSuggestionResult = {
  suggestionId: string
  productId: string
  tenantId: string
  organizationId: string
}

type AcceptUndoPayload = {
  suggestionId: string
  productId: string
  before: { categoryIds: string[] }
}

type ReviewUndoPayload = {
  suggestionId: string
  productId: string
}

const productUpdatedEvents: CrudEventsConfig<CatalogProduct> = {
  module: 'catalog',
  entity: 'product',
  persistent: true,
  buildPayload: (ctx) => ({
    id: ctx.identifiers.id,
    tenantId: ctx.identifiers.tenantId,
    organizationId: ctx.identifiers.organizationId,
    productType: ctx.entity.productType,
    statusEntryId: ctx.entity.statusEntryId ?? null,
    isActive: ctx.entity.isActive,
  }),
}

const productUpdatedIndexer: CrudIndexerConfig<CatalogProduct> = {
  entityType: E.catalog.catalog_product,
  buildUpsertPayload: (ctx) => ({
    entityType: E.catalog.catalog_product,
    recordId: ctx.identifiers.id,
    tenantId: ctx.identifiers.tenantId,
    organizationId: ctx.identifiers.organizationId,
  }),
  buildDeletePayload: (ctx) => ({
    entityType: E.catalog.catalog_product,
    recordId: ctx.identifiers.id,
    tenantId: ctx.identifiers.tenantId,
    organizationId: ctx.identifiers.organizationId,
  }),
}

function productIdentifiers(product: CatalogProduct) {
  return { id: product.id, organizationId: product.organizationId, tenantId: product.tenantId }
}

async function loadCurrentCategoryIds(
  em: EntityManager,
  product: CatalogProduct,
): Promise<string[]> {
  const assignments = await findWithDecryption(
    em,
    CatalogProductCategoryAssignment,
    { product: product.id, tenantId: product.tenantId, organizationId: product.organizationId },
    { populate: ['category'] },
    { tenantId: product.tenantId, organizationId: product.organizationId },
  )
  return assignments
    .slice()
    .sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
    .map((assignment) => (typeof assignment.category === 'string' ? assignment.category : assignment.category?.id))
    .filter((id): id is string => !!id)
}

/** D5 merge: empty product -> only category; otherwise appended last, or first with `makeMain`. */
function mergeAcceptedCategory(current: string[], categoryId: string, makeMain: boolean): string[] {
  const withoutDuplicate = current.filter((id) => id !== categoryId)
  if (withoutDuplicate.length === 0) return [categoryId]
  return makeMain ? [categoryId, ...withoutDuplicate] : [...withoutDuplicate, categoryId]
}

/**
 * Restores a reviewed suggestion to `pending` after an undo — unless a newer
 * pending suggestion now exists for the same product, in which case it is set
 * to `superseded` instead, avoiding a unique-constraint violation on the
 * partial `(product_id) WHERE status = 'pending'` index. Locks the product
 * first, then the suggestion — the same order `accept`/`reject` use — and
 * recounts under that lock, so a concurrent suggest/accept/reject/undo on the
 * same product can never race the count against this write. When
 * `restoreCategoryIds` is given (the accept-undo path), the category sync and
 * the `product.updatedAt` touch run inside the same transaction as the product
 * lock, not in a separate flush beforehand, so a crash or a losing race can
 * never commit the category change without the suggestion-state restore.
 */
async function restoreSuggestionAfterUndo(
  em: EntityManager,
  product: CatalogProduct,
  suggestionId: string,
  restoreCategoryIds?: string[],
): Promise<void> {
  await withAtomicFlush(em, [
    async () => {
      await em.findOne(CatalogProduct, { id: product.id }, { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true })
      if (restoreCategoryIds) {
        await syncCategoryAssignments(em, product, restoreCategoryIds)
        product.updatedAt = new Date()
      }
    },
    async () => {
      const suggestion = await em.findOne(
        CatalogProductCategorySuggestion,
        { id: suggestionId },
        { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
      )
      if (!suggestion) return
      const newerPendingCount = await em.count(CatalogProductCategorySuggestion, {
        product: product.id,
        tenantId: product.tenantId,
        organizationId: product.organizationId,
        status: 'pending',
        id: { $ne: suggestionId },
      })
      suggestion.status = newerPendingCount > 0 ? 'superseded' : 'pending'
    },
  ], { transaction: true, label: 'catalog.category_suggestions.restoreAfterUndo' })
}

const acceptCategorySuggestionCommand: CommandHandler<AcceptSuggestionInput, AcceptSuggestionResult> = {
  id: 'catalog.category_suggestions.accept',
  replayAuthorization: { features: ['catalog.ai_categorization.use', 'catalog.products.manage'] },
  async execute(rawInput, ctx) {
    const parsed = acceptSuggestionInputSchema.parse(rawInput)
    const em = (ctx.container.resolve('em') as EntityManager).fork()

    const suggestion = await em.findOne(CatalogProductCategorySuggestion, { id: parsed.id }, { populate: ['product'] })
    const { translate } = await resolveTranslations()
    const notFoundMsg = translate('catalog.errors.categorySuggestionNotFound', 'Catalog category suggestion not found')
    if (!suggestion) throw new CrudHttpError(404, { error: notFoundMsg })
    ensureTenantScope(ctx, suggestion.tenantId, notFoundMsg)
    ensureOrganizationScope(ctx, suggestion.organizationId)

    await enforceCommandOptimisticLockWithGuards(ctx.container, {
      resourceKind: 'catalog.category_suggestion',
      resourceId: suggestion.id,
      current: suggestion.updatedAt,
      request: ctx.request ?? null,
    })

    const product = typeof suggestion.product === 'string'
      ? await em.findOne(CatalogProduct, { id: suggestion.product })
      : suggestion.product
    if (!product) throw new CrudHttpError(404, { error: 'Catalog product not found' })

    let categoryId: string | null = null
    let before: string[] = []
    let after: string[] = []

    // Lock product, then suggestion — the same order `persistCategorySuggestion`
    // uses — and re-check every guard under the lock so a concurrent accept,
    // reject, or new suggestion for this product/suggestion can never both
    // "win": only the transaction that commits first sees status === 'pending'.
    await withAtomicFlush(em, [
      async () => {
        await em.findOne(CatalogProduct, { id: product.id }, { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true })
        await em.findOne(CatalogProductCategorySuggestion, { id: suggestion.id }, { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true })

        if (suggestion.status !== 'pending') {
          throw new CrudHttpError(409, { code: 'suggestion_not_pending' })
        }
        if (product.deletedAt) {
          throw new CrudHttpError(422, { code: 'product_unavailable' })
        }

        categoryId = parsed.categoryId ?? suggestion.categoryId ?? null
        if (!categoryId) {
          throw new CrudHttpError(422, { code: 'category_unavailable' })
        }

        const category = await em.findOne(CatalogProductCategory, {
          id: categoryId,
          organizationId: product.organizationId,
          tenantId: product.tenantId,
          deletedAt: null,
          isActive: true,
        })
        if (!category) {
          throw new CrudHttpError(422, { code: 'category_unavailable' })
        }

        before = await loadCurrentCategoryIds(em, product)
        if (parsed.autoApplied && before.length > 0) {
          throw new CrudHttpError(409, { code: 'product_already_categorized' })
        }
        after = mergeAcceptedCategory(before, categoryId, parsed.makeMain)
      },
      () => syncCategoryAssignments(em, product, after),
      () => {
        product.updatedAt = new Date()
        suggestion.status = parsed.autoApplied ? 'auto_applied' : 'accepted'
        suggestion.reviewedByUserId = ctx.auth?.sub ?? null
        suggestion.reviewedAt = new Date()
      },
    ], { transaction: true, label: 'catalog.category_suggestions.accept' })

    const dataEngine = ctx.container.resolve('dataEngine') as DataEngine
    await emitCrudSideEffects({
      dataEngine,
      action: 'updated',
      entity: product,
      identifiers: productIdentifiers(product),
      events: productUpdatedEvents,
      indexer: productUpdatedIndexer,
    })
    await emitCatalogEvent('catalog.category_suggestion.accepted', {
      id: suggestion.id,
      productId: product.id,
      categoryId: categoryId!,
      status: suggestion.status,
      confidence: suggestion.confidence != null ? Number(suggestion.confidence) : null,
    }, { tenantId: suggestion.tenantId, organizationId: suggestion.organizationId })

    return {
      suggestionId: suggestion.id,
      productId: product.id,
      tenantId: suggestion.tenantId,
      organizationId: suggestion.organizationId,
      categoryIdsBefore: before,
      categoryIdsAfter: after,
      product: { id: product.id, categoryIds: after, updatedAt: product.updatedAt.toISOString() },
    }
  },
  buildLog: async ({ result }) => {
    if (!result) return null
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('catalog.audit.categorySuggestions.accept', 'Accept AI category suggestion'),
      resourceKind: 'catalog.category_suggestion',
      resourceId: result.suggestionId,
      tenantId: result.tenantId,
      organizationId: result.organizationId,
      payload: {
        undo: {
          suggestionId: result.suggestionId,
          productId: result.productId,
          before: { categoryIds: result.categoryIdsBefore },
        } satisfies AcceptUndoPayload,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<AcceptUndoPayload>(logEntry)
    if (!payload?.suggestionId || !payload?.productId) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const product = await em.findOne(CatalogProduct, { id: payload.productId })
    if (!product) return
    ensureTenantScope(ctx, product.tenantId)
    ensureOrganizationScope(ctx, product.organizationId)

    await restoreSuggestionAfterUndo(em, product, payload.suggestionId, payload.before?.categoryIds ?? [])

    const dataEngine = ctx.container.resolve('dataEngine') as DataEngine
    await emitCrudUndoSideEffects({
      dataEngine,
      action: 'updated',
      entity: product,
      identifiers: productIdentifiers(product),
      events: productUpdatedEvents,
      indexer: productUpdatedIndexer,
    })
  },
}

const rejectCategorySuggestionCommand: CommandHandler<RejectSuggestionInput, RejectSuggestionResult> = {
  id: 'catalog.category_suggestions.reject',
  replayAuthorization: { features: ['catalog.ai_categorization.use'] },
  async execute(rawInput, ctx) {
    const parsed = rejectSuggestionInputSchema.parse(rawInput)
    const em = (ctx.container.resolve('em') as EntityManager).fork()

    const suggestion = await em.findOne(CatalogProductCategorySuggestion, { id: parsed.id })
    const { translate } = await resolveTranslations()
    const notFoundMsg = translate('catalog.errors.categorySuggestionNotFound', 'Catalog category suggestion not found')
    if (!suggestion) throw new CrudHttpError(404, { error: notFoundMsg })
    ensureTenantScope(ctx, suggestion.tenantId, notFoundMsg)
    ensureOrganizationScope(ctx, suggestion.organizationId)

    await enforceCommandOptimisticLockWithGuards(ctx.container, {
      resourceKind: 'catalog.category_suggestion',
      resourceId: suggestion.id,
      current: suggestion.updatedAt,
      request: ctx.request ?? null,
    })

    const productId = typeof suggestion.product === 'string' ? suggestion.product : suggestion.product.id

    // Lock and re-check under the lock so a concurrent accept/reject on the
    // same suggestion can never both succeed.
    await withAtomicFlush(em, [
      async () => {
        await em.findOne(CatalogProductCategorySuggestion, { id: suggestion.id }, { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true })
        if (suggestion.status !== 'pending') {
          throw new CrudHttpError(409, { code: 'suggestion_not_pending' })
        }
        suggestion.status = 'rejected'
        suggestion.reviewedByUserId = ctx.auth?.sub ?? null
        suggestion.reviewedAt = new Date()
      },
    ], { transaction: true, label: 'catalog.category_suggestions.reject' })

    await emitCatalogEvent('catalog.category_suggestion.rejected', {
      id: suggestion.id,
      productId: String(productId),
      categoryId: suggestion.categoryId ?? null,
      status: suggestion.status,
      confidence: suggestion.confidence != null ? Number(suggestion.confidence) : null,
    }, { tenantId: suggestion.tenantId, organizationId: suggestion.organizationId })

    return {
      suggestionId: suggestion.id,
      productId: String(productId),
      tenantId: suggestion.tenantId,
      organizationId: suggestion.organizationId,
    }
  },
  buildLog: async ({ result }) => {
    if (!result) return null
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('catalog.audit.categorySuggestions.reject', 'Reject AI category suggestion'),
      resourceKind: 'catalog.category_suggestion',
      resourceId: result.suggestionId,
      tenantId: result.tenantId,
      organizationId: result.organizationId,
      payload: {
        undo: {
          suggestionId: result.suggestionId,
          productId: result.productId,
        } satisfies ReviewUndoPayload,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<ReviewUndoPayload>(logEntry)
    if (!payload?.suggestionId || !payload?.productId) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const product = await em.findOne(CatalogProduct, { id: payload.productId })
    if (!product) return
    ensureTenantScope(ctx, product.tenantId)
    ensureOrganizationScope(ctx, product.organizationId)
    await restoreSuggestionAfterUndo(em, product, payload.suggestionId)
  },
}

registerCommand(acceptCategorySuggestionCommand)
registerCommand(rejectCategorySuggestionCommand)

export { acceptCategorySuggestionCommand, rejectCategorySuggestionCommand }
