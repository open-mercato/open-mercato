import { checkedScope, emitRuleChanges, toAvailabilityRuleSnapshot, type AvailabilityRuleSnapshot } from './ruleChanges'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { CommandHandler } from '@open-mercato/shared/lib/commands'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { EntityManager } from '@mikro-orm/postgresql'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { PlannerAvailabilityRule } from '../data/entities'
import {
  plannerAvailabilityRuleCreateSchema,
  plannerAvailabilityRuleUpdateSchema,
  type PlannerAvailabilityRuleCreateInput,
  type PlannerAvailabilityRuleUpdateInput,
} from '../data/validators'
import { warnOnUnresolvableTimeZone } from '../lib/availabilityTimezone'
import {
  applyScopeToWhere,
  commandActorScope,
  ensureOrganizationScope,
  ensureTenantScope,
  explicitPlannerCommandScope,
  extractUndoPayload,
  type PlannerCommandScope,
  scopeForDecryption,
} from './shared'
import { resolveRedoSnapshot } from '@open-mercato/shared/lib/commands/redo'

const AVAILABILITY_RULE_RESOURCE_KIND = 'planner.availability.rule'

type AvailabilityRuleUndoPayload = {
  before?: AvailabilityRuleSnapshot | null
  after?: AvailabilityRuleSnapshot | null
}

async function loadAvailabilityRuleSnapshot(
  em: EntityManager,
  id: string,
  scope: PlannerCommandScope,
): Promise<AvailabilityRuleSnapshot | null> {
  const record = await findOneWithDecryption(em, PlannerAvailabilityRule,
    applyScopeToWhere<PlannerAvailabilityRule>({ id }, scope), undefined, scopeForDecryption(scope))
  return record ? toAvailabilityRuleSnapshot(record) : null
}

async function restoreAvailabilityRuleFromSnapshot(em: EntityManager, snapshot: AvailabilityRuleSnapshot) {
  const { tenantId, organizationId } = snapshot
  const scope = { tenantId, organizationId }
  let record = await findOneWithDecryption(em, PlannerAvailabilityRule, { id: snapshot.id, ...scope }, undefined, scope)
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
  return record
}

const createAvailabilityRuleCommand: CommandHandler<PlannerAvailabilityRuleCreateInput, { ruleId: string }> = {
  id: 'planner.availability.create',
  async execute(input, ctx) {
    const parsed = plannerAvailabilityRuleCreateSchema.parse(input)
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)

    warnOnUnresolvableTimeZone(parsed.timezone, 'planner.availability.create')

    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const now = new Date()
    const kind = parsed.kind ?? 'availability'
    const unavailabilityReasonEntryId = kind === 'unavailability' ? parsed.unavailabilityReasonEntryId ?? null : null
    const unavailabilityReasonValue = kind === 'unavailability'
      ? (parsed.unavailabilityReasonValue ?? null)
      : null
    const record = em.create(PlannerAvailabilityRule, {
      tenantId: parsed.tenantId,
      organizationId: parsed.organizationId,
      subjectType: parsed.subjectType,
      subjectId: parsed.subjectId,
      timezone: parsed.timezone,
      rrule: parsed.rrule,
      exdates: parsed.exdates ?? [],
      kind,
      note: parsed.note ?? null,
      unavailabilityReasonEntryId,
      unavailabilityReasonValue,
      createdAt: now,
      updatedAt: now,
    })
    em.persist(record)
    await em.flush()
    await emitRuleChanges(ctx, { created: [record] })
    return { ruleId: record.id }
  },
  captureAfter: async (input, result, ctx) => {
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    return loadAvailabilityRuleSnapshot(
      em,
      result.ruleId,
      explicitPlannerCommandScope(input.tenantId, input.organizationId),
    )
  },
  buildLog: async ({ input, result, ctx, snapshots }) => {
    const snapshot = snapshots.after as AvailabilityRuleSnapshot | undefined
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('planner.audit.availability.create', 'Create availability rule'),
      resourceKind: AVAILABILITY_RULE_RESOURCE_KIND,
      resourceId: result?.ruleId ?? null,
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      snapshotAfter: snapshot ?? null,
      payload: {
        undo: {
          after: snapshot,
        } satisfies AvailabilityRuleUndoPayload,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const ruleId = logEntry?.resourceId ?? null
    if (!ruleId) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const after = extractUndoPayload<AvailabilityRuleUndoPayload>(logEntry)?.after
    const scope = after ? checkedScope(ctx, after) : scopeForDecryption(commandActorScope(ctx))
    const where = after ? { id: ruleId, tenantId: after.tenantId, organizationId: after.organizationId }
      : applyScopeToWhere<PlannerAvailabilityRule>({ id: ruleId }, commandActorScope(ctx))
    const record = await findOneWithDecryption(em, PlannerAvailabilityRule, where, undefined, scope)
    if (record) {
      checkedScope(ctx, record)
      record.deletedAt = new Date()
      await em.flush()
      await emitRuleChanges(ctx, { deleted: [record] }, true)
    }
  },
  redo: async ({ logEntry, ctx }) => {
    const after = resolveRedoSnapshot<AvailabilityRuleSnapshot>(logEntry)
    if (!after) throw new CrudHttpError(400, { error: '[internal] redo snapshot unavailable for availability rule create' })
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    checkedScope(ctx, after)
    const record = await restoreAvailabilityRuleFromSnapshot(em, { ...after, deletedAt: null })
    await em.flush()
    await emitRuleChanges(ctx, { created: [record] }, false)
    return { ruleId: after.id }
  },
}

const updateAvailabilityRuleCommand: CommandHandler<PlannerAvailabilityRuleUpdateInput, { ruleId: string }> = {
  id: 'planner.availability.update',
  async prepare(input, ctx) {
    const parsed = plannerAvailabilityRuleUpdateSchema.parse(input)
    const em = (ctx.container.resolve('em') as EntityManager)
    const snapshot = await loadAvailabilityRuleSnapshot(em, parsed.id, commandActorScope(ctx))
    return snapshot ? { before: snapshot } : {}
  },
  async execute(input, ctx) {
    const parsed = plannerAvailabilityRuleUpdateSchema.parse(input)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const scope = commandActorScope(ctx)
    const record = await findOneWithDecryption(em, PlannerAvailabilityRule,
      applyScopeToWhere<PlannerAvailabilityRule>({ id: parsed.id, deletedAt: null }, scope),
      undefined, scopeForDecryption(scope))
    if (!record) throw new CrudHttpError(404, { error: 'Planner availability rule not found.' })
    ensureTenantScope(ctx, record.tenantId)
    ensureOrganizationScope(ctx, record.organizationId)

    if (parsed.subjectType !== undefined) record.subjectType = parsed.subjectType
    if (parsed.subjectId !== undefined) record.subjectId = parsed.subjectId
    if (parsed.timezone !== undefined) {
      warnOnUnresolvableTimeZone(parsed.timezone, 'planner.availability.update')
      record.timezone = parsed.timezone
    }
    if (parsed.rrule !== undefined) record.rrule = parsed.rrule
    if (parsed.exdates !== undefined) record.exdates = parsed.exdates
    if (parsed.kind !== undefined) record.kind = parsed.kind
    if (parsed.note !== undefined) record.note = parsed.note ?? null
    const nextKind = parsed.kind ?? record.kind
    if (nextKind !== 'unavailability') {
      record.unavailabilityReasonEntryId = null
      record.unavailabilityReasonValue = null
    } else {
      if (parsed.unavailabilityReasonEntryId !== undefined) {
        record.unavailabilityReasonEntryId = parsed.unavailabilityReasonEntryId ?? null
      }
      if (parsed.unavailabilityReasonValue !== undefined) {
        record.unavailabilityReasonValue = parsed.unavailabilityReasonValue ?? null
      }
    }

    await em.flush()
    await emitRuleChanges(ctx, { updated: [record] })
    return { ruleId: record.id }
  },
  buildLog: async ({ snapshots, input, result, ctx }) => {
    const before = snapshots.before as AvailabilityRuleSnapshot | undefined
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const afterSnapshot = before
      ? await loadAvailabilityRuleSnapshot(
          em,
          before.id,
          explicitPlannerCommandScope(before.tenantId, before.organizationId),
        )
      : null
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('planner.audit.availability.update', 'Update availability rule'),
      resourceKind: AVAILABILITY_RULE_RESOURCE_KIND,
      resourceId: result?.ruleId ?? input?.id ?? null,
      tenantId: before?.tenantId ?? null,
      organizationId: before?.organizationId ?? null,
      snapshotBefore: before ?? null,
      snapshotAfter: afterSnapshot ?? null,
      payload: {
        undo: {
          before: before ?? null,
          after: afterSnapshot ?? null,
        } satisfies AvailabilityRuleUndoPayload,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<AvailabilityRuleUndoPayload>(logEntry)
    const before = payload?.before
    if (!before) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    checkedScope(ctx, before)
    const record = await restoreAvailabilityRuleFromSnapshot(em, before)
    await em.flush()
    await emitRuleChanges(ctx, { updated: [record] }, true)
  },
}

const deleteAvailabilityRuleCommand: CommandHandler<{ id?: string }, { ruleId: string }> = {
  id: 'planner.availability.delete',
  async prepare(input, ctx) {
    const id = input?.id
    if (!id) return {}
    const em = (ctx.container.resolve('em') as EntityManager)
    const snapshot = await loadAvailabilityRuleSnapshot(em, id, commandActorScope(ctx))
    return snapshot ? { before: snapshot } : {}
  },
  async execute(input, ctx) {
    const id = input?.id
    if (!id) throw new CrudHttpError(400, { error: 'Availability rule id is required.' })
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const scope = commandActorScope(ctx)
    const record = await findOneWithDecryption(em, PlannerAvailabilityRule,
      applyScopeToWhere<PlannerAvailabilityRule>({ id: id, deletedAt: null }, scope),
      undefined, scopeForDecryption(scope))
    if (!record) throw new CrudHttpError(404, { error: 'Planner availability rule not found.' })
    ensureTenantScope(ctx, record.tenantId)
    ensureOrganizationScope(ctx, record.organizationId)
    record.deletedAt = new Date()
    await em.flush()
    await emitRuleChanges(ctx, { deleted: [record] })
    return { ruleId: record.id }
  },
  buildLog: async ({ snapshots, input, result, ctx }) => {
    const before = snapshots.before as AvailabilityRuleSnapshot | undefined
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('planner.audit.availability.delete', 'Delete availability rule'),
      resourceKind: AVAILABILITY_RULE_RESOURCE_KIND,
      resourceId: result?.ruleId ?? input?.id ?? null,
      tenantId: before?.tenantId ?? null,
      organizationId: before?.organizationId ?? null,
      snapshotBefore: before ?? null,
      payload: {
        undo: {
          before: before ?? null,
        } satisfies AvailabilityRuleUndoPayload,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<AvailabilityRuleUndoPayload>(logEntry)
    const before = payload?.before
    if (!before) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    checkedScope(ctx, before)
    const record = await restoreAvailabilityRuleFromSnapshot(em, { ...before, deletedAt: null })
    await em.flush()
    await emitRuleChanges(ctx, { created: [record] }, true)
  },
}

registerCommand(createAvailabilityRuleCommand)
registerCommand(updateAvailabilityRuleCommand)
registerCommand(deleteAvailabilityRuleCommand)
