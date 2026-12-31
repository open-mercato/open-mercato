import { parseDecryptedFieldValue } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { sanitizeRichTextHref } from '@open-mercato/shared/lib/html/sanitizeRichText'
import type { Message, MessageAction, MessageActionData, MessageObject } from '../data/entities'
<<<<<<< HEAD
import { getAllMessageObjectTypes, getMessageObjectType } from './message-objects-registry'
=======
import { sanitizeMessageActionHref } from './action-href'
import {
  getAllMessageObjectTypes,
  getMessageObjectType,
  isMessageObjectTypeAllowedForMessageType,
} from './message-objects-registry'
>>>>>>> 36555db4a7 (fix(messages): restrict action commands to message types and visible objects (#13916) (#14217))
import { getAllMessageTypes, getMessageType } from './message-types-registry'

type MessageActionSource = 'message' | 'type_default' | 'object'

export type MessageActionObjectRef = {
  objectId: string
  entityModule: string
  entityType: string
  entityId: string
}

export type ResolvedMessageAction = MessageAction & {
  source: MessageActionSource
  objectRef?: MessageActionObjectRef
}

export type MessageActionResolutionContext = {
  tenantId: string
  organizationId?: string | null
  userId: string
}

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

export function resolveMessageActionData(message: Pick<Message, 'actionData'>): MessageActionData | null {
  const rawActionData = message.actionData as unknown
  const parsedActionData = typeof rawActionData === 'string'
    ? parseDecryptedFieldValue(rawActionData)
    : rawActionData
  if (!isRecordValue(parsedActionData)) return null

  const actions = Array.isArray(parsedActionData.actions)
    ? parsedActionData.actions.filter(isRecordValue) as MessageAction[]
    : []
  const primaryActionId = typeof parsedActionData.primaryActionId === 'string'
    ? parsedActionData.primaryActionId
    : undefined
  const expiresAt = typeof parsedActionData.expiresAt === 'string'
    ? parsedActionData.expiresAt
    : undefined

  return {
    actions,
    ...(primaryActionId ? { primaryActionId } : {}),
    ...(expiresAt ? { expiresAt } : {}),
  }
}

function normalizeActionLabel(
  action: Pick<MessageAction, 'label' | 'id'>,
  fallback?: string | null,
): string {
  if (typeof action.label === 'string' && action.label.trim().length > 0) {
    return action.label
  }
  if (typeof fallback === 'string' && fallback.trim().length > 0) {
    return fallback.trim()
  }
  return action.id
}

export function isTerminalMessageAction(
  action: Pick<MessageAction, 'isTerminal' | 'commandId' | 'href'>,
): boolean {
  if (typeof action.isTerminal === 'boolean') return action.isTerminal
  if (typeof action.commandId === 'string' && action.commandId.trim().length > 0) return true
  if (typeof action.href === 'string' && action.href.trim().length > 0) return false
  return true
}

export function buildMessageObjectActionId(objectId: string, actionId: string): string {
  return `object:${objectId}:${actionId}`
}

function readActionDataExpiry(message: Message): string | undefined {
  const actionData = resolveMessageActionData(message)
  if (actionData?.expiresAt) return actionData.expiresAt
  const messageType = getMessageType(message.type)
  if (!messageType?.actionsExpireAfterHours || !message.sentAt) return undefined
  return new Date(
    message.sentAt.getTime() + messageType.actionsExpireAfterHours * 60 * 60 * 1000,
  ).toISOString()
}

export type ResolveMessageActionsOptions = {
  visibleObjectIds?: ReadonlySet<string>
  omitDisallowedMessageCommands?: boolean
}

export function hasDisallowedMessageActionCommand(
  action: Pick<ResolvedMessageAction, 'source' | 'commandId'>,
): boolean {
  return action.source === 'message' && action.commandId != null
}

export function resolveStoredMessageActionsForToken(
  message: Pick<Message, 'type' | 'actionData'>,
): MessageActionData | null {
  const actionData = resolveMessageActionData(message)
  if (!actionData) return null

  const messageType = getMessageType(message.type)
  const defaultActionIds = new Set(
    (messageType?.defaultActions ?? [])
      .map((entry) => (typeof entry.id === 'string' ? entry.id.trim() : ''))
      .filter((id) => id.length > 0),
  )

  const filteredActions = actionData.actions.filter((action) => {
    const id = typeof action.id === 'string' ? action.id.trim() : ''
    if (!id) return false
    if (action.commandId != null) return false
    if (defaultActionIds.has(id)) return false
    return true
  })

  if (filteredActions.length === 0 && !actionData.expiresAt) {
    return null
  }

  const configuredPrimaryActionId = actionData.primaryActionId
  const primaryActionId = configuredPrimaryActionId
    && (
      defaultActionIds.has(configuredPrimaryActionId)
      || filteredActions.some((entry) => entry.id.trim() === configuredPrimaryActionId)
    )
    ? configuredPrimaryActionId
    : undefined

  return {
    actions: filteredActions,
    ...(primaryActionId ? { primaryActionId } : {}),
    ...(actionData.expiresAt ? { expiresAt: actionData.expiresAt } : {}),
  }
}

export function buildResolvedMessageActions(
  message: Message,
  objects: MessageObject[],
  options?: ResolveMessageActionsOptions,
): MessageActionData | null {
  const resolved: ResolvedMessageAction[] = []
  const usedIds = new Set<string>()
  const actionData = resolveMessageActionData(message)

  const pushAction = (
    action: MessageAction,
    source: MessageActionSource,
    objectRef?: MessageActionObjectRef,
    labelFallback?: string | null,
  ) => {
    const id = typeof action.id === 'string' ? action.id.trim() : ''
    if (!id || usedIds.has(id)) return
    usedIds.add(id)

    resolved.push({
      ...action,
      id,
      label: normalizeActionLabel(action, labelFallback),
      source,
      objectRef,
    })
  }

  const messageType = getMessageType(message.type)
  for (const action of messageType?.defaultActions ?? []) {
    pushAction(action, 'type_default')
  }

  if (message.type !== 'messages.defaultWithObjects') {
    for (const object of objects) {
      if (!object.actionRequired || !object.actionType) continue
      const objectType = getMessageObjectType(object.entityModule, object.entityType)
      if (!objectType) continue
      if (!isMessageObjectTypeAllowedForMessageType(objectType, message.type)) continue
      const actionDef = objectType.actions.find((entry) => entry.id === object.actionType)
      if (!actionDef) continue

      const hasCommand = typeof actionDef.commandId === 'string' && actionDef.commandId.trim().length > 0
      if (hasCommand && options?.visibleObjectIds && !options.visibleObjectIds.has(object.id)) {
        continue
      }

      const objectActionLabel = hasCommand ? actionDef.id : (object.actionLabel ?? actionDef.id)
      pushAction(
        {
          id: buildMessageObjectActionId(object.id, actionDef.id),
          label: objectActionLabel,
          labelKey: actionDef.labelKey,
          variant: actionDef.variant,
          icon: actionDef.icon,
          commandId: actionDef.commandId,
          href: actionDef.href,
          isTerminal: actionDef.isTerminal,
          confirmRequired: actionDef.confirmRequired,
          confirmMessage: actionDef.confirmMessage,
        },
        'object',
        {
          objectId: object.id,
          entityModule: object.entityModule,
          entityType: object.entityType,
          entityId: object.entityId,
        },
        objectActionLabel,
      )
    }
  }

  for (const action of actionData?.actions ?? []) {
    if (options?.omitDisallowedMessageCommands && action.commandId != null) continue
    pushAction(action, 'message')
  }

  const expiresAt = readActionDataExpiry(message)
  if (resolved.length === 0 && !expiresAt) {
    return null
  }

  const configuredPrimaryActionId = actionData?.primaryActionId
  const primaryActionId = configuredPrimaryActionId && resolved.some((entry) => entry.id === configuredPrimaryActionId)
    ? configuredPrimaryActionId
    : resolved[0]?.id

  return {
    actions: resolved,
    primaryActionId,
    expiresAt,
  }
}

export function findResolvedMessageActionById(
  message: Message,
  objects: MessageObject[],
  actionId: string,
  options?: ResolveMessageActionsOptions,
): ResolvedMessageAction | null {
  const actionData = buildResolvedMessageActions(message, objects, options)
  const match = actionData?.actions.find((entry) => entry.id === actionId)
  return (match as ResolvedMessageAction | undefined) ?? null
}

function buildTemplateContext(
  message: Message,
  resolutionContext: MessageActionResolutionContext,
  objectRef?: MessageActionObjectRef,
): Record<string, unknown> {
  return {
    messageId: message.id,
    sourceEntityId: message.sourceEntityId ?? message.id,
    sourceEntityType: message.sourceEntityType ?? null,
    threadId: message.threadId ?? null,
    parentMessageId: message.parentMessageId ?? null,
    messageType: message.type,
    tenantId: resolutionContext.tenantId,
    organizationId: resolutionContext.organizationId ?? null,
    userId: resolutionContext.userId,
    objectId: objectRef?.objectId ?? null,
    entityId: objectRef?.entityId ?? null,
    entityType: objectRef?.entityType ?? null,
    entityModule: objectRef?.entityModule ?? null,
  }
}

function resolveTemplateString(
  template: string,
  context: Record<string, unknown>,
  encodeValue: (value: string) => string = (value) => value,
): string {
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (fullMatch, key: string) => {
    const value = context[key]
    if (value == null) return fullMatch
    return encodeValue(String(value))
  })
}

export function resolveActionHref(
  action: ResolvedMessageAction,
  message: Message,
  resolutionContext: MessageActionResolutionContext,
): string | null {
  if (!action.href) return null
  const context = buildTemplateContext(message, resolutionContext, action.objectRef)
  const resolved = resolveTemplateString(action.href, context, encodeURIComponent)
  return sanitizeRichTextHref(resolved)
}

function collectCommandId(target: Set<string>, commandId: unknown): void {
  if (typeof commandId !== 'string') return
  const trimmed = commandId.trim()
  if (trimmed.length > 0) target.add(trimmed)
}

export function getMessageSafeCommandIds(): Set<string> {
  const safeCommandIds = new Set<string>()
  for (const messageType of getAllMessageTypes()) {
    for (const action of messageType.defaultActions ?? []) {
      collectCommandId(safeCommandIds, action.commandId)
    }
  }
  for (const objectType of getAllMessageObjectTypes()) {
    for (const action of objectType.actions ?? []) {
      collectCommandId(safeCommandIds, action.commandId)
    }
  }
  return safeCommandIds
}

export function isMessageSafeCommandId(commandId: unknown): boolean {
  if (typeof commandId !== 'string') return false
  const trimmed = commandId.trim()
  if (trimmed.length === 0) return false
  return getMessageSafeCommandIds().has(trimmed)
}

export function resolveActionCommandInput(
  action: ResolvedMessageAction,
  message: Message,
  _resolutionContext: MessageActionResolutionContext,
  requestInput: Record<string, unknown>,
): Record<string, unknown> {
  return {
    ...requestInput,
    messageId: message.id,
    actionId: action.id,
  }
}
