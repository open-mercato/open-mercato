import { registerCommand } from '@open-mercato/shared/lib/commands'
import type {
  CommandHandler,
  CommandReplayAuthorizationArgs,
  CommandReplayScope,
  CommandReplayScopeResolver,
  CommandRuntimeContext,
} from '@open-mercato/shared/lib/commands'
import { extractUndoPayload, type UndoPayload } from '@open-mercato/shared/lib/commands/undo'
import { resolveRedoSnapshot } from '@open-mercato/shared/lib/commands/redo'
import { emitCrudSideEffects, emitCrudUndoSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import { ensureOrganizationScope, ensureTenantScope } from '@open-mercato/shared/lib/commands/scope'
import { CrudHttpError, conflict, isUniqueViolation } from '@open-mercato/shared/lib/crud/errors'
import {
  enforceCommandOptimisticLockWithGuards,
  enforceRecordGoneIsConflict,
} from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import type { EntityManager } from '@mikro-orm/core'
import { ScheduledJob } from '../data/entities.js'
import { calculateNextRunForWrite, recalculateNextRun } from '../lib/nextRunCalculator.js'
import { withTenantActiveScheduleSlot } from '../lib/activeScheduleLimits.js'
import type {
  ScheduleCreateInput,
  ScheduleUpdateInput,
} from '../data/validators.js'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { BullMQSchedulerService } from '../services/bullmqSchedulerService.js'
import {
  assertSchedulerQueueTargetAuthorized,
  isSchedulerSafeQueue,
  validateSchedulerTargetPayload,
} from '../lib/safeQueueTargets.js'
import type { SchedulerTargetRbacService } from '../lib/safeQueueTargets.js'
import { hasAllOrganizationsAccess, resolveScopedSchedulerOrganizationId } from '../lib/scheduleAccess.js'
import {
  assertSchedulerSafeCommandAuthorized,
  SchedulerCommandAuthorizationError,
  type SchedulerCommandRbacService,
} from '../lib/scheduler-safe-commands.js'
import { SCHEDULED_JOB_INDEX_ENTITY_TYPE } from '../lib/scheduledJobSideEffects.js'

async function emitScheduledJobCrudSideEffects(
  ctx: CommandRuntimeContext,
  action: 'created' | 'updated' | 'deleted',
  entity: ScheduledJob | null | undefined,
  mode: 'execute' | 'undo' = 'execute',
): Promise<void> {
  if (!entity) return
  let dataEngine: DataEngine | null = null
  try {
    dataEngine = ctx.container?.resolve<DataEngine>('dataEngine') ?? null
  } catch {
    dataEngine = null
  }
  if (!dataEngine || typeof dataEngine.markOrmEntityChange !== 'function') return
  const payload = {
    dataEngine,
    action,
    entity,
    identifiers: {
      id: entity.id,
      organizationId: entity.organizationId ?? null,
      tenantId: entity.tenantId ?? null,
    },
    indexer: { entityType: SCHEDULED_JOB_INDEX_ENTITY_TYPE },
  }
  if (mode === 'undo') {
    await emitCrudUndoSideEffects(payload)
  } else {
    await emitCrudSideEffects(payload)
  }
}

/**
 * Snapshot of a schedule for undo/redo
 */
type ScheduleSnapshot = {
  id: string
  name: string
  description: string | null
  scopeType: 'system' | 'organization' | 'tenant'
  organizationId: string | null
  tenantId: string | null
  scheduleType: 'cron' | 'interval'
  scheduleValue: string
  timezone: string
  targetType: 'queue' | 'command'
  targetQueue: string | null
  targetCommand: string | null
  targetPayload: Record<string, unknown> | null
  requireFeature: string | null
  isEnabled: boolean
  sourceType: 'user' | 'module'
  sourceModule: string | null
  nextRunAt: Date | null
  lastRunAt: Date | null
  createdByUserId: string | null
  updatedByUserId: string | null
}

async function scheduleNotFoundError(): Promise<CrudHttpError> {
  const { translate } = await resolveTranslations()
  return new CrudHttpError(404, { error: translate('scheduler.error.not_found', 'Schedule not found') })
}

/**
 * Load a schedule snapshot
 */
async function loadScheduleSnapshot(
  em: EntityManager,
  scheduleId: string
): Promise<ScheduleSnapshot | null> {
  const schedule = await em.findOne(ScheduledJob, { id: scheduleId })
  if (!schedule) return null

  return {
    id: schedule.id,
    name: schedule.name,
    description: schedule.description ?? null,
    scopeType: schedule.scopeType,
    organizationId: schedule.organizationId ?? null,
    tenantId: schedule.tenantId ?? null,
    scheduleType: schedule.scheduleType,
    scheduleValue: schedule.scheduleValue,
    timezone: schedule.timezone,
    targetType: schedule.targetType,
    targetQueue: schedule.targetQueue ?? null,
    targetCommand: schedule.targetCommand ?? null,
    targetPayload: schedule.targetPayload ?? null,
    requireFeature: schedule.requireFeature ?? null,
    isEnabled: schedule.isEnabled,
    sourceType: schedule.sourceType,
    sourceModule: schedule.sourceModule ?? null,
    nextRunAt: schedule.nextRunAt ?? null,
    lastRunAt: schedule.lastRunAt ?? null,
    createdByUserId: schedule.createdByUserId ?? null,
    updatedByUserId: schedule.updatedByUserId ?? null,
  }
}

/**
 * Snapshots are persisted as JSON (in the action log's command payload), so Date
 * fields come back as ISO strings on undo. Coerce them to Date before writing
 * them onto the entity, otherwise MikroORM throws while flushing a Date column.
 */
function toDate(value: Date | string | null | undefined): Date | null {
  if (!value) return null
  return value instanceof Date ? value : new Date(value)
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null)
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b))
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`
}

function normalizeTargetPayloadValue(value: unknown): unknown {
  // `schedulerService.register()` persists `{}` as-is while the edit form sends
  // `null` for an empty payload — treat the three empty shapes as equal (#5213).
  if (value !== null && typeof value === 'object' && !Array.isArray(value)
      && Object.keys(value as Record<string, unknown>).length === 0) return null
  return value
}

function targetPayloadChanged(inputValue: unknown, storedValue: unknown): boolean {
  return targetValueChanged(
    normalizeTargetPayloadValue(inputValue),
    normalizeTargetPayloadValue(storedValue),
  )
}

function targetValueChanged(inputValue: unknown, storedValue: unknown): boolean {
  if (inputValue === undefined) return false
  return canonicalJson(inputValue ?? null) !== canonicalJson(storedValue ?? null)
}

type QueueTargetAuthorizationContext = CommandRuntimeContext

async function assertQueueTargetAuthorizedForActor(
  ctx: QueueTargetAuthorizationContext,
  queue: string,
  targetScope?: { tenantId?: string | null; organizationId?: string | null },
): Promise<void> {
  const rbacService = (() => {
    try {
      return ctx.container?.resolve<SchedulerTargetRbacService>('rbacService') ?? null
    } catch {
      return null
    }
  })()
  const reason = await assertSchedulerQueueTargetAuthorized({
    queue,
    actorUserId: resolveCommandActorUserId(ctx),
    tenantId: targetScope ? targetScope.tenantId ?? null : ctx.organizationScope?.tenantId ?? ctx.auth?.tenantId ?? null,
    organizationId: targetScope ? targetScope.organizationId ?? null : resolveScopedSchedulerOrganizationId(ctx),
    isSuperAdmin: ctx.auth?.isSuperAdmin === true,
    rbacService,
  })
  if (reason) throw new CrudHttpError(403, { error: reason })
}

async function assertCommandTargetAuthorizedForActor(
  ctx: CommandRuntimeContext,
  target: { commandId: string | null | undefined; tenantId?: string | null; organizationId?: string | null },
): Promise<void> {
  const rbacService = (() => {
    try {
      return ctx.container?.resolve<SchedulerCommandRbacService>('rbacService') ?? {}
    } catch {
      return {}
    }
  })()
  try {
    await assertSchedulerSafeCommandAuthorized({
      commandId: target.commandId,
      actorUserId: resolveCommandActorUserId(ctx),
      tenantId: target.tenantId ?? ctx.organizationScope?.tenantId ?? ctx.auth?.tenantId ?? null,
      organizationId: target.organizationId ?? null,
      rbacService,
    })
  } catch (error) {
    if (error instanceof SchedulerCommandAuthorizationError) {
      const { translate } = await resolveTranslations()
      throw new CrudHttpError(403, {
        error: translate('scheduler.error.command_access_denied', 'Scheduled command actor is not authorized'),
      })
    }
    throw error
  }
}

async function assertQueueTargetPayloadAllowed(queue: string, targetPayload: Record<string, unknown> | null | undefined): Promise<void> {
  const reason = validateSchedulerTargetPayload(queue, targetPayload)
  if (reason) throw new CrudHttpError(422, { error: `Invalid target payload for queue ${queue}: ${reason}` })
}

export function resolveCommandActorUserId(ctx: CommandRuntimeContext): string | null {
  const auth = ctx.auth
  if (!auth) return null
  if (typeof auth.userId === 'string' && auth.userId.trim().length > 0) return auth.userId.trim()
  if (auth.isApiKey) return null
  return typeof auth.sub === 'string' && auth.sub.trim().length > 0 ? auth.sub.trim() : null
}

/**
 * Build a full create seed (including the original id and Date-coerced timestamps)
 * from a snapshot. Shared by `materializeScheduleFromSnapshot` (delete-undo) and the
 * create command's id-preserving `redo`.
 */
function scheduleSeedFromSnapshot(snapshot: ScheduleSnapshot): Record<string, unknown> {
  const now = new Date()
  return {
    id: snapshot.id,
    name: snapshot.name,
    description: snapshot.description,
    scopeType: snapshot.scopeType,
    organizationId: snapshot.organizationId,
    tenantId: snapshot.tenantId,
    scheduleType: snapshot.scheduleType,
    scheduleValue: snapshot.scheduleValue,
    timezone: snapshot.timezone,
    targetType: snapshot.targetType,
    targetQueue: snapshot.targetQueue,
    targetCommand: snapshot.targetCommand,
    targetPayload: snapshot.targetPayload,
    requireFeature: snapshot.requireFeature,
    isEnabled: snapshot.isEnabled,
    sourceType: snapshot.sourceType,
    sourceModule: snapshot.sourceModule,
    nextRunAt: toDate(snapshot.nextRunAt),
    lastRunAt: toDate(snapshot.lastRunAt),
    createdByUserId: snapshot.createdByUserId ?? null,
    updatedByUserId: snapshot.updatedByUserId ?? null,
    deletedAt: null,
    createdAt: now,
    updatedAt: now,
  }
}

/**
 * Re-create a ScheduledJob entity from a snapshot, preserving its original id.
 * Used by delete-undo when the row was hard-removed rather than soft-deleted.
 */
function materializeScheduleFromSnapshot(em: EntityManager, snapshot: ScheduleSnapshot): ScheduledJob {
  return em.create(ScheduledJob, scheduleSeedFromSnapshot(snapshot) as never)
}

/**
 * Trigger BullMQ sync after undo operations.
 * Best-effort: if BullMQ service is unavailable (e.g. local strategy), this is a no-op.
 */
async function syncBullMQAfterUndo(
  ctx: CommandRuntimeContext,
  schedule: ScheduledJob | null,
  options: { removed?: boolean } = {},
): Promise<void> {
  try {
    if (!ctx.container?.resolve) return
    const bullmqService = ctx.container.resolve<BullMQSchedulerService>('bullmqSchedulerService')
    if (!bullmqService) return

    if (schedule && !options.removed && schedule.isEnabled && !schedule.deletedAt) {
      await bullmqService.register(schedule, { skipNextRunUpdate: true })
    } else if (schedule) {
      await bullmqService.unregister(schedule.id)
    }
  } catch {
    // Best-effort: BullMQ service may not be registered (local strategy)
  }
}

// Super-admin status is the immutable `isSuperAdmin` flag derived from
// RoleAcl/UserAcl at session resolution. Never compare role names to a string
// like 'superadmin' — role names are tenant-mutable and trivially spoofable.
function isSuperAdminActor(ctx: CommandRuntimeContext): boolean {
  return ctx.auth?.isSuperAdmin === true
}

// System-scoped jobs require a super administrator even without a tenant ID.
function ensureCanManageSystemScopedJob(
  ctx: CommandRuntimeContext,
  job: { scopeType?: string | null; tenantId?: string | null },
): void {
  const isSystemScoped = job.scopeType === 'system' || job.tenantId == null
  if (!isSystemScoped) return
  if (isSuperAdminActor(ctx)) return
  throw new CrudHttpError(403, {
    error: 'System-scoped scheduled jobs can only be managed by a super administrator.',
  })
}

async function tenantScopeError(): Promise<CrudHttpError> {
  const { translate } = await resolveTranslations()
  return new CrudHttpError(403, {
    error: translate('scheduler.error.tenant_scope_required', 'Tenant-scoped schedules require unrestricted organization access'),
  })
}

type TenantWideScheduleRbacService = {
  resolveFeatureOrganizationAccess?: (
    userId: string,
    features: readonly string[],
    input: { tenantId: string | null },
  ) => Promise<{ unrestricted: boolean }>
}

function normalizeNonEmptyOrganizationId(organizationId: string | null | undefined): string | null {
  if (typeof organizationId !== 'string') return null
  const trimmed = organizationId.trim()
  return trimmed.length > 0 ? trimmed : null
}

// Non-system schedules without an organization apply across the whole tenant, so
// updating, deleting, or replaying them requires access to all organizations (#13945).
async function ensureCanManageTenantWideJob(
  ctx: CommandRuntimeContext,
  job: { scopeType?: string | null; tenantId?: string | null; organizationId?: string | null },
  options: { skipRbacFeatureCheck?: boolean } = {},
): Promise<void> {
  if (job.scopeType === 'system' || job.tenantId == null) return
  if (normalizeNonEmptyOrganizationId(job.organizationId) !== null) return
  if (!ctx.auth) throw await tenantScopeError()
  if (isSuperAdminActor(ctx)) return

  const actor = {
    tenantId: ctx.auth.tenantId ?? null,
    orgId: resolveScopedSchedulerOrganizationId(ctx),
    isSuperAdmin: false,
  }
  if (!hasAllOrganizationsAccess(actor, ctx.organizationScope, ctx.organizationIds)) {
    throw await tenantScopeError()
  }

  if (options.skipRbacFeatureCheck) return
  await assertTenantWideManageFeatureUnrestricted(ctx, job.tenantId)
}

async function assertTenantWideManageFeatureUnrestricted(
  ctx: CommandRuntimeContext,
  tenantId: string,
): Promise<void> {
  if (!ctx.auth || isSuperAdminActor(ctx)) return
  const subject = typeof ctx.auth.sub === 'string' && ctx.auth.sub.trim().length > 0
    ? ctx.auth.sub.trim()
    : null
  if (!subject) return
  const rbacService = (() => {
    try {
      return ctx.container?.resolve<TenantWideScheduleRbacService>('rbacService') ?? null
    } catch {
      return null
    }
  })()
  if (rbacService && typeof rbacService.resolveFeatureOrganizationAccess === 'function') {
    const access = await rbacService.resolveFeatureOrganizationAccess(subject, ['scheduler.jobs.manage'], {
      tenantId,
    })
    if (!access.unrestricted) {
      throw await tenantScopeError()
    }
  }
}

type ScheduleReplayCommandKind = 'create' | 'update' | 'delete'

type ScheduleAuthorizationTarget = {
  scopeType?: string | null
  tenantId?: string | null
  organizationId?: string | null
  targetType?: string | null
  targetQueue?: string | null
  targetCommand?: string | null
  targetPayload?: Record<string, unknown> | null
  sourceType?: string | null
}

async function authorizeScheduleTargets(
  ctx: CommandRuntimeContext,
  targets: readonly ScheduleAuthorizationTarget[],
  options: { payloadTargets?: readonly ScheduleAuthorizationTarget[] } = {},
): Promise<void> {
  if (targets.length === 0) {
    ensureCanManageSystemScopedJob(ctx, { scopeType: 'system', tenantId: null })
    return
  }

  const queuesToAuthorize = new Map<string, { queue: string; tenantId: string | null; organizationId: string | null }>()
  const commandsToAuthorize = new Map<string, { commandId: string; tenantId: string | null; organizationId: string | null }>()
  const tenantWideTenantsToAuthorize = new Set<string>()
  for (const target of targets) {
    if (target.tenantId) ensureTenantScope(ctx, target.tenantId)
    ensureCanManageSystemScopedJob(ctx, target)
    const targetOrgId = normalizeNonEmptyOrganizationId(target.organizationId)
    if (targetOrgId) {
      ensureOrganizationScope(ctx, targetOrgId)
    } else {
      await ensureCanManageTenantWideJob(ctx, target, { skipRbacFeatureCheck: true })
      if (target.scopeType !== 'system' && target.tenantId) {
        tenantWideTenantsToAuthorize.add(target.tenantId)
      }
    }
    if (
      target.targetType === 'queue'
      && typeof target.targetQueue === 'string'
      && target.targetQueue.trim().length > 0
    ) {
      const queue = target.targetQueue.trim()
      const key = `${queue}:${target.tenantId ?? ''}:${target.organizationId ?? ''}`
      queuesToAuthorize.set(key, {
        queue,
        tenantId: target.tenantId ?? null,
        organizationId: target.organizationId ?? null,
      })
    }
    if (
      target.targetType === 'command'
      && typeof target.targetCommand === 'string'
      && target.targetCommand.trim().length > 0
    ) {
      const commandId = target.targetCommand.trim()
      const key = `${commandId}:${target.tenantId ?? ''}:${target.organizationId ?? ''}`
      commandsToAuthorize.set(key, {
        commandId,
        tenantId: target.tenantId ?? null,
        organizationId: target.organizationId ?? null,
      })
    }
  }

  for (const tenantId of tenantWideTenantsToAuthorize) {
    await assertTenantWideManageFeatureUnrestricted(ctx, tenantId)
  }

  for (const entry of queuesToAuthorize.values()) {
    await assertQueueTargetAuthorizedForActor(ctx, entry.queue, {
      tenantId: entry.tenantId,
      organizationId: entry.organizationId,
    })
  }

  for (const entry of commandsToAuthorize.values()) {
    await assertCommandTargetAuthorizedForActor(ctx, entry)
  }

  for (const payloadTarget of options.payloadTargets ?? []) {
    if (
      payloadTarget.sourceType !== 'module'
      && payloadTarget.targetType === 'queue'
      && typeof payloadTarget.targetQueue === 'string'
      && payloadTarget.targetQueue.trim().length > 0
    ) {
      await assertQueueTargetPayloadAllowed(payloadTarget.targetQueue.trim(), payloadTarget.targetPayload)
    }
  }
}

async function authorizeScheduleReplay(
  commandKind: ScheduleReplayCommandKind,
  { operation, input, ctx, logEntry }: CommandReplayAuthorizationArgs<unknown>,
  explicitEm?: EntityManager,
): Promise<void> {
  const undoPayload = extractUndoPayload<UndoPayload<ScheduleSnapshot>>(logEntry)
  const before = undoPayload?.before ?? null
  const after = undoPayload?.after ?? (operation === 'redo' && commandKind === 'create'
    ? resolveRedoSnapshot<ScheduleSnapshot>(logEntry)
    : null)
  const inputRecord = input && typeof input === 'object' && !Array.isArray(input)
    ? (input as Record<string, unknown>)
    : null
  const inputId = typeof inputRecord?.id === 'string' && inputRecord.id.trim().length > 0 ? inputRecord.id : null
  const primarySnapshot = commandKind === 'create' ? after : before
  const scheduleId = primarySnapshot?.id ?? before?.id ?? after?.id ?? inputId ?? logEntry?.resourceId ?? null

  const resolvedFallbackEm = explicitEm ?? ctx.transactionalEm ?? (() => {
    const resolved = ctx.container.resolve<EntityManager>('em')
    return typeof resolved.fork === 'function' ? resolved.fork() : resolved
  })()
  const existing = scheduleId ? await resolvedFallbackEm.findOne(ScheduledJob, { id: scheduleId }) : null

  const targets: ScheduleAuthorizationTarget[] = []
  if (existing) targets.push(existing)
  if (before) targets.push(before)
  if (after) targets.push(after)

  let createInputTarget: ScheduleAuthorizationTarget | null = null
  let effectiveRedoUpdateTarget: ScheduleAuthorizationTarget | null = null
  if (operation === 'redo' && inputRecord) {
    if (commandKind === 'create') {
      const base = after ?? existing
      createInputTarget = {
        scopeType: typeof inputRecord.scopeType === 'string' ? inputRecord.scopeType : (base?.scopeType ?? null),
        tenantId: inputRecord.tenantId !== undefined
          ? (typeof inputRecord.tenantId === 'string' ? inputRecord.tenantId : null)
          : (base?.tenantId ?? null),
        organizationId: inputRecord.organizationId !== undefined
          ? (typeof inputRecord.organizationId === 'string' ? inputRecord.organizationId : null)
          : (base?.organizationId ?? null),
        targetType: typeof inputRecord.targetType === 'string' ? inputRecord.targetType : (base?.targetType ?? null),
        targetQueue: inputRecord.targetQueue !== undefined
          ? (typeof inputRecord.targetQueue === 'string' ? inputRecord.targetQueue : null)
          : (base?.targetQueue ?? null),
        targetCommand: inputRecord.targetCommand !== undefined
          ? (typeof inputRecord.targetCommand === 'string' ? inputRecord.targetCommand : null)
          : (base?.targetCommand ?? null),
        targetPayload: inputRecord.targetPayload !== undefined
          ? (inputRecord.targetPayload as Record<string, unknown> | null)
          : (base?.targetPayload ?? null),
        sourceType: base?.sourceType ?? 'user',
      }
      targets.push(createInputTarget)
    } else if (commandKind === 'update') {
      const base = existing ?? after ?? before
      effectiveRedoUpdateTarget = {
        scopeType: base?.scopeType ?? null,
        tenantId: base?.tenantId ?? null,
        organizationId: base?.organizationId ?? null,
        targetType: typeof inputRecord.targetType === 'string' ? inputRecord.targetType : (base?.targetType ?? null),
        targetQueue: inputRecord.targetQueue !== undefined
          ? (typeof inputRecord.targetQueue === 'string' ? inputRecord.targetQueue : null)
          : (base?.targetQueue ?? null),
        targetCommand: inputRecord.targetCommand !== undefined
          ? (typeof inputRecord.targetCommand === 'string' ? inputRecord.targetCommand : null)
          : (base?.targetCommand ?? null),
        targetPayload: inputRecord.targetPayload !== undefined
          ? (inputRecord.targetPayload as Record<string, unknown> | null)
          : (base?.targetPayload ?? null),
        sourceType: base?.sourceType ?? null,
      }
      targets.push(effectiveRedoUpdateTarget)
    }
  }

  const payloadTargets: ScheduleAuthorizationTarget[] = []
  if (operation === 'redo' && commandKind === 'create') {
    const createTarget = after ?? createInputTarget
    if (createTarget) payloadTargets.push(createTarget)
  } else if (operation === 'undo' && commandKind === 'update') {
    if (before) payloadTargets.push(before)
  } else if (operation === 'redo' && commandKind === 'update') {
    if (effectiveRedoUpdateTarget) payloadTargets.push(effectiveRedoUpdateTarget)
  } else if (operation === 'undo' && commandKind === 'delete') {
    if (existing ?? before) payloadTargets.push((existing ?? before)!)
  }

  await authorizeScheduleTargets(ctx, targets, { payloadTargets })
}

function readRecordedRedoInput(payload: unknown): unknown {
  if (!payload || typeof payload !== 'object') return undefined
  return (payload as Record<string, unknown>).__redoInput
}

function isScheduleSnapshotLike(
  value: unknown,
): value is Pick<ScheduleSnapshot, 'scopeType' | 'tenantId' | 'organizationId'> & { id?: string } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return 'scopeType' in record || 'tenantId' in record
}

function createScheduleReplayScopeResolver(
  commandKind: ScheduleReplayCommandKind,
): CommandReplayScopeResolver {
  return async ({ operation, ctx, logEntry, em }): Promise<CommandReplayScope> => {
    const undoPayload = extractUndoPayload<UndoPayload<ScheduleSnapshot>>(logEntry)
    const before = undoPayload?.before
      ?? (isScheduleSnapshotLike(logEntry?.snapshotBefore) ? logEntry.snapshotBefore : null)
    const after = undoPayload?.after
      ?? (isScheduleSnapshotLike(logEntry?.snapshotAfter) ? logEntry.snapshotAfter : null)
      ?? (operation === 'redo' && commandKind === 'create'
        ? resolveRedoSnapshot<ScheduleSnapshot>(logEntry)
        : null)
    const rawRedoInput = operation === 'redo' ? readRecordedRedoInput(logEntry.commandPayload) : undefined
    const redoInputRecord = rawRedoInput && typeof rawRedoInput === 'object' && !Array.isArray(rawRedoInput)
      ? (rawRedoInput as Record<string, unknown>)
      : null
    const redoInputId = typeof redoInputRecord?.id === 'string' && redoInputRecord.id.trim().length > 0
      ? redoInputRecord.id.trim()
      : null
    const redoInputScope: Pick<ScheduleSnapshot, 'scopeType' | 'tenantId' | 'organizationId'> | null =
      redoInputRecord && commandKind === 'create' && ('scopeType' in redoInputRecord || 'tenantId' in redoInputRecord || 'organizationId' in redoInputRecord)
        ? {
            scopeType: typeof redoInputRecord.scopeType === 'string'
              ? (redoInputRecord.scopeType as ScheduleSnapshot['scopeType'])
              : (after?.scopeType ?? 'organization'),
            tenantId: redoInputRecord.tenantId !== undefined
              ? (typeof redoInputRecord.tenantId === 'string' ? redoInputRecord.tenantId : null)
              : (after?.tenantId ?? null),
            organizationId: redoInputRecord.organizationId !== undefined
              ? (typeof redoInputRecord.organizationId === 'string' ? redoInputRecord.organizationId : null)
              : (after?.organizationId ?? null),
          }
        : null

    const primarySnapshot = commandKind === 'create' ? after : before
    const scheduleId = primarySnapshot?.id ?? before?.id ?? after?.id ?? redoInputId ?? logEntry?.resourceId ?? null

    const resolvedEm = (em as EntityManager | null | undefined)
      ?? ctx.transactionalEm
      ?? (() => {
        try {
          const resolved = ctx.container?.resolve<EntityManager>('em') ?? null
          return resolved && typeof resolved.fork === 'function' ? resolved.fork() : resolved
        } catch {
          return null
        }
      })()
    const existing = scheduleId && resolvedEm
      ? await resolvedEm.findOne(ScheduledJob, { id: scheduleId })
      : null

    const sources = [existing, primarySnapshot, before, after, redoInputScope].filter(
      (source): source is Pick<ScheduleSnapshot, 'scopeType' | 'tenantId' | 'organizationId'> => Boolean(source),
    )

    if (sources.length === 0) {
      // Without a live row or snapshots the scope is unknown, so fail closed to global scope.
      return {
        tenantId: null,
        organizationId: null,
        tenantWide: true,
      }
    }

    if (sources.some((source) => source.scopeType === 'system' || source.tenantId == null)) {
      return {
        tenantId: null,
        organizationId: null,
        tenantWide: true,
      }
    }

    const distinctTenantIds = new Set<string>()
    for (const source of sources) {
      const normalized = typeof source.tenantId === 'string' ? source.tenantId.trim() : ''
      if (!normalized) {
        return {
          tenantId: null,
          organizationId: null,
          tenantWide: true,
        }
      }
      distinctTenantIds.add(normalized)
    }
    if (distinctTenantIds.size !== 1) {
      return {
        tenantId: null,
        organizationId: null,
        tenantWide: true,
      }
    }
    const [resolvedTenantId] = distinctTenantIds

    if (
      sources.some(
        (source) => source.scopeType === 'tenant' || normalizeNonEmptyOrganizationId(source.organizationId) === null,
      )
    ) {
      return {
        tenantId: resolvedTenantId,
        organizationId: null,
        tenantWide: true,
      }
    }

    const distinctOrgIds = new Set<string>()
    for (const source of sources) {
      const normalized = normalizeNonEmptyOrganizationId(source.organizationId)
      if (normalized) distinctOrgIds.add(normalized)
    }
    if (distinctOrgIds.size !== 1) {
      return {
        tenantId: resolvedTenantId,
        organizationId: null,
        tenantWide: true,
      }
    }
    const [resolvedOrgId] = distinctOrgIds
    return {
      tenantId: resolvedTenantId,
      organizationId: resolvedOrgId,
      tenantWide: false,
    }
  }
}

/**
 * CREATE SCHEDULE COMMAND
 */
const createScheduleCommand: CommandHandler<ScheduleCreateInput, { id: string }> = {
  id: 'scheduler.jobs.create',
  replayAuthorization: {
    features: ['scheduler.jobs.manage'],
    resolveScope: createScheduleReplayScopeResolver('create'),
  },
  authorizeReplay: (params) => authorizeScheduleReplay('create', params),

  async execute(input, ctx) {
    if (input.tenantId) ensureTenantScope(ctx, input.tenantId)
    if (input.organizationId) ensureOrganizationScope(ctx, input.organizationId)
    ensureCanManageSystemScopedJob(ctx, { scopeType: input.scopeType, tenantId: input.tenantId })
    await ensureCanManageTenantWideJob(ctx, {
      scopeType: input.scopeType,
      tenantId: input.tenantId,
      organizationId: input.organizationId ?? null,
    })

    const em = ctx.container.resolve<EntityManager>('em').fork()
    const isEnabled = input.isEnabled ?? true

    // Calculate next run time
    const nextRunAt = calculateNextRunForWrite(
      input.scheduleType,
      input.scheduleValue,
      input.timezone || 'UTC'
    )

    if (!nextRunAt) {
      const { translate } = await resolveTranslations()
      throw new CrudHttpError(422, {
        error: translate('scheduler.error.invalid_schedule_value', 'Invalid schedule value.'),
      })
    }

    if (input.targetType === 'queue' && input.targetQueue) {
      await assertQueueTargetAuthorizedForActor(ctx, input.targetQueue, {
        tenantId: input.tenantId ?? null,
        organizationId: input.organizationId ?? null,
      })
      await assertQueueTargetPayloadAllowed(input.targetQueue, input.targetPayload)
    }

    if (input.targetType === 'command') {
      await assertCommandTargetAuthorizedForActor(ctx, {
        commandId: input.targetCommand,
        tenantId: input.tenantId ?? null,
        organizationId: input.organizationId ?? null,
      })
    }

    const schedule = await withTenantActiveScheduleSlot(em, input.tenantId, isEnabled, () => {
      const created = em.create(ScheduledJob, {
        name: input.name,
        description: input.description ?? null,
        scopeType: input.scopeType,
        organizationId: input.organizationId ?? null,
        tenantId: input.tenantId ?? null,
        scheduleType: input.scheduleType,
        scheduleValue: input.scheduleValue,
        timezone: input.timezone ?? 'UTC',
        targetType: input.targetType,
        targetQueue: input.targetQueue ?? null,
        targetCommand: input.targetCommand ?? null,
        targetPayload: input.targetPayload ?? null,
        requireFeature: input.requireFeature ?? null,
        isEnabled,
        sourceType: 'user',
        sourceModule: null,
        nextRunAt,
        createdByUserId: resolveCommandActorUserId(ctx),
        updatedByUserId: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      em.persist(created)
      return created
    })

    await emitScheduledJobCrudSideEffects(ctx, 'created', schedule, 'execute')

    return { id: schedule.id }
  },

  async captureAfter(_input, result, ctx) {
    const em = ctx.container.resolve<EntityManager>('em')
    return await loadScheduleSnapshot(em, result.id)
  },

  async buildLog({ result, ctx, snapshots }) {
    const { translate } = await resolveTranslations()
    const after = snapshots.after as ScheduleSnapshot | undefined

    return {
      actionLabel: translate('scheduler.audit.create', 'Create schedule'),
      resourceKind: 'scheduler.job',
      resourceId: result.id,
      tenantId: after?.tenantId || null,
      organizationId: after?.organizationId || null,
      snapshotAfter: after,
      payload: { undo: { after } },
    }
  },

  async undo({ logEntry, ctx }) {
    const after = extractUndoPayload<UndoPayload<ScheduleSnapshot>>(logEntry)?.after
    if (!after) return

    const em = ctx.container.resolve<EntityManager>('em').fork()
    const schedule = await em.findOne(ScheduledJob, { id: after.id })
    await authorizeScheduleTargets(ctx, schedule ? [after, schedule] : [after])

    if (schedule) {
      await em.remove(schedule).flush()
      await syncBullMQAfterUndo(ctx, schedule, { removed: true })
      await emitScheduledJobCrudSideEffects(ctx, 'deleted', schedule, 'undo')
    }
  },

  async redo({ logEntry, ctx }) {
    const after = resolveRedoSnapshot<ScheduleSnapshot>(logEntry)
    if (!after?.id) {
      throw new CrudHttpError(400, { error: '[internal] redo snapshot unavailable for create command' })
    }

    const em = ctx.container.resolve<EntityManager>('em').fork()
    const existing = await em.findOne(ScheduledJob, { id: after.id })
    await authorizeScheduleTargets(ctx, existing ? [after, existing] : [after], { payloadTargets: [after] })
    const alreadyActive = Boolean(existing && existing.isEnabled && !existing.deletedAt)
    let schedule: ScheduledJob
    try {
      schedule = await withTenantActiveScheduleSlot(em, after.tenantId, after.sourceType === 'user' && after.isEnabled && !alreadyActive, () => {
        if (!existing) return materializeScheduleFromSnapshot(em, after)
        existing.deletedAt = null
        existing.triggerRevision = (existing.triggerRevision ?? 1) + 1
        return existing
      })
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw conflict('[internal] Cannot redo: a record with the same unique key already exists.')
      }
      throw err
    }

    await syncBullMQAfterUndo(ctx, schedule)
    await emitScheduledJobCrudSideEffects(ctx, 'created', schedule, 'execute')
    return { id: schedule.id }
  },
}

/**
 * UPDATE SCHEDULE COMMAND
 */
const updateScheduleCommand: CommandHandler<ScheduleUpdateInput, { ok: boolean }> = {
  id: 'scheduler.jobs.update',
  replayAuthorization: {
    features: ['scheduler.jobs.manage'],
    resolveScope: createScheduleReplayScopeResolver('update'),
  },
  authorizeReplay: (params) => authorizeScheduleReplay('update', params),

  async prepare(input, ctx) {
    const em = ctx.container.resolve<EntityManager>('em')
    const before = await loadScheduleSnapshot(em, input.id)
    return { before }
  },

  async execute(input, ctx) {
    const em = ctx.container.resolve<EntityManager>('em').fork()

    const schedule = await em.findOne(ScheduledJob, { id: input.id, deletedAt: null })
    if (!schedule) {
      enforceRecordGoneIsConflict({
        resourceKind: 'scheduler.job',
        resourceId: input.id,
        request: ctx.request,
      })
      throw await scheduleNotFoundError()
    }

    if (schedule.tenantId) ensureTenantScope(ctx, schedule.tenantId)
    ensureCanManageSystemScopedJob(ctx, schedule)
    const scheduleOrgId = normalizeNonEmptyOrganizationId(schedule.organizationId)
    if (scheduleOrgId) {
      ensureOrganizationScope(ctx, scheduleOrgId)
    } else {
      await ensureCanManageTenantWideJob(ctx, schedule)
    }

    if (ctx.request) {
      await enforceCommandOptimisticLockWithGuards(ctx.container, {
        resourceKind: 'scheduler.job',
        resourceId: schedule.id,
        current: schedule.updatedAt,
        request: ctx.request,
      })
    }

    // Module-authored schedules are trusted infrastructure wiring (#5213): their
    // target and payload are owned by the registering module. Submitting them
    // unchanged is a no-op (the edit form always resends every field) — only an
    // actual change to provenance-relevant values is rejected.
    const touchesModuleOwnedTarget =
      schedule.sourceType === 'module'
      && (
        targetValueChanged(input.targetType, schedule.targetType)
        || targetValueChanged(input.targetQueue, schedule.targetQueue)
        || targetValueChanged(input.targetCommand, schedule.targetCommand)
        || targetPayloadChanged(input.targetPayload, schedule.targetPayload)
      )
    if (touchesModuleOwnedTarget) {
      const { translate } = await resolveTranslations()
      throw new CrudHttpError(403, {
        error: translate(
          'scheduler.errors.module_target_immutable',
          'Module-authored schedules own their target; only operational fields can be updated here.',
        ),
      })
    }

    const activatesSchedule = schedule.sourceType === 'user' && input.isEnabled === true && schedule.isEnabled !== true

    const scheduleChanged = input.scheduleType !== undefined || input.scheduleValue !== undefined || input.timezone !== undefined
    const reenabling = input.isEnabled === true && schedule.isEnabled !== true

    const effectiveTargetType = input.targetType ?? schedule.targetType
    const effectiveQueue = input.targetType === 'command'
      ? null
      : (input.targetQueue ?? schedule.targetQueue)
    const effectiveCommand = input.targetType === 'queue'
      ? null
      : (input.targetCommand ?? schedule.targetCommand)
    const effectiveIsEnabled = input.isEnabled ?? schedule.isEnabled
    const queueChanged =
      effectiveTargetType === 'queue'
      && (
        targetValueChanged(input.targetQueue, schedule.targetQueue)
        || targetValueChanged(input.targetType, schedule.targetType)
        || targetPayloadChanged(input.targetPayload, schedule.targetPayload)
      )
    const queueActivationOrReschedule =
      effectiveTargetType === 'queue'
      && effectiveIsEnabled
      && (reenabling || scheduleChanged)
    if (effectiveTargetType === 'queue' && effectiveQueue) {
      const retargetedToUnapprovedQueue =
        input.targetQueue !== undefined
        && input.targetQueue !== schedule.targetQueue
        && !isSchedulerSafeQueue(input.targetQueue)
      // A save that leaves a user-authored row ACTIVE on an unapproved queue
      // restores the invariant the update schema used to enforce; disabling the
      // row stays allowed so admins can remediate legacy targets from the UI.
      // (Dispatch-time re-verification remains the backstop either way.)
      const keepsUnapprovedQueueActive =
        effectiveIsEnabled && !isSchedulerSafeQueue(effectiveQueue)
      if (
        (retargetedToUnapprovedQueue || keepsUnapprovedQueueActive)
        && schedule.sourceType !== 'module'
      ) {
        const { translate } = await resolveTranslations()
        throw new CrudHttpError(422, {
          error: translate(
            'scheduler.errors.queue_not_approved',
            'Target queue is not an approved scheduler target. Only workers that opted into scheduling can be selected.',
          ),
        })
      }
      if (schedule.sourceType !== 'module' && (queueChanged || queueActivationOrReschedule)) {
        await assertQueueTargetAuthorizedForActor(ctx, effectiveQueue, {
          tenantId: schedule.tenantId ?? null,
          organizationId: schedule.organizationId ?? null,
        })
      }
      if (queueChanged) {
        const effectivePayload = input.targetPayload !== undefined
          ? input.targetPayload
          : schedule.targetPayload
        await assertQueueTargetPayloadAllowed(effectiveQueue, effectivePayload)
      }
    }

    const commandTargetOrScheduleChanged =
      targetValueChanged(input.targetType, schedule.targetType)
      || targetValueChanged(input.targetCommand, schedule.targetCommand)
      || targetPayloadChanged(input.targetPayload, schedule.targetPayload)
      || scheduleChanged
      || reenabling
    if (effectiveTargetType === 'command' && (commandTargetOrScheduleChanged || effectiveIsEnabled)) {
      await assertCommandTargetAuthorizedForActor(ctx, {
        commandId: effectiveCommand,
        tenantId: schedule.tenantId ?? null,
        organizationId: schedule.organizationId ?? null,
      })
    }

    const nextRunAt = scheduleChanged || reenabling
      ? calculateNextRunForWrite(
        input.scheduleType ?? schedule.scheduleType,
        input.scheduleValue ?? schedule.scheduleValue,
        input.timezone ?? schedule.timezone,
      )
      : null

    if ((scheduleChanged || reenabling) && !nextRunAt) {
      const { translate } = await resolveTranslations()
      throw new CrudHttpError(422, {
        error: translate('scheduler.error.invalid_schedule_value', 'Invalid schedule value.'),
      })
    }

    await withTenantActiveScheduleSlot(em, schedule.tenantId, activatesSchedule, () => {
      const semanticChanged = (
        (input.scheduleType !== undefined && input.scheduleType !== schedule.scheduleType)
        || (input.scheduleValue !== undefined && input.scheduleValue !== schedule.scheduleValue)
        || (input.timezone !== undefined && input.timezone !== schedule.timezone)
        || (input.isEnabled !== undefined && input.isEnabled !== schedule.isEnabled)
        || (input.requireFeature !== undefined && (input.requireFeature || null) !== (schedule.requireFeature || null))
        || targetValueChanged(input.targetType, schedule.targetType)
        || targetValueChanged(input.targetQueue, schedule.targetQueue)
        || targetValueChanged(input.targetCommand, schedule.targetCommand)
        || targetPayloadChanged(input.targetPayload, schedule.targetPayload)
      )
      // Update fields
      if (input.name !== undefined) schedule.name = input.name
      if (input.description !== undefined) schedule.description = input.description ?? null
      if (input.scheduleType !== undefined) schedule.scheduleType = input.scheduleType
      if (input.scheduleValue !== undefined) schedule.scheduleValue = input.scheduleValue
      if (input.timezone !== undefined) schedule.timezone = input.timezone
      if (input.targetPayload !== undefined) schedule.targetPayload = input.targetPayload ?? null
      if (input.requireFeature !== undefined) schedule.requireFeature = input.requireFeature || null
      if (input.isEnabled !== undefined) schedule.isEnabled = input.isEnabled

      // Handle target type changes - clear stale values when switching between queue and command
      if (input.targetType !== undefined) {
        schedule.targetType = input.targetType

        if (input.targetType === 'queue') {
          // Switching to queue: set new queue and clear command
          if (input.targetQueue !== undefined) schedule.targetQueue = input.targetQueue
          schedule.targetCommand = null
        } else if (input.targetType === 'command') {
          // Switching to command: set new command and clear queue
          if (input.targetCommand !== undefined) schedule.targetCommand = input.targetCommand
          schedule.targetQueue = null
        }
      } else {
        // targetType not changing, but allow updating individual target fields
        if (input.targetQueue !== undefined) schedule.targetQueue = input.targetQueue
        if (input.targetCommand !== undefined) schedule.targetCommand = input.targetCommand
      }

      if (semanticChanged) {
        schedule.triggerRevision = (schedule.triggerRevision ?? 1) + 1
      }

      if (nextRunAt) {
        schedule.nextRunAt = nextRunAt
      }

      schedule.updatedAt = new Date()
      schedule.updatedByUserId = resolveCommandActorUserId(ctx)
    })

    await emitScheduledJobCrudSideEffects(ctx, 'updated', schedule, 'execute')

    return { ok: true }
  },

  async captureAfter(input, _result, ctx) {
    const em = ctx.container.resolve<EntityManager>('em')
    return await loadScheduleSnapshot(em, input.id)
  },

  async buildLog({ input, ctx, snapshots }) {
    const { translate } = await resolveTranslations()
    const before = snapshots.before as ScheduleSnapshot | undefined
    const after = snapshots.after as ScheduleSnapshot | undefined

    return {
      actionLabel: translate('scheduler.audit.update', 'Update schedule'),
      resourceKind: 'scheduler.job',
      resourceId: input.id,
      tenantId: after?.tenantId || null,
      organizationId: after?.organizationId || null,
      snapshotBefore: before,
      snapshotAfter: after,
      payload: { undo: { before, after } },
    }
  },

  async undo({ logEntry, ctx }) {
    const before = extractUndoPayload<UndoPayload<ScheduleSnapshot>>(logEntry)?.before
    if (!before) return

    const em = ctx.container.resolve<EntityManager>('em').fork()
    const schedule = await em.findOne(ScheduledJob, { id: before.id })
    await authorizeScheduleTargets(ctx, schedule ? [before, schedule] : [before], { payloadTargets: [before] })

    if (schedule) {
      const activatesSchedule = before.sourceType === 'user' && before.isEnabled && !schedule.isEnabled && !schedule.deletedAt
      const scheduleDefinitionChanged =
        schedule.scheduleType !== before.scheduleType
        || schedule.scheduleValue !== before.scheduleValue
        || schedule.timezone !== before.timezone
      const reenabling = before.isEnabled === true && schedule.isEnabled !== true
      const restoredNextRunAt = reenabling
        ? calculateNextRunForWrite(before.scheduleType, before.scheduleValue, before.timezone)
        : scheduleDefinitionChanged
          ? recalculateNextRun(before.scheduleType, before.scheduleValue, before.timezone)
          : null

      await withTenantActiveScheduleSlot(em, before.tenantId, activatesSchedule, () => {
        const semanticRestored = (
          scheduleDefinitionChanged
          || schedule.isEnabled !== before.isEnabled
          || schedule.scopeType !== before.scopeType
          || (schedule.organizationId ?? null) !== before.organizationId
          || (schedule.tenantId ?? null) !== before.tenantId
          || schedule.targetType !== before.targetType
          || (schedule.targetQueue ?? null) !== before.targetQueue
          || (schedule.targetCommand ?? null) !== before.targetCommand
          || targetPayloadChanged(before.targetPayload, schedule.targetPayload)
          || (schedule.requireFeature ?? null) !== before.requireFeature
        )
        // Restore all fields
        schedule.name = before.name
        schedule.description = before.description
        schedule.scopeType = before.scopeType
        schedule.organizationId = before.organizationId
        schedule.tenantId = before.tenantId
        schedule.scheduleType = before.scheduleType
        schedule.scheduleValue = before.scheduleValue
        schedule.timezone = before.timezone
        schedule.targetType = before.targetType
        schedule.targetQueue = before.targetQueue
        schedule.targetCommand = before.targetCommand
        schedule.targetPayload = before.targetPayload
        schedule.requireFeature = before.requireFeature
        schedule.isEnabled = before.isEnabled
        schedule.sourceType = before.sourceType
        schedule.sourceModule = before.sourceModule
        if (before.createdByUserId !== undefined) {
          schedule.createdByUserId = before.createdByUserId
        }
        if (before.updatedByUserId !== undefined) {
          schedule.updatedByUserId = before.updatedByUserId
        }
        if (semanticRestored) {
          schedule.triggerRevision = (schedule.triggerRevision ?? 1) + 1
        }
        if (restoredNextRunAt) schedule.nextRunAt = restoredNextRunAt
        schedule.updatedAt = new Date()
      })
      await syncBullMQAfterUndo(ctx, schedule)
      await emitScheduledJobCrudSideEffects(ctx, 'updated', schedule, 'undo')
    }
  },
}

/**
 * DELETE SCHEDULE COMMAND
 */
const deleteScheduleCommand: CommandHandler<{ id: string }, { ok: boolean }> = {
  id: 'scheduler.jobs.delete',
  replayAuthorization: {
    features: ['scheduler.jobs.manage'],
    resolveScope: createScheduleReplayScopeResolver('delete'),
  },
  authorizeReplay: (params) => authorizeScheduleReplay('delete', params),

  async prepare(input, ctx) {
    const em = ctx.container.resolve<EntityManager>('em')
    const before = await loadScheduleSnapshot(em, input.id)
    return { before }
  },

  async execute(input, ctx) {
    const em = ctx.container.resolve<EntityManager>('em').fork()

    const schedule = await em.findOne(ScheduledJob, { id: input.id, deletedAt: null })
    if (!schedule) {
      enforceRecordGoneIsConflict({
        resourceKind: 'scheduler.job',
        resourceId: input.id,
        request: ctx.request,
      })
      throw await scheduleNotFoundError()
    }

    if (schedule.tenantId) ensureTenantScope(ctx, schedule.tenantId)
    ensureCanManageSystemScopedJob(ctx, schedule)
    const scheduleOrgId = normalizeNonEmptyOrganizationId(schedule.organizationId)
    if (scheduleOrgId) {
      ensureOrganizationScope(ctx, scheduleOrgId)
    } else {
      await ensureCanManageTenantWideJob(ctx, schedule)
    }

    if (ctx.request) {
      await enforceCommandOptimisticLockWithGuards(ctx.container, {
        resourceKind: 'scheduler.job',
        resourceId: schedule.id,
        current: schedule.updatedAt,
        request: ctx.request,
      })
    }

    // Soft delete
    schedule.deletedAt = new Date()
    schedule.triggerRevision = (schedule.triggerRevision ?? 1) + 1
    schedule.updatedAt = new Date()
    schedule.updatedByUserId = resolveCommandActorUserId(ctx)

    await em.flush()
    await emitScheduledJobCrudSideEffects(ctx, 'deleted', schedule, 'execute')

    return { ok: true }
  },

  async buildLog({ input, ctx, snapshots }) {
    const { translate } = await resolveTranslations()
    const before = snapshots.before as ScheduleSnapshot | undefined

    return {
      actionLabel: translate('scheduler.audit.delete', 'Delete schedule'),
      resourceKind: 'scheduler.job',
      resourceId: input.id,
      tenantId: before?.tenantId || null,
      organizationId: before?.organizationId || null,
      snapshotBefore: before,
      payload: { undo: { before } },
    }
  },

  async undo({ logEntry, ctx }) {
    const before = extractUndoPayload<UndoPayload<ScheduleSnapshot>>(logEntry)?.before
    if (!before) return

    const em = ctx.container.resolve<EntityManager>('em').fork()
    const existing = await em.findOne(ScheduledJob, { id: before.id })
    await authorizeScheduleTargets(ctx, existing ? [before, existing] : [before], {
      payloadTargets: [existing ?? before],
    })
    const restoresActiveSchedule = existing
      ? existing.sourceType === 'user' && existing.isEnabled && Boolean(existing.deletedAt)
      : before.sourceType === 'user' && before.isEnabled
    const tenantId = existing ? existing.tenantId : before.tenantId

    // Soft-deleted rows are restored by clearing `deletedAt`. A hard-removed row
    // (no surviving record) is re-materialized from the snapshot so undo is
    // robust to either deletion strategy — mirroring the sales reference undo.
    const schedule = await withTenantActiveScheduleSlot(em, tenantId, restoresActiveSchedule, () => {
      if (!existing) return materializeScheduleFromSnapshot(em, before)
      existing.deletedAt = null
      existing.triggerRevision = (existing.triggerRevision ?? 1) + 1
      existing.updatedAt = new Date()
      return existing
    })
    await syncBullMQAfterUndo(ctx, schedule)
    await emitScheduledJobCrudSideEffects(ctx, existing ? 'updated' : 'created', schedule, 'undo')
  },
}

// Register all commands
registerCommand(createScheduleCommand)
registerCommand(updateScheduleCommand)
registerCommand(deleteScheduleCommand)
