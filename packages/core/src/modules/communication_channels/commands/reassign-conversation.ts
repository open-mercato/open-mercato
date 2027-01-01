import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { organizationEventScope } from '@open-mercato/shared/lib/events/organization-scope'
import { z } from 'zod'
import { LockMode } from '@mikro-orm/core'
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
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { ChannelThreadMapping, CommunicationChannel, ExternalConversation } from '../data/entities'
import { ChannelAccessDeniedError, assertCanManageChannel, channelOrgScopeWhere } from '../lib/access-control'
import { emitCommunicationChannelsEvent } from '../events'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import type { MessagesClearChannelInboxStatesService } from '../../messages/lib/channelInboxRecipient'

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
  loadAcl?: (
    userId: string,
    scope: { tenantId: string | null; organizationId: string | null; tenantWide?: boolean },
  ) => Promise<{ isSuperAdmin: boolean; features: string[] } | null>
  loadAclWithEntityManager?: (
    em: unknown,
    userId: string,
    scope: { tenantId: string | null; organizationId: string | null; tenantWide?: boolean },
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
  em?: unknown,
): Promise<string[]> {
  if (!actorUserId) return []
  try {
    const rbac = ctx.container.resolve('rbacService') as RbacServiceLike
    const baseScope = {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId ?? null,
    }
    const resolvedEm = em ?? ctx.transactionalEm
    const aclScope = {
      ...baseScope,
      ...(scope.organizationId == null ? { tenantWide: true } : {}),
    }
    const acl = typeof rbac.loadAclWithEntityManager === 'function' && resolvedEm
      ? await rbac.loadAclWithEntityManager(resolvedEm, actorUserId, aclScope)
      : typeof rbac.loadAcl === 'function'
        ? await rbac.loadAcl(actorUserId, aclScope)
        : null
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
  em?: unknown,
): Promise<string | null> {
  const actorUserId = ctx.auth?.sub ?? null
  try {
    assertCanManageChannel(
      { userId: channel.userId ?? null },
      actorUserId,
      channel.userId == null ? await resolveActorFeatures(ctx, actorUserId, scope, em) : [],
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
const REASSIGN_REDO_CONFLICT_KEY = 'communication_channels.errors.reassignRedoConflict'
const REASSIGN_REDO_CONFLICT_FALLBACK =
  'This reassignment could not be safely redone. The current assignment was kept.'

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

async function resolveReassignConflictMessage(key: string, fallback: string): Promise<string> {
  try {
    const { translate } = await resolveTranslations()
    return translate(key, fallback)
  } catch {
    return fallback
  }
}

async function throwReassignRedoConflict(): Promise<never> {
  throw new CrudHttpError(409, {
    error: await resolveReassignConflictMessage(REASSIGN_REDO_CONFLICT_KEY, REASSIGN_REDO_CONFLICT_FALLBACK),
    code: REASSIGN_REDO_CONFLICT_KEY,
  })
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

const mailboxAssignmentSnapshotSchema = z.object({
  channelId: z.string().uuid(),
  messageThreadId: z.string().uuid(),
  organizationId: z.string().uuid().nullable(),
  assignments: z.array(z.object({
    threadMappingId: z.string().uuid(),
    conversationId: z.string().uuid(),
    previousMappingAssignedUserId: z.string().uuid().nullable(),
    previousConversationAssignedUserId: z.string().uuid().nullable(),
  })).min(1),
})

type MailboxAssignmentSnapshot = z.infer<typeof mailboxAssignmentSnapshotSchema>

const redoSnapshotSchema = z.object({
  threadMappingId: z.string().uuid(),
  conversationId: z.string().uuid(),
  tenantId: z.string().uuid().optional(),
  previousAssignedUserId: reassignConversationSchema.shape.assignedUserId,
  newAssignedUserId: reassignConversationSchema.shape.assignedUserId,
  mailbox: mailboxAssignmentSnapshotSchema.optional(),
})

export interface ReassignConversationUndoSnapshot {
  threadMappingId: string
  conversationId: string
  // Optional for backward compatibility with log entries written before tenant
  // scoping was added to the undo lookup; new snapshots always set it.
  tenantId?: string
  previousAssignedUserId: string | null
  newAssignedUserId: string | null
  mailbox?: MailboxAssignmentSnapshot
}

type AssignmentScope = ReassignConversationInput['scope'] & {
  channelId: string
  messageThreadId: string
}

const assignmentLock = { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true } as const
const conversationAssignmentFields = ['id', 'assignedUserId', 'tenantId', 'organizationId', 'updatedAt'] as const

/** Locks conversations before mappings, in the same order as provider reference adoption. */
async function lockMailboxAssignments(em: EntityManager, scope: AssignmentScope, mappingIds?: string[]) {
  const { tenantId, organizationId, channelId, messageThreadId } = scope
  const dscope = { tenantId, organizationId }
  const options = { ...assignmentLock, orderBy: { id: 'asc' } } as const
  const mailboxFilter = { tenantId, organizationId, channelId }
  const mappingFilter = { ...mailboxFilter, messageThreadId, ...(mappingIds && { id: { $in: mappingIds } }) }
  const candidates = await findWithDecryption(
    em,
    ChannelThreadMapping,
    mappingFilter,
    { fields: ['id', 'externalConversationId'] },
    dscope,
  )
  if (!candidates.length || (mappingIds && candidates.length !== mappingIds.length)) return null

  const conversations = await findWithDecryption(
    em,
    ExternalConversation,
    { ...mailboxFilter, id: { $in: candidates.map((mapping) => mapping.externalConversationId) } },
    { ...options, fields: [...conversationAssignmentFields] },
    dscope,
  )
  if (conversations.length !== candidates.length) return null

  const mappings = await findWithDecryption(em, ChannelThreadMapping, mappingFilter, options, dscope)
  if (mappings.length !== candidates.length) return null

  const conversationsById = new Map(conversations.map((conversation) => [conversation.id, conversation]))
  const assignments = []
  for (const mapping of mappings) {
    const conversation = conversationsById.get(mapping.externalConversationId)
    if (!conversation) return null
    assignments.push({ mapping, conversation })
  }
  return assignments
}

export const COMMUNICATION_CHANNELS_REASSIGN_CONVERSATION_COMMAND_ID =
  'communication_channels.conversation.reassign'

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
    if (nextAssignedUserId !== null) {
      const clearChannelInboxStates = tryResolve<MessagesClearChannelInboxStatesService>(
        ctx.container,
        'messagesClearChannelInboxStates',
      )
      await clearChannelInboxStates?.clearForThread(tem, dscope, input.threadId)
    }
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

/**
 * Reassign the owning user of a channel-linked conversation.
 *
 * Updates the thread mappings and linked conversations in the selected mailbox
 * so incoming replies route to the same owner.
 *
 * Idempotent: when the new owner matches the existing one, returns `noop`.
 *
 * The undo snapshot captures the previous owners of all affected rows. Undo
 * refuses with 409 when a later reassignment has replaced any of those owners.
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
): ReassignConversationInput | null {
  if (operation !== 'redo') return null
  const candidate = input ?? (
    logEntry.commandPayload && typeof logEntry.commandPayload === 'object' && !Array.isArray(logEntry.commandPayload)
      ? (logEntry.commandPayload as Record<string, unknown>).__redoInput
      : null
  )
  const parsed = reassignConversationSchema.safeParse(candidate)
  return parsed.success ? parsed.data : null
}

function resolveConsistentUuid(values: readonly (string | null | undefined)[]): { ok: true; value: string | null } | { ok: false } {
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

function resolveConsistentNullableUuid(
  values: readonly (string | null | undefined)[],
): { ok: true; value: string | null } | { ok: false } {
  let seen = false
  let resolved: string | null = null
  for (const value of values) {
    if (value === undefined) continue
    const normalized = value === null ? null : (typeof value === 'string' && value.trim().length > 0 ? value.trim() : null)
    if (seen) {
      if (resolved === null && normalized !== null) return { ok: false }
      if (resolved !== null && normalized === null) return { ok: false }
      if (resolved !== null && normalized !== null && resolved.toLowerCase() !== normalized.toLowerCase()) {
        return { ok: false }
      }
    }
    seen = true
    resolved = normalized
  }
  return { ok: true, value: resolved }
}

async function evaluateReassignConversationReplayAccess(params: {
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
  if (operation === 'undo' && !snapshot) return false

  const tenantRes = resolveConsistentUuid([
    redoInput?.scope.tenantId,
    snapshot?.tenantId,
    logEntry.tenantId,
  ])
  if (!tenantRes.ok || !tenantRes.value) return false
  const tenantId = tenantRes.value

  const orgRes = resolveConsistentNullableUuid([
    redoInput ? (redoInput.scope.organizationId ?? null) : undefined,
    snapshot?.mailbox ? (snapshot.mailbox.organizationId ?? null) : undefined,
    logEntry.organizationId,
  ])
  if (!orgRes.ok) return false
  const organizationId = orgRes.value

  const actorTenantId = typeof ctx.auth?.tenantId === 'string' && ctx.auth.tenantId.trim().length > 0
    ? ctx.auth.tenantId.trim()
    : null
  if (!actorTenantId || actorTenantId !== tenantId) return false
  try {
    ensureTenantScope(ctx, tenantId)
  } catch {
    return false
  }
  if (ctx.organizationScope?.selectionRejected === true || isExplicitlyEmptyOrganizationScope(ctx.organizationScope)) {
    return false
  }
  if (organizationId !== null) {
    try {
      ensureOrganizationScope(ctx, organizationId)
    } catch {
      return false
    }
  } else {
    const allowedUnrestricted = ctx.organizationScope
      ? ctx.organizationScope.allowedIds === null
      : (ctx.auth?.isSuperAdmin === true || (ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null) === null)
    if (!allowedUnrestricted) return false
  }

  if (redoInput && snapshot?.mailbox && redoInput.threadId.toLowerCase() !== snapshot.mailbox.messageThreadId.toLowerCase()) {
    return false
  }

  const dscope = { tenantId, organizationId }
  const mapping = snapshot
    ? await findOneWithDecryption(
        em,
        ChannelThreadMapping,
        {
          id: snapshot.threadMappingId,
          tenantId,
          ...(snapshot.mailbox
            ? {
                channelId: snapshot.mailbox.channelId,
                messageThreadId: snapshot.mailbox.messageThreadId,
                organizationId: snapshot.mailbox.organizationId,
              }
            : organizationId !== null
              ? { organizationId }
              : {}),
        },
        undefined,
        dscope,
      )
    : await findOneWithDecryption(
        em,
        ChannelThreadMapping,
        {
          messageThreadId: redoInput!.threadId,
          tenantId,
          organizationId,
        },
        { orderBy: { createdAt: 'asc', id: 'asc' } },
        dscope,
      )
  if (!mapping) return false

  const mappingOrgId = mapping.organizationId ?? null
  if (mappingOrgId !== null) {
    if (organizationId !== null && mappingOrgId.toLowerCase() !== organizationId.toLowerCase()) {
      return false
    }
    try {
      ensureOrganizationScope(ctx, mappingOrgId)
    } catch {
      return false
    }
  }

  const effectiveOrgId = mappingOrgId ?? organizationId ?? null
  const channel = await findOneWithDecryption(
    em,
    CommunicationChannel,
    { id: mapping.channelId, tenantId, ...channelOrgScopeWhere(effectiveOrgId) },
    undefined,
    { tenantId, organizationId: effectiveOrgId },
  )
  if (!channel) return false

  const denialReason = await checkChannelAccess(
    ctx,
    channel,
    { tenantId, organizationId: effectiveOrgId },
    em,
  )
  return denialReason === null
}

const authorizeReassignConversationReplay = async (
  args: CommandReplayAuthorizationArgs<ReassignConversationInput>,
): Promise<void> => {
  const allowed = await evaluateReassignConversationReplayAccess({
    operation: args.operation,
    input: args.input,
    ctx: args.ctx,
    logEntry: args.logEntry,
  })
  if (!allowed) {
    throw new CrudHttpError(404, { error: await resolveThreadNotFoundMessage() })
  }
}

const resolveReassignConversationReplayScope: CommandReplayScopeResolver = async ({
  operation,
  ctx,
  logEntry,
  em: explicitEm,
}) => {
  const snapshot = extractSnapshotFromLog(logEntry)
  const redoInput = readRedoInput(operation, undefined, logEntry)
  const tenantRes = resolveConsistentUuid([
    redoInput?.scope.tenantId,
    snapshot?.tenantId,
    logEntry.tenantId,
  ])
  const orgRes = resolveConsistentNullableUuid([
    redoInput ? (redoInput.scope.organizationId ?? null) : undefined,
    snapshot?.mailbox ? (snapshot.mailbox.organizationId ?? null) : undefined,
    logEntry.organizationId,
  ])
  if (!tenantRes.ok || !orgRes.ok) {
    throw new CrudHttpError(404, { error: await resolveThreadNotFoundMessage() })
  }
  const tenantId = tenantRes.value ?? ctx.auth?.tenantId ?? null
  const em = resolveReplayEm(ctx, explicitEm)
  const initialOrgId = orgRes.value
  let mapping: ChannelThreadMapping | null = null
  if (em && tenantId) {
    if (snapshot?.threadMappingId) {
      mapping = await findOneWithDecryption(
        em,
        ChannelThreadMapping,
        { id: snapshot.threadMappingId, tenantId },
        undefined,
        { tenantId, organizationId: initialOrgId },
      )
    } else if (redoInput?.threadId) {
      mapping = await findOneWithDecryption(
        em,
        ChannelThreadMapping,
        { messageThreadId: redoInput.threadId, tenantId, organizationId: initialOrgId },
        { orderBy: { createdAt: 'asc', id: 'asc' } },
        { tenantId, organizationId: initialOrgId },
      )
    }
  }
  const resolvedTenantId = mapping?.tenantId ?? tenantId
  const resolvedOrganizationId = mapping ? (mapping.organizationId ?? null) : initialOrgId
  return {
    tenantId: resolvedTenantId,
    organizationId: resolvedOrganizationId,
    ...(resolvedOrganizationId === null ? { tenantWide: true } : {}),
  }
}

const reassignConversationCommand: CommandHandler<
  ReassignConversationInput,
  ReassignConversationResult
> = {
  id: COMMUNICATION_CHANNELS_REASSIGN_CONVERSATION_COMMAND_ID,
  // Explicitly undoable (the bus also infers this from `undo` below, but
  // declaring it keeps undoability from silently dropping under a refactor).
  isUndoable: true,
  replayAuthorization: {
    features: ['communication_channels.assign'],
    resolveScope: resolveReassignConversationReplayScope,
  },
  authorizeReplay: authorizeReassignConversationReplay,
  execute: (input, ctx) => executeReassignment(input, ctx),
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
  async redo({ input, ctx, logEntry }) {
    const result = await executeReassignment(input, ctx, logEntry ?? {})
    if (result.status === 'access_denied' || result.status === 'no_channel_link') {
      throw new CrudHttpError(404, { error: await resolveThreadNotFoundMessage() })
    }
    if (result.status === 'invalid_assignee') return throwReassignRedoConflict()
    return result
  },
  async undo({ ctx, logEntry }) {
    const snapshot = extractSnapshotFromLog(logEntry)
    if (!snapshot) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    // Never resolve by bare id (cross-tenant). New snapshots always carry
    // tenantId; refuse the undo if a legacy snapshot lacks it.
    if (!snapshot.tenantId) return
    const { tenantId, mailbox } = snapshot
    const dscope = { tenantId, organizationId: mailbox?.organizationId ?? null }

    const mapping = await findOneWithDecryption(
      em,
      ChannelThreadMapping,
      {
        id: snapshot.threadMappingId,
        tenantId,
        ...(mailbox && {
          channelId: mailbox.channelId,
          messageThreadId: mailbox.messageThreadId,
          organizationId: mailbox.organizationId,
        }),
      },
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
          { id: mapping.channelId, tenantId, ...channelOrgScopeWhere(mapping.organizationId) },
          undefined,
          dscope,
        )
      : null
    if (!mapping || !channel) {
      throw new CrudHttpError(404, { error: await resolveThreadNotFoundMessage() })
    }
    const denialReason = await checkChannelAccess(ctx, channel, {
      tenantId,
      organizationId: mapping.organizationId ?? null,
    })
    if (denialReason) {
      throw new CrudHttpError(404, { error: await resolveThreadNotFoundMessage() })
    }
    const expectedAssignedUserId = normalizeAssignedUserId(snapshot.newAssignedUserId)
    const superseded = await em.transactional(async (tem) => {
      if (mailbox) {
        const previousByMappingId = new Map(mailbox.assignments.map((previous) => [previous.threadMappingId, previous]))
        const assignments = await lockMailboxAssignments(
          tem,
          { tenantId, organizationId: mailbox.organizationId, channelId: mailbox.channelId, messageThreadId: mailbox.messageThreadId },
          mailbox.assignments.map((previous) => previous.threadMappingId),
        )
        if (!assignments || !previousByMappingId.has(snapshot.threadMappingId)) {
          throw new CrudHttpError(404, { error: await resolveThreadNotFoundMessage() })
        }
        const restore = []
        for (const { mapping, conversation } of assignments) {
          const previous = previousByMappingId.get(mapping.id)
          if (!previous || previous.conversationId !== conversation.id) {
            throw new CrudHttpError(404, { error: await resolveThreadNotFoundMessage() })
          }
          if (
            normalizeAssignedUserId(mapping.assignedUserId) !== expectedAssignedUserId ||
            normalizeAssignedUserId(conversation.assignedUserId) !== expectedAssignedUserId
          ) {
            return true
          }
          restore.push({ mapping, conversation, previous })
        }
        for (const { mapping, conversation, previous } of restore) {
          mapping.assignedUserId = previous.previousMappingAssignedUserId
          conversation.assignedUserId = previous.previousConversationAssignedUserId
        }
        await tem.flush()
        if (restore.some(({ previous }) => previous.previousMappingAssignedUserId != null)) {
          const clearChannelInboxStates = tryResolve<MessagesClearChannelInboxStatesService>(
            ctx.container,
            'messagesClearChannelInboxStates',
          )
          await clearChannelInboxStates?.clearForThread(
            tem,
            { tenantId, organizationId: mailbox.organizationId },
            mailbox.messageThreadId,
          )
        }
        return false
      }

      const conversation = await findOneWithDecryption(
        tem,
        ExternalConversation,
        {
          id: snapshot.conversationId,
          channelId: mapping.channelId,
          tenantId,
          organizationId: mapping.organizationId ?? null,
        },
        { ...assignmentLock, fields: [...conversationAssignmentFields] },
        dscope,
      )
      const lockedMapping = await findOneWithDecryption(
        tem,
        ChannelThreadMapping,
        {
          id: snapshot.threadMappingId,
          channelId: mapping.channelId,
          externalConversationId: snapshot.conversationId,
          tenantId,
          organizationId: mapping.organizationId ?? null,
        },
        assignmentLock,
        dscope,
      )
      if (!lockedMapping) {
        throw new CrudHttpError(404, { error: await resolveThreadNotFoundMessage() })
      }
      if (
        normalizeAssignedUserId(lockedMapping.assignedUserId) !== expectedAssignedUserId ||
        (conversation != null && normalizeAssignedUserId(conversation.assignedUserId) !== expectedAssignedUserId)
      ) {
        return true
      }
      lockedMapping.assignedUserId = snapshot.previousAssignedUserId
      if (conversation) conversation.assignedUserId = snapshot.previousAssignedUserId
      await tem.flush()
      if (snapshot.previousAssignedUserId != null) {
        const clearChannelInboxStates = tryResolve<MessagesClearChannelInboxStatesService>(
          ctx.container,
          'messagesClearChannelInboxStates',
        )
        await clearChannelInboxStates?.clearForThread(
          tem,
          { tenantId, organizationId: mapping.organizationId ?? null },
          lockedMapping.messageThreadId,
        )
      }
      return false
    })
    if (superseded) {
      throw new CrudHttpError(409, {
        error: await resolveReassignConflictMessage(REASSIGN_UNDO_CONFLICT_KEY, REASSIGN_UNDO_CONFLICT_FALLBACK),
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
  const mailbox = mailboxAssignmentSnapshotSchema.optional().safeParse(obj.mailbox)
  if (!mailbox.success) return null
  return {
    threadMappingId: obj.threadMappingId,
    conversationId: obj.conversationId,
    tenantId: typeof obj.tenantId === 'string' ? obj.tenantId : undefined,
    previousAssignedUserId:
      typeof obj.previousAssignedUserId === 'string' ? obj.previousAssignedUserId : null,
    newAssignedUserId: typeof obj.newAssignedUserId === 'string' ? obj.newAssignedUserId : null,
    ...(mailbox.data && { mailbox: mailbox.data }),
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

function extractRedoSnapshot(logEntry: CommandUndoLogEntry): ReassignConversationUndoSnapshot | null {
  const candidates = [extractSharedUndoPayload<unknown>(logEntry), logEntry.snapshotBefore]
  for (const candidate of candidates) {
    const snapshot = redoSnapshotSchema.safeParse(candidate)
    if (snapshot.success) return snapshot.data
  }
  return null
}

registerCommand(reassignConversationCommand)

export default reassignConversationCommand
