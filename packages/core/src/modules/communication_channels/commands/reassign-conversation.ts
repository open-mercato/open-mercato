import { organizationEventScope } from '@open-mercato/shared/lib/events/organization-scope'
import { z } from 'zod'
import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import { extractUndoPayload as extractSharedUndoPayload } from '@open-mercato/shared/lib/commands/undo'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { ChannelThreadMapping, CommunicationChannel, ExternalConversation } from '../data/entities'
import { ChannelAccessDeniedError, assertCanManageChannel } from '../lib/access-control'
import { emitCommunicationChannelsEvent } from '../events'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'

const logger = createLogger('communication_channels').child({ component: 'reassign-conversation' })

const reassignConversationSchema = z.object({
  threadId: z.string().uuid(),
  /** Set to `null` to unassign the conversation. */
  assignedUserId: z.string().uuid().nullable(),
  scope: z.object({
    tenantId: z.string().uuid(),
    organizationId: z.string().uuid().nullable(),
  }),
})

export type ReassignConversationInput = z.infer<typeof reassignConversationSchema>

type RbacServiceLike = {
  loadAcl: (
    userId: string,
    scope: { tenantId: string | null; organizationId: string | null },
  ) => Promise<{ isSuperAdmin: boolean; features: string[] } | null>
}

/**
 * Resolve the acting user's granted features from the command context rather
 * than the input, so a redo re-checks the user performing it and no ACL
 * snapshot is persisted into the action log. Fails closed to no features.
 */
async function resolveActorFeatures(
  ctx: CommandRuntimeContext,
  actorUserId: string | null,
  scope: ReassignConversationInput['scope'],
): Promise<string[]> {
  if (!actorUserId) return []
  try {
    const rbac = ctx.container.resolve('rbacService') as RbacServiceLike
    const acl = await rbac.loadAcl(actorUserId, {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId ?? null,
    })
    return acl?.isSuperAdmin ? ['*'] : Array.isArray(acl?.features) ? acl.features : []
  } catch (err) {
    logger.warn('actor ACL lookup failed; denying shared-channel reassignment', { err })
    try {
      getTelemetryRuntime()?.reportError(err, {
        module: 'communication_channels',
        code: 'communication_channels.reassign_acl_lookup_failed',
        attributes: {
          actorUserId,
          tenantId: scope.tenantId,
          organizationId: scope.organizationId ?? undefined,
        },
      })
    } catch (reportErr) {
      logger.warn('reassign ACL lookup failure could not be reported', { err: reportErr })
    }
    return []
  }
}

/**
 * Run the channel-ownership check for the acting user: a personal mailbox is
 * owner-only, a shared channel needs `communication_channels.assign`. Returns
 * the denial reason, or `null` when the actor may manage the channel.
 */
async function checkChannelAccess(
  ctx: CommandRuntimeContext,
  channel: CommunicationChannel,
  scope: ReassignConversationInput['scope'],
): Promise<string | null> {
  const actorUserId = ctx.auth?.sub ?? null
  try {
    assertCanManageChannel(
      { userId: channel.userId ?? null },
      actorUserId,
      channel.userId == null ? await resolveActorFeatures(ctx, actorUserId, scope) : [],
      'communication_channels.assign',
    )
    return null
  } catch (err) {
    if (err instanceof ChannelAccessDeniedError) return err.message
    throw err
  }
}

const THREAD_NOT_FOUND_FALLBACK = 'Thread not found'
const REASSIGN_UNDO_CONFLICT_KEY = 'communication_channels.errors.reassignUndoConflict'
const REASSIGN_UNDO_CONFLICT_FALLBACK =
  'This conversation was reassigned again after this change. Undo was refused so the newer assignment is kept.'

/**
 * The generic "not found" message used to mask an authorization refusal, so a
 * caller cannot tell a personal mailbox owned by someone else from a missing
 * thread. Falls back to English when the i18n registry is unavailable.
 */
export async function resolveThreadNotFoundMessage(): Promise<string> {
  try {
    const { translate } = await resolveTranslations()
    return translate('communication_channels.errors.threadNotFound', THREAD_NOT_FOUND_FALLBACK)
  } catch {
    return THREAD_NOT_FOUND_FALLBACK
  }
}

/**
 * Postgres returns `uuid` columns in lowercase while a snapshot keeps the
 * assignee id exactly as the caller sent it, so compare canonical forms.
 */
function normalizeAssignedUserId(value: string | null | undefined): string | null {
  return value ? value.toLowerCase() : null
}

/**
 * The message for an undo refused because a later reassignment superseded it,
 * so the newer assignment is never overwritten with the stale previous owner.
 */
async function resolveReassignUndoConflictMessage(): Promise<string> {
  try {
    const { translate } = await resolveTranslations()
    return translate(REASSIGN_UNDO_CONFLICT_KEY, REASSIGN_UNDO_CONFLICT_FALLBACK)
  } catch {
    return REASSIGN_UNDO_CONFLICT_FALLBACK
  }
}

export type ReassignConversationResult =
  | {
      status: 'reassigned'
      threadId: string
      previousAssignedUserId: string | null
      nextAssignedUserId: string | null
      conversationId: string
      undo: ReassignConversationUndoSnapshot
    }
  | { status: 'no_channel_link'; reason: string }
  | { status: 'access_denied'; reason: string }
  | { status: 'invalid_assignee'; reason: string }
  | { status: 'noop'; reason: string }

export interface ReassignConversationUndoSnapshot {
  threadMappingId: string
  conversationId: string
  // Optional for backward compatibility with log entries written before tenant
  // scoping was added to the undo lookup; new snapshots always set it.
  tenantId?: string
  previousAssignedUserId: string | null
  newAssignedUserId: string | null
}

export const COMMUNICATION_CHANNELS_REASSIGN_CONVERSATION_COMMAND_ID =
  'communication_channels.conversation.reassign'

<<<<<<< HEAD
=======
async function executeReassignment(
  rawInput: ReassignConversationInput,
  ctx: CommandRuntimeContext,
  redoLog?: CommandUndoLogEntry,
): Promise<ReassignConversationResult> {
  const input = reassignConversationSchema.parse(rawInput) as ReassignConversationInput
  const dscope = {
    tenantId: input.scope.tenantId,
    organizationId: input.scope.organizationId ?? null,
  }
  const redoSnapshot = redoLog ? extractRedoSnapshot(redoLog) : null
  if (redoLog && (
    (redoLog.tenantId != null && redoLog.tenantId.toLowerCase() !== dscope.tenantId.toLowerCase()) ||
    (redoLog.organizationId !== undefined && redoLog.organizationId?.toLowerCase() !== dscope.organizationId?.toLowerCase()) ||
    (redoSnapshot?.tenantId && redoSnapshot.tenantId.toLowerCase() !== dscope.tenantId.toLowerCase())
  )) {
    throw new CrudHttpError(404, { error: await resolveThreadNotFoundMessage() })
  }

  const em = (ctx.container.resolve('em') as EntityManager).fork()
  const mapping = await findOneWithDecryption(
    em,
    ChannelThreadMapping,
    {
      messageThreadId: input.threadId,
      ...dscope,
      ...(redoSnapshot && { id: redoSnapshot.threadMappingId }),
      ...(redoSnapshot?.mailbox && { channelId: redoSnapshot.mailbox.channelId }),
    },
    { orderBy: { createdAt: 'asc', id: 'asc' } },
    dscope,
  )
  if (!mapping) {
    return {
      status: 'no_channel_link',
      reason: `no ChannelThreadMapping for thread ${input.threadId}`,
    }
  }

  const channel = await findOneWithDecryption(
    em,
    CommunicationChannel,
    { id: mapping.channelId, tenantId: dscope.tenantId, ...channelOrgScopeWhere(dscope.organizationId) },
    undefined,
    dscope,
  )
  if (!channel) {
    return {
      status: 'no_channel_link',
      reason: `no CommunicationChannel for thread ${input.threadId}`,
    }
  }
  const denialReason = await checkChannelAccess(ctx, channel, input.scope)
  if (denialReason) {
    return { status: 'access_denied', reason: denialReason }
  }

  const nextAssignedUserId = normalizeAssignedUserId(input.assignedUserId)
  if (redoLog && (!redoSnapshot || normalizeAssignedUserId(redoSnapshot.newAssignedUserId) !== nextAssignedUserId)) {
    return throwReassignRedoConflict()
  }

  const applied = await em.transactional(async (tem) => {
    const mailboxScope = { ...dscope, channelId: mapping.channelId, messageThreadId: input.threadId }
    const assignments = await lockMailboxAssignments(tem, mailboxScope)
    const primary = assignments?.find((assignment) => assignment.mapping.id === mapping.id)
    if (!assignments || !primary) {
      return {
        status: 'no_channel_link' as const,
        reason: `incomplete mailbox assignments for thread ${input.threadId}`,
      }
    }
    if (redoSnapshot) {
      const mailbox = redoSnapshot.mailbox
      const previous = mailbox?.assignments ?? [{
        threadMappingId: redoSnapshot.threadMappingId,
        conversationId: redoSnapshot.conversationId,
        previousMappingAssignedUserId: redoSnapshot.previousAssignedUserId,
        previousConversationAssignedUserId: redoSnapshot.previousAssignedUserId,
      }]
      const byMapping = new Map(previous.map((entry) => [entry.threadMappingId, entry]))
      if (
        primary.mapping.id !== redoSnapshot.threadMappingId ||
        primary.conversation.id !== redoSnapshot.conversationId ||
        (mailbox && (mailbox.channelId !== mailboxScope.channelId ||
          mailbox.organizationId?.toLowerCase() !== mailboxScope.organizationId?.toLowerCase() ||
          mailbox.messageThreadId.toLowerCase() !== input.threadId.toLowerCase())) ||
        assignments.length !== previous.length ||
        !assignments.every(({ mapping, conversation }) => {
          const expected = byMapping.get(mapping.id)
          return expected?.conversationId === conversation.id &&
            normalizeAssignedUserId(mapping.assignedUserId) === normalizeAssignedUserId(expected.previousMappingAssignedUserId) &&
            normalizeAssignedUserId(conversation.assignedUserId) === normalizeAssignedUserId(expected.previousConversationAssignedUserId)
        })
      ) return throwReassignRedoConflict()
    }
    if (assignments.every(({ mapping, conversation }) =>
      normalizeAssignedUserId(mapping.assignedUserId) === nextAssignedUserId &&
      normalizeAssignedUserId(conversation.assignedUserId) === nextAssignedUserId,
    )) {
      return { status: 'noop' as const, reason: 'assigned user unchanged' }
    }
    if (input.assignedUserId) {
      const assignee = await findOneWithDecryption(
        tem,
        'User' as never,
        { id: input.assignedUserId, tenantId: dscope.tenantId, deletedAt: null } as never,
        undefined,
        dscope,
      )
      if (!assignee) {
        return {
          status: 'invalid_assignee' as const,
          reason: 'assigned user is not a member of this tenant',
        }
      }
    }

    const undo: ReassignConversationUndoSnapshot = {
      threadMappingId: primary.mapping.id,
      conversationId: primary.conversation.id,
      tenantId: dscope.tenantId,
      previousAssignedUserId: primary.mapping.assignedUserId ?? null,
      newAssignedUserId: input.assignedUserId,
      mailbox: {
        channelId: mailboxScope.channelId,
        messageThreadId: mailboxScope.messageThreadId,
        organizationId: mailboxScope.organizationId,
        assignments: assignments.map(({ mapping, conversation }) => ({
          threadMappingId: mapping.id,
          conversationId: conversation.id,
          previousMappingAssignedUserId: mapping.assignedUserId ?? null,
          previousConversationAssignedUserId: conversation.assignedUserId ?? null,
        })),
      },
    }
    for (const { mapping, conversation } of assignments) {
      mapping.assignedUserId = nextAssignedUserId
      conversation.assignedUserId = nextAssignedUserId
    }
    await tem.flush()
    return { status: 'applied' as const, undo }
  })
  if (applied.status !== 'applied') return applied
  const { undo } = applied
  const { previousAssignedUserId, conversationId } = undo

  try {
    await emitCommunicationChannelsEvent(
      'communication_channels.conversation.reassigned',
      {
        conversationId,
        channelId: mapping.channelId,
        messageThreadId: input.threadId,
        previousAssignedUserId,
        assignedUserId: input.assignedUserId,
        tenantId: input.scope.tenantId,
        organizationId: input.scope.organizationId ?? null,
      },
      { persistent: true, ...organizationEventScope(input.scope) },
    )
  } catch (emitErr) {
    // Best-effort lifecycle/workflow-trigger signal — a bus failure must not
    // abort the reassignment (the rows are already committed above).
    logger.warn(
      'reassigned event emit failed',
      { err: emitErr },
    )
  }

  return {
    status: 'reassigned',
    threadId: input.threadId,
    previousAssignedUserId,
    nextAssignedUserId: input.assignedUserId,
    conversationId,
    undo,
  }
}

>>>>>>> 0df499da1b (fix(webhooks): scope outbound delivery and bound response reads (#12503))
/**
 * Reassign the owning user of a channel-linked conversation.
 *
 * Updates both `ChannelThreadMapping.assignedUserId` and the linked
 * `ExternalConversation.assignedUserId` so subscribers (notification handlers,
 * future dashboards) see a consistent owner. No external provider call —
 * reassignment is an internal-routing concern.
 *
 * Idempotent: when the new owner matches the existing one, returns `noop`.
 *
 * The command is undoable: the `before` snapshot captures the previous owner on
 * both rows so undo can restore them atomically. Undo refuses with a 409 when a
 * later reassignment has already replaced the owner this command set.
 */
const reassignConversationCommand: CommandHandler<
  ReassignConversationInput,
  ReassignConversationResult
> = {
  id: COMMUNICATION_CHANNELS_REASSIGN_CONVERSATION_COMMAND_ID,
  // Explicitly undoable (the bus also infers this from `undo` below, but
  // declaring it keeps undoability from silently dropping under a refactor).
  isUndoable: true,
  async execute(rawInput, ctx) {
    const input = reassignConversationSchema.parse(rawInput) as ReassignConversationInput
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const dscope = {
      tenantId: input.scope.tenantId,
      organizationId: input.scope.organizationId ?? null,
    }

    const mapping = await findOneWithDecryption(
      em,
      ChannelThreadMapping,
      {
        messageThreadId: input.threadId,
        tenantId: input.scope.tenantId,
        organizationId: input.scope.organizationId ?? null,
      },
      // `message_thread_id` is non-unique (only `(external_conversation_id,
      // tenant_id)` is unique). The 1:1 thread↔mapping invariant holds in v1,
      // but order deterministically so a future many-conversations-per-thread
      // merge can never resolve an arbitrary mapping here.
      { orderBy: { createdAt: 'asc' } },
      dscope,
    )
    if (!mapping) {
      return {
        status: 'no_channel_link',
        reason: `no ChannelThreadMapping for thread ${input.threadId}`,
      }
    }

    const channel = await findOneWithDecryption(
      em,
      CommunicationChannel,
      { id: mapping.channelId, tenantId: input.scope.tenantId },
      undefined,
      dscope,
    )
    if (!channel) {
      return {
        status: 'no_channel_link',
        reason: `no CommunicationChannel for thread ${input.threadId}`,
      }
    }
    const denialReason = await checkChannelAccess(ctx, channel, input.scope)
    if (denialReason) {
      return { status: 'access_denied', reason: denialReason }
    }

    if ((mapping.assignedUserId ?? null) === input.assignedUserId) {
      return { status: 'noop', reason: 'assigned user unchanged' }
    }

    // Reject an assignee that is not a live user of this tenant — a UUID-shaped
    // body alone must not create a cross-tenant / dangling owner reference.
    if (input.assignedUserId) {
      // Reference the `auth` user row by string entity name so this command does
      // not import the auth module's entities (module independence); `as never`
      // matches the codebase pattern for cross-module decrypted reads.
      const assignee = await findOneWithDecryption(
        em,
        'User' as never,
        { id: input.assignedUserId, tenantId: input.scope.tenantId, deletedAt: null } as never,
        undefined,
        dscope,
      )
      if (!assignee) {
        return {
          status: 'invalid_assignee',
          reason: 'assigned user is not a member of this tenant',
        }
      }
    }

    const applied = await em.transactional(async (tem) => {
      const lockedMapping = await findOneWithDecryption(
        tem,
        ChannelThreadMapping,
        {
          id: mapping.id,
          tenantId: input.scope.tenantId,
          organizationId: input.scope.organizationId ?? null,
        },
        { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
        dscope,
      )
      if (!lockedMapping) {
        return {
          status: 'no_channel_link' as const,
          reason: `no ChannelThreadMapping for thread ${input.threadId}`,
        }
      }
      const lockedPreviousAssignedUserId = lockedMapping.assignedUserId ?? null
      if (lockedPreviousAssignedUserId === input.assignedUserId) {
        return { status: 'noop' as const, reason: 'assigned user unchanged' }
      }
      const conversation = await findOneWithDecryption(
        tem,
        ExternalConversation,
        {
          id: lockedMapping.externalConversationId,
          tenantId: input.scope.tenantId,
          organizationId: input.scope.organizationId ?? null,
        },
        { refresh: true },
        dscope,
      )
      if (!conversation) {
        return {
          status: 'no_channel_link' as const,
          reason: `no ExternalConversation for thread ${input.threadId}`,
        }
      }

      lockedMapping.assignedUserId = input.assignedUserId
      conversation.assignedUserId = input.assignedUserId
      await tem.flush()
      return {
        status: 'applied' as const,
        previousAssignedUserId: lockedPreviousAssignedUserId,
        conversation,
      }
    })
    if (applied.status !== 'applied') return applied
    const { previousAssignedUserId, conversation } = applied

    try {
      await emitCommunicationChannelsEvent(
        'communication_channels.conversation.reassigned',
        {
          conversationId: conversation.id,
          channelId: mapping.channelId,
          messageThreadId: input.threadId,
          previousAssignedUserId,
          assignedUserId: input.assignedUserId,
          tenantId: input.scope.tenantId,
          organizationId: input.scope.organizationId ?? null,
        },
        { persistent: true },
      )
    } catch (emitErr) {
      // Best-effort lifecycle/workflow-trigger signal — a bus failure must not
      // abort the reassignment (the rows are already committed above).
      logger.warn(
        'reassigned event emit failed',
        { err: emitErr },
      )
    }

    const undo: ReassignConversationUndoSnapshot = {
      threadMappingId: mapping.id,
      conversationId: conversation.id,
      tenantId: mapping.tenantId,
      previousAssignedUserId,
      newAssignedUserId: input.assignedUserId,
    }

    return {
      status: 'reassigned',
      threadId: input.threadId,
      previousAssignedUserId,
      nextAssignedUserId: input.assignedUserId,
      conversationId: conversation.id,
      undo,
    }
  },
  // Persist the undo snapshot into the action log. Without this, the command bus
  // mints an undo token (so the UI offers "Undo") but the snapshot returned from
  // execute() is never stored, and undo() would silently no-op.
  async buildLog({ input, result }) {
    if (result.status !== 'reassigned') return null
    return {
      resourceKind: 'communication_channels.channel',
      resourceId: result.conversationId,
      tenantId: result.undo.tenantId ?? input.scope.tenantId,
      organizationId: input.scope.organizationId ?? null,
      payload: { undo: result.undo },
      snapshotBefore: result.undo,
    }
  },
  // A redo replays execute(); an authorization refusal there must surface as a
  // domain error so the redo route leaves the source log undone instead of
  // marking it redone with the assignment unchanged.
  async redo({ input, ctx }) {
    const result = await reassignConversationCommand.execute(input, ctx)
    if (result.status === 'access_denied') {
      throw new CrudHttpError(404, { error: await resolveThreadNotFoundMessage() })
    }
    return result
  },
  async undo({ ctx, logEntry }) {
    const snapshot = extractSnapshotFromLog(logEntry)
    if (!snapshot) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    // Never resolve by bare id (cross-tenant). New snapshots always carry
    // tenantId; refuse the undo if a legacy snapshot lacks it.
    if (!snapshot.tenantId) return
    const dscope = { tenantId: snapshot.tenantId, organizationId: null }

    const mapping = await findOneWithDecryption(
      em,
      ChannelThreadMapping,
      { id: snapshot.threadMappingId, tenantId: snapshot.tenantId },
      undefined,
      dscope,
    )
    // An undo writes the assignment just like execute(), so it must pass the
    // same ownership check — otherwise `audit_logs.undo_tenant` would let a
    // non-owner change who is assigned on someone else's personal mailbox.
    const channel = mapping
      ? await findOneWithDecryption(
          em,
          CommunicationChannel,
          { id: mapping.channelId, tenantId: snapshot.tenantId },
          undefined,
          dscope,
        )
      : null
    if (!mapping || !channel) {
      throw new CrudHttpError(404, { error: await resolveThreadNotFoundMessage() })
    }
    const denialReason = await checkChannelAccess(ctx, channel, {
      tenantId: snapshot.tenantId,
      organizationId: mapping.organizationId ?? null,
    })
    if (denialReason) {
      throw new CrudHttpError(404, { error: await resolveThreadNotFoundMessage() })
    }
    const superseded = await em.transactional(async (tem) => {
      const lockedMapping = await findOneWithDecryption(
        tem,
        ChannelThreadMapping,
        {
          id: snapshot.threadMappingId,
          tenantId: snapshot.tenantId,
          organizationId: mapping.organizationId ?? null,
        },
        { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
        dscope,
      )
      if (!lockedMapping) {
        throw new CrudHttpError(404, { error: await resolveThreadNotFoundMessage() })
      }
      const conversation = await findOneWithDecryption(
        tem,
        ExternalConversation,
        {
          id: snapshot.conversationId,
          tenantId: snapshot.tenantId,
          organizationId: mapping.organizationId ?? null,
        },
        { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
        dscope,
      )
      const expectedAssignedUserId = normalizeAssignedUserId(snapshot.newAssignedUserId)
      if (
        normalizeAssignedUserId(lockedMapping.assignedUserId) !== expectedAssignedUserId ||
        (conversation != null && normalizeAssignedUserId(conversation.assignedUserId) !== expectedAssignedUserId)
      ) {
        return true
      }
      lockedMapping.assignedUserId = snapshot.previousAssignedUserId
      if (conversation) conversation.assignedUserId = snapshot.previousAssignedUserId
      await tem.flush()
      return false
    })
    if (superseded) {
      throw new CrudHttpError(409, {
        error: await resolveReassignUndoConflictMessage(),
        code: REASSIGN_UNDO_CONFLICT_KEY,
      })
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
export function extractUndoPayload(value: unknown): ReassignConversationUndoSnapshot | null {
  if (!value || typeof value !== 'object') return null
  const candidate = (value as { undo?: unknown }).undo ?? value
  if (!candidate || typeof candidate !== 'object') return null
  const obj = candidate as Record<string, unknown>
  if (typeof obj.threadMappingId !== 'string' || typeof obj.conversationId !== 'string') return null
  return {
    threadMappingId: obj.threadMappingId,
    conversationId: obj.conversationId,
    tenantId: typeof obj.tenantId === 'string' ? obj.tenantId : undefined,
    previousAssignedUserId:
      typeof obj.previousAssignedUserId === 'string' ? obj.previousAssignedUserId : null,
    newAssignedUserId: typeof obj.newAssignedUserId === 'string' ? obj.newAssignedUserId : null,
  }
}

/**
 * Pulls the reassignment snapshot from a command log entry — first via the
 * shared `extractUndoPayload` helper, then through the local shape-validator.
 * Always falls back to `null` so the undo handler can no-op safely.
 */
export function extractSnapshotFromLog(logEntry: unknown): ReassignConversationUndoSnapshot | null {
  const undo = extractSharedUndoPayload<ReassignConversationUndoSnapshot>(
    (logEntry ?? null) as never,
  )
  if (undo) return extractUndoPayload(undo)
  return extractUndoPayload(logEntry)
}

registerCommand(reassignConversationCommand)

export default reassignConversationCommand
