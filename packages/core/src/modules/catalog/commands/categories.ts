import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { CommandHandler } from '@open-mercato/shared/lib/commands'
import { buildChanges, requireId, parseWithCustomFields, setCustomFieldsIfAny, emitCrudSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import { loadCustomFieldSnapshot, buildCustomFieldResetMap } from '@open-mercato/shared/lib/commands/customFieldSnapshots'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import type { EntityManager } from '@mikro-orm/postgresql'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
<<<<<<< HEAD
=======
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
>>>>>>> 71e27f6d47 (fix(catalog): serialize category hierarchy writes (#9000) (#10997))
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { CatalogProductCategory } from '../data/entities'
import {
  categoryCreateSchema,
  categoryUpdateSchema,
  type CategoryCreateInput,
  type CategoryUpdateInput,
} from '../data/validators'
import { ensureOrganizationScope, ensureTenantScope, extractUndoPayload } from './shared'
import { makeCreateRedo } from '@open-mercato/shared/lib/commands/redo'
<<<<<<< HEAD
import { rebuildCategoryHierarchyForOrganization } from '../lib/categoryHierarchy'
=======
import {
  findCategoryParentCycle,
  lockCategoryHierarchyForOrganization,
  rebuildCategoryHierarchyForOrganization,
} from '../lib/categoryHierarchy'
>>>>>>> 71e27f6d47 (fix(catalog): serialize category hierarchy writes (#9000) (#10997))
import type { CrudEventsConfig } from '@open-mercato/shared/lib/crud/types'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import { E } from '#generated/entities.ids.generated'

const categoryCrudEvents: CrudEventsConfig = {
  module: 'catalog',
  entity: 'category',
  persistent: true,
  buildPayload: (ctx) => ({
    id: ctx.identifiers.id,
    organizationId: ctx.identifiers.organizationId,
    tenantId: ctx.identifiers.tenantId,
  }),
}

type CategorySnapshot = {
  id: string
  organizationId: string
  tenantId: string
  name: string
  slug: string | null
  description: string | null
  parentId: string | null
  rootId: string | null
  treePath: string | null
  depth: number
  ancestorIds: string[]
  childIds: string[]
  descendantIds: string[]
  isActive: boolean
  createdAt: string
  updatedAt: string
  custom?: Record<string, unknown> | null
}

type CategoryUndoPayload = {
  before?: CategorySnapshot | null
  after?: CategorySnapshot | null
}

const CATEGORY_CHANGE_KEYS = [
  'name',
  'slug',
  'description',
  'parentId',
  'rootId',
  'treePath',
  'isActive',
] as const satisfies readonly string[]

const lockedCreateSnapshots = new WeakMap<{ categoryId: string }, CategorySnapshot>()
const lockedUpdateSnapshots = new WeakMap<{ categoryId: string }, CategorySnapshot>()

async function loadCategorySnapshot(em: EntityManager, id: string): Promise<CategorySnapshot | null> {
  const record = await em.findOne(CatalogProductCategory, { id })
  return record ? snapshotCategory(em, record) : null
}

async function snapshotCategory(em: EntityManager, record: CatalogProductCategory): Promise<CategorySnapshot> {
  const custom = await loadCustomFieldSnapshot(em, {
    entityId: E.catalog.catalog_product_category,
    recordId: record.id,
    tenantId: record.tenantId,
    organizationId: record.organizationId,
  })
  return {
    id: record.id,
    organizationId: record.organizationId,
    tenantId: record.tenantId,
    name: record.name,
    slug: record.slug ?? null,
    description: record.description ?? null,
    parentId: record.parentId ?? null,
    rootId: record.rootId ?? null,
    treePath: record.treePath ?? null,
    depth: record.depth ?? 0,
    ancestorIds: Array.isArray(record.ancestorIds) ? [...record.ancestorIds] : [],
    childIds: Array.isArray(record.childIds) ? [...record.childIds] : [],
    descendantIds: Array.isArray(record.descendantIds) ? [...record.descendantIds] : [],
    isActive: !!record.isActive,
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
    custom: custom && Object.keys(custom).length ? custom : null,
  }
}

async function assertParentScope(
  em: EntityManager,
  parentId: string | null,
  organizationId: string,
  tenantId: string
): Promise<string | null> {
  if (!parentId) return null
  const parent = await em.findOne(CatalogProductCategory, {
    id: parentId,
    organizationId,
    tenantId,
    deletedAt: null,
  })
  if (!parent) {
    throw new CrudHttpError(400, { error: 'Parent category not found or inaccessible.' })
  }
  if (parent.id === parentId) return parent.id
  return String(parent.id)
}

<<<<<<< HEAD
=======
const PARENT_CYCLE_ERROR = {
  status: 400,
  key: 'catalog.categories.errors.parentCycle',
  fallback: "A category can't be moved under itself or one of its subcategories.",
} as const

const REPLAY_CYCLE_ERROR = {
  status: 409,
  key: 'catalog.categories.errors.replayCycle',
  fallback: "The category hierarchy changed since this action, so it can't be reverted without making a category its own ancestor.",
} as const

async function assertCategoryParentKeepsTreeAcyclic(
  em: EntityManager,
  record: CatalogProductCategory,
  error: typeof PARENT_CYCLE_ERROR | typeof REPLAY_CYCLE_ERROR,
): Promise<void> {
  const categories = await findWithDecryption(
    em,
    CatalogProductCategory,
    { organizationId: record.organizationId, tenantId: record.tenantId, deletedAt: null },
    { refresh: true },
    { tenantId: record.tenantId, organizationId: record.organizationId },
  )
  if (!findCategoryParentCycle(categories, [String(record.id)])) return
  const { translate } = await resolveTranslations()
  throw new CrudHttpError(error.status, { error: translate(error.key, error.fallback), code: error.key })
}

>>>>>>> 71e27f6d47 (fix(catalog): serialize category hierarchy writes (#9000) (#10997))
function normalizeSlug(slug?: string | null): string | null {
  if (typeof slug !== 'string') return null
  const trimmed = slug.trim().toLowerCase()
  return trimmed.length ? trimmed : null
}

function categorySeedFromSnapshot(snapshot: CategorySnapshot): Record<string, unknown> {
  return {
    id: snapshot.id,
    organizationId: snapshot.organizationId,
    tenantId: snapshot.tenantId,
    name: snapshot.name,
    slug: snapshot.slug,
    description: snapshot.description,
    parentId: snapshot.parentId,
    rootId: snapshot.rootId,
    treePath: snapshot.treePath,
    depth: snapshot.depth,
    ancestorIds: snapshot.ancestorIds,
    childIds: snapshot.childIds,
    descendantIds: snapshot.descendantIds,
    isActive: snapshot.isActive,
    createdAt: new Date(snapshot.createdAt),
    updatedAt: new Date(snapshot.updatedAt),
  }
}

const createCategoryCommand: CommandHandler<CategoryCreateInput, { categoryId: string }> = {
  id: 'catalog.categories.create',
  async execute(input, ctx) {
    const { parsed, custom } = parseWithCustomFields(categoryCreateSchema, input)
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)

    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const dataEngine = ctx.container.resolve<DataEngine>('dataEngine')
    let record!: CatalogProductCategory
    let result!: { categoryId: string }
    await withAtomicFlush(
      em,
      [
        async () => {
          await lockCategoryHierarchyForOrganization(em, parsed.organizationId, parsed.tenantId)
          const slug = normalizeSlug(parsed.slug ?? null)
          if (slug) {
            const conflict = await em.findOne(CatalogProductCategory, {
              slug,
              organizationId: parsed.organizationId,
              tenantId: parsed.tenantId,
              deletedAt: null,
            })
            if (conflict) {
              throw new CrudHttpError(400, { error: 'Category slug already exists for this organization.' })
            }
          }
          const parentId = parsed.parentId ? String(parsed.parentId) : null
          const resolvedParent = await assertParentScope(em, parentId, parsed.organizationId, parsed.tenantId)

          const now = new Date()
          record = em.create(CatalogProductCategory, {
            organizationId: parsed.organizationId,
            tenantId: parsed.tenantId,
            name: parsed.name,
            slug,
            description: parsed.description?.trim()?.length ? parsed.description.trim() : null,
            parentId: resolvedParent,
            depth: 0,
            ancestorIds: [],
            childIds: [],
            descendantIds: [],
            isActive: parsed.isActive !== false,
            createdAt: now,
            updatedAt: now,
          })
          em.persist(record)
        },
        async () => {
          if (ctx.bulkImport?.skipDerivedRebuild) return
          await rebuildCategoryHierarchyForOrganization(em, record.organizationId, record.tenantId)
        },
        async () => {
          await setCustomFieldsIfAny({
            dataEngine,
            entityId: E.catalog.catalog_product_category,
            recordId: record.id,
            organizationId: record.organizationId,
            tenantId: record.tenantId,
            values: custom,
            transactionalEm: em,
          })
        },
        async () => {
          result = { categoryId: record.id }
          lockedCreateSnapshots.set(result, await snapshotCategory(em, record))
        },
      ],
      { transaction: true }
    )
    await emitCrudSideEffects({
      dataEngine,
      action: 'created',
      entity: record,
      identifiers: {
        id: record.id,
        organizationId: record.organizationId,
        tenantId: record.tenantId,
      },
      events: categoryCrudEvents,
    })
    return result
  },
  captureAfter: async (_input, result, ctx) => {
    const snapshot = lockedCreateSnapshots.get(result)
    if (snapshot) return snapshot
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    return loadCategorySnapshot(em, result.categoryId)
  },
  buildLog: async ({ snapshots }) => {
    const after = snapshots.after as CategorySnapshot | undefined
    if (!after) return null
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('catalog.audit.categories.create', 'Create catalog category'),
      resourceKind: 'catalog.category',
      resourceId: after.id,
      tenantId: after.tenantId,
      organizationId: after.organizationId,
      snapshotAfter: after,
      payload: {
        undo: { after } satisfies CategoryUndoPayload,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<CategoryUndoPayload>(logEntry)
    const after = payload?.after
    if (!after) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const record = await em.findOne(CatalogProductCategory, { id: after.id })
    if (!record) return
    ensureTenantScope(ctx, record.tenantId)
    ensureOrganizationScope(ctx, record.organizationId)
    await withAtomicFlush(
      em,
      [
        async () => {
          await lockCategoryHierarchyForOrganization(em, record.organizationId, record.tenantId)
          record.deletedAt = new Date()
          record.isActive = false
        },
        async () => {
          await rebuildCategoryHierarchyForOrganization(em, record.organizationId, record.tenantId)
        },
      ],
      { transaction: true }
    )
    const resetValues = buildCustomFieldResetMap(undefined, after.custom ?? undefined)
    if (Object.keys(resetValues).length) {
      await setCustomFieldsIfAny({
        dataEngine: ctx.container.resolve('dataEngine'),
        entityId: E.catalog.catalog_product_category,
        recordId: after.id,
        organizationId: after.organizationId,
        tenantId: after.tenantId,
        values: resetValues,
      })
    }
  },
  redo: makeCreateRedo<CatalogProductCategory, CategorySnapshot, CategoryCreateInput, { categoryId: string }>({
    entityClass: CatalogProductCategory,
    getSnapshotId: (snapshot) => snapshot.id,
    seedFromSnapshot: categorySeedFromSnapshot,
    buildResult: (entity) => ({ categoryId: entity.id }),
    events: categoryCrudEvents,
    transaction: true,
    findRow: async ({ em, ctx, id, snapshot }) => {
      const { organizationId, tenantId } = snapshot
      ensureTenantScope(ctx, tenantId)
      ensureOrganizationScope(ctx, organizationId)
      await lockCategoryHierarchyForOrganization(em, organizationId, tenantId)
      return findOneWithDecryption(em, CatalogProductCategory, { id, organizationId, tenantId })
    },
    afterRestore: async ({ em, ctx, entity, snapshot }) => {
      await rebuildCategoryHierarchyForOrganization(em, entity.organizationId, entity.tenantId)
      if (snapshot.custom && Object.keys(snapshot.custom).length) {
        await setCustomFieldsIfAny({
          dataEngine: ctx.container.resolve('dataEngine'),
          entityId: E.catalog.catalog_product_category,
          recordId: entity.id,
          organizationId: entity.organizationId,
          tenantId: entity.tenantId,
          values: snapshot.custom,
          transactionalEm: em,
        })
      }
    },
  }),
}

const updateCategoryCommand: CommandHandler<CategoryUpdateInput, { categoryId: string }> = {
  id: 'catalog.categories.update',
  prepareSnapshotInsideTransaction: true,
  async prepare(input, ctx) {
    const id = requireId(input, 'Category id is required')
    const em = ctx.transactionalEm ?? (ctx.container.resolve('em') as EntityManager)
    const snapshot = await loadCategorySnapshot(em, id)
    if (snapshot) {
      ensureTenantScope(ctx, snapshot.tenantId)
      ensureOrganizationScope(ctx, snapshot.organizationId)
    }
    return snapshot ? { before: snapshot } : {}
  },
  async execute(input, ctx) {
    const { parsed, custom } = parseWithCustomFields(categoryUpdateSchema, input)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const target = await findOneWithDecryption(em, CatalogProductCategory, { id: parsed.id, deletedAt: null })
    if (!target) throw new CrudHttpError(404, { error: 'Catalog category not found' })
    const { organizationId, tenantId } = target
    ensureTenantScope(ctx, tenantId)
    ensureOrganizationScope(ctx, organizationId)

    const dataEngine = ctx.container.resolve<DataEngine>('dataEngine')
    const result = { categoryId: parsed.id }
    let record!: CatalogProductCategory
    let previousParentId: string | null = null
    let previousDescendantIds: string[] = []

<<<<<<< HEAD
    if (parsed.slug !== undefined) {
      const slug = normalizeSlug(parsed.slug ?? null)
      if (slug !== record.slug) {
        if (slug) {
          const conflict = await em.findOne(CatalogProductCategory, {
            slug,
            organizationId: record.organizationId,
            tenantId: record.tenantId,
            deletedAt: null,
            id: { $ne: record.id },
          })
          if (conflict) {
            throw new CrudHttpError(400, { error: 'Category slug already exists.' })
          }
        }
        record.slug = slug
      }
    }

    if (parsed.description !== undefined) {
      record.description = parsed.description?.trim()?.length ? parsed.description.trim() : null
    }

    if (parsed.parentId !== undefined) {
      const requestedParent = parsed.parentId ? String(parsed.parentId) : null
      const safeParent = requestedParent && requestedParent !== record.id ? requestedParent : null
      record.parentId = await assertParentScope(em, safeParent, record.organizationId, record.tenantId)
    }

    if (parsed.isActive !== undefined) {
      record.isActive = parsed.isActive
    }

=======
>>>>>>> 71e27f6d47 (fix(catalog): serialize category hierarchy writes (#9000) (#10997))
    await withAtomicFlush(
      em,
      [
        async () => {
<<<<<<< HEAD
=======
          await lockCategoryHierarchyForOrganization(em, organizationId, tenantId)
          const current = await findOneWithDecryption(
            em,
            CatalogProductCategory,
            { id: parsed.id, organizationId, tenantId, deletedAt: null },
            { refresh: true },
          )
          if (!current) throw new CrudHttpError(404, { error: 'Catalog category not found' })
          record = current
          await ctx.beforeTransactionalWrite?.(em, input)
          previousParentId = record.parentId ?? null
          previousDescendantIds = readDescendantIds(record.descendantIds)

          const slug = parsed.slug === undefined ? record.slug : normalizeSlug(parsed.slug)
          if (slug && slug !== record.slug) {
            const conflict = await findOneWithDecryption(em, CatalogProductCategory, {
              slug,
              organizationId,
              tenantId,
              deletedAt: null,
              id: { $ne: record.id },
            })
            if (conflict) {
              throw new CrudHttpError(400, { error: 'Category slug already exists.' })
            }
          }

          if (parsed.parentId !== undefined) {
            const requestedParent = parsed.parentId ? String(parsed.parentId) : null
            const safeParent =
              requestedParent && requestedParent.toLowerCase() !== String(record.id).toLowerCase() ? requestedParent : null
            record.parentId = await assertParentScope(em, safeParent, organizationId, tenantId)
          }
          if (parsed.name !== undefined) record.name = parsed.name
          if (parsed.slug !== undefined) record.slug = slug
          if (parsed.description !== undefined) {
            record.description = parsed.description?.trim()?.length ? parsed.description.trim() : null
          }
          if (parsed.isActive !== undefined) record.isActive = parsed.isActive
        },
        async () => {
          if (record.parentId && record.parentId !== previousParentId) {
            await assertCategoryParentKeepsTreeAcyclic(em, record, PARENT_CYCLE_ERROR)
          }
>>>>>>> 71e27f6d47 (fix(catalog): serialize category hierarchy writes (#9000) (#10997))
          await rebuildCategoryHierarchyForOrganization(em, record.organizationId, record.tenantId)
        },
        async () => {
          await setCustomFieldsIfAny({
            dataEngine,
            entityId: E.catalog.catalog_product_category,
            recordId: record.id,
            organizationId: record.organizationId,
            tenantId: record.tenantId,
            values: custom,
            transactionalEm: em,
          })
        },
        async () => {
          result.categoryId = record.id
          lockedUpdateSnapshots.set(result, await snapshotCategory(em, record))
        },
      ],
      { transaction: true }
    )
<<<<<<< HEAD
    await setCustomFieldsIfAny({
      dataEngine: ctx.container.resolve('dataEngine'),
      entityId: E.catalog.catalog_product_category,
      recordId: record.id,
      organizationId: record.organizationId,
      tenantId: record.tenantId,
      values: custom,
    })
    const de = ctx.container.resolve('dataEngine') as DataEngine
=======
    const hierarchyChanged = (record.parentId ?? null) !== previousParentId
>>>>>>> 71e27f6d47 (fix(catalog): serialize category hierarchy writes (#9000) (#10997))
    await emitCrudSideEffects({
      dataEngine,
      action: 'updated',
      entity: record,
      identifiers: {
        id: record.id,
        organizationId: record.organizationId,
        tenantId: record.tenantId,
      },
      events: categoryCrudEvents,
    })
    return result
  },
  captureAfter: (_input, result) => lockedUpdateSnapshots.get(result),
  buildLog: async ({ snapshots }) => {
    const before = snapshots.before as CategorySnapshot | undefined
    const after = snapshots.after as CategorySnapshot | undefined
    if (!before || !after) return null
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('catalog.audit.categories.update', 'Update catalog category'),
      resourceKind: 'catalog.category',
      resourceId: before.id,
      tenantId: before.tenantId,
      organizationId: before.organizationId,
      snapshotBefore: before,
      snapshotAfter: after,
      changes: buildChanges(before as Record<string, unknown>, after as Record<string, unknown>, CATEGORY_CHANGE_KEYS),
      payload: {
        undo: { before, after } satisfies CategoryUndoPayload,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<CategoryUndoPayload>(logEntry)
    const before = payload?.before
    if (!before) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
<<<<<<< HEAD
    let record = await em.findOne(CatalogProductCategory, { id: before.id })
    if (!record) {
      record = em.create(CatalogProductCategory, {
        id: before.id,
        organizationId: before.organizationId,
        tenantId: before.tenantId,
        name: before.name,
        slug: before.slug,
        description: before.description,
        parentId: before.parentId,
        rootId: before.rootId,
        treePath: before.treePath,
        depth: before.depth,
        ancestorIds: before.ancestorIds,
        childIds: before.childIds,
        descendantIds: before.descendantIds,
        isActive: before.isActive,
        createdAt: new Date(before.createdAt),
        updatedAt: new Date(before.updatedAt),
      })
      em.persist(record)
    } else {
      ensureTenantScope(ctx, before.tenantId)
      ensureOrganizationScope(ctx, before.organizationId)
      record.name = before.name
      record.slug = before.slug
      record.description = before.description
      record.parentId = before.parentId
      record.rootId = before.rootId
      record.treePath = before.treePath
      record.depth = before.depth
      record.ancestorIds = before.ancestorIds
      record.childIds = before.childIds
      record.descendantIds = before.descendantIds
      record.isActive = before.isActive
      record.deletedAt = null
    }
=======
    ensureTenantScope(ctx, before.tenantId)
    ensureOrganizationScope(ctx, before.organizationId)
    const resetValues = buildCustomFieldResetMap(before.custom ?? undefined, payload?.after?.custom ?? undefined)
    let restoredRecord!: CatalogProductCategory
    let parentRestored = false
>>>>>>> 71e27f6d47 (fix(catalog): serialize category hierarchy writes (#9000) (#10997))
    await withAtomicFlush(
      em,
      [
        async () => {
          await lockCategoryHierarchyForOrganization(em, before.organizationId, before.tenantId)
          let record = await findOneWithDecryption(em, CatalogProductCategory, {
            id: before.id, organizationId: before.organizationId, tenantId: before.tenantId,
          })
          const currentParentId = record?.parentId ?? null
          if (!record) {
            record = em.create(CatalogProductCategory, {
              id: before.id,
              organizationId: before.organizationId,
              tenantId: before.tenantId,
              name: before.name,
              slug: before.slug,
              description: before.description,
              parentId: before.parentId,
              rootId: before.rootId,
              treePath: before.treePath,
              depth: before.depth,
              ancestorIds: before.ancestorIds,
              childIds: before.childIds,
              descendantIds: before.descendantIds,
              isActive: before.isActive,
              createdAt: new Date(before.createdAt),
              updatedAt: new Date(before.updatedAt),
            })
            em.persist(record)
          } else {
            record.name = before.name
            record.slug = before.slug
            record.description = before.description
            record.parentId = before.parentId
            record.rootId = before.rootId
            record.treePath = before.treePath
            record.depth = before.depth
            record.ancestorIds = before.ancestorIds
            record.childIds = before.childIds
            record.descendantIds = before.descendantIds
            record.isActive = before.isActive
            record.deletedAt = null
          }
          restoredRecord = record
          parentRestored = !!restoredRecord.parentId && restoredRecord.parentId !== currentParentId
        },
        async () => {
          await rebuildCategoryHierarchyForOrganization(em, before.organizationId, before.tenantId)
        },
        async () => {
          if (!Object.keys(resetValues).length) return
          await setCustomFieldsIfAny({
            dataEngine: ctx.container.resolve('dataEngine'),
            entityId: E.catalog.catalog_product_category,
            recordId: before.id,
            organizationId: before.organizationId,
            tenantId: before.tenantId,
            values: resetValues,
            transactionalEm: em,
          })
        },
      ],
      { transaction: true }
    )
<<<<<<< HEAD
    const resetValues = buildCustomFieldResetMap(payload?.after?.custom ?? undefined, before.custom ?? undefined)
    if (Object.keys(resetValues).length) {
      await setCustomFieldsIfAny({
        dataEngine: ctx.container.resolve('dataEngine'),
        entityId: E.catalog.catalog_product_category,
        recordId: before.id,
        organizationId: before.organizationId,
        tenantId: before.tenantId,
        values: resetValues,
=======
    if ((before.parentId ?? null) !== (payload?.after?.parentId ?? null)) {
      await emitCrudUndoSideEffects({
        dataEngine: ctx.container.resolve('dataEngine') as DataEngine,
        action: 'updated',
        entity: restoredRecord,
        identifiers: {
          id: restoredRecord.id,
          organizationId: restoredRecord.organizationId,
          tenantId: restoredRecord.tenantId,
        },
        events: categoryHierarchyChangeEvents(readDescendantIds(payload?.after?.descendantIds)),
>>>>>>> 71e27f6d47 (fix(catalog): serialize category hierarchy writes (#9000) (#10997))
      })
    }
  },
}

const deleteCategoryCommand: CommandHandler<{ id?: string }, { categoryId: string }> = {
  id: 'catalog.categories.delete',
  prepareSnapshotInsideTransaction: true,
  async prepare(input, ctx) {
    const id = requireId(input, 'Category id is required')
    const em = ctx.transactionalEm ?? (ctx.container.resolve('em') as EntityManager)
    const snapshot = await loadCategorySnapshot(em, id)
    if (snapshot) {
      ensureTenantScope(ctx, snapshot.tenantId)
      ensureOrganizationScope(ctx, snapshot.organizationId)
    }
    return snapshot ? { before: snapshot } : {}
  },
  async execute(input, ctx) {
    const id = requireId(input, 'Category id is required')
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const target = await findOneWithDecryption(em, CatalogProductCategory, { id, deletedAt: null })
    if (!target) throw new CrudHttpError(404, { error: 'Catalog category not found' })
    const { organizationId, tenantId } = target
    ensureTenantScope(ctx, tenantId)
    ensureOrganizationScope(ctx, organizationId)
    let record!: CatalogProductCategory
    const deletion = { snapshot: null as CategorySnapshot | null }

    await withAtomicFlush(
      em,
      [
        async () => {
          await lockCategoryHierarchyForOrganization(em, organizationId, tenantId)
          const current = await findOneWithDecryption(
            em,
            CatalogProductCategory,
            { id, organizationId, tenantId, deletedAt: null },
            { refresh: true },
          )
          if (!current) throw new CrudHttpError(404, { error: 'Catalog category not found' })
          record = current
          await ctx.beforeTransactionalWrite?.(em, input)
          deletion.snapshot = await loadCategorySnapshot(em, id)
          record.deletedAt = new Date()
          record.isActive = false
        },
        async () => {
          await rebuildCategoryHierarchyForOrganization(em, record.organizationId, record.tenantId)
        },
        async () => {
          const { snapshot } = deletion
          if (!snapshot?.custom) return
          await setCustomFieldsIfAny({
            dataEngine: ctx.container.resolve('dataEngine'),
            entityId: E.catalog.catalog_product_category,
            recordId: snapshot.id,
            organizationId: snapshot.organizationId,
            tenantId: snapshot.tenantId,
            values: buildCustomFieldResetMap(snapshot.custom, undefined),
            transactionalEm: em,
          })
        },
      ],
      { transaction: true }
    )
    const de = ctx.container.resolve('dataEngine') as DataEngine
    await emitCrudSideEffects({
      dataEngine: de,
      action: 'deleted',
      entity: record,
      identifiers: {
        id: record.id,
        organizationId: record.organizationId,
        tenantId: record.tenantId,
      },
      events: categoryCrudEvents,
    })
    return { categoryId: record.id }
  },
  buildLog: async ({ ctx, snapshots }) => {
    const before = snapshots.before as CategorySnapshot | undefined
    if (!before) return null
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('catalog.audit.categories.delete', 'Delete catalog category'),
      resourceKind: 'catalog.category',
      resourceId: before.id,
      tenantId: before.tenantId,
      organizationId: before.organizationId,
      snapshotBefore: before,
      payload: {
        undo: { before } satisfies CategoryUndoPayload,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<CategoryUndoPayload>(logEntry)
    const before = payload?.before
    if (!before) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    ensureTenantScope(ctx, before.tenantId)
    ensureOrganizationScope(ctx, before.organizationId)
    let record!: CatalogProductCategory
    await withAtomicFlush(
      em,
      [
        async () => {
          await lockCategoryHierarchyForOrganization(em, before.organizationId, before.tenantId)
          const current = await findOneWithDecryption(em, CatalogProductCategory, {
            id: before.id, organizationId: before.organizationId, tenantId: before.tenantId,
          })
          if (!current) {
            record = em.create(CatalogProductCategory, {
              id: before.id,
              organizationId: before.organizationId,
              tenantId: before.tenantId,
              name: before.name,
              slug: before.slug,
              description: before.description,
              parentId: before.parentId,
              rootId: before.rootId,
              treePath: before.treePath,
              depth: before.depth,
              ancestorIds: before.ancestorIds,
              childIds: before.childIds,
              descendantIds: before.descendantIds,
              isActive: before.isActive,
              createdAt: new Date(before.createdAt),
              updatedAt: new Date(before.updatedAt),
            })
            em.persist(record)
          } else {
            record = current
            record.deletedAt = null
            record.isActive = before.isActive
            record.name = before.name
            record.slug = before.slug
            record.description = before.description
            record.parentId = before.parentId
            record.rootId = before.rootId
            record.treePath = before.treePath
            record.depth = before.depth
            record.ancestorIds = before.ancestorIds
            record.childIds = before.childIds
            record.descendantIds = before.descendantIds
          }
        },
        async () => {
          await rebuildCategoryHierarchyForOrganization(em, before.organizationId, before.tenantId)
        },
        async () => {
          if (!before.custom || !Object.keys(before.custom).length) return
          await setCustomFieldsIfAny({
            dataEngine: ctx.container.resolve('dataEngine'),
            entityId: E.catalog.catalog_product_category,
            recordId: before.id,
            organizationId: before.organizationId,
            tenantId: before.tenantId,
            values: before.custom,
            transactionalEm: em,
          })
        },
      ],
      { transaction: true }
    )
<<<<<<< HEAD
    if (before.custom && Object.keys(before.custom).length) {
      await setCustomFieldsIfAny({
        dataEngine: ctx.container.resolve('dataEngine'),
        entityId: E.catalog.catalog_product_category,
        recordId: before.id,
        organizationId: before.organizationId,
        tenantId: before.tenantId,
        values: before.custom,
      })
    }
=======
    await emitCrudUndoSideEffects({
      dataEngine: ctx.container.resolve('dataEngine') as DataEngine,
      action: 'updated',
      entity: record,
      identifiers: {
        id: record.id,
        organizationId: record.organizationId,
        tenantId: record.tenantId,
      },
      events: categoryHierarchyChangeEvents(readDescendantIds(before.descendantIds)),
    })
>>>>>>> 71e27f6d47 (fix(catalog): serialize category hierarchy writes (#9000) (#10997))
  },
}

registerCommand(createCategoryCommand)
registerCommand(updateCategoryCommand)
registerCommand(deleteCategoryCommand)
