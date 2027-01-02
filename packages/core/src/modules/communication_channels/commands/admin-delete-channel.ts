import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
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
import { createLogger } from '@open-mercato/shared/lib/logger'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CommunicationChannel } from '../data/entities'
import { clearChannelInboxStatesForChannel } from '../lib/clear-channel-inbox-states'
import { channelOrgScopeWhere } from '../lib/access-control'
import {
  captureChannelRestoreRecord,
  parseChannelRestoreRecord,
  restoreDeletedChannel,
  type ChannelRestoreRecord,
} from '../lib/channel-restore'
import { pushUnregister } from './push-unregister'
import { emitCommunicationChannelsEvent } from '../events'
import { bumpChannelLifecycleGeneration } from '../lib/lifecycle-generation'

const logger = createLogger('communication_channels')

const adminDeleteChannelSchema = z.object({
  channelId: z.string().uuid(),
  scope: z.object({
    tenantId: z.string().uuid(),
    organizationId: z.string().uuid().nullable(),
  }),
})

export type AdminDeleteChannelInput = z.infer<typeof adminDeleteChannelSchema>

export type AdminDeleteChannelResult =
  | { status: 'deleted'; channelId: string; undo: AdminDeleteChannelUndoSnapshot }
  | { status: 'noop'; reason: string }
  | { status: 'not_tenant_wide'; reason: string }

export interface AdminDeleteChannelUndoSnapshot extends ChannelRestoreRecord {
  channelId: string
  // Optional only for back-compat with any pre-existing log entries; new
  // snapshots always set it so the undo lookup stays tenant-scoped.
  tenantId?: string
}

export const COMMUNICATION_CHANNELS_ADMIN_DELETE_CHANNEL_COMMAND_ID =
  'communication_channels.channel.admin_delete'

/**
 * Admin soft-delete for a TENANT-WIDE channel (`user_id IS NULL`) — the
 * companion to `delete-channel.ts` (owner-only, per-user path). Tenant-wide
 * channels (shared inboxes and the push providers FCM/APNs/Expo) have no owner,
 * so the owner path rejects them as `not_owner`; this path deletes them under
 * the `communication_channels.admin` feature.
 *
 * The channel is loaded org-agnostically (tenant-wide push channels store
 * `organization_id IS NULL`, but shared inboxes may pin an org) via
 * `channelOrgScopeWhere`, so it resolves from any session org in the tenant.
 * Per-user channels are refused with `not_tenant_wide` — they MUST go through
 * the owner path so personal-mailbox privacy holds.
 *
 * Provider-side push delivery is torn down best-effort BEFORE the soft-delete,
 * keyed on the CHANNEL's own org (`channel.organizationId ?? tenantId`) so
 * credentials resolve where they were written (see push-register.ts /
 * connect-credential-channel.ts). Mirrors `delete-channel`'s teardown.
 *
 * Undoable: undo clears `deleted_at` to restore the row, and refuses with a 409
 * when a live channel has taken the same connection since the delete (see
 * `lib/channel-restore.ts`). Parity with
 * `delete-channel` — same event, payload, buildLog, and undo shape.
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
): AdminDeleteChannelInput | null {
  if (operation !== 'redo') return null
  const candidate = input ?? (
    logEntry.commandPayload && typeof logEntry.commandPayload === 'object' && !Array.isArray(logEntry.commandPayload)
      ? (logEntry.commandPayload as Record<string, unknown>).__redoInput
      : null
  )
  const parsed = adminDeleteChannelSchema.safeParse(candidate)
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

const resolveAdminDeleteChannelReplayScope: CommandReplayScopeResolver = async ({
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
  return {
    tenantId: resolvedTenantId,
    organizationId: resolvedOrganizationId,
    ...(resolvedOrganizationId === null ? { tenantWide: true } : {}),
  }
}

async function evaluateAdminDeleteChannelReplayAccess(params: {
  operation: CommandReplayOperation
  input?: unknown
  ctx: CommandRuntimeContext
  logEntry: CommandUndoLogEntry
  em?: unknown
}): Promise<boolean> {
  const { operation, input, ctx, logEntry, em: explicitEm } = params
  if (ctx.systemActor === true && !ctx.auth) return true
  const actorUserId = typeof ctx.auth?.sub === 'string' ? ctx.auth.sub.trim() : ''
  if (!actorUserId) return false
  const em = resolveReplayEm(ctx, explicitEm)
  if (!em) return false

  const snapshot = extractSnapshotFromLog(logEntry)
  const redoInput = readRedoInput(operation, input, logEntry)
  if (operation === 'redo' && !redoInput) return false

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

  // Admin delete applies strictly to tenant-wide / shared channels (userId == null).
  if (channel.userId != null) return false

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

  const channelOrgId = channel.organizationId ?? null
  if (channelOrgId !== null) {
    if (
      redoInput
      && redoInput.scope.organizationId !== null
      && redoInput.scope.organizationId.toLowerCase() !== channelOrgId.toLowerCase()
    ) {
      return false
    }
    try {
      ensureOrganizationScope(ctx, channelOrgId)
      return true
    } catch {
      return false
    }
  }

  if (ctx.organizationScope) {
    return ctx.organizationScope.allowedIds === null
  }
  return ctx.auth?.isSuperAdmin === true || (ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null) === null
}

const authorizeAdminDeleteChannelReplay = async (
  args: CommandReplayAuthorizationArgs<AdminDeleteChannelInput>,
): Promise<void> => {
  const allowed = await evaluateAdminDeleteChannelReplayAccess({
    operation: args.operation,
    input: args.input,
    ctx: args.ctx,
    logEntry: args.logEntry,
  })
  if (!allowed) throw forbidden()
}

const adminDeleteChannelCommand: CommandHandler<
  AdminDeleteChannelInput,
  AdminDeleteChannelResult
> = {
  id: COMMUNICATION_CHANNELS_ADMIN_DELETE_CHANNEL_COMMAND_ID,
  // Explicitly undoable (the bus also infers this from `undo` below, but
  // declaring it keeps undoability from silently dropping under a refactor).
  isUndoable: true,
  replayAuthorization: {
    features: ['communication_channels.admin', 'communication_channels.manage'],
    resolveScope: resolveAdminDeleteChannelReplayScope,
  },
  authorizeReplay: authorizeAdminDeleteChannelReplay,
  async execute(rawInput, ctx) {
    const input = adminDeleteChannelSchema.parse(rawInput) as AdminDeleteChannelInput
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
        ...channelOrgScopeWhere(input.scope.organizationId),
        deletedAt: null,
      },
      undefined,
      dscope,
    )
    if (!channel) {
      return { status: 'noop', reason: 'channel not found' }
    }
    if (channel.userId != null) {
      return {
        status: 'not_tenant_wide',
        reason: 'channel is a per-user channel; use the owner delete path',
      }
    }

    // Tear down provider-side push delivery before the soft-delete, while
    // credentials are still resolvable. Keyed on the channel's OWN org (push
    // channels store credentials at `organization_id = tenantId`; shared inboxes
    // at their pinned org). Best-effort — failures are logged inside
    // pushUnregister and never re-raised.
    if (channel.credentialsRef) {
      const channelOrganizationId = channel.organizationId ?? input.scope.tenantId
      try {
        await pushUnregister({
          container: ctx.container,
          scope: {
            tenantId: input.scope.tenantId,
            organizationId: channelOrganizationId,
            userId: channel.userId ?? null,
          },
          input: { channelId: channel.id },
        })
      } catch (err) {
        logger.warn('admin-delete-channel push unregister failed', { channelId: channel.id, err })
      }
    }

    const restoreRecord = await captureChannelRestoreRecord(em, channel)
    channel.isPrimary = false
    bumpChannelLifecycleGeneration(channel, { deletedAt: new Date() })
    await em.flush()

    await clearChannelInboxStatesForChannel(ctx, em, {
      channelId: channel.id,
      tenantId: input.scope.tenantId,
      organizationId: input.scope.organizationId ?? null,
      channelOrganizationId: channel.organizationId ?? null,
    })

    // Emit AFTER flush so subscribers observe the committed soft-delete. Same
    // event/payload shape as delete-channel so workflows/audit observe the full
    // channel lifecycle. Persistent so the delivery can retry on failure.
    await emitCommunicationChannelsEvent(
      'communication_channels.channel.deleted',
      {
        channelId: channel.id,
        userId: channel.userId ?? null,
        providerKey: channel.providerKey,
        channelType: channel.channelType,
        tenantId: input.scope.tenantId,
        organizationId: channel.organizationId ?? null,
      },
      {
        persistent: true,
        tenantId: input.scope.tenantId,
        organizationId: channel.organizationId ?? null,
      },
    )

    return {
      status: 'deleted',
      channelId: channel.id,
      undo: { channelId: channel.id, tenantId: channel.tenantId, ...restoreRecord },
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
    const restored = await restoreDeletedChannel(em, { ...snapshot, tenantId: snapshot.tenantId })
    if (restored) {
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
        {
          persistent: true,
          tenantId: restored.tenantId,
          organizationId: restored.organizationId ?? null,
        },
      )
    }
  },
}

/**
 * Defensive shape-validator for the delete snapshot — mirrors the helper in
 * `delete-channel.ts` so tests can construct snapshots directly.
 */
export function extractUndoPayload(value: unknown): AdminDeleteChannelUndoSnapshot | null {
  if (!value || typeof value !== 'object') return null
  const candidate = (value as { undo?: unknown; channelId?: unknown }).undo ?? value
  if (!candidate || typeof candidate !== 'object') return null
  const obj = candidate as Record<string, unknown>
  if (typeof obj.channelId !== 'string') return null
  return {
    channelId: obj.channelId,
    tenantId: typeof obj.tenantId === 'string' ? obj.tenantId : undefined,
    ...parseChannelRestoreRecord(obj),
  }
}

function extractSnapshotFromLog(logEntry: unknown): AdminDeleteChannelUndoSnapshot | null {
  const undo = extractSharedUndoPayload<AdminDeleteChannelUndoSnapshot>((logEntry ?? null) as never)
  if (undo) return extractUndoPayload(undo)
  return extractUndoPayload(logEntry)
}

registerCommand(adminDeleteChannelCommand)

export default adminDeleteChannelCommand
