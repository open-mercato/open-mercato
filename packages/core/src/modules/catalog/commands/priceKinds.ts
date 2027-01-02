import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { CommandHandler } from '@open-mercato/shared/lib/commands'
import { buildChanges, emitCrudSideEffects, emitCrudUndoSideEffects, requireId } from '@open-mercato/shared/lib/commands/helpers'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import type { CrudIndexerConfig } from '@open-mercato/shared/lib/crud/types'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { requireTenantWideWriteAccess } from '@open-mercato/shared/lib/auth/tenantWideWriteAccess'
import { E } from '#generated/entities.ids.generated'
import { CatalogPriceKind, CatalogProductPrice } from '../data/entities'
import {
  priceKindCreateSchema,
  priceKindUpdateSchema,
  type PriceKindCreateInput,
  type PriceKindUpdateInput,
} from '../data/validators'
import { ensureTenantScope, extractUndoPayload } from './shared'
import { makeCreateRedo } from '@open-mercato/shared/lib/commands/redo'
import type { CatalogPriceDisplayMode } from '../data/types'

type PriceKindSnapshot = {
  id: string
  organizationId: string | null
  tenantId: string
  code: string
  title: string
  displayMode: string
  currencyCode: string | null
  isPromotion: boolean
  isActive: boolean
  createdAt: string
  updatedAt: string
}

type PriceKindUndoPayload = {
  before?: PriceKindSnapshot | null
  after?: PriceKindSnapshot | null
}

const PRICE_KIND_CHANGE_KEYS = [
  'code',
  'title',
  'displayMode',
  'currencyCode',
  'isPromotion',
  'isActive',
] as const satisfies readonly string[]

async function throwCodeHeldByDeletedPriceKindError(): Promise<never> {
  const { translate } = await resolveTranslations()
  const message = translate(
    'catalog.priceKinds.errors.codeHeldByDeleted',
    'This code is still used by a deleted price kind. Choose a different code.',
  )
  throw new CrudHttpError(400, { error: message, fieldErrors: { code: message } })
}

async function loadPriceKindSnapshot(em: EntityManager, id: string): Promise<PriceKindSnapshot | null> {
  const record = await em.findOne(CatalogPriceKind, { id })
  if (!record) return null
  return {
    id: record.id,
    organizationId: record.organizationId ?? null,
    tenantId: record.tenantId,
    code: record.code,
    title: record.title,
    displayMode: record.displayMode,
    currencyCode: record.currencyCode ?? null,
    isPromotion: record.isPromotion,
    isActive: record.isActive,
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
  }
}

const priceKindCrudIndexer: CrudIndexerConfig<CatalogPriceKind> = {
  entityType: E.catalog.catalog_price_kind,
}

function priceKindIdentifiers(record: CatalogPriceKind) {
  return {
    id: record.id,
    organizationId: record.organizationId ?? null,
    tenantId: record.tenantId,
  }
}

function resolveOptionalDataEngine(ctx: { container: { resolve: (key: string) => unknown } }): DataEngine | null {
  try {
    const resolved = ctx.container.resolve('dataEngine') as DataEngine | undefined | null
    return resolved && typeof resolved.markOrmEntityChange === 'function' ? resolved : null
  } catch {
    return null
  }
}

const createPriceKindCommand: CommandHandler<PriceKindCreateInput, { priceKindId: string }> = {
  id: 'catalog.priceKinds.create',
  replayAuthorization: { features: ['catalog.settings.manage'], tenantWide: true },
  atomicReplay: true,
  async execute(input, ctx) {
    const parsed = priceKindCreateSchema.parse(input)
    ensureTenantScope(ctx, parsed.tenantId)
    await requireTenantWideWriteAccess({
      container: ctx.container,
      userId: ctx.auth?.sub,
      tenantId: ctx.auth?.tenantId ?? parsed.tenantId,
      features: ['catalog.settings.manage'],
      systemActor: ctx.systemActor === true,
    })

    const em = ctx.transactionalEm ?? (ctx.container.resolve('em') as EntityManager).fork()
    const existing = await em.findOne(CatalogPriceKind, {
      code: parsed.code,
      tenantId: parsed.tenantId,
    })
    if (existing?.deletedAt) await throwCodeHeldByDeletedPriceKindError()
    if (existing) {
      throw new CrudHttpError(400, { error: 'Price kind code already exists for this tenant.' })
    }
    const now = new Date()
    const record = em.create(CatalogPriceKind, {
      organizationId: null,
      tenantId: parsed.tenantId,
      code: parsed.code,
      title: parsed.title,
      displayMode: parsed.displayMode ?? 'excluding-tax',
      currencyCode: parsed.currencyCode ? parsed.currencyCode.toUpperCase() : null,
      isPromotion: parsed.isPromotion ?? false,
      isActive: parsed.isActive ?? true,
      createdAt: now,
      updatedAt: now,
    })
    em.persist(record)
    await em.flush()
    const dataEngine = resolveOptionalDataEngine(ctx)
    if (dataEngine) {
      await emitCrudSideEffects({
        dataEngine,
        action: 'created',
        entity: record,
        identifiers: priceKindIdentifiers(record),
        indexer: priceKindCrudIndexer,
      })
    }
    return { priceKindId: record.id }
  },
  captureAfter: async (_input, result, ctx) => {
    const em = ctx.transactionalEm ?? (ctx.container.resolve('em') as EntityManager).fork()
    return loadPriceKindSnapshot(em, result.priceKindId)
  },
  buildLog: async ({ snapshots }) => {
    const after = snapshots.after as PriceKindSnapshot | undefined
    if (!after) return null
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('catalog.audit.priceKinds.create', 'Create catalog price kind'),
      resourceKind: 'catalog.priceKind',
      resourceId: after.id,
      tenantId: after.tenantId,
      organizationId: after.organizationId,
      snapshotAfter: after,
      payload: {
        undo: { after } satisfies PriceKindUndoPayload,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<PriceKindUndoPayload>(logEntry)
    const after = payload?.after
    if (!after) return
    const em = ctx.transactionalEm ?? (ctx.container.resolve('em') as EntityManager).fork()
    const record = await em.findOne(CatalogPriceKind, { id: after.id })
    if (!record) return
    ensureTenantScope(ctx, record.tenantId)
    const ids = priceKindIdentifiers(record)
    em.remove(record)
    await em.flush()
    const dataEngine = resolveOptionalDataEngine(ctx)
    if (dataEngine) {
      await emitCrudUndoSideEffects({
        dataEngine,
        action: 'deleted',
        entity: record,
        identifiers: ids,
        indexer: priceKindCrudIndexer,
      })
    }
  },
  redo: makeCreateRedo<CatalogPriceKind, PriceKindSnapshot, PriceKindCreateInput, { priceKindId: string }>({
    entityClass: CatalogPriceKind,
    buildResult: (entity) => ({ priceKindId: entity.id }),
    indexer: priceKindCrudIndexer,
  }),
}

async function translatePriceKindNotFound(): Promise<string> {
  const { translate } = await resolveTranslations()
  return translate('catalog.errors.priceKindNotFound', 'Catalog price kind not found')
}

const updatePriceKindCommand: CommandHandler<PriceKindUpdateInput, { priceKindId: string }> = {
  id: 'catalog.priceKinds.update',
  replayAuthorization: { features: ['catalog.settings.manage'], tenantWide: true },
  atomicReplay: true,
  async prepare(input, ctx) {
    const id = requireId(input, 'Price kind id is required')
    const em = ctx.transactionalEm ?? (ctx.container.resolve('em') as EntityManager)
    const snapshot = await loadPriceKindSnapshot(em, id)
    if (snapshot) {
      ensureTenantScope(ctx, snapshot.tenantId, await translatePriceKindNotFound())
    }
    return snapshot ? { before: snapshot } : {}
  },
  async execute(input, ctx) {
    const parsed = priceKindUpdateSchema.parse(input)
    const em = ctx.transactionalEm ?? (ctx.container.resolve('em') as EntityManager).fork()
    const record = await em.findOne(CatalogPriceKind, { id: parsed.id, deletedAt: null })
    if (!record) throw new CrudHttpError(404, { error: await translatePriceKindNotFound() })
    ensureTenantScope(ctx, record.tenantId, await translatePriceKindNotFound())
    await requireTenantWideWriteAccess({
      container: ctx.container,
      userId: ctx.auth?.sub,
      tenantId: ctx.auth?.tenantId ?? record.tenantId,
      features: ['catalog.settings.manage'],
      systemActor: ctx.systemActor === true,
    })

    if (parsed.code && parsed.code !== record.code) {
      const conflict = await em.findOne(CatalogPriceKind, {
        code: parsed.code,
        tenantId: record.tenantId,
      })
      if (conflict?.deletedAt) await throwCodeHeldByDeletedPriceKindError()
      if (conflict) {
        throw new CrudHttpError(400, { error: 'Price kind code already exists.' })
      }
      record.code = parsed.code
    }

    if (parsed.title !== undefined) record.title = parsed.title
    if (parsed.displayMode !== undefined) record.displayMode = parsed.displayMode
    if (parsed.currencyCode !== undefined) {
      record.currencyCode = parsed.currencyCode ? parsed.currencyCode.toUpperCase() : null
    }
    if (parsed.isPromotion !== undefined) record.isPromotion = parsed.isPromotion
    if (parsed.isActive !== undefined) record.isActive = parsed.isActive

    await em.flush()
    const dataEngine = resolveOptionalDataEngine(ctx)
    if (dataEngine) {
      await emitCrudSideEffects({
        dataEngine,
        action: 'updated',
        entity: record,
        identifiers: priceKindIdentifiers(record),
        indexer: priceKindCrudIndexer,
      })
    }
    return { priceKindId: record.id }
  },
  captureAfter: async (_input, result, ctx) => {
    const em = ctx.transactionalEm ?? (ctx.container.resolve('em') as EntityManager).fork()
    return loadPriceKindSnapshot(em, result.priceKindId)
  },
  buildLog: async ({ snapshots }) => {
    const before = snapshots.before as PriceKindSnapshot | undefined
    const after = snapshots.after as PriceKindSnapshot | undefined
    if (!before || !after) return null
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('catalog.audit.priceKinds.update', 'Update catalog price kind'),
      resourceKind: 'catalog.priceKind',
      resourceId: before.id,
      tenantId: before.tenantId,
      organizationId: before.organizationId,
      snapshotBefore: before,
      snapshotAfter: after,
      changes: buildChanges(before as Record<string, unknown>, after as Record<string, unknown>, PRICE_KIND_CHANGE_KEYS),
      payload: {
        undo: { before, after } satisfies PriceKindUndoPayload,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<PriceKindUndoPayload>(logEntry)
    const before = payload?.before
    if (!before) return
    const em = ctx.transactionalEm ?? (ctx.container.resolve('em') as EntityManager).fork()
    const record = await em.findOne(CatalogPriceKind, { id: before.id })
    if (!record) return
    ensureTenantScope(ctx, before.tenantId)
    record.code = before.code
    record.title = before.title
    record.displayMode = before.displayMode as CatalogPriceKind['displayMode']
    record.currencyCode = before.currencyCode
    record.isPromotion = before.isPromotion
    record.isActive = before.isActive
    record.updatedAt = new Date(before.updatedAt)
    await em.flush()
    const dataEngine = resolveOptionalDataEngine(ctx)
    if (dataEngine) {
      await emitCrudUndoSideEffects({
        dataEngine,
        action: 'updated',
        entity: record,
        identifiers: priceKindIdentifiers(record),
        indexer: priceKindCrudIndexer,
      })
    }
  },
}

const deletePriceKindCommand: CommandHandler<{ id?: string }, { priceKindId: string }> = {
  id: 'catalog.priceKinds.delete',
  replayAuthorization: { features: ['catalog.settings.manage'], tenantWide: true },
  atomicReplay: true,
  async prepare(input, ctx) {
    const id = requireId(input, 'Price kind id is required')
    const em = ctx.transactionalEm ?? (ctx.container.resolve('em') as EntityManager)
    const snapshot = await loadPriceKindSnapshot(em, id)
    if (snapshot) {
      ensureTenantScope(ctx, snapshot.tenantId, await translatePriceKindNotFound())
    }
    return snapshot ? { before: snapshot } : {}
  },
  async execute(input, ctx) {
    const id = requireId(input, 'Price kind id is required')
    const em = ctx.transactionalEm ?? (ctx.container.resolve('em') as EntityManager).fork()
    const record = await em.findOne(CatalogPriceKind, { id, deletedAt: null })
    if (!record) throw new CrudHttpError(404, { error: await translatePriceKindNotFound() })
    ensureTenantScope(ctx, record.tenantId, await translatePriceKindNotFound())
    await requireTenantWideWriteAccess({
      container: ctx.container,
      userId: ctx.auth?.sub,
      tenantId: ctx.auth?.tenantId ?? record.tenantId,
      features: ['catalog.settings.manage'],
      systemActor: ctx.systemActor === true,
    })

    const usage = await em.count(CatalogProductPrice, { priceKind: record })
    if (usage > 0) {
      throw new CrudHttpError(400, { error: 'Cannot delete price kind while prices reference it.' })
    }

    record.deletedAt = new Date()
    record.isActive = false
    await em.flush()
    const dataEngine = resolveOptionalDataEngine(ctx)
    if (dataEngine) {
      await emitCrudSideEffects({
        dataEngine,
        action: 'deleted',
        entity: record,
        identifiers: priceKindIdentifiers(record),
        indexer: priceKindCrudIndexer,
      })
    }
    return { priceKindId: record.id }
  },
  buildLog: async ({ result, ctx, snapshots }) => {
    const before = snapshots.before as PriceKindSnapshot | undefined
    if (!before) return null
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('catalog.audit.priceKinds.delete', 'Delete catalog price kind'),
      resourceKind: 'catalog.priceKind',
      resourceId: before.id,
      tenantId: before.tenantId,
      organizationId: before.organizationId,
      snapshotBefore: before,
      payload: {
        undo: { before } satisfies PriceKindUndoPayload,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<PriceKindUndoPayload>(logEntry)
    const before = payload?.before
    if (!before) return
    const em = ctx.transactionalEm ?? (ctx.container.resolve('em') as EntityManager).fork()
    let record = await em.findOne(CatalogPriceKind, { id: before.id })
    const displayMode: CatalogPriceDisplayMode =
      before.displayMode === 'including-tax' ? 'including-tax' : 'excluding-tax'
    if (!record) {
      record = em.create(CatalogPriceKind, {
        id: before.id,
        organizationId: before.organizationId,
        tenantId: before.tenantId,
        code: before.code,
        title: before.title,
        displayMode,
        currencyCode: before.currencyCode,
        isPromotion: before.isPromotion,
        isActive: before.isActive,
        createdAt: new Date(before.createdAt),
        updatedAt: new Date(before.updatedAt),
      })
      em.persist(record)
    } else {
      ensureTenantScope(ctx, before.tenantId)
      record.deletedAt = null
      record.isActive = before.isActive
      record.code = before.code
      record.title = before.title
      record.displayMode = displayMode
      record.currencyCode = before.currencyCode
      record.isPromotion = before.isPromotion
    }
    await em.flush()
    const dataEngine = resolveOptionalDataEngine(ctx)
    if (dataEngine) {
      await emitCrudUndoSideEffects({
        dataEngine,
        action: 'created',
        entity: record,
        identifiers: priceKindIdentifiers(record),
        indexer: priceKindCrudIndexer,
      })
    }
  },
}

registerCommand(createPriceKindCommand)
registerCommand(updatePriceKindCommand)
registerCommand(deletePriceKindCommand)
