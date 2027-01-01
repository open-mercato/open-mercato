import type { CommandHandler } from '@open-mercato/shared/lib/commands'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import { reanchorRule } from '../lib/availabilitySchedule'
import { enforceCommandOptimisticLockWithGuards } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { checkedScope, emitRuleChanges, findSubjectRules } from './ruleChanges'
import { LockMode, type EntityManager } from '@mikro-orm/postgresql'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { buildChanges, emitCrudSideEffects, emitCrudUndoSideEffects, parseWithCustomFields, setCustomFieldsIfAny } from '@open-mercato/shared/lib/commands/helpers'
import { buildCustomFieldResetMap, diffCustomFieldChanges, loadCustomFieldSnapshot, type CustomFieldSnapshot } from '@open-mercato/shared/lib/commands/customFieldSnapshots'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import type { CrudIndexerConfig } from '@open-mercato/shared/lib/crud/types'
import { PlannerAvailabilityRuleSet, PlannerAvailabilityRule } from '../data/entities'
import {
  plannerAvailabilityRuleSetCreateSchema,
  plannerAvailabilityRuleSetUpdateSchema,
  type PlannerAvailabilityRuleSetCreateInput,
  type PlannerAvailabilityRuleSetUpdateInput,
} from '../data/validators'
import { plannerAvailabilityRuleSetCrudEvents } from '../lib/crud'
import { warnOnUnresolvableTimeZone } from '../lib/availabilityTimezone'
import { makeCreateRedo, resolveRedoSnapshot } from '@open-mercato/shared/lib/commands/redo'
import {
  applyScopeToWhere,
  commandActorScope,
  ensureOrganizationScope,
  ensureTenantScope,
  explicitPlannerCommandScope,
  extractUndoPayload,
  scopeForDecryption,
  type PlannerCommandScope,
} from './shared'
import { E } from '#generated/entities.ids.generated'

const availabilityRuleSetCrudIndexer: CrudIndexerConfig<PlannerAvailabilityRuleSet> = {
  entityType: E.planner.planner_availability_rule_set,
}

type AvailabilityRuleSetSnapshot = {
  id: string
  tenantId: string
  organizationId: string
  name: string
  description: string | null
  timezone: string
  deletedAt: string | null
  custom?: CustomFieldSnapshot
}

type AvailabilityRuleSetUndoPayload = {
  before?: AvailabilityRuleSetSnapshot | null
  after?: AvailabilityRuleSetSnapshot | null
}

async function loadAvailabilityRuleSetSnapshot(
  em: EntityManager,
  id: string,
  scope: PlannerCommandScope,
): Promise<AvailabilityRuleSetSnapshot | null> {
  const ruleSet = await findOneWithDecryption(
    em,
    PlannerAvailabilityRuleSet,
    applyScopeToWhere<PlannerAvailabilityRuleSet>({ id }, scope),
    undefined,
    scopeForDecryption(scope),
  )
  if (!ruleSet) return null
  const custom = await loadCustomFieldSnapshot(em, {
    entityId: E.planner.planner_availability_rule_set,
    recordId: ruleSet.id,
    tenantId: ruleSet.tenantId,
    organizationId: ruleSet.organizationId,
  })
  return {
    id: ruleSet.id,
    tenantId: ruleSet.tenantId,
    organizationId: ruleSet.organizationId,
    name: ruleSet.name,
    description: ruleSet.description ?? null,
    timezone: ruleSet.timezone,
    deletedAt: ruleSet.deletedAt ? ruleSet.deletedAt.toISOString() : null,
    custom,
  }
}

const createAvailabilityRuleSetRedo = makeCreateRedo<PlannerAvailabilityRuleSet, AvailabilityRuleSetSnapshot, PlannerAvailabilityRuleSetCreateInput, { ruleSetId: string }>({
  entityClass: PlannerAvailabilityRuleSet,
  getSnapshotId: (snapshot) => snapshot.id,
  findRow: async ({ em, ctx, id, snapshot }) => {
    const scope = checkedScope(ctx, snapshot)
    return findOneWithDecryption(em, PlannerAvailabilityRuleSet, { id, ...scope }, undefined, scope)
  },
  afterRestore: async ({ ctx, entity, snapshot }) => {
    if (!snapshot.custom) return
    await setCustomFieldsIfAny({
      dataEngine: ctx.container.resolve<DataEngine>('dataEngine'),
      entityId: E.planner.planner_availability_rule_set,
      recordId: entity.id,
      tenantId: entity.tenantId,
      organizationId: entity.organizationId,
      values: buildCustomFieldResetMap(snapshot.custom, undefined),
    })
  },
  seedFromSnapshot: (snapshot) => ({
    id: snapshot.id,
    tenantId: snapshot.tenantId,
    organizationId: snapshot.organizationId,
    name: snapshot.name,
    description: snapshot.description ?? null,
    timezone: snapshot.timezone,
    createdAt: new Date(),
    updatedAt: new Date(),
    deletedAt: null,
  }),
  buildResult: (entity) => ({ ruleSetId: entity.id }),
  events: plannerAvailabilityRuleSetCrudEvents,
  indexer: availabilityRuleSetCrudIndexer,
})

const createAvailabilityRuleSetCommand: CommandHandler<PlannerAvailabilityRuleSetCreateInput, { ruleSetId: string }> = {
  id: 'planner.availability-rule-sets.create',
  replayAuthorization: {
    features: ['planner.manage_availability'],
  },
  async execute(input, ctx) {
    const { parsed, custom } = parseWithCustomFields(plannerAvailabilityRuleSetCreateSchema, input)
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)
    warnOnUnresolvableTimeZone(parsed.timezone, 'planner.availability-rule-sets.create')

    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const now = new Date()
    const record = em.create(PlannerAvailabilityRuleSet, {
      tenantId: parsed.tenantId,
      organizationId: parsed.organizationId,
      name: parsed.name,
      description: parsed.description ?? null,
      timezone: parsed.timezone,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    })
    em.persist(record)
    await em.flush()
    const dataEngine = (ctx.container.resolve('dataEngine') as DataEngine)
    await setCustomFieldsIfAny({
      dataEngine,
      entityId: E.planner.planner_availability_rule_set,
      recordId: record.id,
      tenantId: record.tenantId,
      organizationId: record.organizationId,
      values: custom,
    })
    await emitCrudSideEffects({
      dataEngine,
      action: 'created',
      entity: record,
      identifiers: {
        id: record.id,
        organizationId: record.organizationId,
        tenantId: record.tenantId,
      },
      events: plannerAvailabilityRuleSetCrudEvents,
      indexer: availabilityRuleSetCrudIndexer,
    })
    return { ruleSetId: record.id }
  },
  captureAfter: async (input, result, ctx) => {
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const snapshot = await loadAvailabilityRuleSetSnapshot(
      em,
      result.ruleSetId,
      explicitPlannerCommandScope(input.tenantId, input.organizationId),
    )
    if (!snapshot) return null
    return snapshot
  },
  buildLog: async ({ input, result, ctx }) => {
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const snapshot = await loadAvailabilityRuleSetSnapshot(
      em,
      result.ruleSetId,
      explicitPlannerCommandScope(input.tenantId, input.organizationId),
    )
    if (!snapshot) return null
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('planner.audit.availabilityRuleSets.create', 'Create availability schedule'),
      resourceKind: 'planner.availabilityRuleSet',
      resourceId: snapshot.id,
      tenantId: snapshot.tenantId,
      organizationId: snapshot.organizationId,
      snapshotAfter: snapshot,
      payload: {
        undo: {
          after: snapshot,
        } satisfies AvailabilityRuleSetUndoPayload,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<AvailabilityRuleSetUndoPayload>(logEntry)
    const after = payload?.after
    if (!after) return
    const scope = checkedScope(ctx, after)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const ruleSet = await findOneWithDecryption(em, PlannerAvailabilityRuleSet, { id: after.id, ...scope }, undefined, scope)
    if (ruleSet) {
      ruleSet.deletedAt = new Date()
      ruleSet.updatedAt = new Date()
      await em.flush()

      const dataEngine = (ctx.container.resolve('dataEngine') as DataEngine)
      await emitCrudUndoSideEffects({
        dataEngine,
        action: 'deleted',
        entity: ruleSet,
        identifiers: {
          id: ruleSet.id,
          organizationId: ruleSet.organizationId,
          tenantId: ruleSet.tenantId,
        },
        events: plannerAvailabilityRuleSetCrudEvents,
      indexer: availabilityRuleSetCrudIndexer,
      })
    }
  },
  redo: async (params) => {
    const after = resolveRedoSnapshot<AvailabilityRuleSetSnapshot>(params.logEntry)
    if (after) {
      ensureTenantScope(params.ctx, after.tenantId)
      ensureOrganizationScope(params.ctx, after.organizationId)
    } else {
      if (params.logEntry?.tenantId) ensureTenantScope(params.ctx, params.logEntry.tenantId)
      if (params.logEntry?.organizationId) ensureOrganizationScope(params.ctx, params.logEntry.organizationId)
    }
    return createAvailabilityRuleSetRedo(params)
  },
}

const updateAvailabilityRuleSetCommand: CommandHandler<PlannerAvailabilityRuleSetUpdateInput, { ruleSetId: string }> = {
  id: 'planner.availability-rule-sets.update',
  replayAuthorization: {
    features: ['planner.manage_availability'],
  },
  async prepare(input, ctx) {
    const { parsed } = parseWithCustomFields(plannerAvailabilityRuleSetUpdateSchema, input)
    const em = (ctx.container.resolve('em') as EntityManager)
    const snapshot = await loadAvailabilityRuleSetSnapshot(em, parsed.id, commandActorScope(ctx))
    if (!snapshot) return {}
    return { before: snapshot }
  },
  async execute(input, ctx) {
    const { parsed, custom } = parseWithCustomFields(plannerAvailabilityRuleSetUpdateSchema, input)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const scope = commandActorScope(ctx)
    const { record, children } = await em.transactional(async (trx) => {
      const record = await findOneWithDecryption(
        trx, PlannerAvailabilityRuleSet,
        applyScopeToWhere<PlannerAvailabilityRuleSet>({ id: parsed.id, deletedAt: null }, scope),
        { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true }, scopeForDecryption(scope),
      )
      if (!record) throw new CrudHttpError(404, { error: 'Planner availability rule set not found.' })
      const owner = checkedScope(ctx, record)
      await enforceCommandOptimisticLockWithGuards(ctx.container, {
        resourceKind: 'planner.availability.rule.set', resourceId: record.id,
        current: record.updatedAt, request: ctx.request,
      })
      const children = parsed.timezone && parsed.timezone !== record.timezone
        ? await findSubjectRules(trx, { ...owner, subjectType: 'ruleset', subjectId: record.id }) : []
      if (parsed.name !== undefined) record.name = parsed.name
      if (parsed.description !== undefined) record.description = parsed.description ?? null
      if (parsed.timezone !== undefined) {
        warnOnUnresolvableTimeZone(parsed.timezone, 'planner.availability-rule-sets.update')
        for (const child of children) {
          child.rrule = reanchorRule(child, parsed.timezone)
          child.timezone = parsed.timezone
        }
        record.timezone = parsed.timezone
      }
      record.updatedAt = new Date()
      await trx.flush()
      return { record, children }
    })
    await emitRuleChanges(ctx, { updated: children })
    const dataEngine = (ctx.container.resolve('dataEngine') as DataEngine)
    await setCustomFieldsIfAny({
      dataEngine,
      entityId: E.planner.planner_availability_rule_set,
      recordId: record.id,
      tenantId: record.tenantId,
      organizationId: record.organizationId,
      values: custom,
    })
    await emitCrudSideEffects({
      dataEngine,
      action: 'updated',
      entity: record,
      identifiers: {
        id: record.id,
        organizationId: record.organizationId,
        tenantId: record.tenantId,
      },
      events: plannerAvailabilityRuleSetCrudEvents,
      indexer: availabilityRuleSetCrudIndexer,
    })
    return { ruleSetId: record.id }
  },
  buildLog: async ({ snapshots, ctx }) => {
    const before = snapshots.before as AvailabilityRuleSetSnapshot | undefined
    if (!before) return null
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const after = await loadAvailabilityRuleSetSnapshot(
      em,
      before.id,
      explicitPlannerCommandScope(before.tenantId, before.organizationId),
    )
    if (!after) return null
    const changes = buildChanges(before as unknown as Record<string, unknown>, after as unknown as Record<string, unknown>, [
      'name',
      'description',
      'timezone',
      'deletedAt',
    ])
    const customChanges = diffCustomFieldChanges(before.custom, after.custom)
    if (Object.keys(customChanges).length) {
      changes.customFields = { from: before.custom ?? null, to: after.custom ?? null }
    }
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('planner.audit.availabilityRuleSets.update', 'Update availability schedule'),
      resourceKind: 'planner.availabilityRuleSet',
      resourceId: before.id,
      tenantId: before.tenantId,
      organizationId: before.organizationId,
      snapshotBefore: before,
      snapshotAfter: after,
      changes,
      payload: {
        undo: {
          before,
          after,
        } satisfies AvailabilityRuleSetUndoPayload,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<AvailabilityRuleSetUndoPayload>(logEntry)
    const before = payload?.before ?? (logEntry?.snapshotBefore as AvailabilityRuleSetSnapshot | null | undefined)
    if (!before) return
    const scope = checkedScope(ctx, before)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const ruleSet = await findOneWithDecryption(em, PlannerAvailabilityRuleSet, { id: before.id, ...scope }, undefined, scope)
    if (!ruleSet) return
    const children = before.timezone !== ruleSet.timezone
      ? await findSubjectRules(em, { ...scope, subjectType: 'ruleset', subjectId: ruleSet.id }) : []
    for (const child of children) {
      child.rrule = reanchorRule(child, before.timezone)
      child.timezone = before.timezone
    }
    ruleSet.name = before.name
    ruleSet.description = before.description ?? null
    ruleSet.timezone = before.timezone
    ruleSet.deletedAt = before.deletedAt ? new Date(before.deletedAt) : null
    ruleSet.updatedAt = new Date()
    await em.flush()

    const dataEngine = (ctx.container.resolve('dataEngine') as DataEngine)
    await emitRuleChanges(ctx, { updated: children }, true)
    const afterSnapshot = payload?.after ?? (logEntry?.snapshotAfter as AvailabilityRuleSetSnapshot | null | undefined)
    if (before.custom || afterSnapshot?.custom) {
      const reset = buildCustomFieldResetMap(before.custom, afterSnapshot?.custom)
      await setCustomFieldsIfAny({
        dataEngine,
        entityId: E.planner.planner_availability_rule_set,
        recordId: ruleSet.id,
        tenantId: ruleSet.tenantId,
        organizationId: ruleSet.organizationId,
        values: reset,
      })
    }

    await emitCrudUndoSideEffects({
      dataEngine,
      action: 'updated',
      entity: ruleSet,
      identifiers: {
        id: ruleSet.id,
        organizationId: ruleSet.organizationId,
        tenantId: ruleSet.tenantId,
      },
      events: plannerAvailabilityRuleSetCrudEvents,
      indexer: availabilityRuleSetCrudIndexer,
    })
  },
}

const deleteAvailabilityRuleSetCommand: CommandHandler<{ id?: string }, { ruleSetId: string }> = {
  id: 'planner.availability-rule-sets.delete',
  replayAuthorization: {
    features: ['planner.manage_availability'],
  },
  async prepare(input, ctx) {
    const id = input?.id
    if (!id) throw new CrudHttpError(400, { error: 'Availability rule set id is required.' })
    const em = (ctx.container.resolve('em') as EntityManager)
    const snapshot = await loadAvailabilityRuleSetSnapshot(em, id, commandActorScope(ctx))
    if (!snapshot) return {}
    return { before: snapshot }
  },
  async execute(input, ctx) {
    const id = input?.id
    if (!id) throw new CrudHttpError(400, { error: 'Availability rule set id is required.' })
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const scope = commandActorScope(ctx)
    const { record, children } = await em.transactional(async (trx) => {
      const record = await findOneWithDecryption(
        trx, PlannerAvailabilityRuleSet,
        applyScopeToWhere<PlannerAvailabilityRuleSet>({ id, deletedAt: null }, scope),
        { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true }, scopeForDecryption(scope),
      )
      if (!record) throw new CrudHttpError(404, { error: 'Planner availability rule set not found.' })
      const owner = checkedScope(ctx, record)
      await enforceCommandOptimisticLockWithGuards(ctx.container, {
        resourceKind: 'planner.availability.rule.set', resourceId: record.id,
        current: record.updatedAt, request: ctx.request,
      })
      const children = await findSubjectRules(trx, { ...owner, subjectType: 'ruleset', subjectId: record.id })
      const deletedAt = new Date()
      for (const row of [record, ...children]) {
        row.deletedAt = deletedAt
        row.updatedAt = deletedAt
      }
      await trx.flush()
      return { record, children }
    })
    await emitRuleChanges(ctx, { deleted: children })

    const dataEngine = (ctx.container.resolve('dataEngine') as DataEngine)
    await emitCrudSideEffects({
      dataEngine,
      action: 'deleted',
      entity: record,
      identifiers: {
        id: record.id,
        organizationId: record.organizationId,
        tenantId: record.tenantId,
      },
      events: plannerAvailabilityRuleSetCrudEvents,
      indexer: availabilityRuleSetCrudIndexer,
    })
    return { ruleSetId: record.id }
  },
  buildLog: async ({ snapshots }) => {
    const before = snapshots.before as AvailabilityRuleSetSnapshot | undefined
    if (!before) return null
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('planner.audit.availabilityRuleSets.delete', 'Delete availability schedule'),
      resourceKind: 'planner.availabilityRuleSet',
      resourceId: before.id,
      tenantId: before.tenantId,
      organizationId: before.organizationId,
      snapshotBefore: before,
      payload: {
        undo: {
          before,
        } satisfies AvailabilityRuleSetUndoPayload,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<AvailabilityRuleSetUndoPayload>(logEntry)
    const before = payload?.before ?? (logEntry?.snapshotBefore as AvailabilityRuleSetSnapshot | null | undefined)
    if (!before) return
    const scope = checkedScope(ctx, before)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    let ruleSet = await findOneWithDecryption(em, PlannerAvailabilityRuleSet, { id: before.id, ...scope }, undefined, scope)
    // Only rows retired by this parent deletion are eligible for restoration.
    const children = ruleSet?.deletedAt ? await findWithDecryption(em, PlannerAvailabilityRule, {
      ...scope, subjectType: 'ruleset', subjectId: before.id, deletedAt: ruleSet.deletedAt,
    }, undefined, scope) : []
    for (const rule of children) rule.deletedAt = null
    if (!ruleSet) {
      ruleSet = em.create(PlannerAvailabilityRuleSet, {
        id: before.id,
        tenantId: before.tenantId,
        organizationId: before.organizationId,
        name: before.name,
        description: before.description ?? null,
        timezone: before.timezone,
        deletedAt: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      em.persist(ruleSet)
    } else {
      ruleSet.name = before.name
      ruleSet.description = before.description ?? null
      ruleSet.timezone = before.timezone
      ruleSet.deletedAt = null
      ruleSet.updatedAt = new Date()
    }
    await em.flush()

    const dataEngine = (ctx.container.resolve('dataEngine') as DataEngine)
    if (before.custom) {
      const reset = buildCustomFieldResetMap(before.custom, undefined)
      await setCustomFieldsIfAny({
        dataEngine,
        entityId: E.planner.planner_availability_rule_set,
        recordId: ruleSet.id,
        tenantId: ruleSet.tenantId,
        organizationId: ruleSet.organizationId,
        values: reset,
      })
    }

    await emitRuleChanges(ctx, { created: children }, true)
    await emitCrudUndoSideEffects({
      dataEngine,
      action: 'created',
      entity: ruleSet,
      identifiers: {
        id: ruleSet.id,
        organizationId: ruleSet.organizationId,
        tenantId: ruleSet.tenantId,
      },
      events: plannerAvailabilityRuleSetCrudEvents,
      indexer: availabilityRuleSetCrudIndexer,
    })
  },
}

registerCommand(createAvailabilityRuleSetCommand)
registerCommand(updateAvailabilityRuleSetCommand)
registerCommand(deleteAvailabilityRuleSetCommand)
