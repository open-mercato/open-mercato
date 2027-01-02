import { isDeepStrictEqual } from 'node:util'
import { registerCommand, type CommandHandler } from '@open-mercato/shared/lib/commands'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { buildChanges } from '@open-mercato/shared/lib/commands/helpers'
import { CrudHttpError, isUniqueViolation, notFound } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { EntityManager } from '@mikro-orm/postgresql'
import { invalidateDictionaryCache } from '../api/dictionaries/cache'
import type { CacheStrategy } from '@open-mercato/cache'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { loadRoleTypeUsage } from '../lib/roleTypeUsage'
import { COMPANY_RELATIONSHIP_TYPE_KIND } from '../lib/companyRelationshipTypeConstants'
import {
  customerDictionaryEntryCreateSchema,
  customerDictionaryEntryDeleteSchema,
  customerDictionaryEntryUpdateSchema,
  type CustomerDictionaryEntryCreateInput,
  type CustomerDictionaryEntryDeleteInput,
  type CustomerDictionaryEntryUpdateInput,
} from '../data/validators'
import { CustomerDictionaryEntry } from '../data/entities'
import {
  ensureOrganizationBelongsToTenant,
  ensureOrganizationScope,
  ensureTenantScope,
  extractUndoPayload,
  normalizeDictionaryEntryColor,
  normalizeDictionaryIcon,
} from './shared'
import { resolveRedoSnapshot } from '@open-mercato/shared/lib/commands/redo'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { buildOptimisticLockConflictBody, enforceCommandOptimisticLockWithGuards } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { calendarEventTypeBehaviorSchema, type CalendarEventTypeBehavior } from '../calendar-event-types'
import { isRoleTypeKind } from '../lib/customerRoleTypes'
import { DEAL_TYPE_KIND } from '../lib/dealTypeConstants'

const logger = createLogger('customers')
const dictionaryEntryResourceKind = 'customers.dictionary_entry'

type CustomerDictionaryEntrySnapshot = {
  id: string
  tenantId: string
  organizationId: string
  kind: string
  value: string
  normalizedValue: string
  label: string
  color: string | null
  icon: string | null
  behavior: CalendarEventTypeBehavior | null
}

type CustomerDictionaryEntryUndoPayload = {
  before?: CustomerDictionaryEntrySnapshot | null
  after?: CustomerDictionaryEntrySnapshot | null
}

const nullableCalendarEventTypeBehaviorSchema = calendarEventTypeBehaviorSchema.nullable()

function calendarEventTypeBehaviorsEqual(
  left: CalendarEventTypeBehavior | null,
  right: CalendarEventTypeBehavior | null,
): boolean {
  const parsedLeft = nullableCalendarEventTypeBehaviorSchema.safeParse(left)
  const parsedRight = nullableCalendarEventTypeBehaviorSchema.safeParse(right)
  if (parsedLeft.success && parsedRight.success) return isDeepStrictEqual(parsedLeft.data, parsedRight.data)
  return isDeepStrictEqual(left, right)
}

function buildRoleTypeInUseError(usageCount: number, ownerAssignments: number, relationshipAssignments: number) {
  return new CrudHttpError(409, {
    code: 'role_type_in_use',
    error: 'Role type is in use',
    usageCount,
    ownerAssignments,
    relationshipAssignments,
  })
}

function normalizeValue(input: string): { value: string; normalized: string } {
  const trimmed = input.trim()
  if (!trimmed) {
    throw new CrudHttpError(400, { error: 'Dictionary entry value is required' })
  }
  return { value: trimmed, normalized: trimmed.toLowerCase() }
}

function sanitizeIcon(input: string | null | undefined): string | null | undefined {
  if (input === undefined) return undefined
  if (input === null) return null
  return normalizeDictionaryIcon(input)
}

function toSnapshot(entry: CustomerDictionaryEntry): CustomerDictionaryEntrySnapshot {
  return {
    id: entry.id,
    tenantId: entry.tenantId,
    organizationId: entry.organizationId,
    kind: entry.kind,
    value: entry.value,
    normalizedValue: entry.normalizedValue,
    label: entry.label,
    color: entry.color ?? null,
    icon: entry.icon ?? null,
    behavior: entry.activityTypeBehavior ?? null,
  }
}

function buildDictionaryChanges(
  before: CustomerDictionaryEntrySnapshot,
  after: CustomerDictionaryEntrySnapshot,
  keys: readonly (keyof CustomerDictionaryEntrySnapshot)[],
): Record<string, { from: unknown; to: unknown }> {
  const scalarKeys = keys.filter((key) => key !== 'behavior')
  const changes = buildChanges(
    before as unknown as Record<string, unknown>,
    after as unknown as Record<string, unknown>,
    scalarKeys,
  )
  if (keys.includes('behavior') && !calendarEventTypeBehaviorsEqual(before.behavior, after.behavior)) {
    changes.behavior = { from: before.behavior, to: after.behavior }
  }
  return changes
}

async function loadSnapshot(
  em: EntityManager,
  id: string,
  scope: { tenantId: string; organizationId: string },
): Promise<CustomerDictionaryEntrySnapshot | null> {
  const entry = await findOneWithDecryption(em, CustomerDictionaryEntry, { id, ...scope }, {}, scope)
  return entry ? toSnapshot(entry) : null
}

function applySnapshot(entry: CustomerDictionaryEntry, snapshot: CustomerDictionaryEntrySnapshot): void {
  entry.tenantId = snapshot.tenantId
  entry.organizationId = snapshot.organizationId
  entry.kind = snapshot.kind
  entry.value = snapshot.value
  entry.normalizedValue = snapshot.normalizedValue
  entry.label = snapshot.label
  entry.color = snapshot.color
  entry.icon = snapshot.icon
  entry.activityTypeBehavior = snapshot.behavior
}

async function invalidateCache(
  ctx: CommandRuntimeContext,
  snapshot: CustomerDictionaryEntrySnapshot | null | undefined
) {
  if (!snapshot) return
  let cache: CacheStrategy | undefined
  try {
    cache = (ctx.container.resolve('cache') as CacheStrategy)
  } catch (err) {
    logger.warn('cache resolve failed; skipping invalidation', { component: 'commands.dictionaries', err })
    cache = undefined
  }
  if (!cache) return
  await invalidateDictionaryCache(cache, {
    tenantId: snapshot.tenantId,
    mappedKind: snapshot.kind,
    organizationIds: [snapshot.organizationId],
  })
}

type CreateResult = {
  entryId: string
  tenantId: string
  organizationId: string
  mode: 'created' | 'updated' | 'unchanged'
  before?: CustomerDictionaryEntrySnapshot | null
}

function activityTypeCreateConflict(entry: CustomerDictionaryEntry): CrudHttpError {
  const currentVersion = entry.updatedAt.toISOString()
  return new CrudHttpError(409, buildOptimisticLockConflictBody(currentVersion, currentVersion))
}

const createDictionaryEntryCommand: CommandHandler<CustomerDictionaryEntryCreateInput, CreateResult> = {
  id: 'customers.dictionaryEntries.create',
  replayAuthorization: { features: ['customers.settings.manage'] },
  async execute(rawInput, ctx) {
    const parsed = customerDictionaryEntryCreateSchema.parse(rawInput)
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)

    const em = (ctx.container.resolve('em') as EntityManager).fork()
    await ensureOrganizationBelongsToTenant(em, parsed)
    const value = normalizeValue(parsed.value)
    const label = parsed.label?.trim() || value.value
    const color = normalizeDictionaryEntryColor(parsed.kind, parsed.color)
    const icon = sanitizeIcon(parsed.icon)
    const behavior = parsed.behavior
    const scope = { tenantId: parsed.tenantId, organizationId: parsed.organizationId }
    const entryFilter = { ...scope, kind: parsed.kind, normalizedValue: value.normalized }
    const existing = await findOneWithDecryption(em, CustomerDictionaryEntry, entryFilter, {}, scope)

    if (parsed.expectedOperation === 'create' && existing && !parsed.createOnly) {
      const { translate } = await resolveTranslations()
      throw new CrudHttpError(409, {
        error: translate(
          'customers.errors.dictionary_guard_target_changed',
          'Dictionary target changed while validating mutation guards; retry the request.',
        ),
      })
    }
    if (
      parsed.expectedOperation === 'update' &&
      (!existing || (parsed.expectedEntryId !== undefined && existing.id !== parsed.expectedEntryId))
    ) {
      const { translate } = await resolveTranslations()
      throw new CrudHttpError(409, {
        error: translate(
          'customers.errors.dictionary_guard_target_changed',
          'Dictionary target changed while validating mutation guards; retry the request.',
        ),
      })
    }

    if (existing) {
      if (parsed.createOnly) throw activityTypeCreateConflict(existing)
      await enforceCommandOptimisticLockWithGuards(ctx.container, {
        resourceKind: dictionaryEntryResourceKind,
        resourceId: existing.id,
        current: existing.updatedAt,
        request: ctx.request ?? null,
      })
      const before = toSnapshot(existing)
      let changed = false

      if (parsed.label !== undefined && existing.label !== label) {
        existing.label = label
        changed = true
      }
      if (color !== undefined && existing.color !== color) {
        existing.color = color ?? null
        changed = true
      }
      if (icon !== undefined && existing.icon !== icon) {
        existing.icon = icon ?? null
        changed = true
      }
      if (behavior !== undefined && !isDeepStrictEqual(existing.activityTypeBehavior ?? null, behavior)) {
        existing.activityTypeBehavior = behavior
        changed = true
      }

      if (changed) {
        existing.updatedAt = new Date()
        await em.flush()
        await invalidateCache(ctx, toSnapshot(existing))
        return {
          entryId: existing.id,
          tenantId: parsed.tenantId,
          organizationId: parsed.organizationId,
          mode: 'updated',
          before,
        }
      }

      return {
        entryId: existing.id,
        tenantId: parsed.tenantId,
        organizationId: parsed.organizationId,
        mode: 'unchanged',
        before,
      }
    }

    const entry = em.create(CustomerDictionaryEntry, {
      tenantId: parsed.tenantId,
      organizationId: parsed.organizationId,
      kind: parsed.kind,
      value: value.value,
      normalizedValue: value.normalized,
      label,
      color: color ?? null,
      icon: icon ?? null,
      activityTypeBehavior: behavior ?? null,
    })
    em.persist(entry)
    try {
      await em.flush()
    } catch (error) {
      if (isUniqueViolation(error, 'customer_dictionary_entries_unique')) {
        if (parsed.createOnly) {
          const winner = await findOneWithDecryption(em.fork(), CustomerDictionaryEntry, entryFilter, {}, scope)
          if (winner) throw activityTypeCreateConflict(winner)
        } else if (parsed.expectedOperation === 'create') {
          const { translate } = await resolveTranslations()
          throw new CrudHttpError(409, {
            error: translate(
              'customers.errors.dictionary_guard_target_changed',
              'Dictionary target changed while validating mutation guards; retry the request.',
            ),
          })
        }
      }
      throw error
    }
    await invalidateCache(ctx, toSnapshot(entry))

    return {
      entryId: entry.id,
      tenantId: parsed.tenantId,
      organizationId: parsed.organizationId,
      mode: 'created',
    }
  },
  captureAfter: async (_input, result, ctx) => {
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    return loadSnapshot(em, result.entryId, {
      tenantId: result.tenantId,
      organizationId: result.organizationId,
    })
  },
  buildLog: async ({ result, snapshots }) => {
    const after = snapshots.after as CustomerDictionaryEntrySnapshot | undefined
    if (!after) return null
    const { translate } = await resolveTranslations()

    if (result.mode === 'created') {
      return {
        actionLabel: translate('customers.audit.dictionaryEntries.create', 'Add dictionary entry'),
        resourceKind: 'customers.dictionary_entry',
        resourceId: after.id,
        tenantId: after.tenantId,
        organizationId: after.organizationId,
        snapshotAfter: after,
        payload: {
          undo: { after } satisfies CustomerDictionaryEntryUndoPayload,
        },
      }
    }

    if (result.mode === 'updated') {
      const before = result.before ?? null
      if (!before) return null
      const changes = buildDictionaryChanges(
        before,
        after,
        ['label', 'color', 'icon', 'behavior']
      )
      if (!changes || Object.keys(changes).length === 0) return null
      return {
        actionLabel: translate('customers.audit.dictionaryEntries.update', 'Update dictionary entry'),
        resourceKind: 'customers.dictionary_entry',
        resourceId: after.id,
        tenantId: after.tenantId,
        organizationId: after.organizationId,
        snapshotBefore: before,
        snapshotAfter: after,
        changes,
        payload: {
          undo: { before, after } satisfies CustomerDictionaryEntryUndoPayload,
        },
      }
    }

    return null
  },
  undo: async ({ logEntry, ctx }) => {
    const undo = extractUndoPayload<CustomerDictionaryEntryUndoPayload>(logEntry)
    if (!undo) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()

    const after =
      undo.after ??
      (logEntry?.snapshotAfter as CustomerDictionaryEntrySnapshot | null | undefined) ??
      null

    if (after && !undo.before) {
      ensureTenantScope(ctx, after.tenantId)
      ensureOrganizationScope(ctx, after.organizationId)
      const entry = await findOneWithDecryption(
        em,
        CustomerDictionaryEntry,
        { id: after.id, tenantId: after.tenantId, organizationId: after.organizationId },
        {},
        { tenantId: after.tenantId, organizationId: after.organizationId },
      )
      if (entry) {
        await em.remove(entry).flush()
        await invalidateCache(ctx, after)
        return
      }
      await em.nativeDelete(CustomerDictionaryEntry, {
        id: after.id,
        tenantId: after.tenantId,
        organizationId: after.organizationId,
      })
      await invalidateCache(ctx, after)
      return
    }

    const before =
      undo.before ??
      (logEntry?.snapshotBefore as CustomerDictionaryEntrySnapshot | null | undefined) ??
      null

    if (before) {
      ensureTenantScope(ctx, before.tenantId)
      ensureOrganizationScope(ctx, before.organizationId)
      let entry = await findOneWithDecryption(
        em,
        CustomerDictionaryEntry,
        { id: before.id, tenantId: before.tenantId, organizationId: before.organizationId },
        {},
        { tenantId: before.tenantId, organizationId: before.organizationId },
      )
      if (!entry) {
        entry = em.create(CustomerDictionaryEntry, {
          id: before.id,
          tenantId: before.tenantId,
          organizationId: before.organizationId,
          kind: before.kind,
          value: before.value,
          normalizedValue: before.normalizedValue,
          label: before.label,
          color: before.color,
          icon: before.icon,
          activityTypeBehavior: before.behavior,
        })
        em.persist(entry)
      } else {
        applySnapshot(entry, before)
      }
      await em.flush()
      await invalidateCache(ctx, before)
    }
  },
  redo: async ({ logEntry, ctx }) => {
    const undo = extractUndoPayload<CustomerDictionaryEntryUndoPayload>(logEntry)
    const after = resolveRedoSnapshot<CustomerDictionaryEntrySnapshot>(logEntry)
    if (!after) {
      throw new CrudHttpError(400, { error: '[internal] redo snapshot unavailable for dictionary entry create' })
    }
    ensureTenantScope(ctx, after.tenantId)
    ensureOrganizationScope(ctx, after.organizationId)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    let entry = await findOneWithDecryption(
      em,
      CustomerDictionaryEntry,
      { id: after.id, tenantId: after.tenantId, organizationId: after.organizationId },
      {},
      { tenantId: after.tenantId, organizationId: after.organizationId },
    )
    if (!entry) {
      entry = em.create(CustomerDictionaryEntry, {
        id: after.id,
        tenantId: after.tenantId,
        organizationId: after.organizationId,
        kind: after.kind,
        value: after.value,
        normalizedValue: after.normalizedValue,
        label: after.label,
        color: after.color,
        icon: after.icon,
        activityTypeBehavior: after.behavior,
      })
      em.persist(entry)
    } else {
      applySnapshot(entry, after)
      entry.updatedAt = new Date()
    }
    await em.flush()
    await invalidateCache(ctx, after)

    return {
      entryId: after.id,
      tenantId: after.tenantId,
      organizationId: after.organizationId,
      mode: undo?.before ? 'updated' : 'created',
      ...(undo?.before ? { before: undo.before } : {}),
    } satisfies CreateResult
  },
}

type UpdateResult = {
  entryId: string
  tenantId: string
  organizationId: string
  changed: boolean
}

const updateDictionaryEntryCommand: CommandHandler<CustomerDictionaryEntryUpdateInput, UpdateResult> = {
  id: 'customers.dictionaryEntries.update',
  replayAuthorization: { features: ['customers.settings.manage'] },
  async prepare(rawInput, ctx) {
    const parsed = customerDictionaryEntryUpdateSchema.parse(rawInput)
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const snapshot = await loadSnapshot(em, parsed.id, {
      tenantId: parsed.tenantId,
      organizationId: parsed.organizationId,
    })
    return snapshot ? { before: snapshot } : {}
  },
  async execute(rawInput, ctx) {
    const parsed = customerDictionaryEntryUpdateSchema.parse(rawInput)
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)

    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const entry = await findOneWithDecryption(
      em,
      CustomerDictionaryEntry,
      { id: parsed.id, tenantId: parsed.tenantId, organizationId: parsed.organizationId },
      {},
      {
        tenantId: parsed.tenantId,
        organizationId: parsed.organizationId,
      },
    )
    if (!entry || entry.organizationId !== parsed.organizationId || entry.tenantId !== parsed.tenantId || entry.kind !== parsed.kind) {
      throw notFound('Dictionary entry not found')
    }

    await enforceCommandOptimisticLockWithGuards(ctx.container, {
      resourceKind: 'customers.dictionary_entry',
      resourceId: entry.id,
      current: entry.updatedAt,
      request: ctx.request ?? null,
    })

    let changed = false

    if (parsed.value !== undefined) {
      const value = normalizeValue(parsed.value)
      const normalizedChanged = value.normalized !== entry.normalizedValue
      const dealTypeSpellingChanged = entry.kind === DEAL_TYPE_KIND && value.value !== entry.value
      if (normalizedChanged || dealTypeSpellingChanged) {
        if (entry.kind === COMPANY_RELATIONSHIP_TYPE_KIND) {
          const { translate } = await resolveTranslations()
          const error = translate('customers.companies.relationshipTypes.errors.valueImmutable')
          throw new CrudHttpError(400, { error, fieldErrors: { value: error } })
        }
        if (isRoleTypeKind(entry.kind)) {
          const usage = await loadRoleTypeUsage(em, {
            tenantId: parsed.tenantId,
            organizationId: entry.organizationId,
            kind: entry.kind,
            value: entry.value,
          })
          if (usage.total > 0) {
            throw buildRoleTypeInUseError(
              usage.total,
              usage.ownerAssignments,
              usage.relationshipAssignments,
            )
          }
        }
        const duplicate = normalizedChanged && await findOneWithDecryption(
          em,
          CustomerDictionaryEntry,
          {
            id: { $ne: entry.id },
            tenantId: parsed.tenantId,
            organizationId: parsed.organizationId,
            kind: parsed.kind,
            normalizedValue: value.normalized,
          },
          {},
          {
            tenantId: parsed.tenantId,
            organizationId: parsed.organizationId,
          },
        )
        if (duplicate) {
          throw new CrudHttpError(409, { error: 'An entry with this value already exists' })
        }
        entry.value = value.value
        entry.normalizedValue = value.normalized
        if (parsed.label === undefined && normalizedChanged) {
          entry.label = value.value
        }
        changed = true
      } else if (entry.kind === COMPANY_RELATIONSHIP_TYPE_KIND && value.value !== entry.value) {
        entry.value = value.value
        changed = true
      }
    }

    if (parsed.label !== undefined) {
      const label = parsed.label.trim() || entry.value
      if (entry.label !== label) {
        entry.label = label
        changed = true
      }
    }

    const color = normalizeDictionaryEntryColor(parsed.kind, parsed.color)
    if (color !== undefined && entry.color !== color) {
      entry.color = color
      changed = true
    }

    if (parsed.icon !== undefined) {
      const icon = sanitizeIcon(parsed.icon)
      if (entry.icon !== (icon ?? null)) {
        entry.icon = icon ?? null
        changed = true
      }
    }

    if (
      parsed.behavior !== undefined &&
      !isDeepStrictEqual(entry.activityTypeBehavior ?? null, parsed.behavior)
    ) {
      entry.activityTypeBehavior = parsed.behavior
      changed = true
    }

    if (changed) {
      entry.updatedAt = new Date()
      await em.flush()
      await invalidateCache(ctx, toSnapshot(entry))
    }

    return {
      entryId: entry.id,
      tenantId: parsed.tenantId,
      organizationId: parsed.organizationId,
      changed,
    }
  },
  captureAfter: async (_input, result, ctx) => {
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    return loadSnapshot(em, result.entryId, {
      tenantId: result.tenantId,
      organizationId: result.organizationId,
    })
  },
  buildLog: async ({ snapshots, result }) => {
    const before = snapshots.before as CustomerDictionaryEntrySnapshot | undefined
    const after = snapshots.after as CustomerDictionaryEntrySnapshot | undefined
    if (!before || !after || !result.changed) return null
    const changes = buildDictionaryChanges(
      before,
      after,
      ['value', 'label', 'color', 'icon', 'behavior']
    )
    if (!changes || Object.keys(changes).length === 0) return null
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('customers.audit.dictionaryEntries.update', 'Update dictionary entry'),
      resourceKind: 'customers.dictionary_entry',
      resourceId: after.id,
      tenantId: after.tenantId,
      organizationId: after.organizationId,
      snapshotBefore: before,
      snapshotAfter: after,
      changes,
      payload: {
        undo: { before, after } satisfies CustomerDictionaryEntryUndoPayload,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const undo = extractUndoPayload<CustomerDictionaryEntryUndoPayload>(logEntry)
    const before =
      undo?.before ??
      (logEntry?.snapshotBefore as CustomerDictionaryEntrySnapshot | null | undefined) ??
      null
    if (!before) return
    ensureTenantScope(ctx, before.tenantId)
    ensureOrganizationScope(ctx, before.organizationId)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    let entry = await findOneWithDecryption(
      em,
      CustomerDictionaryEntry,
      { id: before.id, tenantId: before.tenantId, organizationId: before.organizationId },
      {},
      { tenantId: before.tenantId, organizationId: before.organizationId },
    )
    if (!entry) {
      entry = em.create(CustomerDictionaryEntry, {
        id: before.id,
        tenantId: before.tenantId,
        organizationId: before.organizationId,
        kind: before.kind,
        value: before.value,
        normalizedValue: before.normalizedValue,
        label: before.label,
        color: before.color,
        icon: before.icon,
        activityTypeBehavior: before.behavior,
      })
      em.persist(entry)
    } else {
      applySnapshot(entry, before)
    }
    await em.flush()
    await invalidateCache(ctx, before)
  },
}

const deleteDictionaryEntryCommand: CommandHandler<CustomerDictionaryEntryDeleteInput, { entryId: string }> = {
  id: 'customers.dictionaryEntries.delete',
  replayAuthorization: { features: ['customers.settings.manage'] },
  async prepare(rawInput, ctx) {
    const parsed = customerDictionaryEntryDeleteSchema.parse(rawInput)
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const snapshot = await loadSnapshot(em, parsed.id, {
      tenantId: parsed.tenantId,
      organizationId: parsed.organizationId,
    })
    return snapshot ? { before: snapshot } : {}
  },
  async execute(rawInput, ctx) {
    const parsed = customerDictionaryEntryDeleteSchema.parse(rawInput)
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)

    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const entry = await findOneWithDecryption(
      em,
      CustomerDictionaryEntry,
      { id: parsed.id, tenantId: parsed.tenantId, organizationId: parsed.organizationId },
      {},
      {
        tenantId: parsed.tenantId,
        organizationId: parsed.organizationId,
      },
    )
    if (!entry || entry.organizationId !== parsed.organizationId || entry.tenantId !== parsed.tenantId || entry.kind !== parsed.kind) {
      throw notFound('Dictionary entry not found')
    }
    await enforceCommandOptimisticLockWithGuards(ctx.container, {
      resourceKind: 'customers.dictionary_entry',
      resourceId: entry.id,
      current: entry.updatedAt,
      request: ctx.request ?? null,
    })
    if (isRoleTypeKind(entry.kind)) {
      const usage = await loadRoleTypeUsage(em, {
        tenantId: entry.tenantId,
        organizationId: entry.organizationId,
        kind: entry.kind,
        value: entry.value,
      })
      if (usage.total > 0) {
        throw buildRoleTypeInUseError(
          usage.total,
          usage.ownerAssignments,
          usage.relationshipAssignments,
        )
      }
    }
    em.remove(entry)
    await em.flush()
    await invalidateCache(ctx, toSnapshot(entry))
    return { entryId: entry.id }
  },
  buildLog: async ({ snapshots }) => {
    const before = snapshots.before as CustomerDictionaryEntrySnapshot | undefined
    if (!before) return null
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('customers.audit.dictionaryEntries.delete', 'Delete dictionary entry'),
      resourceKind: 'customers.dictionary_entry',
      resourceId: before.id,
      tenantId: before.tenantId,
      organizationId: before.organizationId,
      snapshotBefore: before,
      payload: {
        undo: { before } satisfies CustomerDictionaryEntryUndoPayload,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const undo = extractUndoPayload<CustomerDictionaryEntryUndoPayload>(logEntry)
    const before =
      undo?.before ??
      (logEntry?.snapshotBefore as CustomerDictionaryEntrySnapshot | null | undefined) ??
      null
    if (!before) return
    ensureTenantScope(ctx, before.tenantId)
    ensureOrganizationScope(ctx, before.organizationId)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    let entry = await findOneWithDecryption(
      em,
      CustomerDictionaryEntry,
      { id: before.id, tenantId: before.tenantId, organizationId: before.organizationId },
      {},
      { tenantId: before.tenantId, organizationId: before.organizationId },
    )
    if (!entry) {
      entry = em.create(CustomerDictionaryEntry, {
        id: before.id,
        tenantId: before.tenantId,
        organizationId: before.organizationId,
        kind: before.kind,
        value: before.value,
        normalizedValue: before.normalizedValue,
        label: before.label,
        color: before.color,
        icon: before.icon,
        activityTypeBehavior: before.behavior,
      })
      em.persist(entry)
    } else {
      applySnapshot(entry, before)
    }
    await em.flush()
    await invalidateCache(ctx, before)
  },
}

registerCommand(createDictionaryEntryCommand)
registerCommand(updateDictionaryEntryCommand)
registerCommand(deleteDictionaryEntryCommand)
