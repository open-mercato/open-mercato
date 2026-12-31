import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import type {
  MessageComposerContextObject,
  MessageComposerProps,
  MessageTypeItem,
} from './message-composer.types'
import type { MessagePriority } from './message-priority'

type Translator = ReturnType<typeof useT>

type MessageRecipient = {
  userId: string
  type: 'to'
}

type SubmitRequest = {
  endpoint: string
  method: 'POST' | 'PATCH'
  payload: Record<string, unknown>
}

type BaseOperation = {
  validate: () => string | null
  buildRequest: (input: { attachmentIds: string[] }) => SubmitRequest
  successMessage: string
  requiresAttachmentRefresh: boolean
}

type ComposeOperationParams = {
  t: Translator
  messageType: string
  createableMessageTypes: MessageTypeItem[]
  priority: MessagePriority
  visibility: 'public' | 'internal'
  externalEmail: string
  externalEmails: string[]
  externalEmailInput?: string
  sendSeparately: boolean
  recipientIds: string[]
  subject: string
  body: string
  bodyFormat: 'text' | 'markdown'
  sendViaEmail: boolean
  /** Chosen mailbox, or empty for the platform sender. */
  senderChannelId: string
  attachmentRecordId?: string
  contextObject: MessageComposerContextObject | null
  defaultValues: MessageComposerProps['defaultValues']
  contextActionOptions: Array<{ id: string; label: string }>
  normalizedRequiredActionMode: 'none' | 'optional' | 'required'
  shouldShowContextActions: boolean
  contextActionRequired: boolean
  contextActionType: string
}

type ReplyOperationParams = {
  t: Translator
  messageId?: string
  body: string
  bodyFormat: 'text' | 'markdown'
  replyAll: boolean
  recipientIds: string[]
  sendViaEmail: boolean
  /** Reply-all external addressees pre-filled from the source message's participants. */
  externalEmails: string[]
  externalEmailInput?: string
  sendSeparately: boolean
}

type ForwardOperationParams = {
  t: Translator
  messageId?: string
  recipientIds: string[]
  body: string
  includeAttachments: boolean
  sendViaEmail: boolean
}

type DraftOperationParams = Omit<ComposeOperationParams, 'createableMessageTypes'>
  & { messageId?: string }

export const MAX_EXTERNAL_EMAILS = 50
const MAX_VISIBLE_REJECTED_ADDRESSES = 5
const EMAIL_LOCAL_PART_PATTERN = /^[a-zA-Z0-9_'+\-.]+$/
const EMAIL_LOCAL_END_PATTERN = /[a-zA-Z0-9_+-]$/
const EMAIL_DOMAIN_LABEL_PATTERN = /^[a-zA-Z0-9-]+$/
const EMAIL_TLD_PATTERN = /^[a-zA-Z]{2,}$/

export type ExternalEmailCommitResult = {
  externalEmails: string[]
  remainingInput: string
  invalidAddresses: string[]
  overflowAddresses: string[]
}

export function isValidEmailAddress(value: string): boolean {
  const email = value.trim()
  if (!email || email.length > 254) return false

  const atIndex = email.indexOf('@')
  if (atIndex <= 0 || atIndex !== email.lastIndexOf('@') || atIndex === email.length - 1) return false

  for (const char of email) {
    if (char === ' ' || char === '\t' || char === '\n' || char === '\r') return false
  }

  const localPart = email.slice(0, atIndex)
  const domainPart = email.slice(atIndex + 1)
  if (!localPart || !domainPart || localPart.length > 64) return false
  if (localPart.startsWith('.') || localPart.endsWith('.') || localPart.includes('..')) return false
  if (!EMAIL_LOCAL_PART_PATTERN.test(localPart) || !EMAIL_LOCAL_END_PATTERN.test(localPart)) return false
  if (domainPart.length > 253 || !domainPart.includes('.')) return false
  if (domainPart.startsWith('.') || domainPart.endsWith('.') || domainPart.includes('..')) return false

  const domainLabels = domainPart.split('.')
  for (const label of domainLabels) {
    if (!label || !EMAIL_DOMAIN_LABEL_PATTERN.test(label)) return false
    if (label.startsWith('-') || label.endsWith('-')) return false
  }

  const topLevelDomain = domainLabels[domainLabels.length - 1]
  if (!topLevelDomain || !EMAIL_TLD_PATTERN.test(topLevelDomain)) return false

  return true
}

export function parseExternalEmailTokens(raw: string): string[] {
  return raw
    .split(/[\s,;]+/)
    .map((token) => token.trim())
    .filter((token) => token.length > 0)
}

export function commitExternalEmailTokens(
  current: string[],
  raw: string,
  max: number = MAX_EXTERNAL_EMAILS,
): ExternalEmailCommitResult {
  const accepted: string[] = []
  const seen = new Set<string>()
  const invalidAddresses: string[] = []
  const invalidSeen = new Set<string>()
  const inputInvalidAddresses: string[] = []
  const inputInvalidSeen = new Set<string>()
  const overflowAddresses: string[] = []
  const overflowSeen = new Set<string>()
  const inputOverflowAddresses: string[] = []
  const inputOverflowSeen = new Set<string>()
  let validCount = 0

  for (const existing of current) {
    const trimmed = existing.trim()
    if (!trimmed) continue
    const key = trimmed.toLowerCase()
    if (!isValidEmailAddress(trimmed)) {
      if (!invalidSeen.has(key)) {
        invalidSeen.add(key)
        invalidAddresses.push(trimmed)
      }
      if (!seen.has(key)) {
        seen.add(key)
        accepted.push(trimmed)
      }
      continue
    }
    if (seen.has(key)) continue
    if (validCount >= max) {
      if (!overflowSeen.has(key)) {
        overflowSeen.add(key)
        overflowAddresses.push(trimmed)
      }
      continue
    }
    seen.add(key)
    accepted.push(trimmed)
    validCount += 1
  }

  for (const token of parseExternalEmailTokens(raw)) {
    const key = token.toLowerCase()
    if (!isValidEmailAddress(token)) {
      if (!invalidSeen.has(key)) {
        invalidSeen.add(key)
        invalidAddresses.push(token)
      }
      if (!inputInvalidSeen.has(key)) {
        inputInvalidSeen.add(key)
        inputInvalidAddresses.push(token)
      }
      continue
    }
    if (seen.has(key)) continue
    if (validCount >= max) {
      if (!overflowSeen.has(key)) {
        overflowSeen.add(key)
        overflowAddresses.push(token)
      }
      if (!inputOverflowSeen.has(key)) {
        inputOverflowSeen.add(key)
        inputOverflowAddresses.push(token)
      }
      continue
    }
    seen.add(key)
    accepted.push(token)
    validCount += 1
  }

  return {
    externalEmails: accepted,
    remainingInput: [...inputInvalidAddresses, ...inputOverflowAddresses].join(', '),
    invalidAddresses,
    overflowAddresses,
  }
}

export function resolveExternalEmailsState(
  externalEmails: string[],
  externalEmailInput: string = '',
  max: number = MAX_EXTERNAL_EMAILS,
): ExternalEmailCommitResult {
  const accepted: string[] = []
  const seen = new Set<string>()
  const invalidAddresses: string[] = []
  const invalidSeen = new Set<string>()
  const overflowAddresses: string[] = []
  const overflowSeen = new Set<string>()
  const remainingTokens: string[] = []
  const remainingSeen = new Set<string>()

  const classify = (token: string, fromInput: boolean) => {
    const trimmed = token.trim()
    if (!trimmed) return
    const key = trimmed.toLowerCase()
    if (!isValidEmailAddress(trimmed)) {
      if (!invalidSeen.has(key)) {
        invalidSeen.add(key)
        invalidAddresses.push(trimmed)
      }
      if (fromInput && !remainingSeen.has(key)) {
        remainingSeen.add(key)
        remainingTokens.push(trimmed)
      }
      return
    }
    if (seen.has(key)) return
    if (accepted.length >= max) {
      if (!overflowSeen.has(key)) {
        overflowSeen.add(key)
        overflowAddresses.push(trimmed)
      }
      if (fromInput && !remainingSeen.has(key)) {
        remainingSeen.add(key)
        remainingTokens.push(trimmed)
      }
      return
    }
    seen.add(key)
    accepted.push(trimmed)
  }

  for (const existing of externalEmails) classify(existing, false)
  for (const token of parseExternalEmailTokens(externalEmailInput)) classify(token, true)

  return {
    externalEmails: accepted,
    remainingInput: remainingTokens.join(', '),
    invalidAddresses,
    overflowAddresses,
  }
}

export function formatExternalEmailAddressList(
  addresses: string[],
  t: Translator,
  maxVisible: number = MAX_VISIBLE_REJECTED_ADDRESSES,
): string {
  if (addresses.length <= maxVisible) {
    return addresses.join(', ')
  }
  const visible = addresses.slice(0, maxVisible).join(', ')
  return t('messages.errors.additionalAddresses', '{addresses} (+{count} more)', {
    addresses: visible,
    count: addresses.length - maxVisible,
  })
}

export function formatExternalEmailsValidationError(
  result: Pick<ExternalEmailCommitResult, 'invalidAddresses' | 'overflowAddresses'>,
  t: Translator,
  max: number = MAX_EXTERNAL_EMAILS,
): string | null {
  const parts: string[] = []
  if (result.invalidAddresses.length > 0) {
    parts.push(
      t('messages.errors.invalidExternalEmail', 'Invalid email address: {addresses}', {
        addresses: formatExternalEmailAddressList(result.invalidAddresses, t),
      }),
    )
  }
  if (result.overflowAddresses.length > 0) {
    parts.push(
      t('messages.errors.tooManyExternalEmails', 'You can add up to {max} recipients. Not added: {addresses}', {
        max,
        addresses: formatExternalEmailAddressList(result.overflowAddresses, t),
      }),
    )
  }
  return parts.length > 0 ? parts.join(' — ') : null
}

function mapRecipients(recipientIds: string[]): MessageRecipient[] {
  return recipientIds.map((userId) => ({ userId, type: 'to' }))
}

function buildComposePayload(
  params: ComposeOperationParams | DraftOperationParams,
  input: { attachmentIds: string[]; isDraft: boolean },
): Record<string, unknown> {
  const preserveStoredVisibility = Boolean(
    'messageId' in params
    && params.messageId
    && params.defaultValues
    && 'visibility' in params.defaultValues
    && params.defaultValues.visibility === undefined
    && params.visibility === 'internal',
  )
  const publicMessage = params.visibility === 'public'
  const editingDraft = 'messageId' in params && Boolean(params.messageId)
  const savingDraft = editingDraft && input.isDraft
  const switchingToInternal = editingDraft && params.defaultValues?.visibility === 'public' && !publicMessage
  const resolvedExternalEmails = publicMessage
    ? resolveExternalEmailsState(params.externalEmails, params.externalEmailInput).externalEmails
    : params.externalEmails
  const externalEmails = publicMessage && (resolvedExternalEmails.length > 0 || savingDraft) ? resolvedExternalEmails : undefined
  const senderChannelId = publicMessage && params.senderChannelId
    ? params.senderChannelId
    : editingDraft && params.defaultValues?.senderChannelId ? null : undefined
  const sourceEntityType = params.contextObject?.sourceEntityType ?? params.defaultValues?.sourceEntityType
  const sourceEntityId = params.contextObject?.sourceEntityId ?? params.defaultValues?.sourceEntityId
  const selectedContextActionOption = params.contextActionOptions.find((option) => option.id === params.contextActionType)
  const resolvedContextActionRequired = params.shouldShowContextActions
    ? (params.normalizedRequiredActionMode === 'required' ? true : params.contextActionRequired)
    : (params.contextObject?.actionRequired ?? false)
  const resolvedContextActionType = resolvedContextActionRequired
    ? (params.shouldShowContextActions ? params.contextActionType : params.contextObject?.actionType)
    : undefined
  const resolvedContextActionLabel = resolvedContextActionRequired
    ? (params.shouldShowContextActions ? selectedContextActionOption?.label : params.contextObject?.actionLabel)
    : undefined
  const contextObjects = params.contextObject
    ? [{
      entityModule: params.contextObject.entityModule,
      entityType: params.contextObject.entityType,
      entityId: params.contextObject.entityId,
      actionRequired: resolvedContextActionRequired,
      actionType: resolvedContextActionType,
      actionLabel: resolvedContextActionLabel,
    }]
    : undefined

  return {
    type: params.messageType,
    priority: params.priority,
    visibility: preserveStoredVisibility ? undefined : params.visibility,
    externalEmails: switchingToInternal ? [] : externalEmails,
    sendSeparately: publicMessage ? params.sendSeparately : undefined,
    externalName: undefined,
    recipients: publicMessage ? [] : mapRecipients(params.recipientIds),
    subject: params.subject.trim(),
    body: params.body,
    bodyFormat: params.bodyFormat,
    sourceEntityType: sourceEntityType ?? undefined,
    sourceEntityId: sourceEntityId ?? undefined,
    objects: contextObjects,
    attachmentIds: input.attachmentIds.length > 0 ? input.attachmentIds : undefined,
    ...(senderChannelId && !input.isDraft && input.attachmentIds.length ? { attachmentRecordId: params.attachmentRecordId } : {}),
    sendViaEmail: params.sendViaEmail,
    senderChannelId,
    isDraft: input.isDraft,
    ...(savingDraft && params.defaultValues?.scheduledAt ? { scheduledAt: null } : {}),
  }
}

export function useComposeSendOperation(params: ComposeOperationParams): BaseOperation {
  return React.useMemo(() => ({
    validate: () => {
      if (params.visibility !== 'public' && params.recipientIds.length === 0) {
        return params.t('messages.errors.noRecipients', 'Please add at least one recipient.')
      }
      if (params.visibility === 'public') {
        const resolved = resolveExternalEmailsState(params.externalEmails, params.externalEmailInput)
        const externalError = formatExternalEmailsValidationError(resolved, params.t)
        if (externalError) return externalError
        if (resolved.externalEmails.length === 0) {
          return params.t('messages.errors.noExternalEmail', 'Please enter a valid external email.')
        }
      }
      if (!params.subject.trim()) {
        return params.t('messages.errors.noSubject', 'Please enter a subject.')
      }
      if (!params.body.trim()) {
        return params.t('messages.errors.noBody', 'Please enter a message.')
      }
      if (!params.createableMessageTypes.some((item) => item.type === params.messageType)) {
        return params.t('messages.errors.sendFailed', 'Failed to send message.')
      }
      if (
        params.shouldShowContextActions
        && params.normalizedRequiredActionMode === 'required'
        && !params.contextActionType
      ) {
        return params.t('messages.composer.objectPicker.errors.actionRequired', 'Select an action.')
      }
      if (
        params.shouldShowContextActions
        && params.normalizedRequiredActionMode === 'optional'
        && params.contextActionRequired
        && !params.contextActionType
      ) {
        return params.t('messages.composer.objectPicker.errors.actionRequired', 'Select an action.')
      }
      return null
    },
    buildRequest: ({ attachmentIds }) => ({
      endpoint: '/api/messages',
      method: 'POST',
      payload: buildComposePayload(params, { attachmentIds, isDraft: false }),
    }),
    successMessage: params.t('messages.flash.sentSuccess', 'Message sent.'),
    requiresAttachmentRefresh: true,
  }), [params])
}

export function useComposeDraftOperation(params: DraftOperationParams): BaseOperation {
  return React.useMemo(() => ({
    validate: () => {
      if (params.visibility === 'public') {
        const resolved = resolveExternalEmailsState(params.externalEmails, params.externalEmailInput)
        const externalError = formatExternalEmailsValidationError(resolved, params.t)
        if (externalError) return externalError
      }
      return null
    },
    buildRequest: ({ attachmentIds }) => {
      const payload = buildComposePayload(params, { attachmentIds, isDraft: true })
      if (!params.messageId) {
        return {
          endpoint: '/api/messages',
          method: 'POST',
          payload,
        }
      }

      const draftUpdatePayload = { ...payload }
      delete draftUpdatePayload.isDraft
      return {
        endpoint: `/api/messages/${encodeURIComponent(params.messageId)}`,
        method: 'PATCH',
        payload: draftUpdatePayload,
      }
    },
    successMessage: params.t('messages.flash.draftSaved', 'Draft saved.'),
    requiresAttachmentRefresh: true,
  }), [params])
}

export function useReplySubmitOperation(params: ReplyOperationParams): BaseOperation {
  return React.useMemo(() => ({
    validate: () => {
      if (params.replyAll && (params.externalEmails.length > 0 || (params.externalEmailInput ?? '').trim().length > 0)) {
        const resolved = resolveExternalEmailsState(params.externalEmails, params.externalEmailInput)
        const externalError = formatExternalEmailsValidationError(resolved, params.t)
        if (externalError) return externalError
      }
      if (!params.body.trim()) {
        return params.t('messages.errors.noBody', 'Please enter a message.')
      }
      if (!params.messageId) {
        return params.t('messages.errors.invalidContext', 'Message context is missing.')
      }
      return null
    },
    buildRequest: ({ attachmentIds }) => {
      const resolvedExternalEmails = params.replyAll
        ? resolveExternalEmailsState(params.externalEmails, params.externalEmailInput).externalEmails
        : []
      return {
        endpoint: `/api/messages/${encodeURIComponent(params.messageId ?? '')}/reply`,
        method: 'POST',
        payload: {
          body: params.body,
          bodyFormat: params.bodyFormat,
          replyAll: params.replyAll,
          ...(params.replyAll && resolvedExternalEmails.length > 0
            ? { externalEmails: resolvedExternalEmails, sendSeparately: params.sendSeparately }
            : {}),
          recipients: params.recipientIds.length > 0 ? mapRecipients(params.recipientIds) : undefined,
          attachmentIds: attachmentIds.length > 0 ? attachmentIds : undefined,
          sendViaEmail: params.sendViaEmail,
        },
      }
    },
    successMessage: params.t('messages.flash.replySuccess', 'Reply sent.'),
    requiresAttachmentRefresh: true,
  }), [params])
}

export function useForwardSubmitOperation(params: ForwardOperationParams): BaseOperation {
  return React.useMemo(() => ({
    validate: () => {
      if (params.recipientIds.length === 0) {
        return params.t('messages.errors.noRecipients', 'Please add at least one recipient.')
      }
      if (!params.messageId) {
        return params.t('messages.errors.invalidContext', 'Message context is missing.')
      }
      if (!params.body.trim()) {
        return params.t('messages.errors.noBody', 'Please enter a message.')
      }
      return null
    },
    buildRequest: () => ({
      endpoint: `/api/messages/${encodeURIComponent(params.messageId ?? '')}/forward`,
      method: 'POST',
      payload: {
        recipients: mapRecipients(params.recipientIds),
        body: params.body,
        includeAttachments: params.includeAttachments,
        sendViaEmail: params.sendViaEmail,
      },
    }),
    successMessage: params.t('messages.flash.forwardSuccess', 'Message forwarded.'),
    requiresAttachmentRefresh: false,
  }), [params])
}

type SendDraftOperationParams = DraftOperationParams & { messageId: string }

export function useSendDraftOperation(params: SendDraftOperationParams): BaseOperation {
  return React.useMemo(() => ({
    validate: () => {
      if (params.visibility !== 'public' && params.recipientIds.length === 0) {
        return params.t('messages.errors.noRecipients', 'Please add at least one recipient.')
      }
      if (params.visibility === 'public') {
        const resolved = resolveExternalEmailsState(params.externalEmails, params.externalEmailInput)
        const externalError = formatExternalEmailsValidationError(resolved, params.t)
        if (externalError) return externalError
        if (resolved.externalEmails.length === 0) {
          return params.t('messages.errors.noExternalEmail', 'Please enter a valid external email.')
        }
      }
      if (!params.subject.trim()) {
        return params.t('messages.errors.noSubject', 'Please enter a subject.')
      }
      if (!params.body.trim()) {
        return params.t('messages.errors.noBody', 'Please enter a message.')
      }
      return null
    },
    buildRequest: ({ attachmentIds }) => ({
      endpoint: `/api/messages/${encodeURIComponent(params.messageId)}`,
      method: 'PATCH' as const,
      payload: buildComposePayload(params, { attachmentIds, isDraft: false }),
    }),
    successMessage: params.t('messages.flash.sentSuccess', 'Message sent.'),
    requiresAttachmentRefresh: true,
  }), [params])
}

type UpdateDraftOperationParams = DraftOperationParams & { messageId: string }

export function useUpdateDraftOperation(params: UpdateDraftOperationParams): BaseOperation {
  return React.useMemo(() => ({
    validate: () => {
      if (params.visibility === 'public') {
        const resolved = resolveExternalEmailsState(params.externalEmails, params.externalEmailInput)
        const externalError = formatExternalEmailsValidationError(resolved, params.t)
        if (externalError) return externalError
      }
      return null
    },
    buildRequest: ({ attachmentIds }) => {
      const { isDraft: _omit, ...payload } = buildComposePayload(params, { attachmentIds, isDraft: true })
      return {
        endpoint: `/api/messages/${encodeURIComponent(params.messageId)}`,
        method: 'PATCH' as const,
        payload,
      }
    },
    successMessage: params.t('messages.flash.draftSaved', 'Draft saved.'),
    requiresAttachmentRefresh: true,
  }), [params])
}

export type MessageComposeSubmitOperation = BaseOperation

export type ReplyAllSource = {
  externalEmail?: string | null
  externalParticipants?: Array<{ role: 'to' | 'cc' | 'bcc'; email: string }> | null
}

/**
 * Reply-all addressees: the source's counterpart plus its "to"/"cc" participants
 * (never "bcc"), without the replying user's own mailbox addresses, de-duplicated.
 */
export function buildReplyAllExternalEmails(source: ReplyAllSource, ownAddresses: string[] = []): string[] {
  const excluded = new Set(ownAddresses.map((address) => address.trim().toLowerCase()).filter(Boolean))
  const candidates = [
    source.externalEmail ?? '',
    ...(source.externalParticipants ?? [])
      .filter((participant) => participant.role === 'to' || participant.role === 'cc')
      .map((participant) => participant.email),
  ]
  const result: string[] = []
  for (const candidate of candidates) {
    const address = candidate.trim()
    const key = address.toLowerCase()
    if (!address || excluded.has(key) || !isValidEmailAddress(address)) continue
    excluded.add(key)
    result.push(address)
  }
  return result
}
