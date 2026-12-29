import type { CommandHandler } from '@open-mercato/shared/lib/commands'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { EntityManager } from '@mikro-orm/postgresql'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { badRequest } from '@open-mercato/shared/lib/crud/errors'
import { parseAvailabilityRuleWindow } from '@open-mercato/core/modules/planner/lib/availabilitySchedule'
import { warnOnUnresolvableTimeZone, zonedDateKey, zonedDayBounds, zonedWallTimeToInstant } from '@open-mercato/core/modules/planner/lib/availabilityTimezone'
import { PlannerAvailabilityRule } from '../data/entities'
import {
  PLANNER_DATE_SPECIFIC_MAX_DATES,
  PLANNER_DATE_SPECIFIC_MAX_RULES,
  PLANNER_DATE_SPECIFIC_MAX_WINDOWS,
  isDateSpecificReplacementLimitError,
  plannerAvailabilityDateSpecificReplaceSchema,
  type PlannerAvailabilityDateSpecificReplaceInput,
} from '../data/validators'
import { ensureOrganizationScope, ensureTenantScope, extractUndoPayload } from './shared'
import { enforceCommandOptimisticLock } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import type { PlannerAvailabilityKind, PlannerAvailabilitySubjectType } from '../data/entities'

const AVAILABILITY_RULE_RESOURCE_KIND = 'planner.availability.rule'

/**
 * The date-specific aggregate (the one-off rules for a subject/date) has no
 * single parent row, so its optimistic-lock version is the latest `updated_at`
 * of the rules being replaced. The editor sends that token via the extension
 * header; an empty set means "nothing to clobber" → no current version → the
 * guard is a no-op (strictly additive, fail-open).
 */
function resolveAggregateLockVersion(rules: PlannerAvailabilityRule[]): Date | null {
  let latest: Date | null = null
  for (const rule of rules) {
    const value = rule.updatedAt
    if (!value || Number.isNaN(value.getTime())) continue
    if (!latest || value.getTime() > latest.getTime()) latest = value
  }
  return latest
}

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
  unavailabilityReasonEntryId: string | null
  unavailabilityReasonValue: string | null
  deletedAt: Date | null
}

type DateSpecificUndoPayload = {
  before: AvailabilityRuleSnapshot[]
  after: AvailabilityRuleSnapshot[]
}

function toDateForDay(dateKey: string, time: string, timeZone: string): Date | null {
  if (!dateKey) return null
  return zonedWallTimeToInstant(dateKey, time, timeZone)
}

function formatDuration(minutes: number): string {
  const clamped = Math.max(1, minutes)
  const hours = Math.floor(clamped / 60)
  const mins = clamped % 60
  if (hours > 0 && mins > 0) return `PT${hours}H${mins}M`
  if (hours > 0) return `PT${hours}H`
  return `PT${mins}M`
}

function buildAvailabilityRrule(start: Date, end: Date): string {
  const dtStart = start.toISOString().replace(/[-:]/g, '').split('.')[0] + 'Z'
  const durationMinutes = Math.max(1, Math.round((end.getTime() - start.getTime()) / 60000))
  const duration = formatDuration(durationMinutes)
  return `DTSTART:${dtStart}\nDURATION:${duration}\nRRULE:FREQ=DAILY;COUNT=1`
}

function buildFullDayRrule(date: string, timeZone: string): string | null {
  const bounds = zonedDayBounds(date, timeZone)
  if (!bounds) return null
  return buildAvailabilityRrule(bounds.start, bounds.end)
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
    unavailabilityReasonEntryId: record.unavailabilityReasonEntryId ?? null,
    unavailabilityReasonValue: record.unavailabilityReasonValue ?? null,
    deletedAt: record.deletedAt ?? null,
  }
}

async function loadDateSpecificSnapshots(
  em: EntityManager,
  params: {
    tenantId: string
    organizationId: string
    subjectType: PlannerAvailabilitySubjectType
    subjectId: string
    dates: Set<string>
  }
): Promise<AvailabilityRuleSnapshot[]> {
  if (!params.dates.size) return []
  const existing = await em.find(PlannerAvailabilityRule, {
    tenantId: params.tenantId,
    organizationId: params.organizationId,
    subjectType: params.subjectType,
    subjectId: params.subjectId,
    deletedAt: null,
  })
  return existing
    .filter((rule) => {
      const window = parseAvailabilityRuleWindow(rule)
      if (window.repeat !== 'once') return false
      return params.dates.has(zonedDateKey(window.startAt, rule.timezone))
    })
    .map(toAvailabilityRuleSnapshot)
}

async function restoreAvailabilityRuleFromSnapshot(em: EntityManager, snapshot: AvailabilityRuleSnapshot): Promise<void> {
  let record = await em.findOne(PlannerAvailabilityRule, { id: snapshot.id })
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
      unavailabilityReasonEntryId: snapshot.unavailabilityReasonEntryId ?? null,
      unavailabilityReasonValue: snapshot.unavailabilityReasonValue ?? null,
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
    record.unavailabilityReasonEntryId = snapshot.unavailabilityReasonEntryId ?? null
    record.unavailabilityReasonValue = snapshot.unavailabilityReasonValue ?? null
    record.deletedAt = snapshot.deletedAt ?? null
  }
}

const replaceDateSpecificAvailabilityCommand: CommandHandler<PlannerAvailabilityDateSpecificReplaceInput, { ok: true }> = {
  id: 'planner.availability.date-specific.replace',
  async prepare(input, ctx) {
    const parsed = await parseDateSpecificReplaceInput(input)
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)
    const { dates } = await resolveBoundedReplacement(parsed)
    const em = (ctx.container.resolve('em') as EntityManager)
    const before = await loadDateSpecificSnapshots(em, {
      tenantId: parsed.tenantId,
      organizationId: parsed.organizationId,
      subjectType: parsed.subjectType,
      subjectId: parsed.subjectId,
      dates,
    })
    return { before }
  },
  async execute(input, ctx) {
    const parsed = await parseDateSpecificReplaceInput(input)
    warnOnUnresolvableTimeZone(parsed.timezone, 'planner.availability.date-specific.replace')
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)
    const { dates, kind } = await resolveBoundedReplacement(parsed)
    const windows = parsed.windows
    const isAvailable = kind !== 'unavailability'
    const note = typeof parsed.note === 'string' && parsed.note.trim().length ? parsed.note.trim() : null
    const unavailabilityReasonEntryId = isAvailable ? null : parsed.unavailabilityReasonEntryId ?? null
    const unavailabilityReasonValue = isAvailable ? null : parsed.unavailabilityReasonValue ?? null
    const now = new Date()
    const ranges = isAvailable
      ? Array.from(dates).flatMap((date) => windows.map((window) => ({
        start: toDateForDay(date, window.start, parsed.timezone),
        end: toDateForDay(date, window.end, parsed.timezone),
      })))
      : []
    const validRanges = ranges.filter((range): range is { start: Date; end: Date } => range.start !== null && range.end !== null && range.start < range.end)
    if (validRanges.length !== ranges.length) {
      const { translate } = await resolveTranslations()
      throw badRequest(translate('planner.availability.errors.invalidWindow', 'Window times must be between 00:00 and 23:59, with the end after the start.'))
    }

    const em = (ctx.container.resolve('em') as EntityManager).fork()
    await em.transactional(async (trx) => {
      if (dates.size) {
        const existing = await trx.find(PlannerAvailabilityRule, {
          tenantId: parsed.tenantId,
          organizationId: parsed.organizationId,
          subjectType: parsed.subjectType,
          subjectId: parsed.subjectId,
          deletedAt: null,
        })
        const toDelete = existing.filter((rule) => {
          const window = parseAvailabilityRuleWindow(rule)
          if (window.repeat !== 'once') return false
          return dates.has(zonedDateKey(window.startAt, rule.timezone))
        })
        enforceCommandOptimisticLock({
          resourceKind: AVAILABILITY_RULE_RESOURCE_KIND,
          resourceId: `${parsed.subjectType}:${parsed.subjectId}`,
          current: resolveAggregateLockVersion(toDelete),
          request: ctx.request ?? null,
        })
        toDelete.forEach((rule) => {
          rule.deletedAt = now
          rule.updatedAt = now
        })
        if (toDelete.length) {
          trx.persist(toDelete)
        }
      }

      if (!dates.size) return

      if (!isAvailable) {
        dates.forEach((date) => {
          const rrule = buildFullDayRrule(date, parsed.timezone)
          if (!rrule) return
          const record = trx.create(PlannerAvailabilityRule, {
            tenantId: parsed.tenantId,
            organizationId: parsed.organizationId,
            subjectType: parsed.subjectType,
            subjectId: parsed.subjectId,
            timezone: parsed.timezone,
            rrule,
            exdates: [],
            kind: 'unavailability',
            note,
            unavailabilityReasonEntryId,
            unavailabilityReasonValue,
            createdAt: now,
            updatedAt: now,
          })
          trx.persist(record)
        })
      } else {
        validRanges.forEach(({ start, end }) => {
          const rrule = buildAvailabilityRrule(start, end)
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
            unavailabilityReasonEntryId: null,
            unavailabilityReasonValue: null,
            createdAt: now,
            updatedAt: now,
          })
          trx.persist(record)
        })
      }

      await trx.flush()
    })
    return { ok: true }
  },
  buildLog: async ({ input, snapshots, ctx }) => {
    const parsed = plannerAvailabilityDateSpecificReplaceSchema.parse(input)
    const dates = resolveDateSet(parsed)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const after = await loadDateSpecificSnapshots(em, {
      tenantId: parsed.tenantId,
      organizationId: parsed.organizationId,
      subjectType: parsed.subjectType,
      subjectId: parsed.subjectId,
      dates,
    })
    const before = (snapshots.before as AvailabilityRuleSnapshot[] | undefined) ?? []
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('planner.audit.availability.dateSpecific.replace', 'Replace date-specific availability'),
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
        } satisfies DateSpecificUndoPayload,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<DateSpecificUndoPayload>(logEntry)
    const before = payload?.before ?? []
    const after = payload?.after ?? []
    if (!before.length && !after.length) return

    const em = (ctx.container.resolve('em') as EntityManager).fork()
    await em.transactional(async (trx) => {
      if (after.length) {
        const ids = after.map((rule) => rule.id)
        const records = await trx.find(PlannerAvailabilityRule, { id: { $in: ids } })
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

async function throwReplacementLimitError(): Promise<never> {
  const { translate } = await resolveTranslations()
  throw badRequest(translate(
    'planner.availability.errors.dateSpecificReplacementLimit',
    'Replace availability in smaller batches of up to {{dates}} dates, {{windows}} windows per day, and {{rules}} rules.',
    {
      dates: PLANNER_DATE_SPECIFIC_MAX_DATES,
      windows: PLANNER_DATE_SPECIFIC_MAX_WINDOWS,
      rules: PLANNER_DATE_SPECIFIC_MAX_RULES,
    },
  ))
}

async function parseDateSpecificReplaceInput(input: unknown): Promise<PlannerAvailabilityDateSpecificReplaceInput> {
  const result = plannerAvailabilityDateSpecificReplaceSchema.safeParse(input)
  if (!result.success) {
    if (isDateSpecificReplacementLimitError(result.error)) {
      await throwReplacementLimitError()
    }
    throw result.error
  }
  return result.data
}

async function resolveBoundedReplacement(input: PlannerAvailabilityDateSpecificReplaceInput) {
  const dates = resolveDateSet(input)
  const kind = input.kind ?? (input.isAvailable === false ? 'unavailability' : 'availability')
  const ruleCount = dates.size * (kind === 'unavailability' ? 1 : input.windows.length)
  if (
    dates.size > PLANNER_DATE_SPECIFIC_MAX_DATES
    || input.windows.length > PLANNER_DATE_SPECIFIC_MAX_WINDOWS
    || ruleCount > PLANNER_DATE_SPECIFIC_MAX_RULES
  ) {
    await throwReplacementLimitError()
  }
  return { dates, kind }
}

function resolveDateSet(input: PlannerAvailabilityDateSpecificReplaceInput): Set<string> {
  const dates = Array.isArray(input.dates) ? input.dates.filter((value) => typeof value === 'string' && value.length > 0) : []
  if (dates.length) return new Set(dates)
  if (typeof input.date === 'string' && input.date.length > 0) return new Set([input.date])
  return new Set()
}

registerCommand(replaceDateSpecificAvailabilityCommand)
