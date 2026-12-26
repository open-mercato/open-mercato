import {
  type AvailabilityRuleSnapshot, beginReplacement, emitRuleChanges, findSubjectRules,
  toAvailabilityRuleSnapshot, touchRuleSet, undoReplacement,
} from './ruleChanges'
import type { CommandHandler } from '@open-mercato/shared/lib/commands'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { EntityManager } from '@mikro-orm/postgresql'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { badRequest } from '@open-mercato/shared/lib/crud/errors'
import { parseAvailabilityRuleWindow } from '@open-mercato/core/modules/planner/lib/availabilitySchedule'
import { formatDuration, warnOnUnresolvableTimeZone, zonedDateKey, zonedDayBounds, zonedWallTimeToInstant } from '@open-mercato/core/modules/planner/lib/availabilityTimezone'
import { PlannerAvailabilityRule } from '../data/entities'
import {
  PLANNER_DATE_SPECIFIC_MAX_DATES,
  PLANNER_DATE_SPECIFIC_MAX_RULES,
  PLANNER_DATE_SPECIFIC_MAX_WINDOWS,
  isDateSpecificReplacementLimitError,
  resolveDateSet,
  plannerAvailabilityDateSpecificReplaceSchema,
  type PlannerAvailabilityDateSpecificReplaceInput,
} from '../data/validators'
import { ensureOrganizationScope, ensureTenantScope, extractUndoPayload } from './shared'
import { enforceCommandOptimisticLockWithGuards } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import type { PlannerAvailabilitySubjectType } from '../data/entities'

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

type DateSpecificUndoPayload = {
  before: AvailabilityRuleSnapshot[]
  after: AvailabilityRuleSnapshot[]
}

function toDateForDay(dateKey: string, time: string, timeZone: string): Date | null {
  if (!dateKey) return null
  return zonedWallTimeToInstant(dateKey, time, timeZone)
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
  const existing = await findSubjectRules(em, params)
  return existing
    .filter((rule) => {
      const window = parseAvailabilityRuleWindow(rule)
      if (window.repeat !== 'once') return false
      return params.dates.has(zonedDateKey(window.startAt, rule.timezone))
    })
    .map(toAvailabilityRuleSnapshot)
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

    const rules = isAvailable
      ? validRanges.map(({ start, end }) => buildAvailabilityRrule(start, end))
      : Array.from(dates, (date) => buildFullDayRrule(date, parsed.timezone))
    if (rules.some((rrule) => !rrule)) {
      const { translate } = await resolveTranslations()
      throw badRequest(translate('planner.availability.errors.invalidWindow', 'Window times must be between 00:00 and 23:59, with the end after the start.'))
    }
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const changes = await em.transactional(async (trx) => {
      const ruleSet = await beginReplacement(trx, ctx, parsed, { ruleSetUpdatedAt: parsed.ruleSetUpdatedAt })
      const existing = await findSubjectRules(trx, parsed)
      const deleted = existing.filter((rule) => {
        const window = parseAvailabilityRuleWindow(rule)
        return window.repeat === 'once' && dates.has(zonedDateKey(window.startAt, rule.timezone))
      })
      await enforceCommandOptimisticLockWithGuards(ctx.container, {
        resourceKind: AVAILABILITY_RULE_RESOURCE_KIND,
        resourceId: parsed.subjectType + ':' + parsed.subjectId,
        current: resolveAggregateLockVersion(deleted),
        request: ctx.request ?? null,
      })
      for (const rule of deleted) {
        rule.deletedAt = now
        rule.updatedAt = now
      }
      const created = rules.filter((value): value is string => !!value).map((rrule) => {
        const record = trx.create(PlannerAvailabilityRule, {
          tenantId: parsed.tenantId,
          organizationId: parsed.organizationId,
          subjectType: parsed.subjectType,
          subjectId: parsed.subjectId,
          timezone: parsed.timezone,
          rrule,
          exdates: [],
          kind,
          note: isAvailable ? null : note,
          unavailabilityReasonEntryId,
          unavailabilityReasonValue,
          createdAt: now,
          updatedAt: now,
        })
        trx.persist(record)
        return record
      })
      touchRuleSet(trx, ruleSet)
      await trx.flush()
      return { ruleSet, deleted, created }
    })
    await emitRuleChanges(ctx, changes)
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
    await undoReplacement(ctx, before, after)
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

registerCommand(replaceDateSpecificAvailabilityCommand)
