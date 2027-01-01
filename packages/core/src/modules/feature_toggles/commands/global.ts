import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { LockMode, raw } from '@mikro-orm/core'
import { FeatureToggle, FeatureToggleOverride } from '../data/entities'
import { matchesToggleType, ToggleCreateInput, toggleCreateSchema, ToggleUpdateInput, toggleUpdateSchema } from '../data/validators'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { enforceCommandOptimisticLock } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { buildChanges, emitCrudSideEffects, emitCrudUndoSideEffects, requireId } from '@open-mercato/shared/lib/commands/helpers'
import { extractUndoPayload } from '@open-mercato/shared/lib/commands/undo'
import { resolveRedoSnapshot } from '@open-mercato/shared/lib/commands/redo'
import { FeatureTogglesService, isFeatureToggleCacheDisabled } from '../lib/feature-flag-check'
import { E } from '#generated/entities.ids.generated'

function assertGlobalToggleSuperAdmin(ctx: { auth?: { [key: string]: unknown } | null; systemActor?: boolean }): void {
  // Trusted server-side callers (CLI seed-defaults/toggle-*, tenant setup) run
  // without an authenticated actor and opt in via `systemActor`. HTTP request
  // paths never set it and always carry a real `auth` actor, so an authenticated
  // but non-super-admin caller — the cross-tenant escalation vector (#2266) —
  // stays denied.
  if (ctx.systemActor === true && !ctx.auth) return
  if (ctx.auth?.isSuperAdmin !== true) {
    throw new CrudHttpError(403, { error: 'Global feature toggles can only be managed by a super administrator.' })
  }
}

type ToggleSnapshot = {
  id: string
  identifier: string
  name: string
  description: string | null
  category: string | null
  type: 'boolean' | 'string' | 'number' | 'json'
  defaultValue: any
}

type OverrideSnapshot = {
  id: string
  toggleId: string
  tenantId: string
  value?: any
}

type ToggleUndoPayload = {
  after?: ToggleSnapshot | null
  before?: ToggleSnapshot | null
  overrides?: OverrideSnapshot[]
}

const featureToggleCrudIndexer = { entityType: E.feature_toggles.feature_toggle }

const FEATURE_TOGGLE_LOCK_RESOURCE_KIND = 'feature_toggles.feature_toggle'

async function invalidateGlobalToggleCache(
  ctx: Pick<CommandRuntimeContext, 'container'>,
  identifier: string,
): Promise<void> {
  if (isFeatureToggleCacheDisabled()) return
  const featureTogglesService = ctx.container.resolve('featureTogglesService') as FeatureTogglesService
  await featureTogglesService.invalidateIsEnabledCacheByIdentifierTag(identifier)
}

function featureToggleIdentifiers(toggle: FeatureToggle | ToggleSnapshot) {
  return {
    id: toggle.id,
    organizationId: null,
    tenantId: null,
  }
}

async function loadToggleSnapshot(em: EntityManager, id: string): Promise<ToggleSnapshot | null> {
  const toggle = await em.findOne(FeatureToggle, { id })
  if (!toggle) return null
  return {
    id: toggle.id,
    identifier: toggle.identifier,
    name: toggle.name,
    description: toggle.description ?? null,
    category: toggle.category ?? null,
    type: toggle.type ?? 'boolean',
    defaultValue: toggle.defaultValue ?? null,
  }
}

async function loadOverrideSnapshots(em: EntityManager, toggleId: string): Promise<OverrideSnapshot[]> {
  const overrides = await em.find(FeatureToggleOverride, { toggle: toggleId })
  return overrides.map(o => ({
    id: o.id,
    toggleId: o.toggle.id,
    tenantId: o.tenantId,
    value: o.value,
  }))
}

const createToggleCommand: CommandHandler<ToggleCreateInput, { toggleId: string }> = {
  id: 'feature_toggles.global.create',
  replayAuthorization: {
    requireSuperAdmin: true,
    features: ['feature_toggles.global.manage'],
    tenantWide: true,
  },
  authorizeReplay: ({ ctx }) => assertGlobalToggleSuperAdmin(ctx),
  async execute(rawInput, ctx) {
    assertGlobalToggleSuperAdmin(ctx)
    const parsed = toggleCreateSchema.parse(rawInput)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const existing = await findOneWithDecryption(em, FeatureToggle, { identifier: parsed.identifier })
    if (existing) {
      throw new CrudHttpError(400, { error: 'Feature toggle identifier already exists' })
    }
    const toggle = em.create(FeatureToggle, {
      identifier: parsed.identifier,
      name: parsed.name,
      description: parsed.description,
      category: parsed.category,
      type: parsed.type,
      defaultValue: parsed.defaultValue,
    })
    em.persist(toggle)
    await em.flush()

    const dataEngine = ctx.container.resolve('dataEngine') as DataEngine
    await emitCrudSideEffects({
      dataEngine,
      action: 'created',
      entity: toggle,
      identifiers: featureToggleIdentifiers(toggle),
      syncOrigin: ctx.syncOrigin,
      indexer: featureToggleCrudIndexer,
    })

    return { toggleId: toggle.id }
  },
  captureAfter: async (_input, result, ctx) => {
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    return await loadToggleSnapshot(em, result.toggleId)
  },
  buildLog: async ({ result, ctx }) => {
    const { translate } = await resolveTranslations()
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const snapshot = await loadToggleSnapshot(em, result.toggleId)
    return {
      actionLabel: translate('feature_toggles.audit.toggles.create', 'Create toggle'),
      resourceKind: 'feature_toggles.global',
      resourceId: result.toggleId,
      snapshotAfter: snapshot ?? null,
      payload: {
        undo: {
          after: snapshot ?? null,
        } satisfies ToggleUndoPayload,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    assertGlobalToggleSuperAdmin(ctx)
    const toggleId = logEntry?.resourceId ?? null
    if (!toggleId) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const toggle = await em.findOne(FeatureToggle, { id: toggleId })
    if (toggle) {
      toggle.deletedAt = new Date()
      await em.flush()
      const dataEngine = ctx.container.resolve('dataEngine') as DataEngine
      await emitCrudUndoSideEffects({
        dataEngine,
        action: 'deleted',
        entity: toggle,
        identifiers: featureToggleIdentifiers(toggle),
        syncOrigin: ctx.syncOrigin,
        indexer: featureToggleCrudIndexer,
      })
      await invalidateGlobalToggleCache(ctx, toggle.identifier)
    }
  },
  redo: async ({ logEntry, ctx }) => {
    assertGlobalToggleSuperAdmin(ctx)
    const after = resolveRedoSnapshot<ToggleSnapshot>(logEntry)
    if (!after) throw new CrudHttpError(400, { error: '[internal] redo snapshot unavailable for toggle create' })
    const { toggle } = await restoreToggle(ctx, after)
    const dataEngine = ctx.container.resolve('dataEngine') as DataEngine
    await emitCrudSideEffects({
      dataEngine,
      action: 'created',
      entity: toggle,
      identifiers: featureToggleIdentifiers(toggle),
      syncOrigin: ctx.syncOrigin,
      indexer: featureToggleCrudIndexer,
    })
    await invalidateGlobalToggleCache(ctx, toggle.identifier)
    return { toggleId: toggle.id }
  },
}

async function validateToggleUpdate(em: EntityManager, toggle: FeatureToggle, parsed: ToggleUpdateInput) {
  const type = parsed.type ?? toggle.type
  if (!matchesToggleType(type, parsed.defaultValue ?? toggle.defaultValue)) {
    const { translate } = await resolveTranslations()
    throw new CrudHttpError(400, { error: translate('feature_toggles.errors.invalidValue') })
  }
  if (type !== toggle.type && type !== 'json') {
    const incompatible = await em.count(FeatureToggleOverride, {
      toggle: toggle.id,
      [raw('jsonb_typeof(value)')]: { $ne: type },
    })
    if (incompatible) {
      const { translate } = await resolveTranslations()
      throw new CrudHttpError(400, { error: translate('feature_toggles.errors.incompatibleOverrides') })
    }
  }
}

async function restoreToggle(ctx: CommandRuntimeContext, snapshot: ToggleSnapshot, overrides: OverrideSnapshot[] = []) {
  const manager = ctx.container.resolve('em') as EntityManager
  const { toggle, previousIdentifier } = await manager.transactional(async (em) => {
    const { id, identifier, name, description, category, type, defaultValue } = snapshot
    const values = { identifier, name, description, category, type, defaultValue }
    const existing = await findOneWithDecryption(em, FeatureToggle, { id }, { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true })
    const previousIdentifier = existing?.identifier
    if (!matchesToggleType(type, defaultValue) || (!existing && overrides.some((override) => !matchesToggleType(type, override.value)))) {
      const { translate } = await resolveTranslations()
      throw new CrudHttpError(400, { error: translate('feature_toggles.errors.invalidValue') })
    }
    if (existing) {
      await validateToggleUpdate(em, existing, snapshot)
      Object.assign(existing, values, { deletedAt: null })
      return { toggle: existing, previousIdentifier }
    }
    const toggle = em.create(FeatureToggle, { id, ...values })
    em.persist(toggle)
    for (const override of overrides) {
      em.persist(em.create(FeatureToggleOverride, {
        id: override.id, toggle, tenantId: override.tenantId, value: override.value,
      }))
    }
    return { toggle, previousIdentifier }
  })
  if (previousIdentifier && previousIdentifier !== toggle.identifier) await invalidateGlobalToggleCache(ctx, previousIdentifier)
  return { toggle }
}

const updateToggleCommand: CommandHandler<ToggleUpdateInput, { toggleId: string }> = {
  id: 'feature_toggles.global.update',
  replayAuthorization: {
    requireSuperAdmin: true,
    features: ['feature_toggles.global.manage'],
    tenantWide: true,
  },
  authorizeReplay: ({ ctx }) => assertGlobalToggleSuperAdmin(ctx),
  async prepare(rawInput, ctx) {
    const parsed = toggleUpdateSchema.parse(rawInput)
    const em = (ctx.container.resolve('em') as EntityManager)
    const snapshot = await loadToggleSnapshot(em, parsed.id)
    return snapshot ? { before: snapshot } : {}
  },
  async execute(rawInput, ctx) {
    assertGlobalToggleSuperAdmin(ctx)
    const parsed = toggleUpdateSchema.parse(rawInput)
    const manager = ctx.container.resolve('em') as EntityManager
    const { toggle, previousIdentifier } = await manager.transactional(async (em) => {
      const toggle = await findOneWithDecryption(em, FeatureToggle, { id: parsed.id, deletedAt: null }, { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true })
      if (!toggle) throw new CrudHttpError(404, { error: 'Toggle not found' })
      enforceCommandOptimisticLock({
        resourceKind: FEATURE_TOGGLE_LOCK_RESOURCE_KIND,
        resourceId: toggle.id,
        current: toggle.updatedAt ?? null,
        request: ctx.request ?? null,
      })
      await validateToggleUpdate(em, toggle, parsed)
      const previousIdentifier = toggle.identifier
      if (parsed.identifier && parsed.identifier !== toggle.identifier) {
        const existing = await findOneWithDecryption(em, FeatureToggle, { identifier: parsed.identifier })
        if (existing && existing.id !== toggle.id) {
          throw new CrudHttpError(400, { error: 'Feature toggle identifier already exists' })
        }
      }
      toggle.identifier = parsed.identifier ?? toggle.identifier
      toggle.name = parsed.name ?? toggle.name
      if (parsed.description !== undefined) toggle.description = parsed.description
      if (parsed.category !== undefined) toggle.category = parsed.category
      toggle.type = parsed.type ?? toggle.type
      toggle.defaultValue = parsed.defaultValue ?? toggle.defaultValue
      return { toggle, previousIdentifier }
    })
    const dataEngine = ctx.container.resolve('dataEngine') as DataEngine
    await emitCrudSideEffects({
      dataEngine,
      action: 'updated',
      entity: toggle,
      identifiers: featureToggleIdentifiers(toggle),
      syncOrigin: ctx.syncOrigin,
      indexer: featureToggleCrudIndexer,
    })
    if (previousIdentifier !== toggle.identifier) {
      await invalidateGlobalToggleCache(ctx, previousIdentifier)
    }
    await invalidateGlobalToggleCache(ctx, toggle.identifier)
    return { toggleId: toggle.id }
  },
  buildLog: async ({ snapshots, ctx }) => {
    const { translate } = await resolveTranslations()
    const before = snapshots.before as ToggleSnapshot | undefined
    if (!before) return null
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const afterSnapshot = await loadToggleSnapshot(em, before.id)
    const changes =
      afterSnapshot && before
        ? buildChanges(
          before as unknown as Record<string, unknown>,
          afterSnapshot as unknown as Record<string, unknown>,
          [
            'identifier',
            'name',
            'description',
            'category',
            'failMode',
            'type',
            'defaultValue',
          ]
        )
        : {}

    return {
      actionLabel: translate('feature_toggles.audit.toggles.update', 'Update toggle'),
      resourceKind: 'feature_toggles.global',
      resourceId: before.id,
      snapshotBefore: before,
      snapshotAfter: afterSnapshot ?? null,
      changes,
      payload: {
        undo: {
          before,
          after: afterSnapshot ?? null,
        } satisfies ToggleUndoPayload,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    assertGlobalToggleSuperAdmin(ctx)
    const payload = extractUndoPayload<ToggleUndoPayload>(logEntry)
    const before = payload?.before
    if (!before) return
    const { toggle } = await restoreToggle(ctx, before)
    const dataEngine = ctx.container.resolve('dataEngine') as DataEngine
    await emitCrudUndoSideEffects({
      dataEngine,
      action: 'updated',
      entity: toggle,
      identifiers: featureToggleIdentifiers(toggle),
      syncOrigin: ctx.syncOrigin,
      indexer: featureToggleCrudIndexer,
    })
    await invalidateGlobalToggleCache(ctx, toggle.identifier)
  }
}

const deleteToggleCommand: CommandHandler<{ body?: Record<string, unknown>; query?: Record<string, unknown> }, { toggleId: string }> =
{
  id: 'feature_toggles.global.delete',
  replayAuthorization: {
    requireSuperAdmin: true,
    features: ['feature_toggles.global.manage'],
    tenantWide: true,
  },
  authorizeReplay: ({ ctx }) => assertGlobalToggleSuperAdmin(ctx),
  async prepare(input, ctx) {
    const id = requireId(input, 'Feature toggle id required')
    const em = (ctx.container.resolve('em') as EntityManager)
    const snapshot = await loadToggleSnapshot(em, id)
    const overrides = await loadOverrideSnapshots(em, id)
    return snapshot ? { before: snapshot, overrides } : {}
  },
  async execute(input, ctx) {
    assertGlobalToggleSuperAdmin(ctx)
    const id = requireId(input, 'Feature toggle id required')
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const toggle = await em.findOne(FeatureToggle, { id, deletedAt: null })
    if (!toggle) throw new CrudHttpError(404, { error: 'Feature toggle not found' })
    enforceCommandOptimisticLock({
      resourceKind: FEATURE_TOGGLE_LOCK_RESOURCE_KIND,
      resourceId: toggle.id,
      current: toggle.updatedAt ?? null,
      request: ctx.request ?? null,
    })
    toggle.deletedAt = new Date()
    await em.flush()
    await invalidateGlobalToggleCache(ctx, toggle.identifier)
    const dataEngine = ctx.container.resolve('dataEngine') as DataEngine
    await emitCrudSideEffects({
      dataEngine,
      action: 'deleted',
      entity: toggle,
      identifiers: featureToggleIdentifiers(toggle),
      syncOrigin: ctx.syncOrigin,
      indexer: featureToggleCrudIndexer,
    })

    return { toggleId: toggle.id }
  },
  buildLog: async ({ snapshots }) => {
    const before = snapshots.before as ToggleSnapshot | undefined
    const overrides = (snapshots as any).overrides as OverrideSnapshot[] | undefined

    if (!before) return null
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('feature_toggles.audit.toggles.delete', 'Delete toggle'),
      resourceKind: 'feature_toggles.global',
      resourceId: before.id,
      snapshotBefore: before,
      payload: {
        undo: {
          before,
          overrides,
        } satisfies ToggleUndoPayload,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    assertGlobalToggleSuperAdmin(ctx)
    const payload = extractUndoPayload<ToggleUndoPayload>(logEntry)
    const before = payload?.before
    const overrides = payload?.overrides || []

    if (!before) return
    const { toggle } = await restoreToggle(ctx, before, overrides)
    await invalidateGlobalToggleCache(ctx, toggle.identifier)
    const dataEngine = ctx.container.resolve('dataEngine') as DataEngine
    await emitCrudUndoSideEffects({
      dataEngine,
      action: 'updated',
      entity: toggle,
      identifiers: featureToggleIdentifiers(toggle),
      syncOrigin: ctx.syncOrigin,
      indexer: featureToggleCrudIndexer,
    })
  },
}

registerCommand(createToggleCommand)
registerCommand(updateToggleCommand)
registerCommand(deleteToggleCommand)
