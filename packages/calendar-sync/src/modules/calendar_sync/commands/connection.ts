import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { commandOrganizationId } from '../lib/organization'
import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import {
  registerCommand,
  type CommandHandler,
  type CommandReplayAuthorizationArgs,
  type CommandReplayOperation,
  type CommandRuntimeContext,
  type CommandUndoLogEntry,
} from '@open-mercato/shared/lib/commands'
import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import { ensureOrganizationScope, ensureTenantScope } from '@open-mercato/shared/lib/commands/scope'
import { extractUndoPayload } from '@open-mercato/shared/lib/commands/undo'
import { badRequest, CrudHttpError, forbidden, isCrudHttpError, notFound } from '@open-mercato/shared/lib/crud/errors'
import { enforceCommandOptimisticLockWithGuards } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { CalendarConnection } from '../data/entities'
import {
  calendarConnectionUpdateSchema,
  type CalendarConnectionUpdateInput,
} from '../data/validators'
import { runHubReadCommittedTx } from '../lib/lifecycle'

type ConnectionSettingsSnapshot = {
  id: string
  tenantId: string
  organizationId: string | null
  userId: string
  shareEventDetails: boolean
  importInteractionType: string
  pushDefaultEnabled: boolean
  notifyAttendeesDefault: boolean
}

type ConnectionUndoPayload = {
  before?: ConnectionSettingsSnapshot
  after?: ConnectionSettingsSnapshot
}

function captureSnapshot(conn: CalendarConnection): ConnectionSettingsSnapshot {
  return {
    id: conn.id,
    tenantId: conn.tenantId,
    organizationId: conn.organizationId ?? null,
    userId: conn.userId,
    shareEventDetails: conn.shareEventDetails,
    importInteractionType: conn.importInteractionType,
    pushDefaultEnabled: conn.pushDefaultEnabled,
    notifyAttendeesDefault: conn.notifyAttendeesDefault,
  }
}

function normalizeUserId(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim().toLowerCase()
  return trimmed.length > 0 ? trimmed : null
}

async function createConnectionReplayForbiddenError() {
  const fallback = 'Forbidden'
  let message = fallback
  try {
    const { translate } = await resolveTranslations()
    message = translate('api.errors.forbidden', fallback)
  } catch (error) {
    reportTelemetryError(error, {
      module: 'calendar_sync',
      code: 'calendar_sync.connection_replay_error_translation_failed',
    })
    message = fallback
  }
  return forbidden(message)
}

async function validateInteractionType(
  ctx: CommandRuntimeContext,
  tenantId: string,
  organizationId: string | null,
  interactionType: string,
): Promise<void> {
  if (!organizationId) return
  const catalogService = ctx.container.resolve<{
    resolveBehavior?: (input: { tenantId: string; organizationId: string; key: string }) => Promise<unknown>
  }>('calendarEventTypeCatalogService', { allowUnregistered: true })
  if (catalogService?.resolveBehavior) {
    const behavior = await catalogService.resolveBehavior({
      tenantId,
      organizationId,
      key: interactionType,
    })
    if (!behavior) {
      const { translate } = await resolveTranslations()
      throw new CrudHttpError(400, {
        error: translate('calendar_sync.errors.unknownActivityType', 'Unknown activity type'),
        code: 'unknown_activity_type',
      })
    }
  }
}

function resolveReplayEm(ctx: CommandRuntimeContext, explicitEm?: unknown): EntityManager | null {
  if (explicitEm && typeof explicitEm === 'object') return explicitEm as EntityManager
  if (ctx.transactionalEm) return ctx.transactionalEm
  try {
    const resolved = tryResolve<EntityManager>(ctx.container, 'em')
    if (!resolved || typeof resolved !== 'object') return null
    return typeof resolved.fork === 'function' ? resolved.fork() : resolved
  } catch (error) {
    reportTelemetryError(error, { module: 'calendar_sync', code: 'calendar_sync.replay_em_unavailable' })
    return null
  }
}

function readRedoInput(
  operation: CommandReplayOperation,
  input: unknown,
  logEntry: CommandUndoLogEntry,
): CalendarConnectionUpdateInput | null {
  if (operation !== 'redo') return null
  const candidate = input ?? (
    logEntry.commandPayload && typeof logEntry.commandPayload === 'object' && !Array.isArray(logEntry.commandPayload)
      ? (logEntry.commandPayload as Record<string, unknown>).__redoInput
      : null
  )
  const parsed = calendarConnectionUpdateSchema.safeParse(candidate)
  return parsed.success ? parsed.data : null
}

function resolveConsistentId(values: readonly (string | null | undefined)[]): { ok: true; value: string | null } | { ok: false } {
  let resolved: string | null = null
  for (const value of values) {
    if (typeof value !== 'string') continue
    const trimmed = value.trim()
    if (!trimmed) continue
    if (resolved !== null && resolved !== trimmed) return { ok: false }
    resolved = trimmed
  }
  return { ok: true, value: resolved }
}

function resolveConsistentNullableId(values: readonly (string | null | undefined)[]): { ok: true; value: string | null } | { ok: false } {
  let seen = false
  let resolved: string | null = null
  for (const value of values) {
    if (value === undefined) continue
    const normalized = value === null ? null : (typeof value === 'string' && value.trim().length > 0 ? value.trim() : null)
    if (seen && resolved !== normalized) return { ok: false }
    seen = true
    resolved = normalized
  }
  return { ok: true, value: resolved }
}

async function evaluateConnectionReplayAccess(params: {
  operation: CommandReplayOperation
  input?: unknown
  ctx: CommandRuntimeContext
  logEntry: CommandUndoLogEntry
  em?: unknown
}): Promise<boolean> {
  const { operation, input, ctx, logEntry, em: explicitEm } = params
  if (ctx.systemActor === true && !ctx.auth) return true
  const actorUserId = ctx.auth?.isApiKey ? null : normalizeUserId(ctx.auth?.sub)
  if (!actorUserId) return false
  const logActorId = normalizeUserId(logEntry.actorUserId)
  if (logActorId && logActorId !== actorUserId) return false
  const em = resolveReplayEm(ctx, explicitEm)
  if (!em) return false

  const payload = extractUndoPayload<ConnectionUndoPayload>(logEntry)
  const before = payload?.before ?? (logEntry.snapshotBefore as ConnectionSettingsSnapshot | null | undefined) ?? null
  const after = payload?.after ?? (logEntry.snapshotAfter as ConnectionSettingsSnapshot | null | undefined) ?? null
  const redoInput = readRedoInput(operation, input, logEntry)
  if (operation === 'redo' && !redoInput) return false

  const connectionIdRes = resolveConsistentId([
    redoInput?.id,
    before?.id,
    after?.id,
    logEntry.resourceId,
  ])
  const tenantIdRes = resolveConsistentId([
    before?.tenantId,
    after?.tenantId,
    logEntry.tenantId,
  ])
  const orgIdRes = resolveConsistentNullableId([
    before ? (before.organizationId ?? null) : undefined,
    after ? (after.organizationId ?? null) : undefined,
    logEntry.organizationId,
  ])
  if (!connectionIdRes.ok || !connectionIdRes.value || !tenantIdRes.ok || !tenantIdRes.value || !orgIdRes.ok) {
    return false
  }

  const conn = await em.findOne(CalendarConnection, {
    id: connectionIdRes.value,
    tenantId: tenantIdRes.value,
    organizationId: orgIdRes.value,
    deletedAt: null,
  })
  if (!conn) return false
  if (conn.tenantId && conn.tenantId !== tenantIdRes.value) return false

  const liveOrgId = conn.organizationId ?? null
  const finalOrgRes = resolveConsistentNullableId([orgIdRes.value, liveOrgId])
  if (!finalOrgRes.ok) return false

  const actorTenantId = typeof ctx.auth?.tenantId === 'string' ? ctx.auth.tenantId.trim() : ''
  if (!actorTenantId || actorTenantId !== tenantIdRes.value) return false
  try {
    ensureTenantScope(ctx, tenantIdRes.value)
  } catch (err) {
    if (isCrudHttpError(err)) return false
    throw err
  }
  if (
    ctx.organizationScope
    && (ctx.organizationScope.selectionRejected === true || isExplicitlyEmptyOrganizationScope(ctx.organizationScope))
  ) {
    return false
  }
  if (finalOrgRes.value !== null) {
    try {
      ensureOrganizationScope(ctx, finalOrgRes.value)
    } catch (err) {
      if (isCrudHttpError(err)) return false
      throw err
    }
  } else {
    const allowedUnrestricted = ctx.auth?.isSuperAdmin === true
      || (ctx.organizationScope
        ? ctx.organizationScope.allowedIds === null
        : (ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null) === null)
    if (!allowedUnrestricted) return false
  }
  if (operation === 'redo') {
    try {
      if (commandOrganizationId(ctx) !== finalOrgRes.value) return false
    } catch (err) {
      if (isCrudHttpError(err)) return false
      throw err
    }
  }

  if (normalizeUserId(conn.userId) !== actorUserId) return false
  if (before?.userId && normalizeUserId(before.userId) !== actorUserId) return false
  if (after?.userId && normalizeUserId(after.userId) !== actorUserId) return false
  return true
}

const authorizeConnectionReplay = async (
  args: CommandReplayAuthorizationArgs<CalendarConnectionUpdateInput>,
): Promise<void> => {
  const allowed = await evaluateConnectionReplayAccess({
    operation: args.operation,
    input: args.input,
    ctx: args.ctx,
    logEntry: args.logEntry,
  })
  if (!allowed) throw await createConnectionReplayForbiddenError()
}

const updateConnectionCommand: CommandHandler<
  CalendarConnectionUpdateInput,
  { id: string; updatedAt: string }
> = {
  id: 'calendar_sync.connection.update',
  replayAuthorization: {
    features: ['calendar_sync.connect'],
  },
  authorizeReplay: authorizeConnectionReplay,
  async prepare(rawInput, ctx) {
    const parsed = calendarConnectionUpdateSchema.parse(rawInput)
    const tenantId = ctx.auth?.tenantId
    const userId = ctx.auth?.sub
    if (!tenantId || !userId) return {}
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const conn = await em.findOne(CalendarConnection, {
      id: parsed.id,
      organizationId: commandOrganizationId(ctx),
      tenantId,
      userId,
      deletedAt: null,
    })
    return conn ? { before: captureSnapshot(conn) } : {}
  },
  async execute(rawInput, ctx) {
    const parsed = calendarConnectionUpdateSchema.parse(rawInput)
    const tenantId = ctx.auth?.tenantId
    const userId = ctx.auth?.sub
    if (!tenantId || !userId) throw badRequest((await resolveTranslations()).t('calendar_sync.errors.unauthorized'))
    const em = (ctx.container.resolve('em') as EntityManager).fork()

    const updated = await runHubReadCommittedTx(em, async (trx) => {
      const conn = await trx.findOne(
        CalendarConnection,
        { id: parsed.id, tenantId, organizationId: commandOrganizationId(ctx), userId, deletedAt: null },
        { lockMode: LockMode.PESSIMISTIC_WRITE },
      )
      if (!conn) {
        throw notFound((await resolveTranslations()).t('calendar_sync.errors.connectionNotFound'))
      }

      await enforceCommandOptimisticLockWithGuards(ctx.container, {
        resourceKind: 'calendar_sync.connection',
        resourceId: conn.id,
        current: conn.settingsUpdatedAt,
        request: ctx.request ?? null,
      })

      if (parsed.importInteractionType !== undefined) {
        await validateInteractionType(ctx, conn.tenantId, conn.organizationId ?? null, parsed.importInteractionType)
        conn.importInteractionType = parsed.importInteractionType
      }
      if (parsed.shareEventDetails !== undefined) {
        conn.shareEventDetails = parsed.shareEventDetails
      }
      if (parsed.pushDefaultEnabled !== undefined) {
        conn.pushDefaultEnabled = parsed.pushDefaultEnabled
      }
      if (parsed.notifyAttendeesDefault !== undefined) {
        conn.notifyAttendeesDefault = parsed.notifyAttendeesDefault
      }
      conn.settingsUpdatedAt = new Date()
      await trx.flush()
      return { id: conn.id, updatedAt: conn.settingsUpdatedAt.toISOString() }
    })

    return updated
  },
  async captureAfter(_input, result, ctx) {
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const tenantId = ctx.auth?.tenantId
    const userId = ctx.auth?.sub
    if (!tenantId || !userId) return null
    const conn = await em.findOne(CalendarConnection, {
      id: result.id, tenantId, organizationId: commandOrganizationId(ctx), userId, deletedAt: null,
    })
    return conn ? captureSnapshot(conn) : null
  },
  async buildLog({ snapshots }) {
    const { translate } = await resolveTranslations()
    const before = snapshots.before as ConnectionSettingsSnapshot | undefined
    const after = snapshots.after as ConnectionSettingsSnapshot | undefined
    if (!before) return null
    return {
      actionLabel: translate('calendar_sync.audit.connection.update', 'Update calendar connection settings'),
      resourceKind: 'calendar_sync.connection',
      resourceId: before.id,
      tenantId: before.tenantId,
      organizationId: before.organizationId,
      snapshotBefore: before,
      snapshotAfter: after ?? null,
      payload: {
        undo: { before, after } satisfies ConnectionUndoPayload,
      },
    }
  },
  async undo({ logEntry, ctx }) {
    const payload = extractUndoPayload<ConnectionUndoPayload>(logEntry)
    const before = payload?.before
    if (!before) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    await runHubReadCommittedTx(em, async (trx) => {
      const conn = await trx.findOne(
        CalendarConnection,
        { id: before.id, tenantId: before.tenantId, organizationId: before.organizationId, deletedAt: null },
        { lockMode: LockMode.PESSIMISTIC_WRITE },
      )
      if (!conn) return
      conn.shareEventDetails = before.shareEventDetails
      conn.importInteractionType = before.importInteractionType
      conn.pushDefaultEnabled = before.pushDefaultEnabled
      conn.notifyAttendeesDefault = before.notifyAttendeesDefault
      conn.settingsUpdatedAt = new Date()
      await trx.flush()
    })
  },
}

registerCommand(updateConnectionCommand)

export { updateConnectionCommand }
