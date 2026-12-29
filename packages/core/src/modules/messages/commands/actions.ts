import type { EntityManager } from '@mikro-orm/postgresql'
import { z } from 'zod'
import {
  registerCommand,
  type CommandHandler,
  type CommandReplayAuthorizationArgs,
  type CommandReplayCanReplayCheck,
  type CommandReplayOperation,
  type CommandRuntimeContext,
  type CommandUndoLogEntry,
} from '@open-mercato/shared/lib/commands'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { extractUndoPayload, type UndoPayload } from '@open-mercato/shared/lib/commands/undo'
import { enforceCommandOptimisticLock } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { conflict, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { Message, MessageObject, MessageRecipient } from '../data/entities'
import { emitMessagesEvent } from '../events'
import { MESSAGE_OPTIMISTIC_LOCK_RESOURCE_KIND } from '../lib/constants'
import {
  findResolvedMessageActionById,
  hasDisallowedMessageActionCommand,
  isMessageSafeCommandId,
  isTerminalMessageAction,
  resolveActionCommandInput,
  resolveActionHref,
  resolveMessageActionData,
} from '../lib/actions'
import { getMessageType } from '../lib/message-types-registry'
import {
  resolveMessageObjectPresentationWithVisibility,
  resolveMessageViewerFeatures,
} from '../lib/objectPresentation'
import {
  asMessageRecord,
  assertOrganizationAccess,
  ensureMessageReplayScope,
  messageReplayForbidden,
  normalizeMessageOwnerId,
  readOptionalString,
  resolveConsistentId,
  resolveConsistentOrganizationId,
  resolveMessageRedoInput,
  resolveMessageReplayActorUserId,
  resolveMessageReplayEm,
  type MessageScopeInput,
} from './shared'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('messages').child({ component: 'actions' })

const actionStateSnapshotSchema = z.object({
  actionTaken: z.string().nullable(),
  actionTakenByUserId: z.string().nullable(),
  actionTakenAt: z.string().nullable(),
  actionResult: z.record(z.string(), z.unknown()).nullable(),
})

const recordTerminalActionSchema = z.object({
  messageId: z.string().uuid(),
  actionId: z.string().min(1),
  result: z.record(z.string(), z.unknown()),
  tenantId: z.string().uuid(),
  organizationId: z.string().uuid().nullable(),
  userId: z.string().uuid(),
  // Optional pre-claim snapshot supplied by `messages.actions.execute` so the
  // undo log records the true (un-taken) state even though the terminal action
  // was atomically claimed before this finalizer runs.
  previousState: actionStateSnapshotSchema.optional(),
})

type RecordTerminalActionInput = z.infer<typeof recordTerminalActionSchema>

const executeActionSchema = z.object({
  messageId: z.string().uuid(),
  actionId: z.string().min(1),
  payload: z.record(z.string(), z.unknown()).optional(),
  tenantId: z.string().uuid(),
  organizationId: z.string().uuid().nullable(),
  userId: z.string().uuid(),
})

type ExecuteActionInput = z.infer<typeof executeActionSchema>

type ActionStateSnapshot = {
  actionTaken: string | null
  actionTakenByUserId: string | null
  actionTakenAt: string | null
  actionResult: Record<string, unknown> | null
}

function toIso(value: Date | null | undefined): string | null {
  return value ? value.toISOString() : null
}

function toDate(value: string | null | undefined): Date | null {
  if (!value) return null
  return new Date(value)
}

async function requireActionTarget(em: EntityManager, input: RecordTerminalActionInput) {
  const message = await findOneWithDecryption(
    em,
    Message,
    {
      id: input.messageId,
      tenantId: input.tenantId,
      deletedAt: null,
    },
    undefined,
    { tenantId: input.tenantId, organizationId: input.organizationId },
  )
  if (!message) throw new Error('Message not found')
  assertOrganizationAccess(input as MessageScopeInput, message)
  if (message.isDraft) throw new Error('Access denied')

  const recipient = await em.findOne(MessageRecipient, {
    messageId: input.messageId,
    recipientUserId: input.userId,
    deletedAt: null,
  })
  if (!recipient) throw new Error('Access denied')
  return message
}

async function requireActionMessage(em: EntityManager, input: ExecuteActionInput) {
  const message = await findOneWithDecryption(
    em,
    Message,
    {
      id: input.messageId,
      tenantId: input.tenantId,
      deletedAt: null,
    },
    undefined,
    { tenantId: input.tenantId, organizationId: input.organizationId },
  )
  if (!message) throw new Error('Message not found')
  assertOrganizationAccess(input as MessageScopeInput, message)
  if (message.isDraft) throw new Error('Access denied')
  const recipient = await em.findOne(MessageRecipient, {
    messageId: input.messageId,
    recipientUserId: input.userId,
    deletedAt: null,
  })
  if (!recipient) throw new Error('Access denied')
  return message
}

function snapshotActionState(message: Message): ActionStateSnapshot {
  return {
    actionTaken: message.actionTaken ?? null,
    actionTakenByUserId: message.actionTakenByUserId ?? null,
    actionTakenAt: toIso(message.actionTakenAt),
    actionResult: message.actionResult ?? null,
  }
}

async function isTargetCommandUndoable(commandId: string): Promise<boolean> {
  const trimmed = commandId.trim()
  if (!trimmed || !isMessageSafeCommandId(trimmed)) return false
  try {
    const handler = commandRegistry.get(trimmed) ?? await commandRegistry.load(trimmed)
    return Boolean(handler && handler.isUndoable !== false && typeof handler.undo === 'function')
  } catch (err) {
    logger.warn('Failed to resolve command handler while checking terminal action undoability', {
      commandId: trimmed,
      err,
    })
    getTelemetryRuntime()?.reportError(
      err instanceof Error ? err : new Error('[internal] Failed to resolve terminal action command handler'),
      {
        module: 'messages',
        code: 'messages.terminal_action_undoability_lookup_failed',
        attributes: { commandId: trimmed },
      },
    )
    return false
  }
}

async function isTerminalActionUndoable(
  em: EntityManager,
  message: Message,
  actionId: string,
): Promise<boolean> {
  const objects = await em.find(MessageObject, { messageId: message.id })
  const action = findResolvedMessageActionById(message, objects, actionId)
  if (!action) return false
  if (hasDisallowedMessageActionCommand(action)) return false
  if (typeof action.commandId === 'string' && action.commandId.trim().length > 0) {
    return isTargetCommandUndoable(action.commandId)
  }
  return typeof action.href === 'string' && action.href.trim().length > 0
}

function readRecordedActionId(
  logEntry: CommandUndoLogEntry,
  undo: UndoPayload<ActionStateSnapshot> | null | undefined,
): string | null {
  const fromAfter = undo?.after?.actionTaken
  if (typeof fromAfter === 'string' && fromAfter.trim().length > 0) return fromAfter.trim()
  const snapshotAfter = logEntry.snapshotAfter
  if (snapshotAfter && typeof snapshotAfter === 'object' && !Array.isArray(snapshotAfter)) {
    const fromSnapshot = (snapshotAfter as Record<string, unknown>).actionTaken
    if (typeof fromSnapshot === 'string' && fromSnapshot.trim().length > 0) return fromSnapshot.trim()
  }
  const commandPayload = logEntry.commandPayload
  if (commandPayload && typeof commandPayload === 'object' && !Array.isArray(commandPayload)) {
    const redoInput = (commandPayload as Record<string, unknown>).__redoInput
    if (redoInput && typeof redoInput === 'object' && !Array.isArray(redoInput)) {
      const fromInput = (redoInput as Record<string, unknown>).actionId
      if (typeof fromInput === 'string' && fromInput.trim().length > 0) return fromInput.trim()
    }
  }
  return null
}

async function terminalActionNotUndoableError() {
  const { translate } = await resolveTranslations()
  return conflict(translate('messages.errors.terminalActionNotUndoable', 'This action cannot be undone.'))
}

async function evaluateRecordTerminalActionReplayAccess(params: {
  operation: CommandReplayOperation
  input?: unknown
  ctx: CommandRuntimeContext
  logEntry: CommandUndoLogEntry
  em?: unknown
}): Promise<boolean> {
  const { operation, input, ctx, logEntry, em: explicitEm } = params
  const actorUserId = resolveMessageReplayActorUserId(ctx)
  const normalizedActorUserId = normalizeMessageOwnerId(actorUserId)
  if (!actorUserId || !normalizedActorUserId) return false
  const logActorId = normalizeMessageOwnerId(logEntry.actorUserId)
  if (logActorId && logActorId !== normalizedActorUserId) return false
  const em = resolveMessageReplayEm(ctx, explicitEm)
  if (!em) return false

  const redoInput = resolveMessageRedoInput(operation, input, logEntry)
  if (operation === 'redo') {
    if (!redoInput) return false
    if (normalizeMessageOwnerId(readOptionalString(redoInput.userId)) !== normalizedActorUserId) return false
  }

  const undoPayload = extractUndoPayload<UndoPayload<ActionStateSnapshot>>(logEntry)
  const after = asMessageRecord(undoPayload?.after ?? logEntry.snapshotAfter)

  const messageIdRes = resolveConsistentId([
    readOptionalString(redoInput?.messageId),
    logEntry.resourceId,
  ])
  if (!messageIdRes.ok || !messageIdRes.value) return false
  const messageId = messageIdRes.value

  const initialTenantRes = resolveConsistentId([
    readOptionalString(redoInput?.tenantId),
    logEntry.tenantId,
  ])
  if (!initialTenantRes.ok || !initialTenantRes.value) return false

  const message = await em.findOne(Message, {
    id: messageId,
    tenantId: initialTenantRes.value,
    deletedAt: null,
  })
  if (!message || message.isDraft) return false

  const tenantRes = resolveConsistentId([initialTenantRes.value, message.tenantId])
  const redoOrgId = redoInput && 'organizationId' in redoInput
    ? (redoInput.organizationId === null ? null : readOptionalString(redoInput.organizationId))
    : undefined
  const orgRes = resolveConsistentOrganizationId([
    redoOrgId,
    logEntry.organizationId,
    message.organizationId ?? null,
  ])
  if (!tenantRes.ok || !tenantRes.value || !orgRes.ok) return false
  if (!ensureMessageReplayScope(ctx, tenantRes.value, orgRes.value)) return false

  const recipient = await em.findOne(MessageRecipient, {
    messageId,
    recipientUserId: actorUserId,
    deletedAt: null,
  })
  if (!recipient) return false

  const afterActor = normalizeMessageOwnerId(readOptionalString(after?.actionTakenByUserId))
  if (afterActor && afterActor !== normalizedActorUserId) return false
  const liveActionActor = normalizeMessageOwnerId(message.actionTakenByUserId)
  if (operation === 'undo' && liveActionActor && liveActionActor !== normalizedActorUserId) {
    return false
  }
  if (operation === 'undo' && !logActorId && !afterActor && !liveActionActor) {
    return false
  }

  return true
}

const authorizeRecordTerminalActionReplay = async (
  args: CommandReplayAuthorizationArgs<unknown>,
): Promise<void> => {
  const allowed = await evaluateRecordTerminalActionReplayAccess({
    operation: args.operation,
    input: args.input,
    ctx: args.ctx,
    logEntry: args.logEntry,
  })
  if (!allowed) throw await messageReplayForbidden()
}

const canReplayRecordTerminalAction: CommandReplayCanReplayCheck = async ({
  operation,
  ctx,
  logEntry,
  em,
}) => {
  try {
    return await evaluateRecordTerminalActionReplayAccess({ operation, ctx, logEntry, em })
  } catch (err) {
    if (isCrudHttpError(err)) return false
    throw err
  }
}

const recordTerminalActionCommand: CommandHandler<unknown, { ok: true }> = {
  id: 'messages.actions.record_terminal',
  replayAuthorization: {
    features: ['messages.actions'],
    canReplay: canReplayRecordTerminalAction,
  },
  authorizeReplay: authorizeRecordTerminalActionReplay,
  async prepare(rawInput, ctx) {
    const input = recordTerminalActionSchema.parse(rawInput)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const message = await requireActionTarget(em, input)
    return { before: snapshotActionState(message) }
  },
  async execute(rawInput, ctx) {
    const input = recordTerminalActionSchema.parse(rawInput)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const message = await requireActionTarget(em, input)
    const claimedByCaller =
      message.actionTaken === input.actionId && message.actionTakenByUserId === input.userId
    if (!claimedByCaller) {
      if (message.actionTaken) {
        throw new Error('Action already taken')
      }
      // Atomic compare-and-set: only one concurrent request transitions the
      // message out of the un-taken state. nativeUpdate runs as a single
      // `UPDATE ... WHERE action_taken IS NULL` so the loser matches 0 rows.
      const claimedRows = await em.nativeUpdate(
        Message,
        { id: input.messageId, tenantId: input.tenantId, actionTaken: null, deletedAt: null },
        {
          actionTaken: input.actionId,
          actionTakenByUserId: input.userId,
          actionTakenAt: new Date(),
        },
      )
      if (claimedRows === 0) {
        throw new Error('Action already taken')
      }
      message.actionTaken = input.actionId
      message.actionTakenByUserId = input.userId
    }
    if (!message.actionTakenAt) {
      message.actionTakenAt = new Date()
    }
    // action_result is an encrypted column, so it must be written through the
    // flush path (the encryption subscriber) rather than nativeUpdate.
    message.actionResult = input.result
    await em.flush()
    return { ok: true }
  },
  async captureAfter(rawInput, _result, ctx) {
    const input = recordTerminalActionSchema.parse(rawInput)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const message = await requireActionTarget(em, input)
    return snapshotActionState(message)
  },
  buildLog: async ({ input, ctx, snapshots }) => {
    const parsed = recordTerminalActionSchema.parse(input)
    // When the action was pre-claimed by `messages.actions.execute`, the
    // prepare-captured snapshot already reflects the claimed state, so prefer
    // the explicit pre-claim snapshot for the undo baseline.
    const before =
      (parsed.previousState as ActionStateSnapshot | undefined) ??
      (snapshots.before as ActionStateSnapshot | undefined) ??
      null
    // Isolated fork so the undoability check does not touch the caller's unit of work.
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const message = await requireActionTarget(em, parsed)
    const replayable = await isTerminalActionUndoable(em, message, parsed.actionId)
    return {
      actionLabel: 'Execute message terminal action',
      resourceKind: 'messages.message',
      resourceId: parsed.messageId,
      tenantId: parsed.tenantId,
      organizationId: parsed.organizationId,
      ...(replayable ? {} : { replayable: false }),
      payload: {
        undo: {
          before,
          after: (snapshots.after as ActionStateSnapshot | undefined) ?? null,
        } satisfies UndoPayload<ActionStateSnapshot>,
      },
      snapshotBefore: before,
      snapshotAfter: snapshots.after ?? null,
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const undo = extractUndoPayload<UndoPayload<ActionStateSnapshot>>(logEntry)
    const messageId = logEntry?.resourceId as string | null
    if (!messageId) return
    const tenantId = logEntry?.tenantId ?? null
    if (!tenantId || (ctx.auth && tenantId !== ctx.auth.tenantId)) {
      throw await terminalActionNotUndoableError()
    }
    const organizationId = logEntry?.organizationId ?? null
    // Isolated fork so loading/checking the message stays scoped to this undo run.
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const message = await findOneWithDecryption(
      em,
      Message,
      { id: messageId, tenantId, deletedAt: null },
      undefined,
      { tenantId, organizationId },
    )
    if (!message) return
    if ((message.organizationId ?? null) !== organizationId) {
      throw await terminalActionNotUndoableError()
    }
    const actionId = readRecordedActionId(logEntry, undo)
    if (!actionId || !(await isTerminalActionUndoable(em, message, actionId))) {
      throw await terminalActionNotUndoableError()
    }
    const currentActionTaken = message.actionTaken ?? null
    if (currentActionTaken !== null && currentActionTaken !== actionId) {
      throw await terminalActionNotUndoableError()
    }
    const before = undo?.before
    if (!before) return
    message.actionTaken = before.actionTaken
    message.actionTakenByUserId = before.actionTakenByUserId
    message.actionTakenAt = toDate(before.actionTakenAt)
    message.actionResult = before.actionResult
    await em.flush()
  },
}

const executeActionCommand: CommandHandler<
  unknown,
  { ok: true; actionId: string; result: Record<string, unknown>; operationLogEntry: unknown | null }
> = {
  id: 'messages.actions.execute',
  async execute(rawInput, ctx) {
    const input = executeActionSchema.parse(rawInput)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const message = await requireActionMessage(em, input)

    // Reject a stale action: if the message changed since the actor's tab loaded
    // it (and the client sent the expected version), fail with the structured 409
    // conflict instead of acting on an out-of-date aggregate. Strictly additive —
    // a no-op for callers that don't send the optimistic-lock header.
    enforceCommandOptimisticLock({
      resourceKind: MESSAGE_OPTIMISTIC_LOCK_RESOURCE_KIND,
      resourceId: message.id,
      current: message.updatedAt,
      request: ctx.request ?? null,
    })

    const objects = await em.find(MessageObject, { messageId: message.id })
    const action = findResolvedMessageActionById(message, objects, input.actionId)

    if (!action) {
      throw new Error('Action not found')
    }

    // Confused-deputy guard: commands may come only from the message type's
    // default actions or from an attached, visible object — never from
    // composer-controlled `actionData`. Enforced at click time so stored
    // messages are covered too (#13916).
    if (hasDisallowedMessageActionCommand(action)) {
      throw new Error('Action command is not allowed')
    }

    const actionCommandId = typeof action.commandId === 'string' ? action.commandId.trim() : ''
    if (actionCommandId.length > 0) {
      if (
        (action.source !== 'type_default' && action.source !== 'object')
        || !isMessageSafeCommandId(actionCommandId)
      ) {
        throw new Error('Action command is not allowed')
      }

      if (action.source === 'object') {
        const attachedObject = action.objectRef
          ? objects.find((item) => item.id === action.objectRef?.objectId)
          : null
        const objectEntityId = action.objectRef?.entityId?.trim() ?? ''
        if (!attachedObject || !objectEntityId) {
          throw new Error('Action command is not allowed')
        }
        const viewerScope = {
          tenantId: input.tenantId,
          organizationId: input.organizationId,
          userId: input.userId,
        }
        const grantedFeatures = await resolveMessageViewerFeatures(ctx.container, viewerScope)
        const presentation = await resolveMessageObjectPresentationWithVisibility(
          attachedObject,
          viewerScope,
          ctx.container,
          grantedFeatures,
          { loadPreview: false, allowRecordAuthorization: !!ctx.auth && !ctx.auth.isApiKey },
        )
        if (!presentation.visible) {
          throw new Error('Action command is not allowed')
        }
      }
    }

    if (message.actionTaken) {
      throw Object.assign(new Error('Action already taken'), { actionTaken: message.actionTaken })
    }

    const shouldRecordActionTaken = isTerminalMessageAction(action)

    const actionData = resolveMessageActionData(message)
    if (actionData?.expiresAt) {
      if (new Date(actionData.expiresAt) < new Date()) {
        throw new Error('Actions have expired')
      }
    } else {
      const messageType = getMessageType(message.type)
      if (messageType?.actionsExpireAfterHours && message.sentAt) {
        const expiry = new Date(message.sentAt.getTime() + messageType.actionsExpireAfterHours * 60 * 60 * 1000)
        if (expiry < new Date()) {
          throw new Error('Actions have expired')
        }
      }
    }

    // Capture the un-taken state for the undo log before reserving the action.
    const previousState = snapshotActionState(message)
    let claimedTerminal = false
    const releaseTerminalClaim = async () => {
      if (!claimedTerminal) return
      claimedTerminal = false
      await em.nativeUpdate(
        Message,
        {
          id: message.id,
          tenantId: input.tenantId,
          actionTaken: action.id,
          actionTakenByUserId: input.userId,
        },
        { actionTaken: null, actionTakenByUserId: null, actionTakenAt: null },
      )
    }

    if (shouldRecordActionTaken) {
      // Atomically reserve the terminal action BEFORE running the target
      // command so concurrent requests cannot both execute it. The losing
      // request matches 0 rows and surfaces the existing 409 response.
      const claimedRows = await em.nativeUpdate(
        Message,
        { id: message.id, tenantId: input.tenantId, actionTaken: null, deletedAt: null },
        {
          actionTaken: action.id,
          actionTakenByUserId: input.userId,
          actionTakenAt: new Date(),
        },
      )
      if (claimedRows === 0) {
        const current = await findOneWithDecryption(
          em,
          Message,
          { id: message.id, tenantId: input.tenantId, deletedAt: null },
          undefined,
          { tenantId: input.tenantId, organizationId: input.organizationId },
        )
        throw Object.assign(new Error('Action already taken'), {
          actionTaken: current?.actionTaken ?? message.actionTaken ?? action.id,
        })
      }
      claimedTerminal = true
    }

    const commandBus = ctx.container.resolve('commandBus') as {
      execute: (
        commandId: string,
        options: { input: unknown; ctx: unknown; metadata?: unknown }
      ) => Promise<{ result: unknown; logEntry?: unknown }>
    }

    let result: Record<string, unknown> = {}
    let operationLogEntry: unknown | null = null

    if (actionCommandId.length > 0) {
      try {
        const actionInput = resolveActionCommandInput(
          action,
          message,
          {
            tenantId: input.tenantId,
            organizationId: input.organizationId,
            userId: input.userId,
          },
          input.payload ?? {},
        )

        if (action.source === 'object') {
          actionInput.id = action.objectRef!.entityId.trim()
        }

        const commandResult = await commandBus.execute(actionCommandId, {
          input: actionInput,
          ctx: {
            container: ctx.container,
            auth: {
              sub: input.userId,
              tenantId: input.tenantId,
              orgId: input.organizationId,
            },
            organizationScope: null,
            selectedOrganizationId: input.organizationId,
            organizationIds: input.organizationId ? [input.organizationId] : null,
          },
          metadata: {
            tenantId: input.tenantId,
            organizationId: input.organizationId,
            resourceKind: 'messages',
          },
        })

        result = (commandResult.result as Record<string, unknown>) ?? {}
        operationLogEntry = commandResult.logEntry ?? null
      } catch (err) {
        // The target command never completed — release the reservation so the
        // action stays retryable, matching the pre-claim failure semantics.
        await releaseTerminalClaim()
        if (isCrudHttpError(err) || getCommandInterceptorHttpRejection(err)) {
          throw err
        }
        logger.error('executeActionCommand sub-command failed', { err })
        getTelemetryRuntime()?.reportError(err, { module: 'messages', code: 'messages.action_failed' })
        throw new Error('Action failed')
      }
    } else if (action.href) {
      const safeRedirect = resolveActionHref(action, message, {
        tenantId: input.tenantId,
        organizationId: input.organizationId,
        userId: input.userId,
      })
      if (!safeRedirect) {
        await releaseTerminalClaim()
        const { translate } = await resolveTranslations()
        throw conflict(translate('messages.errors.actionLinkUnavailable', 'This action link is unavailable.'))
      }
      result = { redirect: safeRedirect }
    } else {
      await releaseTerminalClaim()
      throw new Error('Action has no executable target')
    }

    if (shouldRecordActionTaken) {
      const terminalResult = await commandBus.execute('messages.actions.record_terminal', {
        input: {
          messageId: message.id,
          actionId: action.id,
          result,
          tenantId: input.tenantId,
          organizationId: input.organizationId,
          userId: input.userId,
          previousState,
        },
        ctx: {
          container: ctx.container,
          auth: ctx.auth ?? null,
          organizationScope: null,
          selectedOrganizationId: input.organizationId,
          organizationIds: input.organizationId ? [input.organizationId] : null,
        },
      })
      if (!operationLogEntry) {
        operationLogEntry = terminalResult.logEntry ?? null
      }
      await emitMessagesEvent(
        'messages.message.action_taken',
        {
          messageId: message.id,
          actionId: action.id,
          userId: input.userId,
          recipientUserId: input.userId,
          result,
          tenantId: input.tenantId,
          organizationId: input.organizationId,
        },
        {
          persistent: true,
          tenantId: message.tenantId,
          organizationId: message.organizationId ?? null,
        }
      )
    }

    return {
      ok: true,
      actionId: action.id,
      result,
      operationLogEntry,
    }
  },
}

registerCommand(recordTerminalActionCommand)
registerCommand(executeActionCommand)
