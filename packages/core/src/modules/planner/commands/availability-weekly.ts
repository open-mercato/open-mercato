import {
  type AvailabilityRuleSnapshot, beginReplacement, emitRuleChanges, findSubjectRules,
  toAvailabilityRuleSnapshot, touchRuleSet, undoReplacement,
} from './ruleChanges'
import type { CommandHandler } from '@open-mercato/shared/lib/commands'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { EntityManager } from '@mikro-orm/postgresql'
import { parseAvailabilityRuleWindow } from '@open-mercato/core/modules/planner/lib/availabilitySchedule'
import { buildWeeklyRrule, warnOnUnresolvableTimeZone, zonedWeeklyAnchor } from '@open-mercato/core/modules/planner/lib/availabilityTimezone'
import { PlannerAvailabilityRule } from '../data/entities'
import {
  plannerAvailabilityWeeklyReplaceSchema,
  type PlannerAvailabilityWeeklyReplaceInput,
} from '../data/validators'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { badRequest } from '@open-mercato/shared/lib/crud/errors'
import type { PlannerAvailabilitySubjectType } from '../data/entities'
import { ensureOrganizationScope, ensureTenantScope, extractUndoPayload } from './shared'

const AVAILABILITY_RULE_RESOURCE_KIND = 'planner.availability.rule'
const AVAILABILITY_RULE_SET_CACHE_RESOURCE_KIND = 'planner.availability-rule-set'

type WeeklyUndoPayload = {
  before: AvailabilityRuleSnapshot[]
  after: AvailabilityRuleSnapshot[]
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
  const existing = await findSubjectRules(em, params)
  return existing
    .filter((rule) => {
      const repeat = parseAvailabilityRuleWindow(rule).repeat
      return rule.kind === 'availability' && repeat !== 'once'
    })
    .map(toAvailabilityRuleSnapshot)
}

const replaceWeeklyAvailabilityCommand: CommandHandler<PlannerAvailabilityWeeklyReplaceInput, { ok: true }> = {
  id: 'planner.availability.weekly.replace',
  async prepare(input, ctx) {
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

    const changes = await em.transactional(async (trx) => {
      const ruleSet = await beginReplacement(trx, ctx, parsed, { weekly: true })
      const existing = await findSubjectRules(trx, parsed)
      const toDelete = existing.filter((rule) =>
        rule.kind === 'availability' && parseAvailabilityRuleWindow(rule).repeat !== 'once')

      toDelete.forEach((rule) => {
        rule.deletedAt = now
        rule.updatedAt = now
      })

      if (toDelete.length) {
        trx.persist(toDelete)
      }

      const created = validAnchors.map(({ start, end }) => {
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
        return record
      })

      touchRuleSet(trx, ruleSet)
      await trx.flush()
      return { ruleSet, deleted: toDelete, created }
    })
    await emitRuleChanges(ctx, changes)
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
    await undoReplacement(ctx, before, after)
  },
}

registerCommand(replaceWeeklyAvailabilityCommand)
