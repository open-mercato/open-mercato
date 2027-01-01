import { isDeepStrictEqual } from 'node:util'
import { registerCommand, type CommandHandler } from '@open-mercato/shared/lib/commands'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { onTransactionLifetimeComplete } from '@open-mercato/shared/lib/commands/transaction-lifetime'
import { buildChanges } from '@open-mercato/shared/lib/commands/helpers'
import { conflict, CrudHttpError, forbidden, isUniqueViolation, notFound } from '@open-mercato/shared/lib/crud/errors'
import { acquireAdvisoryXactLock } from '@open-mercato/shared/lib/db/advisoryLock'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { invalidateDictionaryCache } from '../api/dictionaries/cache'
import type { CacheStrategy } from '@open-mercato/cache'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { builtInContactTypeOptions, contactTypeOrganizationIds, hasContactTypeEntries } from '../lib/contactPoints/typeOptions'
import {
  COMPANY_CONTACT_TYPE_DICTIONARY_KIND,
  PERSON_CONTACT_TYPE_DICTIONARY_KIND,
  isReservedContactPointDictionaryKind,
} from '../lib/contactPoints/constants'
import { COMPANY_RELATIONSHIP_TYPE_KIND } from '../lib/companyRelationshipTypeConstants'
import { loadRoleTypeUsage } from '../lib/roleTypeUsage'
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
  updatedAt?: string
}

type CustomerDictionaryEntryUndoPayload = {
  before?: CustomerDictionaryEntrySnapshot | null
  after?: CustomerDictionaryEntrySnapshot | null
  materializedDefaults?: CustomerDictionaryEntrySnapshot[]
}

const auditSnapshots = Symbol('dictionary entry audit snapshots')
type DictionaryScope = Pick<CustomerDictionaryEntrySnapshot, 'tenantId' | 'organizationId' | 'kind'>
type DictionaryWriteAudit = { [auditSnapshots]?: CustomerDictionaryEntryUndoPayload }

async function requireContactTypeManagement(em: EntityManager, ctx: CommandRuntimeContext, scope: DictionaryScope) {
  if (!ctx.auth && ctx.systemActor === true) return
  const actorId = ctx.auth?.sub
  const rbac = ctx.container.resolve<RbacService>('rbacService', { allowUnregistered: true })
  if (!actorId || !rbac || !await rbac.userHasAllFeaturesWithEntityManager(em, actorId, ['customers.settings.manage'], {
    tenantId: scope.tenantId, organizationId: scope.organizationId,
  })) throw forbidden((await resolveTranslations()).translate('customers.errors.access_denied', 'Access denied'))
}

async function contactTypeReplayConflict() {
  const { translate } = await resolveTranslations()
  return conflict(translate(
    'customers.config.dictionaries.errors.contactTypesChanged',
    'Contact types have changed since this action. Reload the page to review them.',
  ))
}

async function withDictionaryWrite<Result>(
  ctx: CommandRuntimeContext,
  scope: DictionaryScope,
  write: (em: EntityManager) => Promise<Result>,
  finalInput?: unknown,
): Promise<Result> {
  ensureTenantScope(ctx, scope.tenantId)
  ensureOrganizationScope(ctx, scope.organizationId)
  if (!isReservedContactPointDictionaryKind(scope.kind)) {
    return write(ctx.container.resolve<EntityManager>('em').fork())
  }
  const em = ctx.transactionalEm ?? ctx.container.resolve<EntityManager>('em').fork()
  let result!: Result
  await withAtomicFlush(em, [async () => {
    await requireContactTypeManagement(em, ctx, scope)
    await acquireAdvisoryXactLock(em, `customers:contact-point-types:${scope.tenantId}`)
    if (finalInput !== undefined) await ctx.beforeTransactionalWrite?.(em, finalInput)
    result = await write(em)
  }], { transaction: true })
  return result
}

async function materializeContactTypeDefaults(em: EntityManager, ctx: CommandRuntimeContext, scope: DictionaryScope) {
  const { tenantId, organizationId, kind } = scope
  if (kind !== PERSON_CONTACT_TYPE_DICTIONARY_KIND && kind !== COMPANY_CONTACT_TYPE_DICTIONARY_KIND) return []
  if (await hasContactTypeEntries(em, ctx.container, { tenantId, organizationId, storedKind: kind })) return []
  const { translate } = await resolveTranslations()
  const defaults = builtInContactTypeOptions(kind === PERSON_CONTACT_TYPE_DICTIONARY_KIND ? 'person' : 'company', translate)
  const rows = defaults.map(({ value, label, icon, color }) => em.create(CustomerDictionaryEntry, {
    tenantId, organizationId, kind, value, normalizedValue: value, label, icon, color, activityTypeBehavior: null,
  }))
  em.persist(rows)
  await em.flush()
  return rows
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
    ...(isReservedContactPointDictionaryKind(entry.kind) ? { updatedAt: entry.updatedAt.toISOString() } : {}),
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
  em: EntityManager,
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
  const invalidate = () => invalidateDictionaryCache(cache, {
    tenantId: snapshot.tenantId,
    mappedKind: snapshot.kind,
    organizationIds: [snapshot.organizationId],
  })
  if (isReservedContactPointDictionaryKind(snapshot.kind)) {
    onTransactionLifetimeComplete(em, async (outcome) => {
      if (outcome === 'committed') await invalidate()
    })
  } else {
    await invalidate()
  }
}

type CreateResult = DictionaryWriteAudit & {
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

function dictionaryReadOptions(kind: string) {
  return isReservedContactPointDictionaryKind(kind) ? { refresh: true } : {}
}

function findSnapshotEntry(em: EntityManager, snapshot: CustomerDictionaryEntrySnapshot) {
  const { id, tenantId, organizationId } = snapshot
  return findOneWithDecryption(em, CustomerDictionaryEntry, { id, tenantId, organizationId }, { refresh: true }, { tenantId, organizationId })
}

function insertSnapshot(em: EntityManager, snapshot: CustomerDictionaryEntrySnapshot) {
  const { id, tenantId, organizationId, kind, value, normalizedValue, label, color, icon, behavior } = snapshot
  const entry = em.create(CustomerDictionaryEntry, {
    id, tenantId, organizationId, kind, value, normalizedValue, label, color, icon, activityTypeBehavior: behavior,
  })
  em.persist(entry)
  return entry
}

async function upsertSnapshot(em: EntityManager, snapshot: CustomerDictionaryEntrySnapshot, bumpVersion = false) {
  let entry = await findSnapshotEntry(em, snapshot)
  if (entry) {
    applySnapshot(entry, snapshot)
    if (bumpVersion) entry.updatedAt = new Date()
  } else {
    entry = insertSnapshot(em, snapshot)
  }
  await em.flush()
  return entry
}

function restoreDictionaryEntry(ctx: CommandRuntimeContext, before: CustomerDictionaryEntrySnapshot) {
  return withDictionaryWrite(ctx, before, async (em) => {
    await upsertSnapshot(em, before)
    await invalidateCache(em, ctx, before)
  })
}

function contactTypeAudit(scope: DictionaryScope, snapshots: CustomerDictionaryEntryUndoPayload): DictionaryWriteAudit {
  return isReservedContactPointDictionaryKind(scope.kind) ? { [auditSnapshots]: snapshots } : {}
}

const createDictionaryEntryCommand: CommandHandler<CustomerDictionaryEntryCreateInput, CreateResult> = {
  id: 'customers.dictionaryEntries.create',
  replayAuthorization: { features: ['customers.settings.manage'] },
  async execute(rawInput, ctx) {
    const parsed = customerDictionaryEntryCreateSchema.parse(rawInput)
    return withDictionaryWrite<CreateResult>(ctx, parsed, async (em) => {
      await ensureOrganizationBelongsToTenant(em, parsed)
      const value = normalizeValue(parsed.value)
      const label = parsed.label?.trim() || value.value
      const color = normalizeDictionaryEntryColor(parsed.kind, parsed.color)
      const icon = sanitizeIcon(parsed.icon)
      const behavior = parsed.behavior
      const scope = { tenantId: parsed.tenantId, organizationId: parsed.organizationId }
      const entryFilter = { ...scope, kind: parsed.kind, normalizedValue: value.normalized }
      const defaults = await materializeContactTypeDefaults(em, ctx, parsed)
      const createdDefault = defaults.find((entry) => entry.normalizedValue === value.normalized)
      const existing = createdDefault ?? await findOneWithDecryption(em, CustomerDictionaryEntry, entryFilter, dictionaryReadOptions(parsed.kind), scope)

      if (parsed.expectedOperation === 'create' && existing && !createdDefault && !parsed.createOnly) {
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
        (!existing || createdDefault || (parsed.expectedEntryId !== undefined && existing.id !== parsed.expectedEntryId))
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
        if (!createdDefault) {
          await enforceCommandOptimisticLockWithGuards(ctx.container, {
            resourceKind: dictionaryEntryResourceKind,
            resourceId: existing.id,
            current: existing.updatedAt,
            request: ctx.request ?? null,
          })
        }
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
        }
        const after = toSnapshot(existing)
        if (createdDefault || changed) await invalidateCache(em, ctx, after)
        if (createdDefault) {
          const materializedDefaults = defaults.filter((row) => row.id !== existing.id).map(toSnapshot)
          return {
            entryId: existing.id, ...scope, mode: 'created',
            ...contactTypeAudit(parsed, { after, materializedDefaults }),
          }
        }
        return {
          entryId: existing.id, ...scope, mode: changed ? 'updated' : 'unchanged', before,
          ...contactTypeAudit(parsed, { before, after }),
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
      await invalidateCache(em, ctx, toSnapshot(entry))

      return {
        entryId: entry.id,
        tenantId: parsed.tenantId,
        organizationId: parsed.organizationId,
        mode: 'created',
        ...contactTypeAudit(parsed, { after: toSnapshot(entry), materializedDefaults: defaults.map(toSnapshot) }),
      }
    }, parsed)
  },
  captureAfter: async (_input, result, ctx) => {
    if (result[auditSnapshots]) return result[auditSnapshots].after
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
          undo: result[auditSnapshots] ?? { after },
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
    const after = undo.after ?? logEntry.snapshotAfter as CustomerDictionaryEntrySnapshot | undefined
    if (undo.before || !after) {
      const before = undo.before ?? logEntry.snapshotBefore as CustomerDictionaryEntrySnapshot | undefined
      if (before) await restoreDictionaryEntry(ctx, before)
      return
    }
    await withDictionaryWrite(ctx, after, async (em) => {
      const defaults = undo.materializedDefaults
      if (defaults?.length) {
        const { tenantId, organizationId, kind } = after
        if (kind !== PERSON_CONTACT_TYPE_DICTIONARY_KIND && kind !== COMPANY_CONTACT_TYPE_DICTIONARY_KIND) throw await contactTypeReplayConflict()
        const organizationIds = await contactTypeOrganizationIds(em, ctx.container, { tenantId, organizationId })
        const expected = new Map([after, ...defaults].map((row) => [row.id, row]))
        const rows = await findWithDecryption(em, CustomerDictionaryEntry, {
          tenantId, kind, organizationId: { $in: organizationIds },
        }, { refresh: true, limit: expected.size + 1 }, { tenantId, organizationId })
        if (rows.length !== expected.size || rows.some((entry) => !isDeepStrictEqual(toSnapshot(entry), expected.get(entry.id)))) {
          throw await contactTypeReplayConflict()
        }
        em.remove(rows)
        await em.flush()
      } else {
        const entry = await findSnapshotEntry(em, after)
        if (entry) {
          em.remove(entry)
          await em.flush()
        } else {
          await em.nativeDelete(CustomerDictionaryEntry, { id: after.id, tenantId: after.tenantId, organizationId: after.organizationId })
        }
      }
      await invalidateCache(em, ctx, after)
    })
  },
  redo: async ({ input, logEntry, ctx }) => {
    const undo = extractUndoPayload<CustomerDictionaryEntryUndoPayload>(logEntry)
    const after = resolveRedoSnapshot<CustomerDictionaryEntrySnapshot>(logEntry)
    if (!after) {
      throw new CrudHttpError(400, { error: '[internal] redo snapshot unavailable for dictionary entry create' })
    }
    return withDictionaryWrite<CreateResult>(ctx, after, async (em) => {
      const { tenantId, organizationId, kind } = after
      let entry: CustomerDictionaryEntry
      let defaults: CustomerDictionaryEntry[] = []
      if (undo?.materializedDefaults?.length) {
        if (kind !== PERSON_CONTACT_TYPE_DICTIONARY_KIND && kind !== COMPANY_CONTACT_TYPE_DICTIONARY_KIND) throw await contactTypeReplayConflict()
        if (await hasContactTypeEntries(em, ctx.container, { tenantId, organizationId, storedKind: kind }) || undo.materializedDefaults.some((row) =>
          row.tenantId !== tenantId || row.organizationId !== organizationId || row.kind !== kind)) {
          throw await contactTypeReplayConflict()
        }
        entry = insertSnapshot(em, after)
        defaults = undo.materializedDefaults.map((snapshot) => insertSnapshot(em, snapshot))
        try {
          await em.flush()
        } catch (error) {
          if (isUniqueViolation(error)) throw await contactTypeReplayConflict()
          throw error
        }
      } else {
        entry = await upsertSnapshot(em, after, true)
      }
      const current = toSnapshot(entry)
      await invalidateCache(em, ctx, current)
      return {
        entryId: entry.id, tenantId, organizationId,
        mode: undo?.before ? 'updated' : 'created',
        ...(undo?.before ? { before: undo.before } : {}),
        ...contactTypeAudit(after, { after: current, materializedDefaults: defaults.map(toSnapshot) }),
      }
    }, input)
  },
}

type UpdateResult = DictionaryWriteAudit & {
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
    if (isReservedContactPointDictionaryKind(parsed.kind)) return {}
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const snapshot = await loadSnapshot(em, parsed.id, {
      tenantId: parsed.tenantId,
      organizationId: parsed.organizationId,
    })
    return snapshot ? { before: snapshot } : {}
  },
  async execute(rawInput, ctx) {
    const parsed = customerDictionaryEntryUpdateSchema.parse(rawInput)
    return withDictionaryWrite(ctx, parsed, async (em) => {
      const entry = await findOneWithDecryption(
        em,
        CustomerDictionaryEntry,
        { id: parsed.id, tenantId: parsed.tenantId, organizationId: parsed.organizationId },
        dictionaryReadOptions(parsed.kind),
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

      const before = toSnapshot(entry)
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
          if (entry.kind === 'person_company_role') {
            const usage = await loadRoleTypeUsage(em, {
              tenantId: parsed.tenantId,
              organizationId: entry.organizationId,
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
            const { translate } = await resolveTranslations()
            throw new CrudHttpError(409, {
              error: translate('customers.config.dictionaries.errors.duplicate', 'An entry with this value already exists.'),
            })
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
        await invalidateCache(em, ctx, toSnapshot(entry))
      }

      return {
        entryId: entry.id,
        tenantId: parsed.tenantId,
        organizationId: parsed.organizationId,
        changed,
        ...contactTypeAudit(parsed, { before, after: toSnapshot(entry) }),
      }
    }, parsed)
  },
  captureAfter: async (_input, result, ctx) => {
    if (result[auditSnapshots]) return result[auditSnapshots].after
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    return loadSnapshot(em, result.entryId, {
      tenantId: result.tenantId,
      organizationId: result.organizationId,
    })
  },
  buildLog: async ({ snapshots, result }) => {
    const before = result[auditSnapshots]?.before ?? snapshots.before as CustomerDictionaryEntrySnapshot | undefined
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
    if (before) await restoreDictionaryEntry(ctx, before)
  },
}

const deleteDictionaryEntryCommand: CommandHandler<CustomerDictionaryEntryDeleteInput, DictionaryWriteAudit & { entryId: string }> = {
  id: 'customers.dictionaryEntries.delete',
  replayAuthorization: { features: ['customers.settings.manage'] },
  async prepare(rawInput, ctx) {
    const parsed = customerDictionaryEntryDeleteSchema.parse(rawInput)
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)
    if (isReservedContactPointDictionaryKind(parsed.kind)) return {}
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const snapshot = await loadSnapshot(em, parsed.id, {
      tenantId: parsed.tenantId,
      organizationId: parsed.organizationId,
    })
    return snapshot ? { before: snapshot } : {}
  },
  async execute(rawInput, ctx) {
    const parsed = customerDictionaryEntryDeleteSchema.parse(rawInput)
    return withDictionaryWrite(ctx, parsed, async (em) => {
      const entry = await findOneWithDecryption(
        em,
        CustomerDictionaryEntry,
        { id: parsed.id, tenantId: parsed.tenantId, organizationId: parsed.organizationId },
        dictionaryReadOptions(parsed.kind),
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
      if (entry.kind === 'person_company_role') {
        const usage = await loadRoleTypeUsage(em, {
          tenantId: entry.tenantId,
          organizationId: entry.organizationId,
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
      const before = toSnapshot(entry)
      em.remove(entry)
      await em.flush()
      await invalidateCache(em, ctx, before)
      return { entryId: entry.id, ...contactTypeAudit(parsed, { before }) }
    }, parsed)
  },
  buildLog: async ({ snapshots, result }) => {
    const before = result[auditSnapshots]?.before ?? snapshots.before as CustomerDictionaryEntrySnapshot | undefined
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
    if (before) await restoreDictionaryEntry(ctx, before)
  },
}

registerCommand(createDictionaryEntryCommand)
registerCommand(updateDictionaryEntryCommand)
registerCommand(deleteDictionaryEntryCommand)
