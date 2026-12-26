import { LockMode, type EntityManager } from '@mikro-orm/postgresql'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { emitCrudSideEffects, emitCrudUndoSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import { forbidden, notFound } from '@open-mercato/shared/lib/crud/errors'
import { enforceCommandOptimisticLockWithGuards, enforceRecordGoneIsConflict } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import { E } from '#generated/entities.ids.generated'
import { PlannerAvailabilityRule, PlannerAvailabilityRuleSet } from '../data/entities'
import { plannerAvailabilityRuleCrudEvents, plannerAvailabilityRuleSetCrudEvents } from '../lib/crud'
import { ensureOrganizationScope, ensureTenantScope } from './shared'

type RuleSubject = Pick<PlannerAvailabilityRule, 'tenantId' | 'organizationId' | 'subjectType' | 'subjectId'>
export type AvailabilityRuleSnapshot = Omit<PlannerAvailabilityRule, 'createdAt' | 'updatedAt'>

export function toAvailabilityRuleSnapshot(record: PlannerAvailabilityRule): AvailabilityRuleSnapshot {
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

export function checkedScope(ctx: CommandRuntimeContext, target: Pick<RuleSubject, 'tenantId' | 'organizationId'>) {
  const { tenantId, organizationId } = target
  ensureTenantScope(ctx, tenantId)
  ensureOrganizationScope(ctx, organizationId)
  return { tenantId, organizationId }
}

export function findSubjectRules(em: EntityManager, subject: RuleSubject) {
  const { tenantId, organizationId, subjectType, subjectId } = subject
  return findWithDecryption(em, PlannerAvailabilityRule, {
    tenantId, organizationId, subjectType, subjectId, deletedAt: null,
  }, undefined, { tenantId, organizationId })
}

export async function beginReplacement(
  trx: EntityManager,
  ctx: CommandRuntimeContext,
  subject: RuleSubject,
  options: { weekly?: boolean; ruleSetUpdatedAt?: string } = {},
) {
  const { tenantId, organizationId, subjectType, subjectId } = subject
  if (subjectType !== 'ruleset') {
    // Even an empty date needs a lock. A row lock on existing rules cannot serialize the first insert.
    const key = ['planner', tenantId, organizationId, subjectType, subjectId].join(':').toLowerCase()
    await trx.execute('select pg_advisory_xact_lock(hashtextextended(?, 0))', [key])
    return null
  }
  const parent = await findOneWithDecryption(trx, PlannerAvailabilityRuleSet,
    { tenantId, organizationId, id: subjectId, deletedAt: null },
    { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true }, { tenantId, organizationId })
  // Date-specific requests already use the standard header for the edited date.
  const guard = {
    resourceKind: 'planner.availability.rule.set',
    resourceId: subjectId,
    request: options.weekly ? ctx.request : null,
    expected: options.ruleSetUpdatedAt,
  }
  if (!parent) {
    enforceRecordGoneIsConflict(guard)
    throw notFound()
  }
  await enforceCommandOptimisticLockWithGuards(ctx.container, { ...guard, current: parent.updatedAt })
  return parent
}

export function touchRuleSet(trx: EntityManager, ruleSet: PlannerAvailabilityRuleSet | null) {
  if (!ruleSet) return
  ruleSet.updatedAt = new Date(Math.max(Date.now(), (ruleSet.updatedAt?.getTime() ?? 0) + 1))
  trx.persist(ruleSet)
}

export async function emitRuleChanges(
  ctx: CommandRuntimeContext,
  changes: {
    created?: PlannerAvailabilityRule[]
    updated?: PlannerAvailabilityRule[]
    deleted?: PlannerAvailabilityRule[]
    ruleSet?: PlannerAvailabilityRuleSet | null
  },
  undo = false,
) {
  const dataEngine = ctx.container.resolve<DataEngine>('dataEngine')
  const emit = undo ? emitCrudUndoSideEffects : emitCrudSideEffects
  for (const action of ['deleted', 'created', 'updated'] as const) {
    for (const entity of changes[action] ?? []) {
      const { id, organizationId, tenantId } = entity
      await emit({
        dataEngine, action, entity, identifiers: { id, organizationId, tenantId },
        events: plannerAvailabilityRuleCrudEvents,
        indexer: { entityType: E.planner.planner_availability_rule, cacheAliases: ['planner.availability'] },
      })
    }
  }
  if (changes.ruleSet) {
    const { id, organizationId, tenantId } = changes.ruleSet
    await emit({
      dataEngine, action: 'updated', entity: changes.ruleSet, identifiers: { id, organizationId, tenantId },
      events: plannerAvailabilityRuleSetCrudEvents,
      indexer: { entityType: E.planner.planner_availability_rule_set },
    })
  }
}

export async function undoReplacement(
  ctx: CommandRuntimeContext, before: AvailabilityRuleSnapshot[], after: AvailabilityRuleSnapshot[],
) {
  const subject = before[0] ?? after[0]
  if (!subject) return
  const { subjectType, subjectId } = subject
  const scope = checkedScope(ctx, subject)
  for (const snapshot of [...before, ...after]) {
    if (snapshot.tenantId !== scope.tenantId || snapshot.organizationId !== scope.organizationId
      || snapshot.subjectType !== subjectType || snapshot.subjectId !== subjectId) throw forbidden()
  }
  const em = ctx.container.resolve<EntityManager>('em').fork()
  const changes = await em.transactional(async (trx) => {
    const ruleSet = await beginReplacement(trx, ctx, subject)
    const ids = [...before, ...after].map((snapshot) => snapshot.id)
    const records = await findWithDecryption(trx, PlannerAvailabilityRule, {
      ...scope, subjectType, subjectId, id: { $in: ids },
    }, { lockMode: LockMode.PESSIMISTIC_WRITE }, scope)
    const byId = new Map(records.map((record) => [record.id, record]))
    const now = new Date()
    const deleted: PlannerAvailabilityRule[] = []
    for (const candidate of after) {
      const row = byId.get(candidate.id)
      if (!row || row.deletedAt) continue
      row.deletedAt = now
      row.updatedAt = now
      deleted.push(row)
    }
    const created = before.map((snapshot) => {
      const values = { ...snapshot, deletedAt: null, updatedAt: now }
      const existing = byId.get(snapshot.id)
      if (existing) return Object.assign(existing, values)
      const row = trx.create(PlannerAvailabilityRule, { ...values, createdAt: now })
      trx.persist(row)
      return row
    })
    touchRuleSet(trx, ruleSet)
    await trx.flush()
    return { created, deleted, ruleSet }
  })
  await emitRuleChanges(ctx, changes, true)
}
