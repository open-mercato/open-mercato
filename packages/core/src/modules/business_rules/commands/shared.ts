import { createHash } from 'node:crypto'
import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandHandler, CommandRuntimeContext, CommandUndoLogEntry } from '@open-mercato/shared/lib/commands/types'
import { emitCrudSideEffects, emitCrudUndoSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import { extractUndoPayload, type UndoPayload } from '@open-mercato/shared/lib/commands/undo'
import { conflict, forbidden, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { enforceCommandOptimisticLockWithGuards } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import { deferAfterTransactionCommit } from '@open-mercato/shared/lib/db/afterCommit'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { isRecord } from '@open-mercato/shared/lib/utils'
import type { RbacService } from '../../auth/services/rbacService'
import type { BusinessRule, RuleSet, RuleSetMember } from '../data/entities'
import { invalidateBusinessRuleDiscoveryCache, resolveBusinessRuleDiscoveryCache } from '../lib/rule-engine'
import { canonicalJson } from './rule-validation'

type Entity = 'rule' | 'rule_set' | 'rule_set_member'
type Snapshot = Record<string, unknown> & { id: string }
type Change = { id: string }
type History = UndoPayload<Snapshot> & { updatedAt?: string; expectedState?: string; beforeState?: string }

type Write = (state: WriteContext, input: Record<string, unknown>, restoreId?: string) => Promise<Change>
type Reverse = (state: WriteContext, saved: Snapshot) => Promise<unknown>

const history = new WeakMap<Change, History>()

function scopeFor(ctx: CommandRuntimeContext) {
  const tenantId = ctx.organizationScope?.tenantId ?? ctx.auth?.tenantId
  const organizationId = ctx.selectedOrganizationId ?? ctx.organizationScope?.selectedId ?? ctx.auth?.orgId
  if (!tenantId || !organizationId || !ctx.auth?.sub) throw forbidden()
  if (ctx.auth.tenantId && tenantId !== ctx.auth.tenantId) throw forbidden()
  if (ctx.organizationScope?.selectionRejected) throw forbidden()
  for (const ids of [ctx.organizationIds, ctx.organizationScope?.allowedIds, ctx.organizationScope?.filterIds]) {
    if (ids && !ids.includes(organizationId)) throw forbidden()
  }
  return { tenantId, organizationId }
}

async function writeContext(ctx: CommandRuntimeContext) {
  const scope = scopeFor(ctx)
  const { t } = await resolveTranslations()
  const em = ctx.transactionalEm ?? ctx.container.resolve<EntityManager>('em')
  const lock = ctx.transactionalEm ? { lockMode: LockMode.PESSIMISTIC_WRITE } : undefined
  return { ctx, em, scope, lock, t, actor: ctx.auth!.sub }
}

export type WriteContext = Awaited<ReturnType<typeof writeContext>> & {
  saved?: ReturnType<typeof readHistory>
  expectedMember?: Snapshot
  expectedConfiguration?: string
  beforeState?: string
}

function readHistory(log: CommandUndoLogEntry, t: Awaited<ReturnType<typeof resolveTranslations>>['t']) {
  const payload = extractUndoPayload<History>(log, {
    datePaths: ['before.effectiveFrom', 'before.effectiveTo'],
  })
  const saved = payload?.before ?? payload?.after
  if (!saved || saved.id !== log.resourceId) throw conflict(t('business_rules.errors.undoConflict'))
  return {
    snapshot: saved, updatedAt: payload?.updatedAt, expectedState: payload?.expectedState,
    beforeState: payload?.beforeState, after: payload?.after,
  }
}

async function assertReplayAccess(
  ctx: CommandRuntimeContext,
  logEntry: CommandUndoLogEntry,
  manageFeature: string,
  explicitEm?: EntityManager,
): Promise<void> {
  const scope = scopeFor(ctx)
  if (scope.tenantId !== logEntry.tenantId || scope.organizationId !== logEntry.organizationId) throw forbidden()
  const rbac = ctx.container.resolve<RbacService>('rbacService')
  const em = explicitEm ?? ctx.transactionalEm ?? (() => {
    try {
      return ctx.container.resolve<EntityManager>('em')
    } catch {
      return undefined
    }
  })()
  const allowed = em && typeof rbac.userHasAllFeaturesWithEntityManager === 'function'
    ? await rbac.userHasAllFeaturesWithEntityManager(em, ctx.auth!.sub, [manageFeature], scope)
    : await rbac.userHasAllFeatures(ctx.auth!.sub, [manageFeature], scope)
  if (!allowed) throw forbidden()
}

export function writeHandlers(
  entity: Entity,
  action: 'create' | 'update' | 'delete' | 'add' | 'remove',
  write: Write,
  reverse: Reverse,
): Omit<CommandHandler<unknown, Change>, 'id'> {
  const resourceKind = `business_rules.${entity}`
  const create = action === 'create' || action === 'add'
  const manageFeature = entity === 'rule' ? 'business_rules.manage' : 'business_rules.manage_sets'
  return {
    atomicWrite: true,
    atomicReplay: true,
    isUndoable: true,
    replayAuthorization: {
      features: [manageFeature],
      canReplay: async ({ ctx, logEntry, em }) => {
        try {
          await assertReplayAccess(ctx, logEntry, manageFeature, em as EntityManager | undefined)
          return true
        } catch (err) {
          if (isCrudHttpError(err)) return false
          throw err
        }
      },
    },
    async execute(input, ctx) {
      if (!isRecord(input)) throw forbidden()
      const state = await writeContext(ctx)
      await ctx.beforeTransactionalWrite?.(state.em, input)
      return write(state, input)
    },
    async buildLog({ ctx, result }) {
      const undo = history.get(result)
      if (!undo) throw new Error('[internal] Missing business rule write history')
      const { t } = await resolveTranslations()
      return {
        ...scopeFor(ctx),
        actionLabel: t(`business_rules.commands.${entity}.${action}`),
        resourceKind,
        resourceId: result.id,
        payload: { undo },
        ...(create ? { redoInput: { id: result.id } } : {}),
      }
    },
    authorizeReplay: ({ ctx, logEntry }) => assertReplayAccess(ctx, logEntry, manageFeature),
    async undo({ ctx, logEntry }) {
      const state = await writeContext(ctx)
      const saved = readHistory(logEntry, state.t)
      if (entity === 'rule_set_member' && action === 'update' && !saved.after) {
        throw conflict(state.t('business_rules.errors.undoConflict'))
      }
      await reverse({
        ...state, saved, expectedMember: saved.after ?? undefined, expectedConfiguration: saved.expectedState,
      }, saved.snapshot)
    },
    async redo({ ctx, input, logEntry }) {
      const state = await writeContext(ctx)
      const { snapshot: saved, after, beforeState, expectedState } = readHistory(logEntry, state.t)
      if (!isRecord(input)) throw forbidden()
      if (!create && (input.memberId ?? input.id) !== saved.id) throw forbidden()
      if (!create && entity === 'rule_set_member' && input.ruleSetId !== saved.ruleSetId) throw forbidden()
      if (entity === 'rule_set_member' && action === 'update') {
        if (!after || after.memberId !== saved.id || after.ruleSetId !== saved.ruleSetId) throw forbidden()
        return write({ ...state, expectedMember: saved }, after)
      }
      if (entity === 'rule_set_member') {
        return create ? write(state, saved, saved.id) : write({ ...state, expectedMember: saved }, input)
      }
      // A successful undo restores the original pre-write configuration.
      // Creation undo only soft-deletes the row, leaving its configuration intact.
      const expectedConfiguration = create ? expectedState : beforeState
      if (!expectedConfiguration) throw conflict(state.t('business_rules.errors.undoConflict'))
      const replay = { ...state, expectedConfiguration }
      return create ? write(replay, saved, saved.id) : write(replay, input)
    },
  }
}

// Undo advances audit timestamps. Compare configuration, including untouched
// fields, without duplicating sensitive action payloads in the log.
function configurationHash(record: BusinessRule | RuleSet) {
  const values = 'setId' in record
    ? [record.setId, record.setName]
    : [record.ruleId, record.ruleName, record.ruleType, record.ruleCategory, record.entityType,
      record.eventType, record.conditionExpression, record.successActions, record.failureActions,
      record.priority, record.version, record.effectiveFrom, record.effectiveTo]
  // The scoped row lookup already checks the deletion state. A subsequent
  // soft-delete can have a different timestamp for the same configuration.
  return createHash('sha256').update(canonicalJson([...values, record.description, record.enabled, null])).digest('hex')
}

export function checkConfiguration(state: WriteContext, record: BusinessRule | RuleSet) {
  const current = configurationHash(record)
  const stale = state.expectedConfiguration
    ? current !== state.expectedConfiguration
    : state.saved?.updatedAt && record.updatedAt?.toISOString() !== state.saved.updatedAt
  if (stale) {
    throw conflict(state.t('business_rules.errors.undoConflict'))
  }
  state.beforeState = current
}

export async function checkVersion(state: WriteContext, entity: 'rule' | 'rule_set', record: BusinessRule | RuleSet) {
  checkConfiguration(state, record)
  await enforceCommandOptimisticLockWithGuards(state.ctx.container, {
    resourceKind: entity === 'rule' ? 'business_rules.rule' : 'business_rules.ruleSet',
    resourceId: record.id,
    current: record.updatedAt ?? null,
    request: state.ctx.request,
  })
}

export function previousFields(record: BusinessRule | RuleSet, patch: Record<string, unknown>): Snapshot {
  const before: Snapshot = { id: record.id }
  for (const key of Object.keys(patch)) {
    if (key !== 'id') before[key] = Reflect.get(record, key) ?? null
  }
  return before
}

export async function finishWrite(
  state: WriteContext,
  entity: Entity,
  action: 'created' | 'updated' | 'deleted',
  record: BusinessRule | RuleSet | RuleSetMember,
  snapshot: Snapshot = { id: record.id },
  after?: Snapshot,
): Promise<Change> {
  const { ctx, em, scope, actor } = state
  const id = record.id
  const entityType = entity === 'rule' ? 'business_rules:business_rule' : `business_rules:${entity}`
  const emit = state.saved ? emitCrudUndoSideEffects : emitCrudSideEffects
  const notify = async () => {
    await emit({
      dataEngine: ctx.container.resolve<DataEngine>('dataEngine'),
      action, entity: record, identifiers: { ...scope, id },
      actorUserId: actor, syncOrigin: ctx.syncOrigin,
      events: { module: 'business_rules', entity, persistent: true },
      indexer: { entityType, cacheAliases: [`business_rules.${entity}`] },
    })
    if (entity === 'rule') {
      const cache = resolveBusinessRuleDiscoveryCache(ctx.container.resolve)
      await invalidateBusinessRuleDiscoveryCache(cache, scope.tenantId, scope.organizationId)
    }
  }
  if (ctx.transactionalEm) await deferAfterTransactionCommit(em, notify)
  else await notify()
  const result = { id }
  if (!state.saved) {
    history.set(result, {
      ...(action === 'created' ? { after: snapshot } : { before: snapshot, after }),
      ...('updatedAt' in record ? { expectedState: configurationHash(record), beforeState: state.beforeState } : {}),
    })
  }
  return result
}
