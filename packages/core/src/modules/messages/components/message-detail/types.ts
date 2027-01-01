import type {
  MessageActionsProps,
  MessageContentProps,
  ObjectPreviewData,
} from '@open-mercato/shared/modules/messages/types'
import type { ResolvedMessageAction } from '../../lib/actions'

export type MessageDetailRecipient = {
  userId: string
  email?: string | null
  name?: string | null
  type: 'to' | 'cc' | 'bcc'
  status: string
  readAt?: string | null
}

export type MessageDetailObject = {
  id: string
  entityModule: string
  entityType: string
  entityId: string
  actionRequired: boolean
  actionType?: string | null
  actionLabel?: string | null
  snapshot?: Record<string, unknown> | null
  preview?: ObjectPreviewData | null
}

export type MessageAttachment = {
  id: string
  fileName: string
  fileSize: number
  mimeType: string
  url: string
}

export type MessageAction = {
  id: string
  source?: ResolvedMessageAction['source']
  label: string
  labelKey?: string
  variant?: 'default' | 'secondary' | 'destructive' | 'outline' | 'ghost'
  icon?: string
  commandId?: string
  href?: string
  isTerminal?: boolean
  confirmRequired?: boolean
  confirmMessage?: string
}

export type MessageDetailExternalParticipant = {
  id: string
  role: 'to' | 'cc' | 'bcc'
  email: string
  name: string | null
  deliveryStatus: 'pending' | 'sent' | 'failed' | null
  deliveryError: string | null
  sentAt: string | null
}

export type MessageDetail = {
  id: string
  updatedAt?: string | null
  type: string
  isDraft: boolean
  status?: 'draft' | 'sent' | 'scheduled' | 'releasing'
  scheduledAt?: string | null
  senderChannelId?: string | null
  canEditDraft: boolean
  canArchive: boolean
  isArchived: boolean
  visibility?: 'public' | 'internal' | null
  sourceEntityType?: string | null
  sourceEntityId?: string | null
  externalEmail?: string | null
  externalName?: string | null
  emailSendSeparately?: boolean
  canResendFailed?: boolean
  externalParticipants?: MessageDetailExternalParticipant[]
  typeDefinition: {
    labelKey: string
    icon: string
    color?: string | null
    allowReply: boolean
    allowForward: boolean
    ui?: {
      listItemComponent?: string | null
      contentComponent?: string | null
      actionsComponent?: string | null
    } | null
  }
  threadId?: string | null
  parentMessageId?: string | null
  senderUserId: string
  senderName?: string | null
  senderEmail?: string | null
  subject: string
  body: string
  bodyFormat: 'text' | 'markdown'
  priority: string
  sentAt?: string | null
  actionData?: {
    actions: MessageAction[]
    primaryActionId?: string
    expiresAt?: string
  } | null
  actionTaken?: string | null
  actionTakenAt?: string | null
  actionTakenByUserId?: string | null
  recipients: MessageDetailRecipient[]
  objects: MessageDetailObject[]
  thread: Array<{
    id: string
    senderUserId: string
    senderName?: string | null
    senderEmail?: string | null
    externalName?: string | null
    externalEmail?: string | null
    sourceEntityType?: string | null
    body: string
    bodyFormat?: 'text' | 'markdown'
    sentAt?: string | null
    objects?: MessageDetailObject[]
  }>
  isRead: boolean
  conversationArchived?: boolean
  conversationAllUnread?: boolean
}

export type ActionResult = {
  ok?: boolean
  actionId?: string
  result?: Record<string, unknown>
}

export type MessageDetailDeletion = {
  queriesEnabled: () => boolean
  getRefreshSignal: () => AbortSignal
  runDelete: (operation: () => Promise<boolean>) => Promise<boolean>
}

export type PendingActionConfirmation = {
  action: MessageAction
  payload?: Record<string, unknown>
}

export type DetailContentProps = MessageContentProps
export type ExecuteActionById = MessageActionsProps['onExecuteAction']
