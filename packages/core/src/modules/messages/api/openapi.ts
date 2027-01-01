import { z } from 'zod'
import {
  attachmentIdsPayloadSchema,
  composeMessageRequestSchema,
  composeMessageSchema,
  executeActionSchema,
  forwardMessageSchema,
  listMessagesSchema,
  messageObjectTypesQuerySchema,
  messageActionDataResponseSchema,
  messageActionDataSchema,
  messageActionSchema,
  messageObjectSchema,
  messageRecipientSchema,
  replyMessageSchema,
  unlinkAttachmentPayloadSchema,
  updateDraftSchema,
} from '../data/validators'

export const messageAttachmentSchema = z.object({
  id: z.string().uuid(),
  fileName: z.string(),
  fileSize: z.number(),
  mimeType: z.string(),
  url: z.string(),
})

export const messageListItemSchema = z.object({
  id: z.string().uuid(),
  type: z.string(),
  visibility: z.enum(['public', 'internal']).nullable().optional(),
  sourceEntityType: z.string().nullable().optional(),
  sourceEntityId: z.string().uuid().nullable().optional(),
  externalEmail: z.string().nullable().optional(),
  externalName: z.string().nullable().optional(),
  subject: z.string(),
  bodyPreview: z.string(),
  senderUserId: z.string().uuid(),
  senderName: z.string().nullable().optional(),
  senderEmail: z.string().nullable().optional(),
  priority: z.string(),
  status: z.string(),
  hasObjects: z.boolean(),
  objectCount: z.number(),
  hasAttachments: z.boolean(),
  attachmentCount: z.number(),
  recipientCount: z.number(),
  recipientSummary: z.object({ labels: z.array(z.string()), total: z.number() }).nullable().optional(),
  hasActions: z.boolean(),
  actionTaken: z.string().nullable().optional(),
  sentAt: z.string().nullable().optional(),
  scheduledAt: z.string().nullable().optional(),
  readAt: z.string().nullable().optional(),
  threadId: z.string().uuid().nullable().optional(),
})

export const enrichmentMetaSchema = z.object({
  enrichedBy: z.array(z.string()),
  enricherErrors: z.array(z.string()).optional(),
})

export const messageThreadItemSchema = z.object({
  id: z.string().uuid(),
  senderUserId: z.string().uuid(),
  senderName: z.string().nullable().optional(),
  senderEmail: z.string().nullable().optional(),
  externalName: z.string().nullable().optional(),
  externalEmail: z.string().nullable().optional(),
  sourceEntityType: z.string().nullable().optional(),
  body: z.string(),
  bodyFormat: z.enum(['text', 'markdown']).optional(),
  sentAt: z.string().nullable().optional(),
})

export const messageExternalParticipantSchema = z.object({
  id: z.string().uuid(),
  role: z.enum(['to', 'cc', 'bcc']),
  email: z.string(),
  name: z.string().nullable(),
  deliveryStatus: z.enum(['pending', 'sent', 'failed']).nullable(),
  deliveryError: z.string().nullable(),
  sentAt: z.string().nullable(),
})

export const messageDetailResponseSchema = z.object({
  id: z.string().uuid(),
  updatedAt: z.string().nullable().optional(),
  type: z.string(),
  isDraft: z.boolean(),
  status: z.enum(['draft', 'sent', 'scheduled']).optional(),
  scheduledAt: z.string().nullable().optional(),
  senderChannelId: z.string().uuid().nullable().optional(),
  canEditDraft: z.boolean(),
  canArchive: z.boolean(),
  isArchived: z.boolean(),
  visibility: z.enum(['public', 'internal']).nullable().optional(),
  sourceEntityType: z.string().nullable().optional(),
  sourceEntityId: z.string().uuid().nullable().optional(),
  externalEmail: z.string().nullable().optional(),
  externalName: z.string().nullable().optional(),
  emailSendSeparately: z.boolean().optional(),
  canResendFailed: z.boolean().optional(),
  externalParticipants: z.array(messageExternalParticipantSchema).optional(),
  typeDefinition: z.object({
    labelKey: z.string(),
    icon: z.string(),
    color: z.string().optional().nullable(),
    allowReply: z.boolean(),
    allowForward: z.boolean(),
    ui: z.object({
      listItemComponent: z.string().nullable().optional(),
      contentComponent: z.string().nullable().optional(),
      actionsComponent: z.string().nullable().optional(),
    }).nullable().optional(),
  }),
  threadId: z.string().uuid().nullable().optional(),
  parentMessageId: z.string().uuid().nullable().optional(),
  senderUserId: z.string().uuid(),
  senderName: z.string().nullable().optional(),
  senderEmail: z.string().nullable().optional(),
  subject: z.string(),
  body: z.string(),
  bodyFormat: z.enum(['text', 'markdown']),
  priority: z.string(),
  sentAt: z.string().nullable().optional(),
  actionData: messageActionDataResponseSchema.optional().nullable(),
  actionTaken: z.string().nullable().optional(),
  actionTakenAt: z.string().nullable().optional(),
  actionTakenByUserId: z.string().uuid().nullable().optional(),
  recipients: z.array(z.object({
    userId: z.string().uuid(),
    email: z.string().nullable().optional(),
    name: z.string().nullable().optional(),
    type: z.enum(['to', 'cc', 'bcc']),
    status: z.string(),
    readAt: z.string().nullable().optional(),
  })),
  objects: z.array(z.object({
    id: z.string().uuid(),
    entityModule: z.string(),
    entityType: z.string(),
    entityId: z.string().uuid(),
    actionRequired: z.boolean(),
    actionType: z.string().nullable().optional(),
    actionLabel: z.string().nullable().optional(),
    snapshot: z.record(z.string(), z.unknown()).nullable().optional(),
    preview: z.object({
      title: z.string(),
      subtitle: z.string().optional(),
      status: z.string().optional(),
      statusColor: z.string().optional(),
      metadata: z.record(z.string(), z.string()).optional(),
    }).nullable().optional(),
  })),
  thread: z.array(messageThreadItemSchema),
  isRead: z.boolean(),
  conversationArchived: z.boolean(),
  conversationAllUnread: z.boolean(),
  _channel: z.record(z.string(), z.unknown()).nullable().optional(),
  _channelPayload: z.record(z.string(), z.unknown()).nullable().optional(),
  _channelContact: z.record(z.string(), z.unknown()).nullable().optional(),
  _reactions: z.array(z.record(z.string(), z.unknown())).optional(),
  _meta: enrichmentMetaSchema.optional(),
})
  // The detail route runs response enrichers for `messages.message`, so any
  // module registering one may contribute further `_`-prefixed keys. Without
  // this the generator emits `additionalProperties: false` and the published
  // spec forbids the very fields the route returns.
  .passthrough()

export const messageTokenDetailResponseSchema = z.object({
  id: z.string().uuid(),
  type: z.string(),
  subject: z.string(),
  body: z.string(),
  bodyFormat: z.enum(['text', 'markdown']),
  priority: z.enum(['low', 'normal', 'high', 'urgent']),
  senderUserId: z.string().uuid(),
  sentAt: z.string().nullable().optional(),
  actionData: messageActionDataResponseSchema.optional().nullable(),
  actionTaken: z.string().nullable().optional(),
  actionTakenAt: z.string().nullable().optional(),
  actionTakenByUserId: z.string().uuid().nullable().optional(),
  objects: z.array(z.object({
    id: z.string().uuid(),
    entityModule: z.string(),
    entityType: z.string(),
    entityId: z.string().uuid(),
    actionRequired: z.boolean(),
    actionType: z.string().nullable().optional(),
    actionLabel: z.string().nullable().optional(),
    snapshot: z.record(z.string(), z.unknown()).nullable().optional(),
  })),
  requiresAuth: z.boolean(),
  recipientUserId: z.string().uuid(),
})

export const messageTokenPreflightResponseSchema = z.object({
  requiresAuth: z.literal(true),
})

export const messageTokenResponseSchema = z.union([
  messageTokenDetailResponseSchema,
  messageTokenPreflightResponseSchema,
])

export const unreadCountResponseSchema = z.object({
  unreadCount: z.number(),
})

export const messageConfirmationResponseSchema = z.object({
  messageId: z.string().uuid(),
  confirmed: z.boolean(),
  confirmedAt: z.string().nullable(),
  confirmedByUserId: z.string().uuid().nullable(),
})

export const actionResultResponseSchema = z.object({
  ok: z.boolean(),
  actionId: z.string(),
  result: z.record(z.string(), z.unknown()).optional(),
})

export const forwardResponseSchema = z.object({
  id: z.string().uuid(),
})

export const forwardPreviewResponseSchema = z.object({
  subject: z.string(),
  body: z.string(),
})

export const conversationMutationResponseSchema = z.object({
  ok: z.boolean(),
  affectedCount: z.number().int().min(0),
})

export const composeResponseSchema = z.object({
  id: z.string().uuid(),
  threadId: z.string().uuid().nullable().optional(),
  deliveryEnqueueStatus: z.literal('unconfirmed').optional(),
})

export const messageAttachmentResponseSchema = z.object({
  attachments: z.array(messageAttachmentSchema),
})

export const okResponseSchema = z.object({
  ok: z.boolean(),
  id: z.string().uuid().optional(),
  message: z.string().optional(),
})

const validationIssueSchema = z.object({
  code: z.string(),
  message: z.string(),
  path: z.array(z.union([z.string(), z.number()])),
}).catchall(z.unknown())

export const errorResponseSchema = z.object({
  code: z.string().optional(),
  error: z.string(),
  details: z.array(validationIssueSchema).optional(),
  fieldErrors: z.record(z.string(), z.string()).optional(),
})

export const messageTypeResponseItemSchema = z.object({
  type: z.string(),
  module: z.string(),
  labelKey: z.string(),
  icon: z.string(),
  color: z.string().nullable().optional(),
  allowReply: z.boolean(),
  allowForward: z.boolean(),
  actionsExpireAfterHours: z.number().int().nullable().optional(),
  ui: z.object({
    listItemComponent: z.string().nullable().optional(),
    contentComponent: z.string().nullable().optional(),
    actionsComponent: z.string().nullable().optional(),
  }).nullable().optional(),
})

export const messageTypeListResponseSchema = z.object({
  items: z.array(messageTypeResponseItemSchema),
})

export const messageObjectTypeActionResponseSchema = z.object({
  id: z.string(),
  labelKey: z.string(),
  variant: z.enum(['default', 'secondary', 'destructive', 'outline']).optional(),
  icon: z.string().optional(),
  commandId: z.string().optional(),
  href: z.string().optional(),
  isTerminal: z.boolean().optional(),
  confirmRequired: z.boolean().optional(),
  confirmMessage: z.string().optional(),
})

export const messageObjectTypeResponseItemSchema = z.object({
  module: z.string(),
  entityType: z.string(),
  labelKey: z.string(),
  icon: z.string(),
  actions: z.array(messageObjectTypeActionResponseSchema),
})

export const messageObjectTypeListResponseSchema = z.object({
  items: z.array(messageObjectTypeResponseItemSchema),
})

export {
  messageActionDataSchema,
  messageActionSchema,
  messageObjectSchema,
  messageRecipientSchema,
  composeMessageSchema,
  composeMessageRequestSchema,
  listMessagesSchema,
  forwardMessageSchema,
  replyMessageSchema,
  updateDraftSchema,
  executeActionSchema,
  messageObjectTypesQuerySchema,
  attachmentIdsPayloadSchema,
  unlinkAttachmentPayloadSchema,
}
