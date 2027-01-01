import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { assertOptimisticLock } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type {
  CommandHandler,
  CommandReplayAuthorizationArgs,
  CommandReplayOperation,
  CommandReplayScopeResolver,
  CommandRuntimeContext,
  CommandUndoLogEntry,
  ReplayRbacService,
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
import { clearChannelInboxStatesForChannel } from '../lib/clear-channel-inbox-states'
import {
  captureChannelRestoreRecord,
  parseChannelRestoreRecord,
  restoreDeletedChannel,
  type ChannelRestoreRecord,
} from '../lib/channel-restore'
import { pushUnregister } from './push-unregister'
import { emitCommunicationChannelsEvent } from '../events'
import { createLogger } from '@open-mercato/shared/lib/logger'
import type { ChannelCredentialsService } from '../lib/channel-credentials'
import {
  resolveCommittedLifecycleGeneration,
  scheduleDisconnectedChannelCredentialCleanup,
} from '../lib/credential-cleanup'
import { bumpChannelLifecycleGeneration } from '../lib/lifecycle-generation'
import { getChannelAdapter } from '../lib/registry'
import { resolveProviderRequiredConnectFeatures } from '../lib/provider-policy'

const logger = createLogger('communication_channels').child({ component: 'delete-channel' })

const deleteChannelSchema = z.object({
  channelId: z.string().uuid(),
  expectedUpdatedAt: z.string().nullable().optional(),
  userId: z.string().uuid(),
  scope: z.object({
    tenantId: z.string().uuid(),
    organizationId: z.string().uuid().nullable(),
  }),
})

export type DeleteChannelInput = z.infer<typeof deleteChannelSchema>

export type DeleteChannelResult =
  | { status: 'deleted'; channelId: string; undo: DeleteChannelUndoSnapshot }
  | { status: 'noop'; reason: string }
  | { status: 'not_owner'; reason: string }

export interface DeleteChannelUndoSnapshot extends ChannelRestoreRecord {
  channelId: string
  // Optional only for back-compat with any pre-existing log entries; new
  // snapshots always set it so the undo lookup stays tenant-scoped.
  tenantId?: string
  previousCredentialsRef?: string | null
}

export const COMMUNICATION_CHANNELS_DELETE_CHANNEL_COMMAND_ID =
  'communication_channels.channel.delete'

function normalizeUserId(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim().toLowerCase()
  return trimmed.length > 0 ? trimmed : null
}

async function createDeleteChannelReplayForbiddenError() {
  const fallback = 'Forbidden'
  let message = fallback
  try {
    const { translate } = await resolveTranslations()
    message = translate('api.errors.forbidden', fallback)
  } catch (error) {
    reportTelemetryError(error, {
      module: 'communication_channels',
      code: 'communication_channels.delete_replay_error_translation_failed',
    })
    message = fallback
  }
  return forbidden(message)
}

/**
 * Soft-delete a per-user channel (sets `deleted_at`) — the channel row only.
 * Channel re-resolution (polling scheduler, inbound routing) and the
 * one-primary-per-user unique index already filter `deleted_at IS NULL`, so the
 * soft-delete stops new ingest into this channel. It does NOT cascade: existing
 * conversation / message / thread / reaction read-models carry `channelId` /
 * `conversationId` but are not channel-gated, so they remain readable via joins
 * until a future retention sweep. `is_primary` is cleared so a later undo cannot
 * resurrect a second primary for the user (the partial-unique index would
 * otherwise reject the restore).
 *
 * Provider-side push delivery is torn down best-effort BEFORE the soft-delete,
 * while `credentialsRef` is still present — mirrors `disconnect-channel`.
 *
 * Undoable: undo clears `deleted_at` to restore the row, and refuses with a 409
 * when a live channel has taken the same connection since the delete (see
 * `lib/channel-restore.ts`). It intentionally does
 * NOT re-claim primary status (would risk the one-primary-per-user constraint);
 * the owner re-selects a primary after a restore.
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
): DeleteChannelInput | null {
  if (operation !== 'redo') return null
  const candidate = input ?? (
    logEntry.commandPayload && typeof logEntry.commandPayload === 'object' && !Array.isArray(logEntry.commandPayload)
      ? (logEntry.commandPayload as Record<string, unknown>).__redoInput
      : null
  )
  const parsed = deleteChannelSchema.safeParse(candidate)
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

const resolveDeleteChannelReplayScope: CommandReplayScopeResolver = async ({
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

async function evaluateDeleteChannelReplayAccess(params: {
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
    } catch {
      return false
    }
  } else if (channel.channelType !== 'calendar') {
    if (ctx.organizationScope) {
      if (ctx.organizationScope.allowedIds !== null) return false
    } else if (ctx.auth?.isSuperAdmin !== true && (ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null) !== null) {
      return false
    }
  }

  const extraRequiredFeatures = resolveProviderRequiredConnectFeatures(
    getChannelAdapter(channel.providerKey) ?? { channelType: channel.channelType },
  )
  if (extraRequiredFeatures.length > 0) {
    let rbac: ReplayRbacService | undefined
    try {
      rbac = ctx.container.resolve('rbacService') as ReplayRbacService | undefined
    } catch {
      return false
    }
    if (!rbac || typeof rbac !== 'object') return false
    if (channelOrgId === null && channel.channelType !== 'calendar') {
      if (typeof rbac.resolveFeatureOrganizationAccessWithEntityManager === 'function') {
        const access = await rbac.resolveFeatureOrganizationAccessWithEntityManager(
          em,
          actorUserId,
          extraRequiredFeatures,
          { tenantId: tenantIdRes.value },
        )
        if (access?.unrestricted !== true) return false
      } else if (typeof rbac.resolveFeatureOrganizationAccess === 'function') {
        const access = await rbac.resolveFeatureOrganizationAccess(
          actorUserId,
          extraRequiredFeatures,
          { tenantId: tenantIdRes.value },
        )
        if (access?.unrestricted !== true) return false
      } else {
        return false
      }
    } else {
      const featureScope = {
        tenantId: tenantIdRes.value,
        organizationId: channelOrgId ?? (ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null),
      }
      if (typeof rbac.userHasAllFeaturesWithEntityManager === 'function') {
        const ok = await rbac.userHasAllFeaturesWithEntityManager(em, actorUserId, extraRequiredFeatures, featureScope)
        if (ok !== true) return false
      } else if (typeof rbac.userHasAllFeatures === 'function') {
        const ok = await rbac.userHasAllFeatures(actorUserId, extraRequiredFeatures, featureScope)
        if (ok !== true) return false
      } else {
        return false
      }
    }
  }

  return true
}

const authorizeDeleteChannelReplay = async (
  args: CommandReplayAuthorizationArgs<DeleteChannelInput>,
): Promise<void> => {
  const allowed = await evaluateDeleteChannelReplayAccess({
    operation: args.operation,
    input: args.input,
    ctx: args.ctx,
    logEntry: args.logEntry,
  })
  if (!allowed) throw await createDeleteChannelReplayForbiddenError()
}

const deleteChannelCommand: CommandHandler<DeleteChannelInput, DeleteChannelResult> = {
  id: COMMUNICATION_CHANNELS_DELETE_CHANNEL_COMMAND_ID,
  // Explicitly undoable (the bus also infers this from `undo` below, but
  // declaring it keeps undoability from silently dropping under a refactor).
  isUndoable: true,
  replayAuthorization: {
    features: ['communication_channels.connect_user_channel'],
    resolveScope: resolveDeleteChannelReplayScope,
  },
  authorizeReplay: authorizeDeleteChannelReplay,
  async execute(rawInput, ctx) {
    const input = deleteChannelSchema.parse(rawInput) as DeleteChannelInput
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

    assertOptimisticLock({
      resourceKind: 'communication_channels.channel',
      resourceId: channel.id,
      expected: input.expectedUpdatedAt ?? null,
      current: channel.updatedAt ?? null,
    })

    // Tear down provider-side push delivery before the soft-delete, while
    // credentials are still resolvable. Best-effort — failures are logged inside
    // pushUnregister and never re-raised.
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

    const previousCredentialsRef = channel.credentialsRef ?? null
    const previousLifecycleGeneration = channel.lifecycleGeneration
    const restoreRecord = await captureChannelRestoreRecord(em, channel)
    channel.isPrimary = false
    const lifecycleBumped = bumpChannelLifecycleGeneration(channel, {
      deletedAt: new Date(),
      credentialsRef: null,
    })
    await em.flush()

    await clearChannelInboxStatesForChannel(ctx, em, {
      channelId: channel.id,
      tenantId: input.scope.tenantId,
      organizationId: input.scope.organizationId ?? null,
      channelOrganizationId: channel.organizationId ?? input.scope.organizationId ?? null,
    })

    // Emit AFTER flush so subscribers observe the committed soft-delete.
    // Lifecycle parity with `disconnect` (which emits `channel.disconnected`) so
    // workflows/audit can observe the full channel lifecycle. Persistent so the
    // delivery can retry on failure.
    await emitCommunicationChannelsEvent(
      'communication_channels.channel.deleted',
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

    if (previousCredentialsRef && channel.userId && channel.providerKey) {
      const committedGeneration = resolveCommittedLifecycleGeneration(
        previousLifecycleGeneration,
        channel.lifecycleGeneration,
        lifecycleBumped,
      )
      await scheduleDisconnectedChannelCredentialCleanup({
        channelId: channel.id,
        credentialsRef: previousCredentialsRef,
        providerKey: channel.providerKey,
        tenantId: input.scope.tenantId,
        organizationId: channel.organizationId ?? input.scope.organizationId ?? null,
        userId: channel.userId,
        ...(committedGeneration !== undefined ? { lifecycleGeneration: committedGeneration } : {}),
      })
    }

    return {
      status: 'deleted',
      channelId: channel.id,
      undo: {
        channelId: channel.id,
        tenantId: channel.tenantId,
        previousCredentialsRef,
        ...restoreRecord,
      },
    }
  },
  // Persist the undo snapshot into the action log. Without this, the command bus
  // mints an undo token (so the UI offers "Undo") but the snapshot returned from
  // execute() is never stored, and undo() (which clears deleted_at) would no-op.
  async buildLog({ input, result }) {
    if (result.status !== 'deleted') return null
    return {
      resourceKind: 'communication_channels.channel',
      resourceId: result.channelId,
      tenantId: result.undo.tenantId ?? input.scope.tenantId,
      organizationId: input.scope.organizationId ?? null,
      payload: { undo: result.undo },
    }
  },
  async undo({ ctx, logEntry }) {
    const snapshot = extractSnapshotFromLog(logEntry)
    if (!snapshot || !snapshot.tenantId) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const credentialsService = ctx.container.resolve<Pick<ChannelCredentialsService, 'hasInstance'> | undefined>(
      'integrationCredentialsService',
      { allowUnregistered: true },
    )
    let requiresReconnect = false
    const restored = await restoreDeletedChannel(
      em,
      { ...snapshot, tenantId: snapshot.tenantId },
      {
        onBeforeFlush: async (channel) => {
          const credentialsRef = snapshot.previousCredentialsRef ?? null
          if (!channel.userId) return
          if (credentialsRef) {
            const verified = Boolean(await credentialsService?.hasInstance?.(
              credentialsRef,
              `channel_${channel.providerKey}`,
              channel.id,
              {
                tenantId: channel.tenantId,
                organizationId: channel.organizationId ?? channel.tenantId,
                userId: channel.userId,
              },
            ))
            if (verified) {
              bumpChannelLifecycleGeneration(channel, { credentialsRef })
            } else {
              requiresReconnect = true
              channel.isPrimary = false
              channel.lastError = 'credentials_shared_reconnect_required'
              bumpChannelLifecycleGeneration(channel, {
                status: 'requires_reauth',
                isActive: false,
                credentialsRef: null,
              })
            }
            return
          }
          // Legacy pre-snapshot delete whose credentials were purged while deleted:
          // never resurrect a connected user-owned channel without credentials.
          if (channel.status === 'connected' && !channel.credentialsRef) {
            requiresReconnect = true
            channel.isPrimary = false
            channel.lastError = 'credentials_shared_reconnect_required'
            bumpChannelLifecycleGeneration(channel, {
              status: 'requires_reauth',
              isActive: false,
              credentialsRef: null,
            })
          }
        },
      },
    )
    if (!restored) return

    if (requiresReconnect || restored.status === 'requires_reauth') {
      await emitCommunicationChannelsEvent(
        'communication_channels.channel.requires_reauth',
        {
          channelId: restored.id,
          providerKey: restored.providerKey,
          channelType: restored.channelType,
          reason: restored.lastError ?? 'credentials_shared_reconnect_required',
          tenantId: restored.tenantId,
          organizationId: restored.organizationId ?? null,
        },
        { persistent: true },
      )
      return
    }

    if (restored.status === undefined || restored.status === 'connected') {
      await emitCommunicationChannelsEvent(
        'communication_channels.channel.connected',
        {
          channelId: restored.id,
          providerKey: restored.providerKey,
          channelType: restored.channelType,
          userId: restored.userId ?? null,
          tenantId: restored.tenantId,
          organizationId: restored.organizationId ?? null,
        },
        { persistent: true },
      )
    }
  },
}

/**
 * Defensive shape-validator for the delete snapshot — mirrors the helper in
 * `disconnect-channel.ts` so tests can construct snapshots directly.
 */
export function extractUndoPayload(value: unknown): DeleteChannelUndoSnapshot | null {
  if (!value || typeof value !== 'object') return null
  const candidate = (value as { undo?: unknown; channelId?: unknown }).undo ?? value
  if (!candidate || typeof candidate !== 'object') return null
  const obj = candidate as Record<string, unknown>
  if (typeof obj.channelId !== 'string') return null
  return {
    channelId: obj.channelId,
    tenantId: typeof obj.tenantId === 'string' ? obj.tenantId : undefined,
    ...(typeof obj.previousCredentialsRef === 'string' || obj.previousCredentialsRef === null
      ? { previousCredentialsRef: obj.previousCredentialsRef as string | null }
      : {}),
    ...parseChannelRestoreRecord(obj),
  }
}

function extractSnapshotFromLog(logEntry: unknown): DeleteChannelUndoSnapshot | null {
  const undo = extractSharedUndoPayload<DeleteChannelUndoSnapshot>((logEntry ?? null) as never)
  if (undo) return extractUndoPayload(undo)
  return extractUndoPayload(logEntry)
}

registerCommand(deleteChannelCommand)

export default deleteChannelCommand
