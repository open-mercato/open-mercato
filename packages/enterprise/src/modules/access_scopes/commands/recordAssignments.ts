import type { EntityManager } from '@mikro-orm/postgresql'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { emitCrudSideEffects, emitCrudUndoSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import { extractUndoPayload } from '@open-mercato/shared/lib/commands/undo'
import { badRequest, CrudHttpError, notFound } from '@open-mercato/shared/lib/crud/errors'
import { enforceCommandOptimisticLockWithGuards } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import type { CrudEventsConfig } from '@open-mercato/shared/lib/crud/types'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { isUniqueViolation } from '@open-mercato/shared/lib/db/pg-errors'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import {
  AccessScopeRecordAssignment,
  type AccessScopeRecordAssignmentRelation,
  type AccessScopeRecordShare,
} from '../data/entities'
import {
  accessScopeRecordAssignmentCreateSchema,
  accessScopeRecordAssignmentDeleteSchema,
  type AccessScopeRecordAssignmentCreateInput,
  type AccessScopeRecordAssignmentDeleteInput,
} from '../data/validators'
import {
  ACCESS_SCOPE_ASSIGNMENT_ERROR_CODES,
  assignmentBindingOf,
  createRecordAssignmentEnvironment,
  decideAssignment,
  decideRevocation,
  findLiveRecordAssignments,
  invalidateRecordAssignmentCaches,
  resolveAssignmentPermissions,
  toLiveAssignment,
  type AssignmentErrorCode,
  type RecordAssignmentEnvironment,
} from '../services/recordAssignments'
import {
  ACCESS_SCOPE_SHARE_ERROR_CODES,
  createRecordShareEnvironment,
  decideShare,
  RECORD_SHARES_SHARE_FEATURE,
  resolveSharePermissions,
} from '../services/recordShares'
import {
  announceRestoredShares,
  announceRevokedShares,
  loadRecordShareById,
  markManualSharesRevoked,
  markSharesRestored,
  readKeepSharesFlag,
} from '../services/recordShareStore'

export const ACCESS_SCOPE_RECORD_ASSIGNMENT_RESOURCE_KIND = 'access_scopes.record_assignment'

export type RecordAssignmentEventPayload = {
  id: string
  tenantId: string
  organizationId: string | null
  entityId: string
  recordId: string
  userId: string | null
  teamId: string | null
  relation: AccessScopeRecordAssignmentRelation
  assignedByUserId: string | null
}

export const accessScopeRecordAssignmentCrudEvents: CrudEventsConfig<AccessScopeRecordAssignment> = {
  module: 'access_scopes',
  entity: 'record_assignment',
  persistent: true,
  buildPayload: (ctx): RecordAssignmentEventPayload => ({
    id: ctx.entity.id,
    tenantId: ctx.entity.tenantId,
    organizationId: ctx.entity.organizationId,
    entityId: ctx.entity.entityId,
    recordId: ctx.entity.recordId,
    userId: ctx.entity.userId,
    teamId: ctx.entity.teamId,
    relation: ctx.entity.relation,
    assignedByUserId: ctx.entity.assignedByUserId,
  }),
}

export type AccessScopeRecordAssignmentSnapshot = {
  id: string
  tenantId: string
  organizationId: string | null
  entityId: string
  recordId: string
  userId: string | null
  teamId: string | null
  relation: AccessScopeRecordAssignmentRelation
  assignedByUserId: string | null
  deletedAt: string | null
  updatedAt: string
}

type RecordAssignmentUndoPayload = {
  created?: string | null
  displaced?: string[]
  deleted?: string | null
  revokedShares?: string[]
}

export type RecordAssignmentChangeResult = {
  id: string
  entityId: string
  recordId: string
  userId: string | null
  teamId: string | null
  relation: AccessScopeRecordAssignmentRelation
  updatedAt: string
  changed: boolean
  displacedIds: string[]
  revokedShareIds?: string[]
}

export type RecordAssignmentEnvironmentFactory = (ctx: CommandRuntimeContext) => RecordAssignmentEnvironment

const defaultEnvironmentFactory: RecordAssignmentEnvironmentFactory = (ctx) => createRecordAssignmentEnvironment(ctx.container, ctx.auth ?? undefined)

export function snapshotRecordAssignment(row: AccessScopeRecordAssignment): AccessScopeRecordAssignmentSnapshot {
  return {
    id: row.id,
    tenantId: row.tenantId,
    organizationId: row.organizationId,
    entityId: row.entityId,
    recordId: row.recordId,
    userId: row.userId,
    teamId: row.teamId,
    relation: row.relation,
    assignedByUserId: row.assignedByUserId,
    deletedAt: row.deletedAt ? row.deletedAt.toISOString() : null,
    updatedAt: row.updatedAt.toISOString(),
  }
}

function forkEm(ctx: CommandRuntimeContext): EntityManager {
  return ctx.container.resolve<EntityManager>('em').fork()
}

function commandTenantId(ctx: CommandRuntimeContext): string | null {
  return ctx.auth?.tenantId ?? ctx.tenantId ?? null
}

async function requireTenantId(ctx: CommandRuntimeContext): Promise<string> {
  const tenantId = commandTenantId(ctx)
  if (tenantId) return tenantId
  const { translate } = await resolveTranslations()
  throw badRequest(translate('access_scopes.errors.tenantRequired', 'Tenant context is required.'))
}

const ERROR_MESSAGES: Record<AssignmentErrorCode, { key: string; fallback: string; status: number }> = {
  ACCESS_SCOPE_ASSIGNMENT_UNSUPPORTED: {
    key: 'access_scopes.errors.assignmentUnsupported',
    fallback: 'This record type does not support assignments.',
    status: 400,
  },
  ACCESS_SCOPE_ASSIGNMENT_DENIED: {
    key: 'access_scopes.errors.assignmentDenied',
    fallback: 'You cannot assign this record to other users.',
    status: 403,
  },
  ACCESS_SCOPE_REASSIGN_DENIED: {
    key: 'access_scopes.errors.reassignDenied',
    fallback: 'You cannot reassign a record that belongs to another user.',
    status: 403,
  },
  ACCESS_SCOPE_WRITE_DENIED: {
    key: 'access_scopes.errors.writeDenied',
    fallback: 'You cannot change this record.',
    status: 403,
  },
  ACCESS_SCOPE_OWNER_CONFLICT: {
    key: 'access_scopes.errors.ownerConflict',
    fallback: 'This record got another owner in the meantime. Reload it and try again.',
    status: 409,
  },
}

async function assignmentError(code: AssignmentErrorCode): Promise<CrudHttpError> {
  const { translate } = await resolveTranslations()
  const message = ERROR_MESSAGES[code]
  return new CrudHttpError(message.status, { error: translate(message.key, message.fallback), code })
}

async function withOwnerConflictAsHttp<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation()
  } catch (error) {
    if (isUniqueViolation(error)) throw await assignmentError(ACCESS_SCOPE_ASSIGNMENT_ERROR_CODES.ownerConflict)
    throw error
  }
}

async function recordNotFound(): Promise<CrudHttpError> {
  const { translate } = await resolveTranslations()
  return notFound(translate('access_scopes.errors.recordNotFound', 'Record not found.'))
}

async function loadAccessibleRecord(
  env: RecordAssignmentEnvironment,
  input: { tenantId: string; entityId: string; recordId: string },
) {
  const binding = assignmentBindingOf(input.entityId)
  if (!binding) throw await assignmentError(ACCESS_SCOPE_ASSIGNMENT_ERROR_CODES.unsupported)
  const record = await env.loadRecord(input.entityId, input.recordId, input.tenantId)
  if (!record) throw await recordNotFound()
  const readFeature = binding.recordFeatures?.read
  if (readFeature && !(await env.hasFeatures([readFeature], record.organizationId))) throw await recordNotFound()
  if (!(await env.canRead(input.entityId, input.recordId, readFeature ? [readFeature] : []))) throw await recordNotFound()
  const callerUserId = await env.resolveCallerUserId()
  if (!callerUserId) throw await assignmentError(ACCESS_SCOPE_ASSIGNMENT_ERROR_CODES.denied)
  return { binding, record, callerUserId }
}

function emitAssignmentChange(
  ctx: CommandRuntimeContext,
  row: AccessScopeRecordAssignment,
  action: 'created' | 'deleted',
  undo = false,
): Promise<void> {
  const dataEngine = tryResolve<DataEngine>(ctx.container, 'dataEngine')
  if (!dataEngine) return Promise.resolve()
  const options = {
    dataEngine,
    action,
    entity: row,
    identifiers: { id: row.id, tenantId: row.tenantId, organizationId: row.organizationId },
    events: accessScopeRecordAssignmentCrudEvents,
  }
  return undo ? emitCrudUndoSideEffects(options) : emitCrudSideEffects(options)
}

function resultOf(row: AccessScopeRecordAssignment, changed: boolean, displacedIds: string[]): RecordAssignmentChangeResult {
  return {
    id: row.id,
    entityId: row.entityId,
    recordId: row.recordId,
    userId: row.userId,
    teamId: row.teamId,
    relation: row.relation,
    updatedAt: row.updatedAt.toISOString(),
    changed,
    displacedIds,
  }
}

async function loadAssignmentById(em: EntityManager, tenantId: string, id: string): Promise<AccessScopeRecordAssignment | null> {
  return findOneWithDecryption(em, AccessScopeRecordAssignment, { id, tenantId }, undefined, { tenantId, organizationId: null })
}

function buildCreateRecordAssignmentCommand(environmentFactory: RecordAssignmentEnvironmentFactory): CommandHandler<AccessScopeRecordAssignmentCreateInput, RecordAssignmentChangeResult> {
  return {
    id: 'access_scopes.record_assignments.create',
    replayAuthorization: { custom: true },
    async execute(rawInput, ctx) {
      const input = accessScopeRecordAssignmentCreateSchema.parse(rawInput)
      const tenantId = await requireTenantId(ctx)
      const env = environmentFactory(ctx)
      const { binding, record, callerUserId } = await loadAccessibleRecord(env, { tenantId, ...input })
      const target = { userId: input.userId ?? null, teamId: input.teamId ?? null }
      if (target.userId && !(await env.userExists(target.userId, tenantId))) {
        const { translate } = await resolveTranslations()
        throw notFound(translate('access_scopes.errors.userNotFound', 'The selected user was not found.'))
      }
      if (target.teamId && !(await env.teamExists(target.teamId, tenantId))) {
        const { translate } = await resolveTranslations()
        throw notFound(translate('access_scopes.errors.teamNotFound', 'The selected team was not found.'))
      }
      const permissions = await resolveAssignmentPermissions(env, {
        entityId: input.entityId,
        recordId: input.recordId,
        binding,
        record,
        callerUserId,
      })
      const em = forkEm(ctx)
      let created: AccessScopeRecordAssignment | null = null
      let existing: AccessScopeRecordAssignment | null = null
      const displaced: AccessScopeRecordAssignment[] = []
      const keepShares = input.keepShares === true || readKeepSharesFlag(ctx.request)
      const shareCleanup = { entityId: input.entityId, tenantId, recordIds: [input.recordId] }
      let revokedShares: AccessScopeRecordShare[] = []
      await withOwnerConflictAsHttp(() => withAtomicFlush(em, [
        async () => {
          const live = await findLiveRecordAssignments(em, tenantId, input.entityId, input.recordId)
          const decision = decideAssignment({
            target,
            relation: input.relation,
            live: live.map(toLiveAssignment),
            columnOwnerUserIds: record.columnOwnerUserIds,
            ...permissions,
          })
          if (!decision.ok) throw await assignmentError(decision.code)
          if (decision.existing) {
            existing = live.find((row) => row.id === decision.existing?.id) ?? null
            return
          }
          const displacedIds = new Set(decision.displaced.map((row) => row.id))
          for (const row of live) {
            if (!displacedIds.has(row.id)) continue
            row.deletedAt = new Date()
            displaced.push(row)
          }
        },
        () => {
          if (existing) return
          created = em.create(AccessScopeRecordAssignment, {
            tenantId,
            organizationId: record.organizationId,
            entityId: input.entityId,
            recordId: input.recordId,
            userId: target.userId,
            teamId: target.teamId,
            relation: input.relation,
            assignedByUserId: callerUserId,
          })
          em.persist(created)
        },
        async () => {
          const transferred = displaced.some((previous) => previous.userId !== target.userId || previous.teamId !== target.teamId)
          if (!binding.sharing || !transferred || keepShares) return
          revokedShares = await markManualSharesRevoked(em, shareCleanup)
        },
      ], { transaction: true, label: 'access_scopes.record_assignments.create' }))
      const kept = existing as AccessScopeRecordAssignment | null
      if (kept) return resultOf(kept, false, [])
      const row = created as AccessScopeRecordAssignment | null
      if (!row) throw new Error('[internal] access_scopes record assignment was not created')
      for (const previous of displaced) await emitAssignmentChange(ctx, previous, 'deleted')
      await emitAssignmentChange(ctx, row, 'created')
      await invalidateRecordAssignmentCaches(ctx.container, {
        tenantId,
        organizationId: record.organizationId,
        entityId: input.entityId,
        recordId: input.recordId,
        userIds: [row.userId, ...displaced.map((previous) => previous.userId)],
      })
      await announceRevokedShares(ctx.container, shareCleanup, revokedShares)
      return {
        ...resultOf(row, true, displaced.map((previous) => previous.id)),
        revokedShareIds: revokedShares.map((share) => share.id),
      }
    },
    captureAfter: async (_input, result, ctx) => {
      const tenantId = commandTenantId(ctx)
      if (!tenantId || !result?.id) return null
      const row = await loadAssignmentById(forkEm(ctx), tenantId, result.id)
      return row ? snapshotRecordAssignment(row) : null
    },
    buildLog: async ({ result, snapshots }) => {
      const after = (snapshots.after as AccessScopeRecordAssignmentSnapshot | undefined) ?? null
      const { translate } = await resolveTranslations()
      return {
        actionLabel: translate('access_scopes.audit.recordAssignments.create', 'Assign record'),
        resourceKind: ACCESS_SCOPE_RECORD_ASSIGNMENT_RESOURCE_KIND,
        resourceId: result?.id ?? null,
        tenantId: after?.tenantId ?? null,
        organizationId: after?.organizationId ?? null,
        snapshotBefore: null,
        snapshotAfter: after,
        payload: {
          undo: {
            created: result?.changed ? result.id : null,
            displaced: result?.displacedIds ?? [],
            revokedShares: result?.revokedShareIds ?? [],
          } satisfies RecordAssignmentUndoPayload,
        },
      }
    },
    authorizeReplay: async ({ operation, ctx, logEntry }) => {
      const tenantId = commandTenantId(ctx)
      if (!tenantId) throw await assignmentError(ACCESS_SCOPE_ASSIGNMENT_ERROR_CODES.denied)
      const payload = extractUndoPayload<RecordAssignmentUndoPayload>(logEntry)
      const after = (logEntry.snapshotAfter as AccessScopeRecordAssignmentSnapshot | undefined) ?? null
      const em = forkEm(ctx)
      const createdRow = payload?.created ? await loadAssignmentById(em, tenantId, payload.created) : null
      const displacedRows: AccessScopeRecordAssignment[] = []
      for (const id of payload?.displaced ?? []) {
        const row = await loadAssignmentById(em, tenantId, id)
        if (row) displacedRows.push(row)
      }
      const ref = createdRow ?? displacedRows[0] ?? after
      if (!ref || ref.tenantId !== tenantId) throw await assignmentError(ACCESS_SCOPE_ASSIGNMENT_ERROR_CODES.denied)
      const env = environmentFactory(ctx)
      const { binding, record, callerUserId } = await loadAccessibleRecord(env, {
        tenantId,
        entityId: ref.entityId,
        recordId: ref.recordId,
      })
      const permissions = await resolveAssignmentPermissions(env, {
        entityId: ref.entityId,
        recordId: ref.recordId,
        binding,
        record,
        callerUserId,
      })
      const live = (await findLiveRecordAssignments(em, tenantId, ref.entityId, ref.recordId)).map(toLiveAssignment)
      if (operation === 'undo') {
        if (createdRow) {
          const decision = decideRevocation({ assignment: toLiveAssignment(createdRow), ...permissions })
          if (!decision.ok) throw await assignmentError(decision.code)
        }
        for (const row of displacedRows) {
          const decision = decideAssignment({
            target: { userId: row.userId ?? null, teamId: row.teamId ?? null },
            relation: row.relation,
            live,
            columnOwnerUserIds: record.columnOwnerUserIds,
            ...permissions,
          })
          if (!decision.ok) throw await assignmentError(decision.code)
        }
        const revokedShareIds = payload?.revokedShares ?? []
        if (revokedShareIds.length > 0) {
          if (!binding.sharing) throw await assignmentError(ACCESS_SCOPE_ASSIGNMENT_ERROR_CODES.denied)
          const shareEnv = createRecordShareEnvironment(ctx.container, ctx.auth ?? undefined)
          const shareCallerUserId = await shareEnv.resolveCallerUserId()
          const hasShareFeature = Boolean(shareCallerUserId)
            && await shareEnv.hasFeatures([RECORD_SHARES_SHARE_FEATURE], record.organizationId)
          if (!shareCallerUserId || !hasShareFeature) {
            const { translate } = await resolveTranslations()
            throw new CrudHttpError(403, {
              error: translate('access_scopes.errors.shareDenied', 'You cannot share this record.'),
              code: ACCESS_SCOPE_SHARE_ERROR_CODES.denied,
            })
          }
          const sharePermissions = await resolveSharePermissions(shareEnv, {
            entityId: ref.entityId,
            recordId: ref.recordId,
            binding,
            organizationId: record.organizationId,
            callerUserId: shareCallerUserId,
            tenantId,
          })
          for (const shareId of revokedShareIds) {
            const share = await loadRecordShareById(em, tenantId, shareId)
            if (!share) continue
            if (share.tenantId !== tenantId || share.entityId !== ref.entityId || share.recordId !== ref.recordId) {
              throw await assignmentError(ACCESS_SCOPE_ASSIGNMENT_ERROR_CODES.denied)
            }
            const shareDecision = decideShare({ access: share.access, ...sharePermissions })
            if (!shareDecision.ok) {
              const { translate } = await resolveTranslations()
              throw new CrudHttpError(403, {
                error: translate('access_scopes.errors.shareDenied', 'You cannot share this record.'),
                code: shareDecision.code,
              })
            }
          }
        }
        return
      }
      if (!after) throw await assignmentError(ACCESS_SCOPE_ASSIGNMENT_ERROR_CODES.denied)
      const decision = decideAssignment({
        target: { userId: after.userId ?? null, teamId: after.teamId ?? null },
        relation: after.relation,
        live,
        columnOwnerUserIds: record.columnOwnerUserIds,
        ...permissions,
      })
      if (!decision.ok) throw await assignmentError(decision.code)
    },
    undo: async ({ ctx, logEntry }) => {
      const payload = extractUndoPayload<RecordAssignmentUndoPayload>(logEntry)
      await undoAssignmentChange(ctx, payload)
    },
  }
}

function buildDeleteRecordAssignmentCommand(environmentFactory: RecordAssignmentEnvironmentFactory): CommandHandler<AccessScopeRecordAssignmentDeleteInput, RecordAssignmentChangeResult> {
  return {
    id: 'access_scopes.record_assignments.delete',
    replayAuthorization: { custom: true },
    async prepare(rawInput, ctx) {
      const input = accessScopeRecordAssignmentDeleteSchema.parse(rawInput)
      const tenantId = commandTenantId(ctx)
      if (!tenantId) return {}
      const row = await loadAssignmentById(forkEm(ctx), tenantId, input.id)
      return row ? { before: snapshotRecordAssignment(row) } : {}
    },
    async execute(rawInput, ctx) {
      const input = accessScopeRecordAssignmentDeleteSchema.parse(rawInput)
      const tenantId = await requireTenantId(ctx)
      const em = forkEm(ctx)
      const current = await loadAssignmentById(em, tenantId, input.id)
      if (!current || current.deletedAt) {
        const { translate } = await resolveTranslations()
        throw notFound(translate('access_scopes.errors.assignmentNotFound', 'Assignment not found.'))
      }
      const env = environmentFactory(ctx)
      const { binding, record, callerUserId } = await loadAccessibleRecord(env, {
        tenantId,
        entityId: current.entityId,
        recordId: current.recordId,
      })
      const permissions = await resolveAssignmentPermissions(env, {
        entityId: current.entityId,
        recordId: current.recordId,
        binding,
        record,
        callerUserId,
      })
      const decision = decideRevocation({ assignment: toLiveAssignment(current), ...permissions })
      if (!decision.ok) throw await assignmentError(decision.code)
      await withAtomicFlush(em, [
        async () => {
          await enforceCommandOptimisticLockWithGuards(ctx.container, {
            resourceKind: ACCESS_SCOPE_RECORD_ASSIGNMENT_RESOURCE_KIND,
            resourceId: current.id,
            current: current.updatedAt,
            expected: input.updatedAt ?? null,
            request: ctx.request ?? null,
          })
          current.deletedAt = new Date()
        },
      ], { transaction: true, label: 'access_scopes.record_assignments.delete' })
      await emitAssignmentChange(ctx, current, 'deleted')
      await invalidateRecordAssignmentCaches(ctx.container, {
        tenantId,
        organizationId: current.organizationId,
        entityId: current.entityId,
        recordId: current.recordId,
        userIds: [current.userId],
      })
      return resultOf(current, true, [])
    },
    buildLog: async ({ input, snapshots }) => {
      const before = (snapshots.before as AccessScopeRecordAssignmentSnapshot | undefined) ?? null
      const { translate } = await resolveTranslations()
      return {
        actionLabel: translate('access_scopes.audit.recordAssignments.delete', 'Revoke record assignment'),
        resourceKind: ACCESS_SCOPE_RECORD_ASSIGNMENT_RESOURCE_KIND,
        resourceId: before?.id ?? accessScopeRecordAssignmentDeleteSchema.parse(input).id,
        tenantId: before?.tenantId ?? null,
        organizationId: before?.organizationId ?? null,
        snapshotBefore: before,
        snapshotAfter: null,
        payload: { undo: { deleted: before?.id ?? null } satisfies RecordAssignmentUndoPayload },
      }
    },
    authorizeReplay: async ({ operation, ctx, logEntry }) => {
      const tenantId = commandTenantId(ctx)
      if (!tenantId) throw await assignmentError(ACCESS_SCOPE_ASSIGNMENT_ERROR_CODES.denied)
      const before = (logEntry.snapshotBefore as AccessScopeRecordAssignmentSnapshot | undefined) ?? null
      const payload = extractUndoPayload<RecordAssignmentUndoPayload>(logEntry)
      const em = forkEm(ctx)
      const row = payload?.deleted ? await loadAssignmentById(em, tenantId, payload.deleted) : null
      const ref = row ?? before
      if (!ref || ref.tenantId !== tenantId) throw await assignmentError(ACCESS_SCOPE_ASSIGNMENT_ERROR_CODES.denied)
      const env = environmentFactory(ctx)
      const { binding, record, callerUserId } = await loadAccessibleRecord(env, {
        tenantId,
        entityId: ref.entityId,
        recordId: ref.recordId,
      })
      const permissions = await resolveAssignmentPermissions(env, {
        entityId: ref.entityId,
        recordId: ref.recordId,
        binding,
        record,
        callerUserId,
      })
      if (operation === 'undo') {
        const live = (await findLiveRecordAssignments(em, tenantId, ref.entityId, ref.recordId)).map(toLiveAssignment)
        const decision = decideAssignment({
          target: { userId: ref.userId ?? null, teamId: ref.teamId ?? null },
          relation: ref.relation,
          live,
          columnOwnerUserIds: record.columnOwnerUserIds,
          ...permissions,
        })
        if (!decision.ok) throw await assignmentError(decision.code)
        return
      }
      const decision = decideRevocation({
        assignment: { id: ref.id, relation: ref.relation, userId: ref.userId ?? null, teamId: ref.teamId ?? null },
        ...permissions,
      })
      if (!decision.ok) throw await assignmentError(decision.code)
    },
    undo: async ({ ctx, logEntry }) => {
      const payload = extractUndoPayload<RecordAssignmentUndoPayload>(logEntry)
      await undoAssignmentChange(ctx, payload)
    },
  }
}

export function createRecordAssignmentCommands(environmentFactory: RecordAssignmentEnvironmentFactory = defaultEnvironmentFactory) {
  return {
    assign: buildCreateRecordAssignmentCommand(environmentFactory),
    revoke: buildDeleteRecordAssignmentCommand(environmentFactory),
  }
}

async function hasOtherLiveOwner(em: EntityManager, tenantId: string, row: AccessScopeRecordAssignment): Promise<boolean> {
  const live = await findLiveRecordAssignments(em, tenantId, row.entityId, row.recordId)
  return live.some((entry) => entry.relation === 'owner' && entry.id !== row.id)
}

async function hasOtherLiveAssignee(em: EntityManager, tenantId: string, row: AccessScopeRecordAssignment): Promise<boolean> {
  const live = await findLiveRecordAssignments(em, tenantId, row.entityId, row.recordId)
  return live.some((entry) => (
    entry.relation === 'assignee'
    && entry.id !== row.id
    && entry.userId === row.userId
    && entry.teamId === row.teamId
  ))
}

async function undoAssignmentChange(ctx: CommandRuntimeContext, payload: RecordAssignmentUndoPayload | null): Promise<void> {
  const tenantId = commandTenantId(ctx)
  if (!tenantId || !payload) return
  const em = forkEm(ctx)
  const removed: AccessScopeRecordAssignment[] = []
  const restored: AccessScopeRecordAssignment[] = []
  let restoredShares: AccessScopeRecordShare[] = []
  await withOwnerConflictAsHttp(() => withAtomicFlush(em, [
    async () => {
      if (payload.created) {
        const row = await loadAssignmentById(em, tenantId, payload.created)
        if (row && !row.deletedAt) {
          row.deletedAt = new Date()
          removed.push(row)
        }
      }
    },
    async () => {
      const candidates: AccessScopeRecordAssignment[] = []
      const seenAssignees = new Set<string>()
      for (const id of [...(payload.displaced ?? []), ...(payload.deleted ? [payload.deleted] : [])]) {
        const row = await loadAssignmentById(em, tenantId, id)
        if (row && row.deletedAt) candidates.push(row)
      }
      const toRestore: AccessScopeRecordAssignment[] = []
      for (const row of candidates) {
        if (row.relation === 'owner' && await hasOtherLiveOwner(em, tenantId, row)) {
          throw await assignmentError(ACCESS_SCOPE_ASSIGNMENT_ERROR_CODES.ownerConflict)
        }
        if (row.relation === 'assignee') {
          const assigneeKey = `${row.entityId}:${row.recordId}:${row.userId ?? ''}:${row.teamId ?? ''}`
          if (seenAssignees.has(assigneeKey) || await hasOtherLiveAssignee(em, tenantId, row)) {
            continue
          }
          seenAssignees.add(assigneeKey)
        }
        toRestore.push(row)
      }
      for (const row of toRestore) {
        row.deletedAt = null
        restored.push(row)
      }
    },
    async () => {
      restoredShares = await markSharesRestored(em, tenantId, payload.revokedShares ?? [])
    },
  ], { transaction: true, label: 'access_scopes.record_assignments.undo' }))
  for (const row of removed) await emitAssignmentChange(ctx, row, 'deleted', true)
  for (const row of restored) await emitAssignmentChange(ctx, row, 'created', true)
  for (const row of [...removed, ...restored]) {
    await invalidateRecordAssignmentCaches(ctx.container, {
      tenantId,
      organizationId: row.organizationId,
      entityId: row.entityId,
      recordId: row.recordId,
      userIds: [row.userId],
    })
  }
  await announceRestoredShares(ctx.container, tenantId, restoredShares)
}

const createRecordAssignmentCommand = buildCreateRecordAssignmentCommand(defaultEnvironmentFactory)
const deleteRecordAssignmentCommand = buildDeleteRecordAssignmentCommand(defaultEnvironmentFactory)

registerCommand(createRecordAssignmentCommand)
registerCommand(deleteRecordAssignmentCommand)

export { createRecordAssignmentCommand, deleteRecordAssignmentCommand }
