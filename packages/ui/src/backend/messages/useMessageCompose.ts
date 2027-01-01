import * as React from 'react'
import { useQuery } from '@tanstack/react-query'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { MESSAGE_COMPOSER_UPLOAD_PREFIX } from '@open-mercato/shared/modules/messages/compose-payload'
import { hasFeature } from '@open-mercato/shared/security/features'
import { useBackendChromePolicy } from '../BackendChromeProvider'
import { useModuleEnabled } from '../modules/useModuleEnabled'
import { flash } from '../FlashMessages'
import { apiCall, withScopedApiRequestHeaders } from '../utils/apiCall'
import { buildOptimisticLockHeader } from '../utils/optimisticLock'
import { surfaceRecordConflict } from '../conflicts'
import { formatDisplayDateTime } from '../../primitives/date-format'
import type {
  AttachmentListResponse,
  MessageComposerProps,
  MessageSenderOption,
  MessageTypeItem,
  UserListItem,
} from './message-composer.types'
import type { MessagePriority } from './message-priority'
import type { TagsInputOption } from '../inputs/TagsInput'
import {
  buildReplyAllExternalEmails,
  commitExternalEmailTokens,
  type ExternalEmailCommitResult,
  formatExternalEmailsValidationError,
  type ReplyAllSource,
  resolveExternalEmailsState,
  useComposeDraftOperation,
  useComposeSendOperation,
  useForwardSubmitOperation,
  useReplySubmitOperation,
  useSendDraftOperation,
  useUpdateDraftOperation,
} from './useMessageComposeOperations'

const ATTACHMENT_LIST_PAGE_SIZE = 100

function toErrorMessage(payload: unknown): string | null {
  if (!payload) return null
  if (typeof payload === 'string') return payload
  if (Array.isArray(payload)) {
    for (const item of payload) {
      const nested = toErrorMessage(item)
      if (nested) return nested
    }
    return null
  }
  if (typeof payload === 'object') {
    const record = payload as Record<string, unknown>
    return (
      toErrorMessage(record.error)
      ?? toErrorMessage(record.message)
      ?? toErrorMessage(record.detail)
      ?? toErrorMessage(record.details)
      ?? null
    )
  }
  return null
}

/**
 * Field-level errors a route returns alongside `error`, e.g. the send-as-user
 * facade's 422 for a mailbox that needs reconnecting. Read defensively: the
 * key is optional and any non-string value is dropped rather than rendered.
 */
function readFieldErrors(payload: unknown): Record<string, string> | null {
  if (!payload || typeof payload !== 'object') return null
  const raw = (payload as Record<string, unknown>).fieldErrors
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const entries = Object.entries(raw as Record<string, unknown>)
    .filter((entry): entry is [string, string] => typeof entry[1] === 'string')
  return entries.length ? Object.fromEntries(entries) : null
}

function createTemporaryAttachmentRecordId(): string {
  const randomPart =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
  return `${MESSAGE_COMPOSER_UPLOAD_PREFIX}${randomPart}`
}

export type UseMessageComposeParams = MessageComposerProps

export type UseMessageComposeResult = {
  t: ReturnType<typeof useT>
  variant: NonNullable<MessageComposerProps['variant']>
  messageId?: string
  open?: boolean
  inline: boolean
  contextPreview: React.ReactNode
  isOpen: boolean
  messageTypes: MessageTypeItem[]
  createableMessageTypes: MessageTypeItem[]
  normalizedRequiredActionMode: 'none' | 'optional' | 'required'
  contextActionOptions: Array<{ id: string; label: string }>
  shouldShowContextActions: boolean
  isComposePublicVisibility: boolean
  attachmentEntityId: string
  attachmentRecordId: string
  showAttachmentSection: boolean
  canManageAttachments: boolean
  attachmentUploadDenied: boolean
  attachmentViewDenied: boolean
  attachmentsModuleEnabled: boolean | null
  recipientIds: string[]
  setRecipientIds: React.Dispatch<React.SetStateAction<string[]>>
  messageType: string
  setMessageType: React.Dispatch<React.SetStateAction<string>>
  subject: string
  setSubject: React.Dispatch<React.SetStateAction<string>>
  body: string
  setBody: React.Dispatch<React.SetStateAction<string>>
  bodyFormat: 'text' | 'markdown'
  setBodyFormat: React.Dispatch<React.SetStateAction<'text' | 'markdown'>>
  priority: MessagePriority
  setPriority: React.Dispatch<React.SetStateAction<MessagePriority>>
  visibility: 'public' | 'internal'
  setVisibility: React.Dispatch<React.SetStateAction<'public' | 'internal'>>
  externalEmail: string
  setExternalEmail: React.Dispatch<React.SetStateAction<string>>
  externalEmails: string[]
  setExternalEmails: React.Dispatch<React.SetStateAction<string[]>>
  externalEmailInput: string
  setExternalEmailInput: (next: string) => void
  externalEmailsError: string | null
  hasReplyAllExternalAudience: boolean
  commitExternalEmailInput: (rawOverride?: string) => ExternalEmailCommitResult
  removeExternalEmail: (email: string) => void
  sendSeparately: boolean
  setSendSeparately: React.Dispatch<React.SetStateAction<boolean>>
  senderOptions: MessageSenderOption[]
  senderChannelId: string
  setSenderChannelId: React.Dispatch<React.SetStateAction<string>>
  sendViaEmail: boolean
  setSendViaEmail: React.Dispatch<React.SetStateAction<boolean>>
  contextActionRequired: boolean
  setContextActionRequired: React.Dispatch<React.SetStateAction<boolean>>
  contextActionType: string
  setContextActionType: React.Dispatch<React.SetStateAction<string>>
  replyAll: boolean
  setReplyAll: React.Dispatch<React.SetStateAction<boolean>>
  includeAttachments: boolean
  setIncludeAttachments: React.Dispatch<React.SetStateAction<boolean>>
  submitting: boolean
  submitMode: 'send' | 'draft'
  submitError: string | null
  submitFieldErrors: Record<string, string> | null
  composerTitle: string
  submitLabel: string
  selectedRecipientOptions: TagsInputOption[]
  resolveRecipientLabel: (id: string) => string
  loadRecipientSuggestions: (query?: string) => Promise<TagsInputOption[]>
  loadAttachmentIds: () => Promise<string[]>
  handleSaveDraft: () => void
  handleBack: () => void
  handleSubmit: ({ saveAsDraft, scheduledAt }?: { saveAsDraft?: boolean; scheduledAt?: string }) => Promise<boolean>
  canSchedule: boolean
  scheduleMaxDays: number
  handleSchedule: (scheduledAt: string) => Promise<boolean>
  validateBeforeSchedule: () => boolean
  handleDialogOpenChange: (nextOpen: boolean) => void
  handleKeyDown: (event: React.KeyboardEvent<HTMLDivElement>) => void
}

type ForwardPreviewResponse = {
  subject?: string
  body?: string
}

export function useMessageCompose({
  variant: variantProp = 'compose',
  messageId,
  open,
  onOpenChange,
  inline = false,
  lockedType = null,
  contextObject = null,
  requiredActionConfig = null,
  contextPreview = null,
  senderOptions,
  defaultValues,
  expectedUpdatedAt = null,
  scheduling = null,
  onSuccess,
  onCancel,
}: UseMessageComposeParams): UseMessageComposeResult {
  const t = useT()
  const chromePolicy = useBackendChromePolicy()
  const variant = variantProp
  const isOpen = inline ? true : Boolean(open)
  const recipientSuggestionsCacheRef = React.useRef<TagsInputOption[] | null>(null)
  const recipientSuggestionsPromiseRef = React.useRef<Promise<TagsInputOption[]> | null>(null)
  const recipientHydrationAttemptedRef = React.useRef(false)
  const recipientRequestSessionRef = React.useRef(0)
  const isMountedRef = React.useRef(true)

  const [recipientIds, setRecipientIds] = React.useState<string[]>([])
  const [recipientMap, setRecipientMap] = React.useState<Record<string, TagsInputOption>>({})
  const [messageType, setMessageType] = React.useState(lockedType ?? 'default')
  const [subject, setSubject] = React.useState('')
  const [body, setBody] = React.useState('')
  const [bodyFormat, setBodyFormat] = React.useState<'text' | 'markdown'>('text')
  const [priority, setPriority] = React.useState<MessagePriority>('normal')
  const [visibility, setVisibility] = React.useState<'public' | 'internal'>('internal')
  const [externalEmails, setExternalEmails] = React.useState<string[]>([])
  const [externalEmailInput, setExternalEmailInputState] = React.useState('')
  const [externalEmailsError, setExternalEmailsError] = React.useState<string | null>(null)
  const [sendSeparately, setSendSeparately] = React.useState(false)
  const externalEmail = externalEmails[0] ?? ''
  const setExternalEmail = React.useCallback<React.Dispatch<React.SetStateAction<string>>>((value) => {
    setExternalEmails((current) => {
      const next = (typeof value === 'function' ? value(current[0] ?? '') : value).trim()
      return next ? [next] : []
    })
  }, [])
  const setExternalEmailInput = React.useCallback((next: string) => {
    setExternalEmailInputState(next)
    const committedResolved = resolveExternalEmailsState(externalEmails, '')
    setExternalEmailsError(formatExternalEmailsValidationError(committedResolved, t))
    setSubmitError(null)
  }, [externalEmails, t])
  const commitExternalEmailInput = React.useCallback((rawOverride?: string): ExternalEmailCommitResult => {
    const raw = rawOverride ?? externalEmailInput
    const resolved = commitExternalEmailTokens(externalEmails, raw)
    if (resolved.externalEmails.length !== externalEmails.length
      || resolved.externalEmails.some((value, index) => value !== externalEmails[index])) {
      setExternalEmails(resolved.externalEmails)
    }
    setExternalEmailInputState(resolved.remainingInput)
    const error = formatExternalEmailsValidationError(resolved, t)
    setExternalEmailsError(error)
    if (!error) {
      setSubmitError(null)
    }
    return resolved
  }, [externalEmailInput, externalEmails, t])
  const removeExternalEmail = React.useCallback((email: string) => {
    const next = externalEmails.filter((candidate) => candidate !== email)
    setExternalEmails(next)
    const resolved = resolveExternalEmailsState(next, externalEmailInput)
    setExternalEmailsError(formatExternalEmailsValidationError(resolved, t))
    setSubmitError(null)
  }, [externalEmailInput, externalEmails, t])
  const [attachmentIds, setAttachmentIds] = React.useState<string[]>([])
  const [sendViaEmail, setSendViaEmail] = React.useState(false)
  const [contextActionRequired, setContextActionRequired] = React.useState(false)
  const [contextActionType, setContextActionType] = React.useState('')
  const [replyAll, setReplyAll] = React.useState(false)
  const [includeAttachments, setIncludeAttachments] = React.useState(true)
  const [temporaryAttachmentRecordId, setTemporaryAttachmentRecordId] = React.useState<string>(() =>
    createTemporaryAttachmentRecordId(),
  )
  const [submitting, setSubmitting] = React.useState(false)
  const [submitMode, setSubmitMode] = React.useState<'send' | 'draft'>('send')
  const [submitError, setSubmitError] = React.useState<string | null>(null)
  const [submitFieldErrors, setSubmitFieldErrors] = React.useState<Record<string, string> | null>(null)
  // Empty means the platform sender: the default the composer has always used.
  const [selectedSender, setSelectedSender] = React.useState<MessageSenderOption | null>(null)
  const setSenderChannelId = React.useCallback<React.Dispatch<React.SetStateAction<string>>>((action) => {
    setSelectedSender((current) => {
      const id = typeof action === 'function' ? action(current?.id ?? '') : action
      if (id === current?.id) return current
      if (!id) return null
      return senderOptions?.find((option) => option.id === id)
        ?? { id, label: t('messages.errors.senderUnavailable', 'Sending from your own mailbox is not available.') }
    })
  }, [senderOptions, t])
  // Tracks whether the composer is currently in the "open" lifecycle so the init
  // effect below only runs on the closed → open transition, not on every parent
  // re-render that produces a new `defaultValues` / `contextObject` reference
  // while the user is typing. Without this guard, an inline literal
  // `defaultValues={{...}}` in a re-rendering parent (e.g. message detail page
  // with live notification badges or queue progress) would clear the body /
  // subject mid-keystroke. CI shard 9 surfaced this as TC-MSG-009 timing out
  // because `keyboard.type` characters appeared to "type nowhere" — they were
  // typed correctly, then immediately wiped by the next effect run.
  const isOpenRef = React.useRef(false)
  const wasOpenRef = React.useRef(false)
  const submitLockReleaseRef = React.useRef<(() => void) | null>(null)

  const messageTypesQuery = useQuery({
    queryKey: ['messages', 'types'],
    enabled: variant === 'compose' && isOpen,
    staleTime: 5 * 60 * 1000,
    queryFn: async () => {
      const call = await apiCall<{ items?: MessageTypeItem[] }>('/api/messages/types')
      if (!call.ok) {
        throw new Error(
          toErrorMessage(call.result)
          ?? t('messages.errors.loadTypesFailed', 'Failed to load message types.'),
        )
      }
      return Array.isArray(call.result?.items) ? call.result?.items ?? [] : []
    },
  })

  const messageTypes = React.useMemo(
    () => messageTypesQuery.data ?? [],
    [messageTypesQuery.data],
  )
  const createableMessageTypes = React.useMemo(
    () => messageTypes.filter((item) => item.isCreateableByUser !== false),
    [messageTypes],
  )
  const normalizedRequiredActionMode = requiredActionConfig?.mode ?? 'none'
  const contextActionOptions = React.useMemo(
    () => (requiredActionConfig?.options ?? []).filter((option) => option.id.trim().length > 0),
    [requiredActionConfig?.options],
  )
  const shouldShowContextActions = (
    variant === 'compose'
    && Boolean(contextObject)
    && normalizedRequiredActionMode !== 'none'
    && contextActionOptions.length > 0
  )

  const isComposePublicVisibility = variant === 'compose' && visibility === 'public'

  const attachmentsModuleEnabled = useModuleEnabled('attachments')
  const attachmentEntityId = variant === 'compose' && messageId ? 'messages:message' : 'attachments:library'
  const attachmentRecordId = variant === 'compose' && messageId ? messageId : temporaryAttachmentRecordId
  const attachmentPolicyPending = chromePolicy.state === 'pending'
  const attachmentViewDenied = chromePolicy.features !== undefined
    && !hasFeature(chromePolicy.features, 'attachments.view')
  const attachmentManageDenied = chromePolicy.features !== undefined
    && !hasFeature(chromePolicy.features, 'attachments.manage')
  const attachmentUploadDenied = attachmentViewDenied || attachmentManageDenied
  const canManageAttachments = !attachmentPolicyPending && !attachmentUploadDenied
  const replyAttachmentAccessDenied = variant === 'reply' && attachmentViewDenied
  const showAttachmentSection = !attachmentPolicyPending
    && (variant !== 'reply' || !replyAttachmentAccessDenied)
  const exposedAttachmentRecordRef = React.useRef<string | null>(null)

  React.useLayoutEffect(() => {
    if (isOpen && (variant === 'reply' || variant === 'compose') && showAttachmentSection && !attachmentViewDenied) {
      exposedAttachmentRecordRef.current = attachmentRecordId
    }
  }, [attachmentRecordId, attachmentViewDenied, isOpen, showAttachmentSection, variant])

  const loadAttachmentIds = React.useCallback(async (): Promise<string[]> => {
    const collectedIds = new Set<string>()
    let expectedTotal: number | null = null
    let page = 1
    let hasMorePages = true

    while (hasMorePages) {
      const params = new URLSearchParams()
      params.set('entityId', attachmentEntityId)
      params.set('recordId', attachmentRecordId)
      params.set('page', String(page))
      params.set('pageSize', String(ATTACHMENT_LIST_PAGE_SIZE))

      const call = await apiCall<AttachmentListResponse>(`/api/attachments?${params.toString()}`)
      if (call.status === 404 && page === 1) {
        setAttachmentIds([])
        return []
      }
      if (!call.ok) {
        throw new Error(
          toErrorMessage(call.result)
          ?? t('messages.errors.loadAttachmentOptionsFailed', 'Failed to load attachments.'),
        )
      }

      const items = Array.isArray(call.result?.items) ? call.result.items : []
      for (const item of items) {
        if (typeof item?.id === 'string' && item.id.length > 0) collectedIds.add(item.id)
      }

      if (page === 1 && typeof call.result?.total === 'number') expectedTotal = call.result.total
      const totalPages = typeof call.result?.totalPages === 'number' ? call.result.totalPages : page
      hasMorePages = items.length === ATTACHMENT_LIST_PAGE_SIZE && page < totalPages
      page += 1
    }

    if (expectedTotal !== null && collectedIds.size < expectedTotal) {
      throw new Error(t('messages.errors.loadAttachmentOptionsFailed', 'Failed to load attachments.'))
    }

    const nextIds = Array.from(collectedIds)
    setAttachmentIds(nextIds)
    return nextIds
  }, [attachmentEntityId, attachmentRecordId, t])

  React.useEffect(() => {
    if (!isOpen) {
      isOpenRef.current = false
      return
    }
    // Only initialize on the closed → open transition. Subsequent parent
    // re-renders that change `defaultValues` / `contextObject` references
    // (inline object literals are a new reference on every render) MUST NOT
    // overwrite state the user has typed in.
    if (isOpenRef.current) return
    isOpenRef.current = true

    const nextRecipients = defaultValues?.recipients
      ?.map((value) => (typeof value === 'string' ? value.trim() : ''))
      .filter((value) => value.length > 0) ?? []
    const dedupedRecipients = Array.from(new Set(nextRecipients))

    setRecipientIds(dedupedRecipients)
    const initialRecipientOptions = defaultValues?.recipientOptions
    if (Array.isArray(initialRecipientOptions) && initialRecipientOptions.length > 0) {
      setRecipientMap((prev) => {
        const next = { ...prev }
        for (const option of initialRecipientOptions) {
          const value = typeof option?.value === 'string' ? option.value.trim() : ''
          const label = typeof option?.label === 'string' ? option.label.trim() : ''
          if (!value || !label || label === value) continue
          const description = typeof option.description === 'string' && option.description.trim().length > 0
            ? option.description.trim()
            : undefined
          next[value] = { value, label, description }
        }
        return next
      })
    }
    setMessageType(lockedType ?? defaultValues?.type ?? 'default')
    setSubject(defaultValues?.subject ?? '')
    setBody(defaultValues?.body ?? '')
    setBodyFormat(defaultValues?.bodyFormat ?? 'text')
    setPriority(defaultValues?.priority ?? 'normal')
    setVisibility(defaultValues?.visibility ?? 'internal')
    const initialExternalEmails = defaultValues?.externalEmails?.length
      ? defaultValues.externalEmails
      : defaultValues?.externalEmail ? [defaultValues.externalEmail] : []
    const normalizedInitialExternal = commitExternalEmailTokens(initialExternalEmails, '')
    setExternalEmails(normalizedInitialExternal.externalEmails)
    setExternalEmailInputState(normalizedInitialExternal.overflowAddresses.join(', '))
    setExternalEmailsError(formatExternalEmailsValidationError(normalizedInitialExternal, t))
    setSendSeparately(Boolean(defaultValues?.sendSeparately))
    setAttachmentIds(
      Array.isArray(defaultValues?.attachmentIds)
        ? defaultValues.attachmentIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
        : [],
    )
    setSendViaEmail(Boolean(defaultValues?.sendViaEmail))
    setSenderChannelId(defaultValues?.senderChannelId ?? '')
    if (contextObject) {
      const defaultContextActionType = requiredActionConfig?.defaultActionType?.trim() ?? ''
      const fallbackContextActionType = contextObject.actionType?.trim() ?? ''
      const selectedActionType = defaultContextActionType || fallbackContextActionType
      const selectedActionAllowed = contextActionOptions.some((option) => option.id === selectedActionType)
      const nextActionType = selectedActionAllowed ? selectedActionType : ''
      setContextActionType(nextActionType)
      if (normalizedRequiredActionMode === 'required') {
        setContextActionRequired(true)
      } else if (normalizedRequiredActionMode === 'optional') {
        setContextActionRequired(Boolean(nextActionType) || Boolean(contextObject.actionRequired))
      } else {
        setContextActionRequired(Boolean(contextObject.actionRequired))
      }
    } else {
      setContextActionType('')
      setContextActionRequired(false)
    }
    setReplyAll(Boolean(defaultValues?.replyAll))
    setIncludeAttachments(defaultValues?.includeAttachments !== false)
    setTemporaryAttachmentRecordId(createTemporaryAttachmentRecordId())
    setSubmitError(null)
  }, [
    contextActionOptions,
    contextObject,
    defaultValues,
    isOpen,
    lockedType,
    normalizedRequiredActionMode,
    requiredActionConfig?.defaultActionType,
    setSenderChannelId,
    t,
  ])

  React.useEffect(() => {
    if (!isOpen) {
      submitLockReleaseRef.current?.()
      submitLockReleaseRef.current = null
      wasOpenRef.current = false
      return
    }

    const justOpened = isOpen && !wasOpenRef.current
    wasOpenRef.current = isOpen
    if (!justOpened) return
    submitLockReleaseRef.current?.()
    submitLockReleaseRef.current = null
    setSubmitting(false)
    setSubmitMode('send')
  }, [isOpen])

  React.useEffect(() => {
    isMountedRef.current = true
    return () => {
      isMountedRef.current = false
      submitLockReleaseRef.current?.()
      submitLockReleaseRef.current = null
    }
  }, [])

  const [replyAllSource, setReplyAllSource] = React.useState<ReplyAllSource | null>(null)

  React.useEffect(() => {
    setReplyAllSource(null)
    if (!isOpen || variant !== 'reply' || !messageId) return
    let isActive = true
    void apiCall<ReplyAllSource & { visibility?: string | null }>(`/api/messages/${encodeURIComponent(messageId)}`)
      .then((call) => {
        if (isActive && call.ok && call.result?.visibility === 'public') setReplyAllSource(call.result)
      })
      .catch(() => null)
    return () => {
      isActive = false
    }
  }, [isOpen, messageId, variant])

  const ownMailboxAddresses = React.useMemo(
    () => (senderOptions ?? []).map((option) => option.description ?? '').filter(Boolean),
    [senderOptions],
  )

  React.useEffect(() => {
    if (variant !== 'reply') return
    const nextReplyEmails = replyAll && replyAllSource
      ? buildReplyAllExternalEmails(replyAllSource, ownMailboxAddresses)
      : []
    const normalizedReplyExternal = commitExternalEmailTokens(nextReplyEmails, '')
    setExternalEmails(normalizedReplyExternal.externalEmails)
    setExternalEmailInputState(normalizedReplyExternal.overflowAddresses.join(', '))
    setExternalEmailsError(formatExternalEmailsValidationError(normalizedReplyExternal, t))
  }, [ownMailboxAddresses, replyAll, replyAllSource, t, variant])

  React.useEffect(() => {
    if (!isOpen) return
    if (variant !== 'forward') return
    if (!messageId) return

    let isActive = true

    void (async () => {
      const call = await apiCall<ForwardPreviewResponse>(`/api/messages/${encodeURIComponent(messageId)}/forward-preview`)
      if (!isActive) return

      if (!call.ok) {
        const message = toErrorMessage(call.result)
          ?? t('messages.errors.forwardPreviewFailed', 'Failed to load forward preview.')
        setSubmitError(message)
        flash(message, 'error')
        return
      }

      if (typeof call.result?.subject === 'string') {
        setSubject((previousValue) => (previousValue.trim().length > 0 ? previousValue : call.result?.subject ?? ''))
      }
      if (typeof call.result?.body === 'string') {
        setBody((previousValue) => (previousValue.trim().length > 0 ? previousValue : call.result?.body ?? ''))
      }
      setBodyFormat('text')
    })().catch((error) => {
      if (!isActive) return
      const message = error instanceof Error
        ? error.message
        : t('messages.errors.forwardPreviewFailed', 'Failed to load forward preview.')
      setSubmitError(message)
      flash(message, 'error')
    })

    return () => {
      isActive = false
    }
  }, [isOpen, messageId, t, variant])

  React.useEffect(() => {
    if (!isOpen || !showAttachmentSection || attachmentPolicyPending || attachmentViewDenied) return
    if (variant !== 'compose' && variant !== 'reply') return
    void loadAttachmentIds().catch(() => null)
  }, [attachmentPolicyPending, attachmentViewDenied, isOpen, loadAttachmentIds, showAttachmentSection, variant])

  React.useEffect(() => {
    if (variant !== 'compose') return
    if (!createableMessageTypes.length) return

    if (lockedType) {
      if (createableMessageTypes.some((item) => item.type === lockedType)) {
        setMessageType(lockedType)
        return
      }
      const defaultType = createableMessageTypes.find((item) => item.type === 'default')
      setMessageType(defaultType?.type ?? createableMessageTypes[0]?.type ?? 'default')
      return
    }

    if (createableMessageTypes.some((item) => item.type === messageType)) return

    const defaultType = createableMessageTypes.find((item) => item.type === 'default')
    setMessageType(defaultType?.type ?? createableMessageTypes[0]?.type ?? 'default')
  }, [createableMessageTypes, lockedType, messageType, variant])

  const previousVisibilityRef = React.useRef<'public' | 'internal'>(visibility)

  React.useEffect(() => {
    const previousVisibility = previousVisibilityRef.current
    previousVisibilityRef.current = visibility
    if (variant !== 'compose') return
    if (visibility !== 'public') {
      if (previousVisibility === 'public') {
        setExternalEmailsError(null)
        setSubmitError(null)
      }
      return
    }
    setSendViaEmail(true)
    setRecipientIds([])
  }, [variant, visibility])

  React.useEffect(() => {
    if (isOpen) return
    recipientRequestSessionRef.current += 1
    recipientSuggestionsCacheRef.current = null
    recipientSuggestionsPromiseRef.current = null
    recipientHydrationAttemptedRef.current = false
  }, [isOpen])

  const resolveRecipientLabel = React.useCallback((id: string) => {
    return recipientMap[id]?.label ?? id
  }, [recipientMap])

  const selectedRecipientOptions = React.useMemo(() => {
    return recipientIds.map((id) => recipientMap[id] ?? { value: id, label: id })
  }, [recipientIds, recipientMap])

  const loadRecipientSuggestions = React.useCallback(async (_query?: string) => {
    const cachedOptions = recipientSuggestionsCacheRef.current
    if (cachedOptions) {
      return cachedOptions
    }
    const inFlight = recipientSuggestionsPromiseRef.current
    if (inFlight) {
      return inFlight
    }

    const requestSession = recipientRequestSessionRef.current
    const requestPromise = (async () => {
      const params = new URLSearchParams()
      params.set('page', '1')
      params.set('pageSize', '100')
      // Scope suggestions to the composer's active organization: a message is stamped with
      // that org and its detail endpoint denies cross-org recipients, so a recipient from
      // another org could never open what they were sent. Exclude deactivated staff accounts
      // so former employees cannot be addressed (#14968).
      params.set('scopeToActiveOrganization', '1')
      params.set('isConfirmed', 'true')
      // Recipient lookup is filtered in TagsInput because incremental auth user search is unreliable.

      const call = await apiCall<{ items?: UserListItem[] }>(
        `/api/auth/users?${params.toString()}`,
        {
          headers: {
            'x-om-forbidden-redirect': '0',
          },
        },
      ).catch(() => null)
      if (!call || !call.ok) {
        return []
      }

      const rawItems = Array.isArray(call.result?.items) ? call.result?.items ?? [] : []
      const options: TagsInputOption[] = []
      for (const item of rawItems) {
        if (!item || typeof item !== 'object') continue
        if (item.isConfirmed === false) continue
        const id = typeof item.id === 'string' ? item.id : ''
        if (!id) continue

        const email = typeof item.email === 'string' && item.email.trim().length ? item.email.trim() : id
        const name = typeof item.name === 'string' && item.name.trim().length ? item.name.trim() : undefined

        options.push({
          value: id,
          label: email,
          description: name,
        })
      }

      if (!isMountedRef.current || recipientRequestSessionRef.current !== requestSession) {
        return options
      }

      if (options.length) {
        setRecipientMap((prev) => {
          const next = { ...prev }
          for (const option of options) {
            next[option.value] = option
          }
          return next
        })
      }

      recipientSuggestionsCacheRef.current = options
      return options
    })().finally(() => {
      if (recipientSuggestionsPromiseRef.current === requestPromise) {
        recipientSuggestionsPromiseRef.current = null
      }
    })

    recipientSuggestionsPromiseRef.current = requestPromise
    return requestPromise
  }, [])

  React.useEffect(() => {
    if (!isOpen) return
    if (variant !== 'compose' && variant !== 'forward') return
    if (variant === 'compose' && visibility === 'public') return
    if (recipientIds.length === 0) return
    if (recipientHydrationAttemptedRef.current) return
    const hasUnresolvedRecipient = recipientIds.some((id) => !recipientMap[id])
    if (!hasUnresolvedRecipient) return
    recipientHydrationAttemptedRef.current = true
    void loadRecipientSuggestions()
  }, [isOpen, loadRecipientSuggestions, recipientIds, recipientMap, variant, visibility])

  const handleCancel = React.useCallback(() => {
    if (submitting) return
    if (!inline) {
      onOpenChange?.(false)
    }
    onCancel?.()
  }, [inline, onCancel, onOpenChange, submitting])

  const resolvedSenderOptions = React.useMemo(() => {
    if (!isComposePublicVisibility) return []
    const available = senderOptions ?? []
    return selectedSender && !available.some((option) => option.id === selectedSender.id)
      ? [...available, selectedSender]
      : available
  }, [isComposePublicVisibility, selectedSender, senderOptions])
  const effectiveSenderChannelId = isComposePublicVisibility ? selectedSender?.id ?? '' : ''

  const composeSendOperation = useComposeSendOperation({
    senderChannelId: effectiveSenderChannelId,
    attachmentRecordId,
    t,
    messageType,
    createableMessageTypes,
    priority,
    visibility,
    externalEmail,
    externalEmails,
    externalEmailInput,
    sendSeparately,
    recipientIds,
    subject,
    body,
    bodyFormat,
    sendViaEmail,
    contextObject,
    defaultValues,
    contextActionOptions,
    normalizedRequiredActionMode,
    shouldShowContextActions,
    contextActionRequired,
    contextActionType,
  })

  const composeDraftOperation = useComposeDraftOperation({
    t,
    senderChannelId: effectiveSenderChannelId,
    messageId,
    messageType,
    priority,
    visibility,
    externalEmail,
    externalEmails,
    externalEmailInput,
    sendSeparately,
    recipientIds,
    subject,
    body,
    bodyFormat,
    sendViaEmail,
    contextObject,
    defaultValues,
    contextActionOptions,
    normalizedRequiredActionMode,
    shouldShowContextActions,
    contextActionRequired,
    contextActionType,
  })

  const replyOperation = useReplySubmitOperation({
    t,
    messageId,
    body,
    bodyFormat,
    replyAll,
    recipientIds,
    sendViaEmail,
    externalEmails,
    externalEmailInput,
    sendSeparately,
  })

  const forwardOperation = useForwardSubmitOperation({
    t,
    messageId,
    recipientIds,
    body,
    includeAttachments,
    sendViaEmail,
  })

  const sendDraftOperation = useSendDraftOperation({
    t,
    senderChannelId: effectiveSenderChannelId,
    messageId: messageId ?? '',
    messageType,
    priority,
    visibility,
    externalEmail,
    externalEmails,
    externalEmailInput,
    sendSeparately,
    recipientIds,
    subject,
    body,
    bodyFormat,
    sendViaEmail,
    contextObject,
    defaultValues,
    contextActionOptions,
    normalizedRequiredActionMode,
    shouldShowContextActions,
    contextActionRequired,
    contextActionType,
  })

  const updateDraftOperation = useUpdateDraftOperation({
    t,
    senderChannelId: effectiveSenderChannelId,
    messageId: messageId ?? '',
    messageType,
    priority,
    visibility,
    externalEmail,
    externalEmails,
    externalEmailInput,
    sendSeparately,
    recipientIds,
    subject,
    body,
    bodyFormat,
    sendViaEmail,
    contextObject,
    defaultValues,
    contextActionOptions,
    normalizedRequiredActionMode,
    shouldShowContextActions,
    contextActionRequired,
    contextActionType,
  })

  const handleSubmit = React.useCallback(async ({ saveAsDraft = false, scheduledAt }: { saveAsDraft?: boolean; scheduledAt?: string } = {}) => {
    if (submitting) return false

    setSubmitError(null)
    setSubmitFieldErrors(null)

    const isExternalEmailsActive =
      (variant === 'compose' && visibility === 'public')
      || (variant === 'reply' && replyAll && (externalEmails.length > 0 || externalEmailInput.trim().length > 0))
    if (isExternalEmailsActive) {
      if (externalEmailInput.trim().length > 0) {
        commitExternalEmailInput()
      } else {
        const resolved = resolveExternalEmailsState(externalEmails, externalEmailInput)
        const fieldError = formatExternalEmailsValidationError(resolved, t)
        setExternalEmailsError(fieldError)
      }
    }

    const isEditingExistingDraft = variant === 'compose' && Boolean(messageId)
    const isComposeDraftSubmit = saveAsDraft && variant === 'compose'
    const operation = isComposeDraftSubmit
      ? (isEditingExistingDraft ? updateDraftOperation : composeDraftOperation)
      : variant === 'compose'
        ? (isEditingExistingDraft ? sendDraftOperation : composeSendOperation)
        : variant === 'reply'
          ? replyOperation
          : forwardOperation

    const validationMessage = operation.validate()
    if (validationMessage) {
      if (isExternalEmailsActive) {
        const resolved = resolveExternalEmailsState(externalEmails, externalEmailInput)
        const fieldError = formatExternalEmailsValidationError(resolved, t)
        if (fieldError) {
          setExternalEmailsError(fieldError)
        } else if (variant === 'compose' && visibility === 'public' && resolved.externalEmails.length === 0) {
          setExternalEmailsError(validationMessage)
        }
      }
      setSubmitError(validationMessage)
      flash(validationMessage, 'error')
      return false
    }

    setSubmitMode(isComposeDraftSubmit ? 'draft' : 'send')
    setSubmitting(true)
    let keepSubmitLock = false
    let shouldReturnFalse = false

    try {
      let nextAttachmentIds = attachmentIds
      const replyWithoutAttachmentAccess = variant === 'reply'
        && !showAttachmentSection
        && attachmentIds.length === 0
        && exposedAttachmentRecordRef.current !== attachmentRecordId
      const composeWithoutAttachmentView = variant === 'compose'
        && (attachmentPolicyPending || attachmentViewDenied)
        && attachmentIds.length === 0
        && exposedAttachmentRecordRef.current !== attachmentRecordId
      if (operation.requiresAttachmentRefresh && !replyWithoutAttachmentAccess && !composeWithoutAttachmentView) {
        try {
          nextAttachmentIds = await loadAttachmentIds()
        } catch (error) {
          const message = error instanceof Error
            ? error.message
            : t('messages.errors.loadAttachmentOptionsFailed', 'Failed to load attachments.')
          setSubmitError(message)
          flash(message, 'error')
          shouldReturnFalse = true
        }
      }

      if (!shouldReturnFalse) {
        const { endpoint, method, payload: operationPayload } = operation.buildRequest({ attachmentIds: nextAttachmentIds })
        const payload = scheduledAt ? { ...operationPayload, scheduledAt } : operationPayload
        // Scheduling keeps the message a draft until release: PATCH must not also ask to send now.
        if (scheduledAt && method === 'PATCH') delete payload.isDraft

        // Editing an existing draft is a PATCH on the message aggregate, so carry
        // the OSS optimistic-lock header to reject a stale overwrite. New
        // compose/reply/forward writes create fresh records and never lock.
        const lockHeaders = isEditingExistingDraft
          ? buildOptimisticLockHeader(expectedUpdatedAt)
          : {}

        const call = await withScopedApiRequestHeaders(lockHeaders, () =>
          apiCall<{ id?: string; deliveryEnqueueStatus?: 'unconfirmed' }>(endpoint, {
            method,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          }),
        )

        if (!call.ok) {
          if (surfaceRecordConflict({ status: call.status, body: call.result }, t)) {
            setSubmitError(
              t('ui.forms.flash.recordModified', 'This record was modified by someone else. Refresh and try again.'),
            )
            // The shared conflict banner renders at page level, so it is hidden
            // behind the compose modal. Close the dialog to reveal it (with its
            // Refresh action); the stale draft must be reloaded anyway (#3260 QA).
            if (!inline) {
              onOpenChange?.(false)
            }
          } else {
            const message = toErrorMessage(call.result) ?? t('messages.errors.sendFailed', 'Failed to send message.')
            setSubmitError(message)
            setSubmitFieldErrors(readFieldErrors(call.result))
            flash(message, 'error')
          }
          shouldReturnFalse = true
        } else {
          const deliveryEnqueueStatus = call.result?.deliveryEnqueueStatus
          if (deliveryEnqueueStatus === 'unconfirmed') {
            flash(t('messages.flash.deliveryUnconfirmed', 'Message saved. Delivery could not be confirmed.'), 'warning')
          } else {
            flash(scheduledAt
              ? t('messages.flash.scheduledInFolder', 'Message scheduled for {date}. You will find it in Messages → Scheduled.', { date: formatDisplayDateTime(scheduledAt) ?? scheduledAt })
              : operation.successMessage, 'success')
          }
          keepSubmitLock = true

          onSuccess?.({
            id: call.result?.id,
            ...(deliveryEnqueueStatus ? { deliveryEnqueueStatus } : {}),
          })

          if (!inline) {
            onOpenChange?.(false)
          }
        }
      }
    } catch (error) {
      const message = error instanceof Error
        ? error.message
        : t('messages.errors.sendFailed', 'Failed to send message.')
      setSubmitError(message)
      flash(message, 'error')
      shouldReturnFalse = true
    } finally {
      if (!keepSubmitLock) {
        setSubmitting(false)
      }
      setSubmitMode('send')
    }

    if (shouldReturnFalse) {
      return false
    }

    if (keepSubmitLock) {
      return await new Promise<boolean>((resolve) => {
        submitLockReleaseRef.current = () => resolve(true)
      })
    }

    return true
  }, [
    attachmentIds,
    attachmentPolicyPending,
    attachmentRecordId,
    attachmentViewDenied,
    commitExternalEmailInput,
    composeDraftOperation,
    composeSendOperation,
    expectedUpdatedAt,
    externalEmailInput,
    externalEmails,
    forwardOperation,
    inline,
    loadAttachmentIds,
    messageId,
    onOpenChange,
    onSuccess,
    replyAll,
    replyOperation,
    sendDraftOperation,
    showAttachmentSection,
    submitting,
    t,
    updateDraftOperation,
    variant,
    visibility,
  ])

  const canSchedule = variant === 'compose' && scheduling?.available === true
  const scheduleMaxDays = scheduling?.maxDays ?? 0

  const handleSchedule = React.useCallback(
    (scheduledAt: string) => handleSubmit({ scheduledAt }),
    [handleSubmit],
  )

  const validateBeforeSchedule = React.useCallback(() => {
    if (variant === 'compose' && visibility === 'public') {
      if (externalEmailInput.trim().length > 0) {
        commitExternalEmailInput()
      }
    }
    const operation = messageId ? sendDraftOperation : composeSendOperation
    const validationMessage = operation.validate()
    if (!validationMessage) return true
    if (variant === 'compose' && visibility === 'public') {
      const resolved = resolveExternalEmailsState(externalEmails, externalEmailInput)
      const fieldError = formatExternalEmailsValidationError(resolved, t)
      if (fieldError) {
        setExternalEmailsError(fieldError)
      } else if (resolved.externalEmails.length === 0) {
        setExternalEmailsError(validationMessage)
      }
    }
    setSubmitError(validationMessage)
    flash(validationMessage, 'error')
    return false
  }, [
    commitExternalEmailInput,
    composeSendOperation,
    externalEmailInput,
    externalEmails,
    messageId,
    sendDraftOperation,
    t,
    variant,
    visibility,
  ])

  const handleSaveDraft = React.useCallback(() => {
    if (variant !== 'compose') return
    void handleSubmit({ saveAsDraft: true })
  }, [handleSubmit, variant])

  const handleBack = React.useCallback(() => {
    if (submitting) return
    handleCancel()
  }, [handleCancel, submitting])

  const handleDialogOpenChange = React.useCallback((nextOpen: boolean) => {
    if (nextOpen) {
      onOpenChange?.(true)
      return
    }
    void handleBack()
  }, [handleBack, onOpenChange])

  const handleKeyDown = React.useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault()
      void handleSubmit()
      return
    }

    if (event.key === 'Escape') {
      if (event.defaultPrevented) return
      if (event.target instanceof Node && !event.currentTarget.contains(event.target)) return
      event.preventDefault()
      handleCancel()
    }
  }, [handleCancel, handleSubmit])

  const composerTitle = variant === 'reply'
    ? t('messages.reply', 'Reply')
    : variant === 'forward'
      ? t('messages.forward', 'Forward')
      : t('messages.compose', 'Compose message')

  const submitLabel = submitting
    ? submitMode === 'draft'
      ? t('messages.savingDraft', 'Saving draft...')
      : t('messages.sending', 'Sending...')
    : variant === 'reply'
      ? t('messages.reply', 'Reply')
      : variant === 'forward'
        ? t('messages.forward', 'Forward')
        : t('messages.send', 'Send')

  return {
    t,
    variant,
    messageId,
    open,
    inline,
    contextPreview,
    isOpen,
    messageTypes,
    createableMessageTypes,
    normalizedRequiredActionMode,
    contextActionOptions,
    shouldShowContextActions,
    isComposePublicVisibility,
    attachmentEntityId,
    attachmentRecordId,
    showAttachmentSection,
    canManageAttachments,
    attachmentUploadDenied,
    attachmentViewDenied,
    attachmentsModuleEnabled,
    recipientIds,
    setRecipientIds,
    messageType,
    setMessageType,
    subject,
    setSubject,
    body,
    setBody,
    bodyFormat,
    setBodyFormat,
    priority,
    setPriority,
    visibility,
    setVisibility,
    externalEmail,
    setExternalEmail,
    externalEmails,
    setExternalEmails,
    externalEmailInput,
    setExternalEmailInput,
    externalEmailsError,
    hasReplyAllExternalAudience: replyAllSource !== null,
    commitExternalEmailInput,
    removeExternalEmail,
    sendSeparately,
    setSendSeparately,
    senderOptions: resolvedSenderOptions,
    senderChannelId: effectiveSenderChannelId,
    setSenderChannelId,
    sendViaEmail,
    setSendViaEmail,
    contextActionRequired,
    setContextActionRequired,
    contextActionType,
    setContextActionType,
    replyAll,
    setReplyAll,
    includeAttachments,
    setIncludeAttachments,
    submitting,
    submitMode,
    submitError,
    submitFieldErrors,
    composerTitle,
    submitLabel,
    selectedRecipientOptions,
    resolveRecipientLabel,
    loadRecipientSuggestions,
    loadAttachmentIds,
    handleSaveDraft,
    handleBack,
    handleSubmit,
    canSchedule,
    scheduleMaxDays,
    handleSchedule,
    validateBeforeSchedule,
    handleDialogOpenChange,
    handleKeyDown,
  }
}
