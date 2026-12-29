import { assertOptimisticLock } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandHandler, CommandReplayAuthorizationArgs } from '@open-mercato/shared/lib/commands'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import { extractUndoPayload as extractSharedUndoPayload } from '@open-mercato/shared/lib/commands/undo'
import { forbidden } from '@open-mercato/shared/lib/crud/errors'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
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

async function authorizeDeleteChannelReplay({
  operation,
  input,
  ctx,
  logEntry,
}: CommandReplayAuthorizationArgs<DeleteChannelInput>): Promise<void> {
  const actorUserId = ctx.auth?.isApiKey ? null : normalizeUserId(ctx.auth?.sub)
  const actorTenantId = normalizeUserId(ctx.auth?.tenantId)
  if (!actorUserId || !actorTenantId) {
    throw await createDeleteChannelReplayForbiddenError()
  }
  const logTenantId = normalizeUserId(logEntry.tenantId)
  if (logTenantId && logTenantId !== actorTenantId) {
    throw await createDeleteChannelReplayForbiddenError()
  }
  const ownerIds = new Set<string>()
  const logActorId = normalizeUserId(logEntry.actorUserId)
  if (logActorId) ownerIds.add(logActorId)

  const snapshot = extractSnapshotFromLog(logEntry)
  const snapshotTenantId = normalizeUserId(snapshot?.tenantId)
  if (snapshotTenantId && snapshotTenantId !== actorTenantId) {
    throw await createDeleteChannelReplayForbiddenError()
  }

  let redoChannelId: string | null = null
  let redoTenantId: string | null = null
  if (operation === 'redo' && input && typeof input === 'object') {
    const raw = input as Partial<DeleteChannelInput>
    const inputUserId = normalizeUserId(typeof raw.userId === 'string' ? raw.userId : null)
    if (inputUserId) ownerIds.add(inputUserId)
    const inputTenantId = normalizeUserId(typeof raw.scope?.tenantId === 'string' ? raw.scope.tenantId : null)
    if (inputTenantId && inputTenantId !== actorTenantId) {
      throw await createDeleteChannelReplayForbiddenError()
    }
    if (typeof raw.channelId === 'string' && raw.channelId.trim().length > 0) {
      redoChannelId = raw.channelId.trim()
    }
    if (typeof raw.scope?.tenantId === 'string' && raw.scope.tenantId.trim().length > 0) {
      redoTenantId = raw.scope.tenantId.trim()
    }
  }

  for (const ownerId of ownerIds) {
    if (ownerId !== actorUserId) {
      throw await createDeleteChannelReplayForbiddenError()
    }
  }

  const channelIds = new Set<string>()
  if (snapshot?.channelId) channelIds.add(snapshot.channelId)
  if (redoChannelId) channelIds.add(redoChannelId)
  if (typeof logEntry.resourceId === 'string' && logEntry.resourceId.trim().length > 0) {
    channelIds.add(logEntry.resourceId.trim())
  }
  const tenantId = snapshot?.tenantId ?? redoTenantId ?? logEntry.tenantId ?? ctx.auth!.tenantId!
  if (channelIds.size === 0 || !tenantId) {
    throw await createDeleteChannelReplayForbiddenError()
  }

  // Isolated read context when authorizeReplay runs outside an ambient transaction.
  const em = ctx.transactionalEm ?? (ctx.container.resolve('em') as EntityManager).fork()
  const channels = await findWithDecryption(
    em,
    CommunicationChannel,
    { id: { $in: Array.from(channelIds) }, tenantId },
    undefined,
    { tenantId, organizationId: logEntry.organizationId ?? null },
  )
  for (const channel of channels) {
    const channelOwnerId = normalizeUserId(channel.userId)
    if (!channelOwnerId || channelOwnerId !== actorUserId) {
      throw await createDeleteChannelReplayForbiddenError()
    }
    ownerIds.add(channelOwnerId)
  }

  if (ownerIds.size === 0) {
    throw await createDeleteChannelReplayForbiddenError()
  }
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
const deleteChannelCommand: CommandHandler<DeleteChannelInput, DeleteChannelResult> = {
  id: COMMUNICATION_CHANNELS_DELETE_CHANNEL_COMMAND_ID,
  // Explicitly undoable (the bus also infers this from `undo` below, but
  // declaring it keeps undoability from silently dropping under a refactor).
  isUndoable: true,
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
  authorizeReplay: authorizeDeleteChannelReplay,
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
