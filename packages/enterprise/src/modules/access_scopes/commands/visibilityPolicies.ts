import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { emitCrudSideEffects, emitCrudUndoSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import { extractUndoPayload } from '@open-mercato/shared/lib/commands/undo'
import { requireTenantWideWriteAccess } from '@open-mercato/shared/lib/auth/tenantWideWriteAccess'
import { badRequest, CrudHttpError, notFound } from '@open-mercato/shared/lib/crud/errors'
import {
  enforceCommandOptimisticLockWithGuards,
  enforceRecordGoneIsConflict,
  optimisticLockConflictFromUniqueViolation,
  readOptimisticLockExpected,
} from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { concurrentCreateConflict, withUniqueViolationAs } from '../lib/uniqueConflicts'
import { isUniqueViolation } from '@open-mercato/shared/lib/db/pg-errors'
import type { CrudEventsConfig } from '@open-mercato/shared/lib/crud/types'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { AccessScopeVisibilityPolicy, type AccessScopeVisibilityRule } from '../data/entities'
import {
  accessScopeVisibilityPolicyUpdateSchema,
  type AccessScopeVisibilityPolicyUpdateInput,
} from '../data/validators'
import { getAccessScopeEntityBindings } from '../lib/registry'
import { storeVisibilityPresets } from '../lib/visibility'
import { invalidateGrantCaches } from '../services/grantAdministration'
import { findVisibilityPolicy } from '../services/visibilityPolicies'

export const ACCESS_SCOPE_VISIBILITY_POLICY_RESOURCE_KIND = 'access_scopes.visibility_policy'

export const accessScopeVisibilityPolicyCrudEvents: CrudEventsConfig = {
  module: 'access_scopes',
  entity: 'visibility_policy',
  persistent: true,
  buildPayload: (ctx) => ({
    id: ctx.identifiers.id,
    tenantId: ctx.identifiers.tenantId,
  }),
}

export type AccessScopeVisibilityPolicySnapshot = {
  id: string
  tenantId: string
  entityId: string
  readRule: AccessScopeVisibilityRule
  readIncludeTeam: boolean
  readIncludeSubordinates: boolean
  writeRule: AccessScopeVisibilityRule | null
  writeIncludeTeam: boolean | null
  writeIncludeSubordinates: boolean | null
  deleted: boolean
  updatedAt: string
}

type VisibilityPolicyUndoPayload = {
  before?: AccessScopeVisibilityPolicySnapshot | null
  after?: AccessScopeVisibilityPolicySnapshot | null
}

function toRule(value: string | null): AccessScopeVisibilityRule | null {
  if (value === null) return null
  return value === 'restricted' ? 'restricted' : 'open'
}

export function snapshotVisibilityPolicy(policy: AccessScopeVisibilityPolicy): AccessScopeVisibilityPolicySnapshot {
  return {
    id: policy.id,
    tenantId: policy.tenantId,
    entityId: policy.entityId,
    readRule: toRule(policy.readRule) ?? 'open',
    readIncludeTeam: policy.readIncludeTeam === true,
    readIncludeSubordinates: policy.readIncludeSubordinates === true,
    writeRule: toRule(policy.writeRule),
    writeIncludeTeam: policy.writeIncludeTeam ?? null,
    writeIncludeSubordinates: policy.writeIncludeSubordinates ?? null,
    deleted: policy.deletedAt !== null && policy.deletedAt !== undefined,
    updatedAt: policy.updatedAt instanceof Date ? policy.updatedAt.toISOString() : String(policy.updatedAt),
  }
}

function applySnapshot(policy: AccessScopeVisibilityPolicy, snapshot: AccessScopeVisibilityPolicySnapshot): void {
  policy.readRule = snapshot.readRule
  policy.readIncludeTeam = snapshot.readIncludeTeam
  policy.readIncludeSubordinates = snapshot.readIncludeSubordinates
  policy.writeRule = snapshot.writeRule
  policy.writeIncludeTeam = snapshot.writeIncludeTeam
  policy.writeIncludeSubordinates = snapshot.writeIncludeSubordinates
}

function forkEm(ctx: CommandRuntimeContext): EntityManager {
  return ctx.container.resolve<EntityManager>('em').fork()
}

async function requireTenantId(ctx: CommandRuntimeContext): Promise<string> {
  const tenantId = ctx.auth?.tenantId ?? null
  if (tenantId) return tenantId
  const { translate } = await resolveTranslations()
  throw badRequest(translate('access_scopes.errors.tenantRequired', 'Tenant context is required.'))
}

async function assertRelationshipBound(entityId: string): Promise<void> {
  if (getAccessScopeEntityBindings(entityId)?.relationship) return
  const { translate } = await resolveTranslations()
  throw notFound(translate('access_scopes.errors.visibilityEntityUnknown', 'This record type has no relationship rules.'))
}

async function emitPolicySideEffects(
  ctx: CommandRuntimeContext,
  policy: AccessScopeVisibilityPolicy,
  undo = false,
): Promise<void> {
  const dataEngine = ctx.container.resolve<DataEngine>('dataEngine')
  const options = {
    dataEngine,
    action: 'updated' as const,
    entity: policy,
    identifiers: { id: policy.id, tenantId: policy.tenantId, organizationId: null },
    events: accessScopeVisibilityPolicyCrudEvents,
  }
  if (undo) await emitCrudUndoSideEffects(options)
  else await emitCrudSideEffects(options)
}

async function invalidateTenant(ctx: CommandRuntimeContext, tenantId: string): Promise<void> {
  await invalidateGrantCaches(ctx.container, { tenantId, userId: null })
}

async function findAnyPolicy(em: EntityManager, id: string, tenantId: string): Promise<AccessScopeVisibilityPolicy | null> {
  return findOneWithDecryption(
    em,
    AccessScopeVisibilityPolicy,
    { id, tenantId } as FilterQuery<AccessScopeVisibilityPolicy>,
    {},
    { tenantId, organizationId: null },
  )
}

async function loadSnapshot(ctx: CommandRuntimeContext, entityId: string): Promise<AccessScopeVisibilityPolicySnapshot | null> {
  const tenantId = ctx.auth?.tenantId ?? null
  if (!tenantId) return null
  const policy = await findVisibilityPolicy(forkEm(ctx), tenantId, entityId)
  return policy ? snapshotVisibilityPolicy(policy) : null
}

const VISIBILITY_MANAGE_FEATURES = ['access_scopes.visibility.manage'] as const

async function assertVisibilityTenantWideAccess(ctx: CommandRuntimeContext, tenantId: string | null): Promise<void> {
  await requireTenantWideWriteAccess({
    container: ctx.container,
    userId: ctx.auth?.sub,
    tenantId,
    features: VISIBILITY_MANAGE_FEATURES,
    systemActor: ctx.systemActor === true,
  })
}

async function visibilityPolicyUndoConflict(): Promise<never> {
  const { translate } = await resolveTranslations()
  throw new CrudHttpError(409, {
    error: translate('access_scopes.errors.visibilityPolicyUndoConflict', 'This visibility policy changed after the action you are undoing.'),
  })
}

export type VisibilityPolicyUpdateResult = { id: string; entityId: string; updatedAt: string }

const updateVisibilityPolicyCommand: CommandHandler<AccessScopeVisibilityPolicyUpdateInput, VisibilityPolicyUpdateResult> = {
  id: 'access_scopes.visibility_policies.update',
  replayAuthorization: { features: VISIBILITY_MANAGE_FEATURES, tenantWide: true },
  async prepare(rawInput, ctx) {
    const input = accessScopeVisibilityPolicyUpdateSchema.parse(rawInput)
    const before = await loadSnapshot(ctx, input.entityId)
    return before ? { before } : {}
  },
  async execute(rawInput, ctx) {
    const input = accessScopeVisibilityPolicyUpdateSchema.parse(rawInput)
    const tenantId = await requireTenantId(ctx)
    await assertVisibilityTenantWideAccess(ctx, tenantId)
    await assertRelationshipBound(input.entityId)
    const em = forkEm(ctx)
    const stored = storeVisibilityPresets(input.readPreset, input.writePreset ?? null)
    let policy = await findVisibilityPolicy(em, tenantId, input.entityId)
    if (policy) {
      await enforceCommandOptimisticLockWithGuards(ctx.container, {
        resourceKind: ACCESS_SCOPE_VISIBILITY_POLICY_RESOURCE_KIND,
        resourceId: policy.id,
        current: policy.updatedAt,
        expected: input.updatedAt ?? null,
        request: ctx.request ?? null,
      })
      applySnapshot(policy, { ...snapshotVisibilityPolicy(policy), ...stored })
    } else {
      enforceRecordGoneIsConflict({
        resourceKind: ACCESS_SCOPE_VISIBILITY_POLICY_RESOURCE_KIND,
        resourceId: input.entityId,
        expected: input.updatedAt ?? null,
        request: ctx.request ?? null,
      })
      policy = em.create(AccessScopeVisibilityPolicy, { tenantId, entityId: input.entityId, ...stored })
      em.persist(policy)
    }
    try {
      await em.flush()
    } catch (error) {
      if (isUniqueViolation(error)) {
        const winner = await findVisibilityPolicy(forkEm(ctx), tenantId, input.entityId).catch(() => null)
        const conflict = optimisticLockConflictFromUniqueViolation(error, {
          resourceKind: ACCESS_SCOPE_VISIBILITY_POLICY_RESOURCE_KIND,
          expected: input.updatedAt ?? readOptimisticLockExpected(ctx.request ?? null),
          current: winner?.updatedAt ?? new Date(),
        })
        throw conflict ?? concurrentCreateConflict()
      }
      throw error
    }
    await emitPolicySideEffects(ctx, policy)
    await invalidateTenant(ctx, tenantId)
    return { id: policy.id, entityId: policy.entityId, updatedAt: policy.updatedAt.toISOString() }
  },
  captureAfter: async (input, _result, ctx) => loadSnapshot(ctx, accessScopeVisibilityPolicyUpdateSchema.parse(input).entityId),
  buildLog: async ({ snapshots }) => {
    const before = (snapshots.before as AccessScopeVisibilityPolicySnapshot | undefined) ?? null
    const after = (snapshots.after as AccessScopeVisibilityPolicySnapshot | undefined) ?? null
    const { translate } = await resolveTranslations()
    const subject = after ?? before
    return {
      actionLabel: translate('access_scopes.audit.visibilityPolicies.update', 'Update record visibility policy'),
      resourceKind: ACCESS_SCOPE_VISIBILITY_POLICY_RESOURCE_KIND,
      resourceId: subject?.id ?? null,
      tenantId: subject?.tenantId ?? null,
      organizationId: null,
      snapshotBefore: before,
      snapshotAfter: after,
      payload: { undo: { before, after } satisfies VisibilityPolicyUndoPayload },
    }
  },
  authorizeReplay: async ({ ctx, logEntry }) => {
    const tenantId = ctx.auth?.tenantId ?? logEntry.tenantId ?? null
    await assertVisibilityTenantWideAccess(ctx, tenantId)
  },
  undo: async ({ ctx, logEntry }) => {
    const payload = extractUndoPayload<VisibilityPolicyUndoPayload>(logEntry)
    const tenantId = ctx.auth?.tenantId ?? null
    await assertVisibilityTenantWideAccess(ctx, tenantId)
    const target = payload?.after ?? payload?.before ?? null
    if (!target || !tenantId || target.tenantId !== tenantId) return
    const em = forkEm(ctx)
    const policy = await findAnyPolicy(em, target.id, tenantId)
    if (!policy) return
    if (payload?.after) {
      if (policy.deletedAt !== null || policy.updatedAt.toISOString() !== payload.after.updatedAt) {
        await visibilityPolicyUndoConflict()
      }
    }
    const before = payload?.before ?? null
    if (before && before.id === policy.id) {
      applySnapshot(policy, before)
      policy.deletedAt = null
    } else {
      policy.deletedAt = new Date()
    }
    await withUniqueViolationAs(() => em.flush(), concurrentCreateConflict)
    await emitPolicySideEffects(ctx, policy, true)
    await invalidateTenant(ctx, tenantId)
  },
}

registerCommand(updateVisibilityPolicyCommand)

export { updateVisibilityPolicyCommand }
