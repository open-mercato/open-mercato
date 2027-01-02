import type {
  CommandHandler,
  CommandReplayAuthorizationArgs,
  CommandReplayOperation,
  CommandRuntimeContext,
  CommandUndoLogEntry,
} from '@open-mercato/shared/lib/commands'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { EntityManager } from '@mikro-orm/postgresql'
import { parseAvailabilityRuleWindow } from '@open-mercato/core/modules/planner/lib/availabilitySchedule'
import { buildWeeklyRrule, warnOnUnresolvableTimeZone, zonedWeeklyAnchor } from '@open-mercato/core/modules/planner/lib/availabilityTimezone'
import { PlannerAvailabilityRule, PlannerAvailabilityRuleSet } from '../data/entities'
import {
  plannerAvailabilityWeeklyReplaceSchema,
  type PlannerAvailabilityWeeklyReplaceInput,
} from '../data/validators'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { badRequest, CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { assertAvailabilityWriteAccess } from '../api/access'
import { emitCrudSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import {
  enforceCommandOptimisticLock,
  enforceRecordGoneIsConflict,
} from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import type { CrudIndexerConfig } from '@open-mercato/shared/lib/crud/types'
import type { PlannerAvailabilityKind, PlannerAvailabilitySubjectType } from '../data/entities'
import {
  assertValidCommandOrganizationScope,
  ensureOrganizationScope,
  ensureTenantScope,
  extractUndoPayload,
} from './shared'
import { plannerAvailabilityRuleSetCrudEvents } from '../lib/crud'
import { E } from '#generated/entities.ids.generated'

const AVAILABILITY_RULE_RESOURCE_KIND = 'planner.availability.rule'
const AVAILABILITY_RULE_SET_CACHE_RESOURCE_KIND = 'planner.availability-rule-set'

const availabilityRuleSetCrudIndexer: CrudIndexerConfig<PlannerAvailabilityRuleSet> = {
  entityType: E.planner.planner_availability_rule_set,
}

// Canonical resource kind for the parent rule set, matching the tag the CRUD
// factory derives for `planner.availability-rule-sets.*` commands. Weekly
// replace mutates the rule set's child `availability_rules`, so the parent is
// the optimistic-lock consistency boundary (document-aggregate pattern).
const AVAILABILITY_RULE_SET_RESOURCE_KIND = 'planner.availability.rule.set'

type AvailabilityRuleSnapshot = {
  id: string
  tenantId: string
  organizationId: string
  subjectType: PlannerAvailabilitySubjectType
  subjectId: string
  timezone: string
  rrule: string
  exdates: string[]
  kind: PlannerAvailabilityKind
  note: string | null
  deletedAt: Date | null
}

type WeeklyUndoPayload = {
  before: AvailabilityRuleSnapshot[]
  after: AvailabilityRuleSnapshot[]
}

function toAvailabilityRuleSnapshot(record: PlannerAvailabilityRule): AvailabilityRuleSnapshot {
  return {
    id: record.id,
    tenantId: record.tenantId,
    organizationId: record.organizationId,
    subjectType: record.subjectType,
    subjectId: record.subjectId,
    timezone: record.timezone,
    rrule: record.rrule,
    exdates: [...(record.exdates ?? [])],
    kind: record.kind,
    note: record.note ?? null,
    deletedAt: record.deletedAt ?? null,
  }
}

function nextRuleSetUpdatedAt(current: Date | null | undefined, fallback: Date): Date {
  const currentMs = current instanceof Date ? current.getTime() : Number.NaN
  if (Number.isFinite(currentMs) && fallback.getTime() <= currentMs) {
    return new Date(currentMs + 1)
  }
  return fallback
}

async function loadWeeklySnapshots(
  em: EntityManager,
  params: {
    tenantId: string
    organizationId: string
    subjectType: PlannerAvailabilitySubjectType
    subjectId: string
  }
): Promise<AvailabilityRuleSnapshot[]> {
  const existing = await em.find(PlannerAvailabilityRule, {
    tenantId: params.tenantId,
    organizationId: params.organizationId,
    subjectType: params.subjectType,
    subjectId: params.subjectId,
    deletedAt: null,
  })
  return existing
    .filter((rule) => {
      const repeat = parseAvailabilityRuleWindow(rule).repeat
      return repeat === 'weekly' || repeat === 'daily'
    })
    .map(toAvailabilityRuleSnapshot)
}

async function restoreAvailabilityRuleFromSnapshot(em: EntityManager, snapshot: AvailabilityRuleSnapshot): Promise<void> {
  let record = await em.findOne(PlannerAvailabilityRule, {
    id: snapshot.id,
    tenantId: snapshot.tenantId,
    organizationId: snapshot.organizationId,
  })
  if (!record) {
    record = em.create(PlannerAvailabilityRule, {
      id: snapshot.id,
      tenantId: snapshot.tenantId,
      organizationId: snapshot.organizationId,
      subjectType: snapshot.subjectType,
      subjectId: snapshot.subjectId,
      timezone: snapshot.timezone,
      rrule: snapshot.rrule,
      exdates: snapshot.exdates ?? [],
      kind: snapshot.kind ?? 'availability',
      note: snapshot.note ?? null,
      createdAt: new Date(),
      updatedAt: new Date(),
      deletedAt: snapshot.deletedAt ?? null,
    })
    em.persist(record)
  } else {
    record.subjectType = snapshot.subjectType
    record.subjectId = snapshot.subjectId
    record.timezone = snapshot.timezone
    record.rrule = snapshot.rrule
    record.exdates = snapshot.exdates ?? []
    record.kind = snapshot.kind ?? 'availability'
    record.note = snapshot.note ?? null
    record.deletedAt = snapshot.deletedAt ?? null
  }
}

function asPlainRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function readNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function extractStoredWeeklyRedoInputs(
  operation: CommandReplayOperation,
  input: unknown,
  logEntry: CommandUndoLogEntry,
): Record<string, unknown>[] {
  const results: Record<string, unknown>[] = []
  const direct = asPlainRecord(input)
  const fromDirect = direct && '__redoInput' in direct ? asPlainRecord(direct.__redoInput) : null
  const payload = asPlainRecord(logEntry.commandPayload)
  const fromPayload = payload && '__redoInput' in payload ? asPlainRecord(payload.__redoInput) : null
  if (operation === 'redo') {
    const liveDirect = fromDirect ?? direct
    if (liveDirect) results.push(liveDirect)
    if (fromPayload && fromPayload !== liveDirect) results.push(fromPayload)
    return results
  }
  if (fromDirect) {
    results.push(fromDirect)
  } else if (fromPayload) {
    results.push(fromPayload)
  }
  return results
}

async function authorizeWeeklyAvailabilityReplay(params: {
  operation: CommandReplayOperation
  input: unknown
  ctx: CommandRuntimeContext
  logEntry: CommandUndoLogEntry
  em?: unknown
}): Promise<void> {
  const { operation, input, ctx, logEntry, em } = params
  if (ctx.systemActor === true && !ctx.auth) return
  const { translate } = await resolveTranslations()
  if (!ctx.auth?.sub) {
    throw new CrudHttpError(403, { error: translate('planner.availability.errors.unauthorized', 'Unauthorized') })
  }

  const payload = extractUndoPayload<WeeklyUndoPayload>(logEntry)
  const before = Array.isArray(payload?.before)
    ? payload.before
    : Array.isArray(logEntry.snapshotBefore)
      ? (logEntry.snapshotBefore as AvailabilityRuleSnapshot[])
      : []
  const after = Array.isArray(payload?.after)
    ? payload.after
    : Array.isArray(logEntry.snapshotAfter)
      ? (logEntry.snapshotAfter as AvailabilityRuleSnapshot[])
      : []
  const redoInputs = extractStoredWeeklyRedoInputs(operation, input, logEntry)
  const allSnapshots = [...before, ...after]

  const tenantIds = new Set<string>()
  const organizationIds = new Set<string>()
  for (const snapshot of allSnapshots) {
    const tId = readNonEmptyString(snapshot.tenantId)
    const oId = readNonEmptyString(snapshot.organizationId)
    if (tId) tenantIds.add(tId)
    if (oId) organizationIds.add(oId)
  }
  for (const redoInput of redoInputs) {
    const inputTenantId = readNonEmptyString(redoInput.tenantId)
    const inputOrgId = readNonEmptyString(redoInput.organizationId)
    if (inputTenantId) tenantIds.add(inputTenantId)
    if (inputOrgId) organizationIds.add(inputOrgId)
  }
  const logTenantId = readNonEmptyString(logEntry.tenantId)
  const logOrgId = readNonEmptyString(logEntry.organizationId)
  if (logTenantId) tenantIds.add(logTenantId)
  if (logOrgId) organizationIds.add(logOrgId)

  if (tenantIds.size === 0 || organizationIds.size === 0) {
    throw new CrudHttpError(403, { error: translate('planner.availability.errors.unauthorized', 'Unauthorized') })
  }
  for (const tenantId of tenantIds) ensureTenantScope(ctx, tenantId)
  for (const organizationId of organizationIds) ensureOrganizationScope(ctx, organizationId)

  const defaultTenantId = Array.from(tenantIds)[0]
  const defaultOrgId = Array.from(organizationIds)[0]
  const subjects = new Map<string, { subjectType: string; subjectId: string; tenantId: string; organizationId: string }>()
  for (const snapshot of allSnapshots) {
    const subjectType = readNonEmptyString(snapshot.subjectType)
    const subjectId = readNonEmptyString(snapshot.subjectId)
    if (!subjectType || !subjectId) continue
    const subjectTenantId = readNonEmptyString(snapshot.tenantId) ?? defaultTenantId
    const subjectOrgId = readNonEmptyString(snapshot.organizationId) ?? defaultOrgId
    subjects.set(`${subjectTenantId}:${subjectOrgId}:${subjectType}:${subjectId}`, {
      subjectType,
      subjectId,
      tenantId: subjectTenantId,
      organizationId: subjectOrgId,
    })
  }
  for (const redoInput of redoInputs) {
    const inputSubjectType = readNonEmptyString(redoInput.subjectType)
    const inputSubjectId = readNonEmptyString(redoInput.subjectId)
    if (inputSubjectType && inputSubjectId) {
      const subjectTenantId = readNonEmptyString(redoInput.tenantId) ?? defaultTenantId
      const subjectOrgId = readNonEmptyString(redoInput.organizationId) ?? defaultOrgId
      subjects.set(`${subjectTenantId}:${subjectOrgId}:${inputSubjectType}:${inputSubjectId}`, {
        subjectType: inputSubjectType,
        subjectId: inputSubjectId,
        tenantId: subjectTenantId,
        organizationId: subjectOrgId,
      })
    }
  }
  if (subjects.size === 0) {
    throw new CrudHttpError(403, { error: translate('planner.availability.errors.unauthorized', 'Unauthorized') })
  }

  const snapshotIds = Array.from(
    new Set(
      allSnapshots
        .map((snapshot) => readNonEmptyString(snapshot.id))
        .filter((id): id is string => Boolean(id)),
    ),
  )
  let liveRecords: PlannerAvailabilityRule[] = []
  if (snapshotIds.length > 0) {
    const resolvedEm = (em && typeof (em as Partial<EntityManager>).find === 'function')
      ? (em as EntityManager)
      : (ctx.transactionalEm ?? (() => {
          try {
            const candidate = ctx.container.resolve('em') as EntityManager | undefined
            return candidate && typeof candidate.find === 'function' ? candidate : null
          } catch {
            return null
          }
        })())
    if (!resolvedEm) {
      throw new CrudHttpError(403, { error: translate('planner.availability.errors.unauthorized', 'Unauthorized') })
    }
    liveRecords = await resolvedEm.find(PlannerAvailabilityRule, {
      id: { $in: snapshotIds },
      tenantId: { $in: Array.from(tenantIds) },
      organizationId: { $in: Array.from(organizationIds) },
    })
    for (const rule of liveRecords) {
      if (rule.tenantId) ensureTenantScope(ctx, rule.tenantId)
      if (rule.organizationId) ensureOrganizationScope(ctx, rule.organizationId)
      const subjectType = readNonEmptyString(rule.subjectType)
      const subjectId = readNonEmptyString(rule.subjectId)
      if (subjectType && subjectId) {
        const subjectTenantId = readNonEmptyString(rule.tenantId) ?? defaultTenantId
        const subjectOrgId = readNonEmptyString(rule.organizationId) ?? defaultOrgId
        subjects.set(`${subjectTenantId}:${subjectOrgId}:${subjectType}:${subjectId}`, {
          subjectType,
          subjectId,
          tenantId: subjectTenantId,
          organizationId: subjectOrgId,
        })
      }
    }
  }

  const requiresUnavailability = allSnapshots.some((snapshot) => snapshot.kind === 'unavailability')
    || liveRecords.some((rule) => rule.kind === 'unavailability')
  for (const subject of subjects.values()) {
    await assertAvailabilityWriteAccess(
      ctx,
      {
        subjectType: subject.subjectType,
        subjectId: subject.subjectId,
        requiresUnavailability,
        organizationId: subject.organizationId,
      },
      translate,
    )
  }
}


const replaceWeeklyAvailabilityCommand: CommandHandler<PlannerAvailabilityWeeklyReplaceInput, { ok: true }> = {
  id: 'planner.availability.weekly.replace',
  replayAuthorization: {
    custom: true,
  },
  authorizeReplay: (params: CommandReplayAuthorizationArgs<PlannerAvailabilityWeeklyReplaceInput>) =>
    authorizeWeeklyAvailabilityReplay(params),
  async prepare(input, ctx) {
    assertValidCommandOrganizationScope(ctx)
    const parsed = plannerAvailabilityWeeklyReplaceSchema.parse(input)
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)
    const em = (ctx.container.resolve('em') as EntityManager)
    const before = await loadWeeklySnapshots(em, {
      tenantId: parsed.tenantId,
      organizationId: parsed.organizationId,
      subjectType: parsed.subjectType,
      subjectId: parsed.subjectId,
    })
    return { before }
  },
  async execute(input, ctx) {
    assertValidCommandOrganizationScope(ctx)
    const parsed = plannerAvailabilityWeeklyReplaceSchema.parse(input)
    warnOnUnresolvableTimeZone(parsed.timezone, 'planner.availability.weekly.replace')
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)

    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const now = new Date()
    const anchors = parsed.windows.map((window) => zonedWeeklyAnchor(window.weekday, window.start, window.end, parsed.timezone, now))
    const validAnchors = anchors.filter((anchor): anchor is { start: Date; end: Date } => anchor !== null && anchor.start < anchor.end)
    if (validAnchors.length !== anchors.length) {
      const { translate } = await resolveTranslations()
      throw badRequest(translate('planner.availability.errors.invalidWindow', 'Window times must be between 00:00 and 23:59, with the end after the start.'))
    }

    // The weekly rules of a rule set are a sub-resource of that rule set: the
    // parent is the optimistic-lock consistency boundary. Guard the parent's
    // version (so a stale weekly save loses to a concurrent rule-set
    // change/delete) and bump its `updated_at` after the replace (so a
    // concurrent rule-set delete/update with a stale token conflicts). See #2927.
    const touchedRuleSet = await em.transactional(async (trx): Promise<PlannerAvailabilityRuleSet | null> => {
      let ruleSet: PlannerAvailabilityRuleSet | null = null
      if (parsed.subjectType === 'ruleset') {
        ruleSet = await trx.findOne(PlannerAvailabilityRuleSet, {
          id: parsed.subjectId,
          tenantId: parsed.tenantId,
          organizationId: parsed.organizationId,
          deletedAt: null,
        })
        if (ruleSet) {
          enforceCommandOptimisticLock({
            resourceKind: AVAILABILITY_RULE_SET_RESOURCE_KIND,
            resourceId: ruleSet.id,
            current: ruleSet.updatedAt,
            request: ctx.request ?? null,
          })
        } else {
          // The rule set was deleted concurrently. When the client opted into
          // optimistic locking, surface the unified conflict instead of
          // silently writing orphan rules; otherwise preserve legacy behavior.
          enforceRecordGoneIsConflict({
            resourceKind: AVAILABILITY_RULE_SET_RESOURCE_KIND,
            resourceId: parsed.subjectId,
            request: ctx.request ?? null,
          })
        }
      }

      const existing = await trx.find(PlannerAvailabilityRule, {
        tenantId: parsed.tenantId,
        organizationId: parsed.organizationId,
        subjectType: parsed.subjectType,
        subjectId: parsed.subjectId,
        deletedAt: null,
      })

      const toDelete = existing.filter((rule) => {
        const repeat = parseAvailabilityRuleWindow(rule).repeat
        return repeat === 'weekly' || repeat === 'daily'
      })

      toDelete.forEach((rule) => {
        rule.deletedAt = now
        rule.updatedAt = now
      })

      if (toDelete.length) {
        trx.persist(toDelete)
      }

      validAnchors.forEach(({ start, end }) => {
        const rrule = buildWeeklyRrule(start, end, parsed.timezone)
        const record = trx.create(PlannerAvailabilityRule, {
          tenantId: parsed.tenantId,
          organizationId: parsed.organizationId,
          subjectType: parsed.subjectType,
          subjectId: parsed.subjectId,
          timezone: parsed.timezone,
          rrule,
          exdates: [],
          kind: 'availability',
          note: null,
          createdAt: now,
          updatedAt: now,
        })
        trx.persist(record)
      })

      if (ruleSet) {
        ruleSet.updatedAt = nextRuleSetUpdatedAt(ruleSet.updatedAt, now)
        trx.persist(ruleSet)
      }

      await trx.flush()
      return ruleSet
    })

    if (touchedRuleSet) {
      const dataEngine = ctx.container.resolve('dataEngine') as DataEngine
      await emitCrudSideEffects({
        dataEngine,
        action: 'updated',
        entity: touchedRuleSet,
        identifiers: {
          id: touchedRuleSet.id,
          organizationId: touchedRuleSet.organizationId,
          tenantId: touchedRuleSet.tenantId,
        },
        events: plannerAvailabilityRuleSetCrudEvents,
        indexer: availabilityRuleSetCrudIndexer,
      })
    }

    return { ok: true }
  },
  buildLog: async ({ input, snapshots, ctx }) => {
    const parsed = plannerAvailabilityWeeklyReplaceSchema.parse(input)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const after = await loadWeeklySnapshots(em, {
      tenantId: parsed.tenantId,
      organizationId: parsed.organizationId,
      subjectType: parsed.subjectType,
      subjectId: parsed.subjectId,
    })
    const before = (snapshots.before as AvailabilityRuleSnapshot[] | undefined) ?? []
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('planner.audit.availability.weekly.replace', 'Replace weekly availability'),
      resourceKind: AVAILABILITY_RULE_RESOURCE_KIND,
      resourceId: null,
      tenantId: parsed.tenantId,
      organizationId: parsed.organizationId,
      snapshotBefore: before,
      snapshotAfter: after,
      payload: {
        undo: {
          before,
          after,
        } satisfies WeeklyUndoPayload,
      },
      context: parsed.subjectType === 'ruleset'
        ? { cacheAliases: [AVAILABILITY_RULE_SET_CACHE_RESOURCE_KIND] }
        : null,
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<WeeklyUndoPayload>(logEntry)
    const before = payload?.before ?? []
    const after = payload?.after ?? []
    if (!before.length && !after.length) return
    for (const snapshot of [...before, ...after]) {
      ensureTenantScope(ctx, snapshot.tenantId)
      ensureOrganizationScope(ctx, snapshot.organizationId)
    }
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    await em.transactional(async (trx) => {
      if (after.length) {
        const ids = after.map((rule) => rule.id)
        const tenantIds = Array.from(new Set(after.map((rule) => rule.tenantId)))
        const organizationIds = Array.from(new Set(after.map((rule) => rule.organizationId)))
        const records = await trx.find(PlannerAvailabilityRule, {
          id: { $in: ids },
          tenantId: { $in: tenantIds },
          organizationId: { $in: organizationIds },
        })
        records.forEach((record) => {
          record.deletedAt = new Date()
        })
        if (records.length) trx.persist(records)
      }

      for (const snapshot of before) {
        await restoreAvailabilityRuleFromSnapshot(trx, { ...snapshot, deletedAt: null })
      }

      await trx.flush()
    })
  },
}

registerCommand(replaceWeeklyAvailabilityCommand)
