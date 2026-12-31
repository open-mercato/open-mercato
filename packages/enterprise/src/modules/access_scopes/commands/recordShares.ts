import type { EntityManager } from '@mikro-orm/postgresql'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { extractUndoPayload } from '@open-mercato/shared/lib/commands/undo'
import { badRequest, CrudHttpError, notFound } from '@open-mercato/shared/lib/crud/errors'
import { enforceCommandOptimisticLockWithGuards } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { withUniqueViolationAs } from '../lib/uniqueConflicts'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import {
  AccessScopeRecordShare,
  type AccessScopeRecordShareAccess,
  type AccessScopeRecordShareGranteeKind,
  type AccessScopeRecordShareSource,
} from '../data/entities'
import {
  accessScopeRecordShareCommandCreateSchema,
  accessScopeRecordShareDeleteSchema,
  accessScopeRecordShareUpdateSchema,
  type AccessScopeRecordShareCommandCreateInput,
  type AccessScopeRecordShareDeleteInput,
  type AccessScopeRecordShareUpdateInput,
} from '../data/validators'
import {
  ACCESS_SCOPE_SHARE_ERROR_CODES,
  createRecordShareEnvironment,
  decideShare,
  decideShareRevocation,
  RECORD_SHARES_SHARE_FEATURE,
  RECORD_SHARES_VIEW_FEATURE,
  resolveSharePermissions,
  sharingBindingOf,
  type RecordShareEnvironment,
  type ShareErrorCode,
} from '../services/recordShares'
import {
  ACCESS_SCOPE_RECORD_SHARE_RESOURCE_KIND,
  emitRecordShareChange,
  findLiveRecordShares,
  invalidateRecordShareCaches,
  loadRecordShareById,
  restoreRecordShares,
} from '../services/recordShareStore'

export { ACCESS_SCOPE_RECORD_SHARE_RESOURCE_KIND }

export type AccessScopeRecordShareSnapshot = {
  id: string
  tenantId: string
  organizationId: string | null
  entityId: string
  recordId: string
  granteeKind: AccessScopeRecordShareGranteeKind
  granteeId: string
  access: AccessScopeRecordShareAccess
  sharedByUserId: string | null
  source: AccessScopeRecordShareSource
  note: string | null
  deletedAt: string | null
  updatedAt: string
}

type RecordShareUndoPayload = {
  created?: string | null
  deleted?: string | null
  updated?: { id: string; access: AccessScopeRecordShareAccess } | null
}

export type RecordShareChangeResult = {
  id: string
  entityId: string
  recordId: string
  granteeKind: AccessScopeRecordShareGranteeKind
  granteeId: string
  access: AccessScopeRecordShareAccess
  updatedAt: string
  changed: boolean
  effective: boolean
}

export type RecordShareEnvironmentFactory = (ctx: CommandRuntimeContext) => RecordShareEnvironment

const defaultEnvironmentFactory: RecordShareEnvironmentFactory = (ctx) => createRecordShareEnvironment(ctx.container, ctx.auth ?? undefined, ctx.request)

export function snapshotRecordShare(row: AccessScopeRecordShare): AccessScopeRecordShareSnapshot {
  return {
    id: row.id,
    tenantId: row.tenantId,
    organizationId: row.organizationId,
    entityId: row.entityId,
    recordId: row.recordId,
    granteeKind: row.granteeKind,
    granteeId: row.granteeId,
    access: row.access,
    sharedByUserId: row.sharedByUserId,
    source: row.source,
    note: row.note,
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

const ERROR_MESSAGES: Record<ShareErrorCode, { key: string; fallback: string; status: number }> = {
  ACCESS_SCOPE_SHARE_UNSUPPORTED: {
    key: 'access_scopes.errors.shareUnsupported',
    fallback: 'This record type does not support sharing.',
    status: 400,
  },
  ACCESS_SCOPE_SHARE_DENIED: {
    key: 'access_scopes.errors.shareDenied',
    fallback: 'Only the record owner or a user allowed to manage shares can share this record.',
    status: 403,
  },
  ACCESS_SCOPE_ESCALATION: {
    key: 'access_scopes.errors.shareEscalation',
    fallback: 'You cannot share more access than you have on this record.',
    status: 403,
  },
  ACCESS_SCOPE_SHARE_EXISTS: {
    key: 'access_scopes.errors.shareExists',
    fallback: 'This record is already shared with this grantee. Change the existing share instead.',
    status: 409,
  },
}

export async function shareError(code: ShareErrorCode, extra: Record<string, unknown> = {}): Promise<CrudHttpError> {
  const { translate } = await resolveTranslations()
  const message = ERROR_MESSAGES[code]
  return new CrudHttpError(message.status, { error: translate(message.key, message.fallback), code, ...extra })
}

async function recordNotFound(): Promise<CrudHttpError> {
  const { translate } = await resolveTranslations()
  return notFound(translate('access_scopes.errors.recordNotFound', 'Record not found.'))
}

async function shareNotFound(): Promise<CrudHttpError> {
  const { translate } = await resolveTranslations()
  return notFound(translate('access_scopes.errors.shareNotFound', 'Share not found.'))
}

export async function loadShareableRecord(
  env: RecordShareEnvironment,
  input: { tenantId: string; entityId: string; recordId: string; requireShareFeature?: boolean },
) {
  const binding = sharingBindingOf(input.entityId)
  if (!binding) throw await shareError(ACCESS_SCOPE_SHARE_ERROR_CODES.unsupported)
  const record = await env.loadRecord(input.entityId, input.recordId, input.tenantId)
  if (!record) throw await recordNotFound()
  const readFeature = binding.recordFeatures?.read
  if (readFeature && !(await env.hasFeatures([readFeature], record.organizationId))) throw await recordNotFound()
  if (!(await env.canRead(input.entityId, input.recordId, readFeature ? [readFeature] : []))) throw await recordNotFound()
  const callerUserId = await env.resolveCallerUserId()
  if (!callerUserId) throw await shareError(ACCESS_SCOPE_SHARE_ERROR_CODES.denied)
  if (input.requireShareFeature !== false && !(await env.hasFeatures([RECORD_SHARES_SHARE_FEATURE], record.organizationId))) {
    throw await shareError(ACCESS_SCOPE_SHARE_ERROR_CODES.denied)
  }
  return { binding, record, callerUserId }
}

function resultOf(row: AccessScopeRecordShare, changed: boolean, effective: boolean): RecordShareChangeResult {
  return {
    id: row.id,
    entityId: row.entityId,
    recordId: row.recordId,
    granteeKind: row.granteeKind,
    granteeId: row.granteeId,
    access: row.access,
    updatedAt: row.updatedAt.toISOString(),
    changed,
    effective,
  }
}

async function permissionsFor(
  env: RecordShareEnvironment,
  tenantId: string,
  entityId: string,
  recordId: string,
  options?: { requireShareFeature?: boolean },
) {
  const { binding, record, callerUserId } = await loadShareableRecord(env, {
    tenantId,
    entityId,
    recordId,
    requireShareFeature: options?.requireShareFeature,
  })
  const permissions = await resolveSharePermissions(env, {
    entityId,
    recordId,
    binding,
    organizationId: record.organizationId,
    callerUserId,
    tenantId,
  })
  return { record, permissions }
}

async function authorizeShareRevocation(
  env: RecordShareEnvironment,
  tenantId: string,
  share: Pick<AccessScopeRecordShareSnapshot, 'entityId' | 'recordId' | 'granteeKind' | 'granteeId' | 'sharedByUserId'>,
): Promise<void> {
  const callerUserId = await env.resolveCallerUserId()
  const isSelfGrantee = Boolean(callerUserId && share.granteeKind === 'user' && share.granteeId === callerUserId)
  const { permissions } = await permissionsFor(env, tenantId, share.entityId, share.recordId, {
    requireShareFeature: !isSelfGrantee,
  })
  const decision = decideShareRevocation({ share, ...permissions })
  if (!decision.ok) throw await shareError(decision.code)
}

async function invalidateFor(ctx: CommandRuntimeContext, row: AccessScopeRecordShare): Promise<void> {
  await invalidateRecordShareCaches(ctx.container, {
    tenantId: row.tenantId,
    organizationId: row.organizationId,
    entityId: row.entityId,
    recordId: row.recordId,
    grantees: [row],
  })
}

async function loadLiveShare(em: EntityManager, tenantId: string, id: string): Promise<AccessScopeRecordShare> {
  const row = await loadRecordShareById(em, tenantId, id)
  if (!row || row.deletedAt) throw await shareNotFound()
  return row
}

function snapshotOf(value: unknown): AccessScopeRecordShareSnapshot | null {
  return (value as AccessScopeRecordShareSnapshot | undefined) ?? null
}

async function authorizeReplayOfShareLog(
  environmentFactory: RecordShareEnvironmentFactory,
  ctx: CommandRuntimeContext,
  logEntry: {
    tenantId?: string | null
    snapshotBefore?: unknown
    snapshotAfter?: unknown
    payload?: unknown
  },
  operation: 'undo' | 'redo',
  kind: 'create' | 'update' | 'delete',
): Promise<void> {
  const tenantId = commandTenantId(ctx)
  if (!tenantId) throw await shareError(ACCESS_SCOPE_SHARE_ERROR_CODES.denied)
  const before = snapshotOf(logEntry.snapshotBefore)
  const after = snapshotOf(logEntry.snapshotAfter)
  const reference = (operation === 'undo' ? before ?? after : after ?? before)
  if (!reference || reference.tenantId !== tenantId) {
    throw await shareError(ACCESS_SCOPE_SHARE_ERROR_CODES.denied)
  }
  const env = environmentFactory(ctx)
  const restoresOrWritesAccess =
    (kind === 'create' && operation === 'redo')
    || (kind === 'delete' && operation === 'undo')
    || kind === 'update'
  if (restoresOrWritesAccess) {
    const target = operation === 'undo' ? before : after
    if (!target) throw await shareError(ACCESS_SCOPE_SHARE_ERROR_CODES.denied)
    const { permissions } = await permissionsFor(env, tenantId, target.entityId, target.recordId)
    const decision = decideShare({ access: target.access, ...permissions })
    if (!decision.ok) throw await shareError(decision.code)
    return
  }
  const revoked = operation === 'undo' ? after : before
  if (!revoked) throw await shareError(ACCESS_SCOPE_SHARE_ERROR_CODES.denied)
  await authorizeShareRevocation(env, tenantId, revoked)
}

function buildCreateRecordShareCommand(environmentFactory: RecordShareEnvironmentFactory): CommandHandler<AccessScopeRecordShareCommandCreateInput, RecordShareChangeResult> {
  return {
    id: 'access_scopes.record_shares.create',
    replayAuthorization: {
      selfUndoFeatures: [RECORD_SHARES_SHARE_FEATURE],
      undoFeatures: [RECORD_SHARES_VIEW_FEATURE],
      redoFeatures: [RECORD_SHARES_SHARE_FEATURE],
    },
    async execute(rawInput, ctx) {
      const input = accessScopeRecordShareCommandCreateSchema.parse(rawInput)
      const tenantId = await requireTenantId(ctx)
      const env = environmentFactory(ctx)
      const { record, permissions } = await permissionsFor(env, tenantId, input.entityId, input.recordId)
      const grantee = { granteeKind: input.granteeKind, granteeId: input.granteeId }
      if (!(await env.granteeExists(grantee, tenantId))) {
        const { translate } = await resolveTranslations()
        throw notFound(translate('access_scopes.errors.shareGranteeNotFound', 'The selected user, team or role was not found.'))
      }
      const decision = decideShare({ access: input.access, ...permissions })
      if (!decision.ok) throw await shareError(decision.code)
      const em = forkEm(ctx)
      let created: AccessScopeRecordShare | null = null
      let existing: AccessScopeRecordShare | null = null
      await withUniqueViolationAs(() => withAtomicFlush(em, [
        async () => {
          const [live] = await findLiveRecordShares(em, tenantId, input.entityId, [input.recordId], { grantee })
          if (!live) return
          if (live.access !== input.access) throw await shareError(ACCESS_SCOPE_SHARE_ERROR_CODES.exists, { shareId: live.id })
          existing = live
        },
        () => {
          if (existing) return
          created = em.create(AccessScopeRecordShare, {
            tenantId,
            organizationId: record.organizationId,
            entityId: input.entityId,
            recordId: input.recordId,
            granteeKind: input.granteeKind,
            granteeId: input.granteeId,
            access: input.access,
            sharedByUserId: permissions.callerUserId,
            source: input.source,
            note: input.note ?? null,
          })
          em.persist(created)
        },
      ], { transaction: true, label: 'access_scopes.record_shares.create' }), () => shareError(ACCESS_SCOPE_SHARE_ERROR_CODES.exists))
      const effective = await env.isReadRestricted(tenantId, input.entityId)
      const kept = existing as AccessScopeRecordShare | null
      if (kept) return resultOf(kept, false, effective)
      const row = created as AccessScopeRecordShare | null
      if (!row) throw new Error('[internal] access_scopes record share was not created')
      await emitRecordShareChange(ctx.container, row, 'created')
      await invalidateFor(ctx, row)
      return resultOf(row, true, effective)
    },
    captureAfter: async (_input, result, ctx) => {
      const tenantId = commandTenantId(ctx)
      if (!tenantId || !result?.id) return null
      const row = await loadRecordShareById(forkEm(ctx), tenantId, result.id)
      return row ? snapshotRecordShare(row) : null
    },
    buildLog: async ({ result, snapshots }) => {
      const after = snapshotOf(snapshots.after)
      const { translate } = await resolveTranslations()
      return {
        actionLabel: translate('access_scopes.audit.recordShares.create', 'Share record'),
        resourceKind: ACCESS_SCOPE_RECORD_SHARE_RESOURCE_KIND,
        resourceId: result?.id ?? null,
        tenantId: after?.tenantId ?? null,
        organizationId: after?.organizationId ?? null,
        snapshotBefore: null,
        snapshotAfter: after,
        payload: { undo: { created: result?.changed ? result.id : null } satisfies RecordShareUndoPayload },
      }
    },
    authorizeReplay: async ({ operation, ctx, logEntry }) => authorizeReplayOfShareLog(environmentFactory, ctx, logEntry, operation, 'create'),
    undo: async ({ ctx, logEntry }) => {
      await undoShareChange(ctx, extractUndoPayload<RecordShareUndoPayload>(logEntry))
    },
  }
}

function buildUpdateRecordShareCommand(environmentFactory: RecordShareEnvironmentFactory): CommandHandler<AccessScopeRecordShareUpdateInput, RecordShareChangeResult> {
  return {
    id: 'access_scopes.record_shares.update',
    replayAuthorization: { features: [RECORD_SHARES_SHARE_FEATURE] },
    async prepare(rawInput, ctx) {
      const input = accessScopeRecordShareUpdateSchema.parse(rawInput)
      const tenantId = commandTenantId(ctx)
      if (!tenantId) return {}
      const row = await loadRecordShareById(forkEm(ctx), tenantId, input.id)
      return row ? { before: snapshotRecordShare(row) } : {}
    },
    async execute(rawInput, ctx) {
      const input = accessScopeRecordShareUpdateSchema.parse(rawInput)
      const tenantId = await requireTenantId(ctx)
      const em = forkEm(ctx)
      const current = await loadLiveShare(em, tenantId, input.id)
      const env = environmentFactory(ctx)
      const { permissions } = await permissionsFor(env, tenantId, current.entityId, current.recordId)
      const decision = decideShare({ access: input.access, ...permissions })
      if (!decision.ok) throw await shareError(decision.code)
      const effective = await env.isReadRestricted(tenantId, current.entityId)
      if (current.access === input.access) return resultOf(current, false, effective)
      await withAtomicFlush(em, [
        async () => {
          await enforceCommandOptimisticLockWithGuards(ctx.container, {
            resourceKind: ACCESS_SCOPE_RECORD_SHARE_RESOURCE_KIND,
            resourceId: current.id,
            current: current.updatedAt,
            expected: input.updatedAt ?? null,
            request: ctx.request ?? null,
          })
          current.access = input.access
        },
      ], { transaction: true, label: 'access_scopes.record_shares.update' })
      await emitRecordShareChange(ctx.container, current, 'updated')
      await invalidateFor(ctx, current)
      return resultOf(current, true, effective)
    },
    captureAfter: async (_input, result, ctx) => {
      const tenantId = commandTenantId(ctx)
      if (!tenantId || !result?.id) return null
      const row = await loadRecordShareById(forkEm(ctx), tenantId, result.id)
      return row ? snapshotRecordShare(row) : null
    },
    buildLog: async ({ result, snapshots }) => {
      const before = snapshotOf(snapshots.before)
      const after = snapshotOf(snapshots.after)
      const { translate } = await resolveTranslations()
      return {
        actionLabel: translate('access_scopes.audit.recordShares.update', 'Change record share access'),
        resourceKind: ACCESS_SCOPE_RECORD_SHARE_RESOURCE_KIND,
        resourceId: result?.id ?? before?.id ?? null,
        tenantId: after?.tenantId ?? before?.tenantId ?? null,
        organizationId: after?.organizationId ?? before?.organizationId ?? null,
        snapshotBefore: before,
        snapshotAfter: after,
        payload: {
          undo: {
            updated: result?.changed && before ? { id: before.id, access: before.access } : null,
          } satisfies RecordShareUndoPayload,
        },
      }
    },
    authorizeReplay: async ({ operation, ctx, logEntry }) => authorizeReplayOfShareLog(environmentFactory, ctx, logEntry, operation, 'update'),
    undo: async ({ ctx, logEntry }) => {
      await undoShareChange(ctx, extractUndoPayload<RecordShareUndoPayload>(logEntry))
    },
  }
}

function buildDeleteRecordShareCommand(environmentFactory: RecordShareEnvironmentFactory): CommandHandler<AccessScopeRecordShareDeleteInput, RecordShareChangeResult> {
  return {
    id: 'access_scopes.record_shares.delete',
    replayAuthorization: { undoFeatures: [RECORD_SHARES_SHARE_FEATURE], redoFeatures: [RECORD_SHARES_VIEW_FEATURE] },
    async prepare(rawInput, ctx) {
      const input = accessScopeRecordShareDeleteSchema.parse(rawInput)
      const tenantId = commandTenantId(ctx)
      if (!tenantId) return {}
      const row = await loadRecordShareById(forkEm(ctx), tenantId, input.id)
      return row ? { before: snapshotRecordShare(row) } : {}
    },
    async execute(rawInput, ctx) {
      const input = accessScopeRecordShareDeleteSchema.parse(rawInput)
      const tenantId = await requireTenantId(ctx)
      const em = forkEm(ctx)
      const current = await loadLiveShare(em, tenantId, input.id)
      const env = environmentFactory(ctx)
      await authorizeShareRevocation(env, tenantId, current)
      await withAtomicFlush(em, [
        async () => {
          await enforceCommandOptimisticLockWithGuards(ctx.container, {
            resourceKind: ACCESS_SCOPE_RECORD_SHARE_RESOURCE_KIND,
            resourceId: current.id,
            current: current.updatedAt,
            expected: input.updatedAt ?? null,
            request: ctx.request ?? null,
          })
          current.deletedAt = new Date()
        },
      ], { transaction: true, label: 'access_scopes.record_shares.delete' })
      await emitRecordShareChange(ctx.container, current, 'deleted')
      await invalidateFor(ctx, current)
      return resultOf(current, true, await env.isReadRestricted(tenantId, current.entityId))
    },
    buildLog: async ({ input, snapshots }) => {
      const before = snapshotOf(snapshots.before)
      const { translate } = await resolveTranslations()
      return {
        actionLabel: translate('access_scopes.audit.recordShares.delete', 'Revoke record share'),
        resourceKind: ACCESS_SCOPE_RECORD_SHARE_RESOURCE_KIND,
        resourceId: before?.id ?? accessScopeRecordShareDeleteSchema.parse(input).id,
        tenantId: before?.tenantId ?? null,
        organizationId: before?.organizationId ?? null,
        snapshotBefore: before,
        snapshotAfter: null,
        payload: { undo: { deleted: before?.id ?? null } satisfies RecordShareUndoPayload },
      }
    },
    authorizeReplay: async ({ operation, ctx, logEntry }) => authorizeReplayOfShareLog(environmentFactory, ctx, logEntry, operation, 'delete'),
    undo: async ({ ctx, logEntry }) => {
      await undoShareChange(ctx, extractUndoPayload<RecordShareUndoPayload>(logEntry))
    },
  }
}

export function createRecordShareCommands(environmentFactory: RecordShareEnvironmentFactory = defaultEnvironmentFactory) {
  return {
    share: buildCreateRecordShareCommand(environmentFactory),
    updateLevel: buildUpdateRecordShareCommand(environmentFactory),
    revoke: buildDeleteRecordShareCommand(environmentFactory),
  }
}

async function undoShareChange(ctx: CommandRuntimeContext, payload: RecordShareUndoPayload | null): Promise<void> {
  const tenantId = commandTenantId(ctx)
  if (!tenantId || !payload) return
  const em = forkEm(ctx)
  const removed: AccessScopeRecordShare[] = []
  const changed: AccessScopeRecordShare[] = []
  await withAtomicFlush(em, [
    async () => {
      if (payload.created) {
        const row = await loadRecordShareById(em, tenantId, payload.created)
        if (row && !row.deletedAt) {
          row.deletedAt = new Date()
          removed.push(row)
        }
      }
      if (payload.updated) {
        const row = await loadRecordShareById(em, tenantId, payload.updated.id)
        if (row && !row.deletedAt && row.access !== payload.updated.access) {
          row.access = payload.updated.access
          changed.push(row)
        }
      }
    },
  ], { transaction: true, label: 'access_scopes.record_shares.undo' })
  for (const row of removed) {
    await emitRecordShareChange(ctx.container, row, 'deleted', true)
    await invalidateFor(ctx, row)
  }
  for (const row of changed) {
    await emitRecordShareChange(ctx.container, row, 'updated', true)
    await invalidateFor(ctx, row)
  }
  if (payload.deleted) await restoreRecordShares(ctx.container, tenantId, [payload.deleted])
}

const createRecordShareCommand = buildCreateRecordShareCommand(defaultEnvironmentFactory)
const updateRecordShareCommand = buildUpdateRecordShareCommand(defaultEnvironmentFactory)
const deleteRecordShareCommand = buildDeleteRecordShareCommand(defaultEnvironmentFactory)

registerCommand(createRecordShareCommand)
registerCommand(updateRecordShareCommand)
registerCommand(deleteRecordShareCommand)

export { createRecordShareCommand, updateRecordShareCommand, deleteRecordShareCommand }
