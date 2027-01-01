import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type {
  CommandHandler,
  CommandReplayAuthorizationArgs,
  CommandReplayOperation,
  CommandReplayScopeResolver,
  CommandRuntimeContext,
  CommandUndoLogEntry,
} from '@open-mercato/shared/lib/commands'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import { ensureOrganizationScope, ensureTenantScope } from '@open-mercato/shared/lib/commands/scope'
import { extractUndoPayload as extractSharedUndoPayload } from '@open-mercato/shared/lib/commands/undo'
import { forbidden } from '@open-mercato/shared/lib/crud/errors'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { CommunicationChannel } from '../data/entities'
import { emitCommunicationChannelsEvent } from '../events'
import { pushUnregister } from './push-unregister'
import { createLogger } from '@open-mercato/shared/lib/logger'
import type { ChannelCredentialsService } from '../lib/channel-credentials'
import {
  resolveCommittedLifecycleGeneration,
  scheduleDisconnectedChannelCredentialCleanup,
} from '../lib/credential-cleanup'
import { withChannelConnectionLockFenced } from '../lib/credential-revocation-fence'
import { bumpChannelLifecycleGeneration } from '../lib/lifecycle-generation'

const logger = createLogger('communication_channels').child({ component: 'disconnect-channel' })

const disconnectChannelSchema = z.object({
  channelId: z.string().uuid(),
  userId: z.string().uuid(),
  scope: z.object({
    tenantId: z.string().uuid(),
    organizationId: z.string().uuid().nullable(),
  }),
})

export type DisconnectChannelInput = z.infer<typeof disconnectChannelSchema>

export type DisconnectChannelResult =
  | {
      status: 'disconnected'
      channelId: string
      undo: DisconnectChannelUndoSnapshot
    }
  | { status: 'noop'; reason: string }
  | { status: 'not_owner'; reason: string }

export interface DisconnectChannelUndoSnapshot {
  channelId: string
  // Optional for backward compatibility with log entries written before tenant
  // scoping was added to the undo lookup; new snapshots always set it.
  tenantId?: string
  previousStatus: string
  previousIsActive: boolean
  previousIsPrimary: boolean
  previousCredentialsRef: string | null
  previousLastError: string | null
}

export const COMMUNICATION_CHANNELS_DISCONNECT_CHANNEL_COMMAND_ID =
  'communication_channels.channel.disconnect'

function normalizeUserId(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim().toLowerCase()
  return trimmed.length > 0 ? trimmed : null
}

async function createDisconnectReplayForbiddenError() {
  const fallback = 'Forbidden'
  let message = fallback
  try {
    const { translate } = await resolveTranslations()
    message = translate('api.errors.forbidden', fallback)
  } catch (error) {
    reportTelemetryError(error, {
      module: 'communication_channels',
      code: 'communication_channels.disconnect_replay_error_translation_failed',
    })
    message = fallback
  }
  return forbidden(message)
}

/**
 * Disconnect a per-user channel.
 *
 * Setting `status='disconnected'` halts the polling worker (slice 3b filters by
 * status) and clears the credentials reference so the adapter can't pick the
 * channel up by accident. `isPrimary` is cleared too — keeping it set would
 * leave the user without a working primary and any future `send-as-user` call
 * would 404 the lookup. The `credentials_ref` row in `integration_credentials`
 * is kept only for the disconnect undo window so undo can restore the
 * connection; a delayed cleanup worker (with the `integrations:credentials-pruner`
 * retention job as backstop) attempts provider token revocation and
 * hard-deletes the row once the window elapses.
 *
 * The command is undoable: the `before` snapshot captures the four-tuple
 * (status, is_active, is_primary, credentials_ref) so undo can restore the
 * channel atomically. Undo is gated by the `beforeUndo` interceptor in
 * `commands/interceptors.ts` — if another channel became primary while this
 * one was disconnected, undo is blocked to avoid violating the partial-unique
 * "one primary per user" constraint.
 */
function resolveReplayEm(ctx: CommandRuntimeContext, explicitEm?: unknown): EntityManager | null {
  if (explicitEm && typeof explicitEm === 'object') return explicitEm as EntityManager
  if (ctx.transactionalEm) return ctx.transactionalEm
  try {
    const resolved = tryResolve<EntityManager>(ctx.container, 'em')
    if (!resolved || typeof resolved !== 'object') return null
    return typeof resolved.fork === 'function' ? resolved.fork() : resolved
  } catch (error) {
    reportTelemetryError(error, { module: 'communication_channels', code: 'communication_channels.replay_em_unavailable' })
    return null
  }
}

function readRedoInput(
  operation: CommandReplayOperation,
  input: unknown,
  logEntry: CommandUndoLogEntry,
): DisconnectChannelInput | null {
  if (operation !== 'redo') return null
  const candidate = input ?? (
    logEntry.commandPayload && typeof logEntry.commandPayload === 'object' && !Array.isArray(logEntry.commandPayload)
      ? (logEntry.commandPayload as Record<string, unknown>).__redoInput
      : null
  )
  const parsed = disconnectChannelSchema.safeParse(candidate)
  return parsed.success ? parsed.data : null
}

function resolveConsistentString(values: readonly (string | null | undefined)[]): { ok: true; value: string | null } | { ok: false } {
  let resolved: string | null = null
  for (const value of values) {
    if (typeof value !== 'string') continue
    const trimmed = value.trim()
    if (!trimmed) continue
    if (resolved !== null && resolved.toLowerCase() !== trimmed.toLowerCase()) return { ok: false }
    resolved = trimmed
  }
  return { ok: true, value: resolved }
}

const resolveDisconnectChannelReplayScope: CommandReplayScopeResolver = async ({
  operation,
  ctx,
  logEntry,
  em: explicitEm,
}) => {
  const snapshot = extractSnapshotFromLog(logEntry)
  const redoInput = readRedoInput(operation, undefined, logEntry)
  const channelId = redoInput?.channelId ?? snapshot?.channelId ?? (typeof logEntry.resourceId === 'string' ? logEntry.resourceId : null)
  const tenantId = redoInput?.scope.tenantId ?? snapshot?.tenantId ?? (typeof logEntry.tenantId === 'string' ? logEntry.tenantId : null) ?? ctx.auth?.tenantId ?? null
  const em = resolveReplayEm(ctx, explicitEm)
  const channel = em && channelId && tenantId
    ? await findOneWithDecryption(
        em,
        CommunicationChannel,
        { id: channelId, tenantId },
        undefined,
        { tenantId, organizationId: null },
      )
    : null
  const resolvedTenantId = channel?.tenantId ?? tenantId
  const resolvedOrganizationId = channel
    ? (channel.organizationId ?? null)
    : redoInput
      ? (redoInput.scope.organizationId ?? null)
      : (logEntry.organizationId ?? null)
  const actorUserId = ctx.auth?.isApiKey ? null : normalizeUserId(ctx.auth?.sub)
  const personalNullOrgSelfReplay = Boolean(
    channel
    && channel.channelType === 'calendar'
    && (channel.organizationId ?? null) === null
    && channel.userId != null
    && actorUserId !== null
    && normalizeUserId(channel.userId) === actorUserId,
  )
  return {
    tenantId: resolvedTenantId,
    organizationId: resolvedOrganizationId,
    personalNullOrgSelfReplay,
  }
}

async function evaluateDisconnectChannelReplayAccess(params: {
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

  const snapshot = extractSnapshotFromLog(logEntry)
  const redoInput = readRedoInput(operation, input, logEntry)
  if (operation === 'redo') {
    if (!redoInput) return false
    if (normalizeUserId(redoInput.userId) !== actorUserId) return false
  }

  const channelIdRes = resolveConsistentString([
    redoInput?.channelId,
    snapshot?.channelId,
    logEntry.resourceId,
  ])
  const tenantIdRes = resolveConsistentString([
    redoInput?.scope.tenantId,
    snapshot?.tenantId,
    logEntry.tenantId,
  ])
  if (!channelIdRes.ok || !channelIdRes.value || !tenantIdRes.ok || !tenantIdRes.value) {
    return false
  }

  const channel = await findOneWithDecryption(
    em,
    CommunicationChannel,
    { id: channelIdRes.value, tenantId: tenantIdRes.value },
    undefined,
    { tenantId: tenantIdRes.value, organizationId: null },
  )
  if (!channel) return false
  if (channel.tenantId && channel.tenantId.toLowerCase() !== tenantIdRes.value.toLowerCase()) return false

  const actorTenantId = typeof ctx.auth?.tenantId === 'string' && ctx.auth.tenantId.trim().length > 0
    ? ctx.auth.tenantId.trim()
    : null
  if (!actorTenantId || actorTenantId.toLowerCase() !== tenantIdRes.value.toLowerCase()) return false
  try {
    ensureTenantScope(ctx, tenantIdRes.value)
  } catch {
    return false
  }
  if (ctx.organizationScope?.selectionRejected === true || isExplicitlyEmptyOrganizationScope(ctx.organizationScope)) {
    return false
  }

  // Strict owner-only personal mailbox privacy: communication_channels.admin grants no cross-user access.
  if (normalizeUserId(channel.userId) !== actorUserId) return false

  const channelOrgId = channel.organizationId ?? null
  const redoOrgId = redoInput ? (redoInput.scope.organizationId ?? null) : null
  if (redoInput && (redoOrgId === null) !== (channelOrgId === null)) return false
  if (redoInput && redoOrgId !== null && channelOrgId !== null && redoOrgId.toLowerCase() !== channelOrgId.toLowerCase()) return false
  if (
    channelOrgId !== null
    && logEntry.organizationId !== undefined
    && logEntry.organizationId !== null
    && logEntry.organizationId.toLowerCase() !== channelOrgId.toLowerCase()
  ) {
    return false
  }

  if (channelOrgId !== null) {
    try {
      ensureOrganizationScope(ctx, channelOrgId)
      return true
    } catch {
      return false
    }
  }

  // Personal organization_id = null calendar channel self-replay (I2)
  if (channel.channelType === 'calendar') {
    return true
  }

  if (ctx.organizationScope) {
    return ctx.organizationScope.allowedIds === null
  }
  return ctx.auth?.isSuperAdmin === true || (ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null) === null
}

const authorizeDisconnectChannelReplay = async (
  args: CommandReplayAuthorizationArgs<DisconnectChannelInput>,
): Promise<void> => {
  const allowed = await evaluateDisconnectChannelReplayAccess({
    operation: args.operation,
    input: args.input,
    ctx: args.ctx,
    logEntry: args.logEntry,
  })
  if (!allowed) throw await createDisconnectReplayForbiddenError()
}

const disconnectChannelCommand: CommandHandler<
  DisconnectChannelInput,
  DisconnectChannelResult
> = {
  id: COMMUNICATION_CHANNELS_DISCONNECT_CHANNEL_COMMAND_ID,
  // Explicitly undoable (the bus also infers this from `undo` below, but
  // declaring it keeps undoability from silently dropping under a refactor).
  isUndoable: true,
  replayAuthorization: {
    features: ['communication_channels.connect_user_channel'],
    resolveScope: resolveDisconnectChannelReplayScope,
  },
  authorizeReplay: authorizeDisconnectChannelReplay,
  async execute(rawInput, ctx) {
    const input = disconnectChannelSchema.parse(rawInput) as DisconnectChannelInput
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const dscope = {
      tenantId: input.scope.tenantId,
      organizationId: input.scope.organizationId ?? null,
    }

    const channel = await findOneWithDecryption(
      em,
      CommunicationChannel,
      {
        id: input.channelId,
        tenantId: input.scope.tenantId,
        organizationId: input.scope.organizationId ?? null,
        deletedAt: null,
      },
      undefined,
      dscope,
    )
    if (!channel) {
      return { status: 'noop', reason: 'channel not found' }
    }
    if (channel.userId !== input.userId) {
      return { status: 'not_owner', reason: 'channel is not owned by the current user' }
    }
    if (channel.status === 'disconnected' && !channel.isActive) {
      return { status: 'noop', reason: 'channel is already disconnected' }
    }

    const undo: DisconnectChannelUndoSnapshot = {
      channelId: channel.id,
      tenantId: channel.tenantId,
      previousStatus: channel.status,
      previousIsActive: channel.isActive,
      previousIsPrimary: channel.isPrimary,
      previousCredentialsRef: channel.credentialsRef ?? null,
      previousLastError: channel.lastError ?? null,
    }

    // Spec C § Phase C5 — tear down provider-side push delivery BEFORE we
    // clear `credentialsRef`. Best-effort: any failure (404, expired token,
    // adapter error) is logged inside `pushUnregister` and never re-raised.
    // The teardown needs valid credentials, which we still have at this
    // point — clearing them below would make it impossible.
    if (input.scope.organizationId) {
      try {
        await pushUnregister({
          container: ctx.container,
          scope: {
            tenantId: input.scope.tenantId,
            organizationId: input.scope.organizationId,
            userId: input.userId,
          },
          input: { channelId: channel.id },
        })
      } catch (err) {
        logger.warn('push unregister failed for channel', { channelId: channel.id, err })
      }
    }

    const previousLifecycleGeneration = channel.lifecycleGeneration
    channel.isPrimary = false
    channel.lastError = 'user-disconnected'
    channel.lastPolledAt = new Date()
    const lifecycleBumped = bumpChannelLifecycleGeneration(channel, {
      status: 'disconnected',
      isActive: false,
      credentialsRef: null,
    })
    await em.flush()

    // Emit AFTER flush so subscribers observe a committed state. Persistent
    // delivery so workflows/audit/UI refresh can retry on failure.
    await emitCommunicationChannelsEvent(
      'communication_channels.channel.disconnected',
      {
        channelId: channel.id,
        userId: input.userId,
        providerKey: channel.providerKey,
        channelType: channel.channelType,
        tenantId: input.scope.tenantId,
        organizationId: input.scope.organizationId ?? null,
      },
      { persistent: true },
    )

    // Schedule delayed revocation + hard-delete of the disconnected credential
    // row once the undo window expires (best-effort; retention sweep backstops).
    if (undo.previousCredentialsRef && channel.userId && channel.providerKey) {
      const committedGeneration = resolveCommittedLifecycleGeneration(
        previousLifecycleGeneration,
        channel.lifecycleGeneration,
        lifecycleBumped,
      )
      await scheduleDisconnectedChannelCredentialCleanup({
        channelId: channel.id,
        credentialsRef: undo.previousCredentialsRef,
        providerKey: channel.providerKey,
        tenantId: input.scope.tenantId,
        organizationId: channel.organizationId ?? input.scope.organizationId ?? null,
        userId: channel.userId,
        ...(committedGeneration !== undefined ? { lifecycleGeneration: committedGeneration } : {}),
      })
    }

    return { status: 'disconnected', channelId: channel.id, undo }
  },
  // Persist the undo snapshot into the action log. Without this, the command bus
  // mints an undo token (so the UI offers "Undo") but the snapshot returned from
  // execute() is never stored, and undo() would silently no-op.
  async buildLog({ input, result }) {
    if (result.status !== 'disconnected') return null
    return {
      resourceKind: 'communication_channels.channel',
      resourceId: result.channelId,
      tenantId: result.undo.tenantId ?? input.scope.tenantId,
      organizationId: input.scope.organizationId ?? null,
      payload: { undo: result.undo },
      snapshotBefore: result.undo,
    }
  },
  async undo({ ctx, logEntry }) {
    const snapshot = extractSnapshotFromLog(logEntry)
    if (!snapshot) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    // Never resolve by bare id (cross-tenant). New snapshots always carry
    // tenantId; refuse the undo if a legacy snapshot lacks it.
    if (!snapshot.tenantId) return
    const located = await findOneWithDecryption(
      em,
      CommunicationChannel,
      { id: snapshot.channelId, tenantId: snapshot.tenantId },
      undefined,
      { tenantId: snapshot.tenantId, organizationId: null },
    )
    if (!located) return

    const credentialsRef = snapshot.previousCredentialsRef
    const credentialsService = ctx.container.resolve<Pick<ChannelCredentialsService, 'hasInstance'> | undefined>(
      'integrationCredentialsService',
      { allowUnregistered: true },
    )

    const updated = await withChannelConnectionLockFenced(
      em,
      {
        tenantId: snapshot.tenantId,
        userId: located.userId ?? null,
        providerKey: located.providerKey,
        externalIdentifier: located.externalIdentifier ?? null,
      },
      async (txEm) => {
        const channel = await findOneWithDecryption(
          txEm,
          CommunicationChannel,
          { id: snapshot.channelId, tenantId: snapshot.tenantId },
          undefined,
          { tenantId: snapshot.tenantId, organizationId: null },
        )
        if (!channel) return null
        const requiresReconnect = Boolean(channel.userId && credentialsRef && !await credentialsService?.hasInstance?.(
          credentialsRef,
          `channel_${channel.providerKey}`,
          channel.id,
          {
            tenantId: channel.tenantId,
            organizationId: channel.organizationId ?? channel.tenantId,
            userId: channel.userId,
          },
        ))
        const nextStatus = requiresReconnect ? 'requires_reauth' : snapshot.previousStatus as CommunicationChannel['status']
        channel.isPrimary = !requiresReconnect && snapshot.previousIsPrimary
        channel.lastError = requiresReconnect ? 'credentials_shared_reconnect_required' : snapshot.previousLastError
        bumpChannelLifecycleGeneration(channel, {
          status: nextStatus,
          isActive: !requiresReconnect && snapshot.previousIsActive,
          credentialsRef: requiresReconnect ? null : credentialsRef,
        })
        await txEm.flush()
        return { channel, nextStatus }
      },
    )
    if (!updated) return
    const { channel, nextStatus } = updated

    if (nextStatus === 'connected') {
      await emitCommunicationChannelsEvent(
        'communication_channels.channel.connected',
        {
          channelId: channel.id,
          providerKey: channel.providerKey,
          channelType: channel.channelType,
          userId: channel.userId ?? null,
          tenantId: channel.tenantId,
          organizationId: channel.organizationId ?? null,
        },
        { persistent: true },
      )
    } else if (nextStatus === 'requires_reauth') {
      await emitCommunicationChannelsEvent(
        'communication_channels.channel.requires_reauth',
        {
          channelId: channel.id,
          providerKey: channel.providerKey,
          channelType: channel.channelType,
          reason: channel.lastError ?? 'credentials_shared_reconnect_required',
          tenantId: channel.tenantId,
          organizationId: channel.organizationId ?? null,
        },
        { persistent: true },
      )
    }
  },
}

/**
 * Read the undo payload defensively — wraps the shared
 * `@open-mercato/shared/lib/commands/undo.ts` helper with a narrow-by-shape
 * validation so callers get a strongly-typed snapshot or `null`.
 *
 * Kept as a separate export for test ergonomics (tests can mock the snapshot
 * shape directly without round-tripping through a CommandLogEntry).
 */
export function extractUndoPayload(value: unknown): DisconnectChannelUndoSnapshot | null {
  if (!value || typeof value !== 'object') return null
  const candidate = (value as { undo?: unknown; channelId?: unknown }).undo ?? value
  if (!candidate || typeof candidate !== 'object') return null
  const obj = candidate as Record<string, unknown>
  if (typeof obj.channelId !== 'string') return null
  return {
    channelId: obj.channelId,
    tenantId: typeof obj.tenantId === 'string' ? obj.tenantId : undefined,
    previousStatus: typeof obj.previousStatus === 'string' ? obj.previousStatus : 'connected',
    previousIsActive: typeof obj.previousIsActive === 'boolean' ? obj.previousIsActive : true,
    previousIsPrimary: typeof obj.previousIsPrimary === 'boolean' ? obj.previousIsPrimary : false,
    previousCredentialsRef:
      typeof obj.previousCredentialsRef === 'string' ? obj.previousCredentialsRef : null,
    previousLastError: typeof obj.previousLastError === 'string' ? obj.previousLastError : null,
  }
}

/**
 * Pulls the disconnect snapshot from a command log entry — first via the
 * shared `extractUndoPayload` helper, then through the local shape-validator.
 * Always falls back to `null` so the undo handler can no-op safely.
 */
export function extractSnapshotFromLog(logEntry: unknown): DisconnectChannelUndoSnapshot | null {
  const undo = extractSharedUndoPayload<DisconnectChannelUndoSnapshot>(
    (logEntry ?? null) as never,
  )
  if (undo) return extractUndoPayload(undo)
  return extractUndoPayload(logEntry)
}

registerCommand(disconnectChannelCommand)

export default disconnectChannelCommand
