import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { emitCrudSideEffects, emitCrudUndoSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import { extractUndoPayload } from '@open-mercato/shared/lib/commands/undo'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { requireTenantWideWriteAccess } from '@open-mercato/shared/lib/auth/tenantWideWriteAccess'
import { badRequest, CrudHttpError, notFound } from '@open-mercato/shared/lib/crud/errors'
import {
  enforceCommandOptimisticLockWithGuards,
  enforceRecordGoneIsConflict,
  optimisticLockConflictFromUniqueViolation,
  readOptimisticLockExpected,
} from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { isUniqueViolation } from '@open-mercato/shared/lib/db/pg-errors'
import { concurrentCreateConflict, withUniqueViolationAs } from '../lib/uniqueConflicts'
import type { CrudEventsConfig } from '@open-mercato/shared/lib/crud/types'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { AccessScopeFieldPolicy, type AccessScopeFieldPolicyAccess } from '../data/entities'
import {
  accessScopeFieldPolicyDeleteSchema,
  accessScopeFieldPolicyUpdateSchema,
  type AccessScopeFieldPolicyDeleteInput,
  type AccessScopeFieldPolicyUpdateInput,
} from '../data/validators'
import type { AccessScopeMaskRule } from '../lib/fieldMasks'
import { invalidateGrantCaches } from '../services/grantAdministration'
import { findFieldPolicy, isEligibleField, toFieldPolicyRules } from '../services/fieldPolicies'

export const ACCESS_SCOPE_FIELD_POLICY_RESOURCE_KIND = 'access_scopes.field_policy'

const logger = createLogger('access_scopes.field_policies')

export const accessScopeFieldPolicyCrudEvents: CrudEventsConfig = {
  module: 'access_scopes',
  entity: 'field_policy',
  persistent: true,
  buildPayload: (ctx) => ({
    id: ctx.identifiers.id,
    tenantId: ctx.identifiers.tenantId,
  }),
}

export type AccessScopeFieldPolicySnapshot = {
  id: string
  tenantId: string
  entityId: string
  field: string
  defaultAccess: AccessScopeFieldPolicyAccess
  maskRule: AccessScopeMaskRule | null
  revealFeatures: string[]
  editFeatures: string[]
  revealRequiresAction: boolean
  deleted: boolean
  updatedAt: string
}

type FieldPolicyUndoPayload = {
  before?: AccessScopeFieldPolicySnapshot | null
  after?: AccessScopeFieldPolicySnapshot | null
}

export type FieldPolicyUpdateResult = { id: string; entityId: string; field: string; updatedAt: string }
export type FieldPolicyDeleteResult = { id: string; entityId: string; field: string }

export function snapshotFieldPolicy(policy: AccessScopeFieldPolicy): AccessScopeFieldPolicySnapshot {
  const rules = toFieldPolicyRules(policy)
  return {
    id: policy.id,
    tenantId: policy.tenantId,
    entityId: policy.entityId,
    field: policy.field,
    defaultAccess: rules.defaultAccess,
    maskRule: rules.maskRule,
    revealFeatures: rules.revealFeatures,
    editFeatures: rules.editFeatures,
    revealRequiresAction: rules.revealRequiresAction,
    deleted: policy.deletedAt !== null && policy.deletedAt !== undefined,
    updatedAt: policy.updatedAt instanceof Date ? policy.updatedAt.toISOString() : String(policy.updatedAt),
  }
}

type FieldPolicyValues = Pick<AccessScopeFieldPolicySnapshot,
  'defaultAccess' | 'maskRule' | 'revealFeatures' | 'editFeatures' | 'revealRequiresAction'>

function applyValues(policy: AccessScopeFieldPolicy, values: FieldPolicyValues): void {
  policy.defaultAccess = values.defaultAccess
  policy.maskRule = values.defaultAccess === 'masked' && values.maskRule ? { ...values.maskRule } : null
  policy.revealFeatures = [...values.revealFeatures]
  policy.editFeatures = [...values.editFeatures]
  policy.revealRequiresAction = values.revealRequiresAction
}

function valuesFromInput(input: AccessScopeFieldPolicyUpdateInput): FieldPolicyValues {
  return {
    defaultAccess: input.defaultAccess,
    maskRule: input.defaultAccess === 'masked' ? input.maskRule ?? null : null,
    revealFeatures: input.revealFeatures ?? [],
    editFeatures: input.editFeatures ?? [],
    revealRequiresAction: input.revealRequiresAction ?? false,
  }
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

async function assertEligible(entityId: string, field: string): Promise<void> {
  if (isEligibleField(entityId, field)) return
  const { translate } = await resolveTranslations()
  throw notFound(translate('access_scopes.errors.fieldNotEligible', 'This field cannot carry a field policy.'))
}

async function findAnyPolicy(em: EntityManager, id: string, tenantId: string): Promise<AccessScopeFieldPolicy | null> {
  return findOneWithDecryption(
    em,
    AccessScopeFieldPolicy,
    { id, tenantId } as FilterQuery<AccessScopeFieldPolicy>,
    {},
    { tenantId, organizationId: null },
  )
}

async function emitPolicySideEffects(
  ctx: CommandRuntimeContext,
  policy: AccessScopeFieldPolicy,
  undo = false,
): Promise<void> {
  const dataEngine = ctx.container.resolve<DataEngine>('dataEngine')
  const options = {
    dataEngine,
    action: 'updated' as const,
    entity: policy,
    identifiers: { id: policy.id, tenantId: policy.tenantId, organizationId: null },
    events: accessScopeFieldPolicyCrudEvents,
  }
  if (undo) await emitCrudUndoSideEffects(options)
  else await emitCrudSideEffects(options)
}

type EventBusLike = {
  emitEvent: (event: string, payload: Record<string, unknown>, options?: Record<string, unknown>) => Promise<void>
}

async function requestReindex(ctx: CommandRuntimeContext, tenantId: string, entityId: string): Promise<void> {
  const bus = tryResolve<EventBusLike>(ctx.container, 'eventBus')
  if (!bus) return
  try {
    await bus.emitEvent(
      'query_index.reindex',
      { entityType: entityId, tenantId },
      { persistent: true, deliverInline: false, tenantId, organizationId: null },
    )
  } catch (error) {
    logger.warn('Could not request a reindex after a field policy change; search may keep the field until the next reindex', {
      entityId,
      err: error,
    })
    reportTelemetryError(error, {
      module: 'access_scopes',
      code: 'access_scopes.field_policy_reindex_failed',
      attributes: { entityId },
    })
  }
}

async function afterPolicyChange(
  ctx: CommandRuntimeContext,
  policy: AccessScopeFieldPolicy,
  options: { exclusionChanged: boolean; undo?: boolean },
): Promise<void> {
  await emitPolicySideEffects(ctx, policy, options.undo === true)
  await invalidateGrantCaches(ctx.container, { tenantId: policy.tenantId, userId: null })
  if (options.exclusionChanged) await requestReindex(ctx, policy.tenantId, policy.entityId)
}

async function loadSnapshot(ctx: CommandRuntimeContext, entityId: string, field: string): Promise<AccessScopeFieldPolicySnapshot | null> {
  const tenantId = ctx.auth?.tenantId ?? null
  if (!tenantId) return null
  const policy = await findFieldPolicy(forkEm(ctx), tenantId, entityId, field)
  return policy ? snapshotFieldPolicy(policy) : null
}

async function buildFieldPolicyLog(
  labelKey: string,
  fallback: string,
  snapshots: { before?: unknown; after?: unknown },
) {
  const before = (snapshots.before as AccessScopeFieldPolicySnapshot | undefined) ?? null
  const after = (snapshots.after as AccessScopeFieldPolicySnapshot | undefined) ?? null
  const { translate } = await resolveTranslations()
  const subject = after ?? before
  return {
    actionLabel: translate(labelKey, fallback),
    resourceKind: ACCESS_SCOPE_FIELD_POLICY_RESOURCE_KIND,
    resourceId: subject?.id ?? null,
    tenantId: subject?.tenantId ?? null,
    organizationId: null,
    snapshotBefore: before,
    snapshotAfter: after,
    payload: { undo: { before, after } satisfies FieldPolicyUndoPayload },
  }
}

const FIELD_POLICIES_MANAGE_FEATURES = ['access_scopes.fields.manage'] as const

async function assertFieldPolicyTenantWideAccess(ctx: CommandRuntimeContext, tenantId: string | null): Promise<void> {
  await requireTenantWideWriteAccess({
    container: ctx.container,
    userId: ctx.auth?.sub,
    tenantId,
    features: FIELD_POLICIES_MANAGE_FEATURES,
    systemActor: ctx.systemActor === true,
  })
}

async function undoFieldPolicy(ctx: CommandRuntimeContext, payload: FieldPolicyUndoPayload | null): Promise<void> {
  const tenantId = ctx.auth?.tenantId ?? null
  await assertFieldPolicyTenantWideAccess(ctx, tenantId)
  const target = payload?.before ?? payload?.after ?? null
  if (!target || !tenantId || target.tenantId !== tenantId) return
  const em = forkEm(ctx)
  const policy = await findAnyPolicy(em, target.id, tenantId)
  if (!policy) return
  if (payload?.after && !payload.after.deleted) {
    if (policy.deletedAt !== null || policy.updatedAt.toISOString() !== payload.after.updatedAt) {
      const { translate } = await resolveTranslations()
      throw new CrudHttpError(409, {
        error: translate('access_scopes.errors.fieldPolicyUndoConflict', 'This field policy changed after the action you are undoing.'),
      })
    }
  }
  if (payload?.after?.deleted && policy.deletedAt === null) {
    const { translate } = await resolveTranslations()
    throw new CrudHttpError(409, {
      error: translate('access_scopes.errors.fieldPolicyRestoreConflict', 'A newer policy for this field exists. Edit that policy instead.'),
    })
  }
  const before = payload?.before ?? null
  const wasLive = policy.deletedAt === null
  const restores = !!before && before.id === policy.id && !before.deleted
  if (restores && !wasLive) {
    const live = await findFieldPolicy(em, tenantId, policy.entityId, policy.field)
    if (live && live.id !== policy.id) {
      const { translate } = await resolveTranslations()
      throw new CrudHttpError(409, {
        error: translate('access_scopes.errors.fieldPolicyRestoreConflict', 'A newer policy for this field exists. Edit that policy instead.'),
      })
    }
  }
  await withUniqueViolationAs(() => withAtomicFlush(em, [
    () => {
      if (before && before.id === policy.id && !before.deleted) {
        applyValues(policy, before)
        policy.deletedAt = null
      } else {
        policy.deletedAt = new Date()
      }
    },
  ], { transaction: true }), concurrentCreateConflict)
  const isLive = policy.deletedAt === null
  await afterPolicyChange(ctx, policy, { exclusionChanged: wasLive !== isLive, undo: true })
}

const updateFieldPolicyCommand: CommandHandler<AccessScopeFieldPolicyUpdateInput, FieldPolicyUpdateResult> = {
  id: 'access_scopes.field_policies.update',
  replayAuthorization: { features: FIELD_POLICIES_MANAGE_FEATURES, tenantWide: true },
  async prepare(rawInput, ctx) {
    const input = accessScopeFieldPolicyUpdateSchema.parse(rawInput)
    const before = await loadSnapshot(ctx, input.entityId, input.field)
    return before ? { before } : {}
  },
  async execute(rawInput, ctx) {
    const input = accessScopeFieldPolicyUpdateSchema.parse(rawInput)
    const tenantId = await requireTenantId(ctx)
    await assertFieldPolicyTenantWideAccess(ctx, tenantId)
    await assertEligible(input.entityId, input.field)
    const em = forkEm(ctx)
    const values = valuesFromInput(input)
    const existing = await findFieldPolicy(em, tenantId, input.entityId, input.field)
    if (existing) {
      await enforceCommandOptimisticLockWithGuards(ctx.container, {
        resourceKind: ACCESS_SCOPE_FIELD_POLICY_RESOURCE_KIND,
        resourceId: existing.id,
        current: existing.updatedAt,
        expected: input.updatedAt ?? null,
        request: ctx.request ?? null,
      })
    } else {
      enforceRecordGoneIsConflict({
        resourceKind: ACCESS_SCOPE_FIELD_POLICY_RESOURCE_KIND,
        resourceId: `${input.entityId}:${input.field}`,
        expected: input.updatedAt ?? null,
        request: ctx.request ?? null,
      })
    }
    let created: AccessScopeFieldPolicy | null = null
    try {
      await withAtomicFlush(em, [
        () => {
          if (existing) {
            applyValues(existing, values)
            return
          }
          created = em.create(AccessScopeFieldPolicy, {
            tenantId,
            entityId: input.entityId,
            field: input.field,
            defaultAccess: values.defaultAccess,
          })
          applyValues(created, values)
          em.persist(created)
        },
      ], { transaction: true })
    } catch (error) {
      if (isUniqueViolation(error)) {
        const winner = await findFieldPolicy(forkEm(ctx), tenantId, input.entityId, input.field).catch(() => null)
        const conflict = optimisticLockConflictFromUniqueViolation(error, {
          resourceKind: ACCESS_SCOPE_FIELD_POLICY_RESOURCE_KIND,
          expected: input.updatedAt ?? readOptimisticLockExpected(ctx.request ?? null),
          current: winner?.updatedAt ?? new Date(),
        })
        throw conflict ?? concurrentCreateConflict()
      }
      throw error
    }
    const policy = (existing ?? created) as AccessScopeFieldPolicy | null
    if (!policy) throw new Error('[internal] field policy was not stored')
    await afterPolicyChange(ctx, policy, { exclusionChanged: !existing })
    return { id: policy.id, entityId: policy.entityId, field: policy.field, updatedAt: policy.updatedAt.toISOString() }
  },
  captureAfter: async (input, _result, ctx) => {
    const parsed = accessScopeFieldPolicyUpdateSchema.parse(input)
    return loadSnapshot(ctx, parsed.entityId, parsed.field)
  },
  buildLog: async ({ snapshots }) => buildFieldPolicyLog('access_scopes.audit.fieldPolicies.update', 'Update field access policy', snapshots),
  authorizeReplay: async ({ ctx, logEntry }) => {
    await assertFieldPolicyTenantWideAccess(ctx, ctx.auth?.tenantId ?? logEntry.tenantId ?? null)
  },
  undo: async ({ ctx, logEntry }) => undoFieldPolicy(ctx, extractUndoPayload<FieldPolicyUndoPayload>(logEntry)),
}

const deleteFieldPolicyCommand: CommandHandler<AccessScopeFieldPolicyDeleteInput, FieldPolicyDeleteResult> = {
  id: 'access_scopes.field_policies.delete',
  replayAuthorization: { features: FIELD_POLICIES_MANAGE_FEATURES, tenantWide: true },
  async prepare(rawInput, ctx) {
    const input = accessScopeFieldPolicyDeleteSchema.parse(rawInput)
    const before = await loadSnapshot(ctx, input.entityId, input.field)
    return before ? { before } : {}
  },
  async execute(rawInput, ctx) {
    const input = accessScopeFieldPolicyDeleteSchema.parse(rawInput)
    const tenantId = await requireTenantId(ctx)
    await assertFieldPolicyTenantWideAccess(ctx, tenantId)
    const em = forkEm(ctx)
    const policy = await findFieldPolicy(em, tenantId, input.entityId, input.field)
    if (!policy) {
      enforceRecordGoneIsConflict({
        resourceKind: ACCESS_SCOPE_FIELD_POLICY_RESOURCE_KIND,
        resourceId: `${input.entityId}:${input.field}`,
        expected: input.updatedAt ?? null,
        request: ctx.request ?? null,
      })
      const { translate } = await resolveTranslations()
      throw notFound(translate('access_scopes.errors.fieldPolicyNotFound', 'Field policy not found.'))
    }
    await enforceCommandOptimisticLockWithGuards(ctx.container, {
      resourceKind: ACCESS_SCOPE_FIELD_POLICY_RESOURCE_KIND,
      resourceId: policy.id,
      current: policy.updatedAt,
      expected: input.updatedAt ?? null,
      request: ctx.request ?? null,
    })
    await withAtomicFlush(em, [() => { policy.deletedAt = new Date() }], { transaction: true })
    await afterPolicyChange(ctx, policy, { exclusionChanged: true })
    return { id: policy.id, entityId: policy.entityId, field: policy.field }
  },
  buildLog: async ({ snapshots }) => {
    const before = (snapshots.before as AccessScopeFieldPolicySnapshot | undefined) ?? null
    return buildFieldPolicyLog(
      'access_scopes.audit.fieldPolicies.delete',
      'Remove field access policy',
      { before, after: before ? { ...before, deleted: true } : null },
    )
  },
  authorizeReplay: async ({ ctx, logEntry }) => {
    await assertFieldPolicyTenantWideAccess(ctx, ctx.auth?.tenantId ?? logEntry.tenantId ?? null)
  },
  undo: async ({ ctx, logEntry }) => {
    const payload = extractUndoPayload<FieldPolicyUndoPayload>(logEntry)
    await undoFieldPolicy(ctx, payload?.before
      ? { before: payload.before, after: { ...payload.before, deleted: true } }
      : null)
  },
}

registerCommand(updateFieldPolicyCommand)
registerCommand(deleteFieldPolicyCommand)

export { deleteFieldPolicyCommand, updateFieldPolicyCommand }
