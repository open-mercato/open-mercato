import { OptionalProps } from '@mikro-orm/core'
import { Entity, Index, ManyToOne, PrimaryKey, Property, Unique } from '@mikro-orm/decorators/legacy'

export type MessageStatus = 'draft' | 'sent' | 'scheduled' | 'releasing'
export type MessagePriority = 'low' | 'normal' | 'high' | 'urgent'
export type MessageBodyFormat = 'text' | 'markdown'
export type EmailDeliveryRoute = 'system' | 'send_as_user'

export type MessageAction = {
  id: string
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

export type MessageActionData = {
  actions: MessageAction[]
  primaryActionId?: string
  expiresAt?: string
}

@Entity({ tableName: 'messages' })
@Index({ name: 'messages_sender_idx', properties: ['senderUserId', 'sentAt'] })
@Index({ name: 'messages_thread_idx', properties: ['threadId'] })
@Index({ name: 'messages_type_idx', properties: ['type', 'tenantId'] })
@Index({ name: 'messages_tenant_idx', properties: ['tenantId', 'organizationId'] })
@Index({ name: 'messages_external_email_hash_idx', properties: ['externalEmailHash'] })
@Index({
  name: 'messages_scheduled_release_idx',
  expression:
    'create index "messages_scheduled_release_idx" on "messages" ("tenant_id", "organization_id", "scheduled_at") where "status" = \'scheduled\'',
})
@Index({
  name: 'messages_releasing_lease_idx',
  expression:
    'create index "messages_releasing_lease_idx" on "messages" ("tenant_id", "organization_id", "updated_at") where "status" = \'releasing\'',
})
@Index({
  name: 'messages_idempotency_key_uq',
  expression:
    'create unique index "messages_idempotency_key_uq" on "messages" ("tenant_id", "idempotency_key") where "idempotency_key" is not null',
})
export class Message {
  [OptionalProps]?: 'type' | 'status' | 'priority' | 'bodyFormat' | 'isDraft' | 'emailSendSeparately' | 'scheduledReleaseAttempts' | 'createdAt' | 'updatedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'type', type: 'text' })
  type: string = 'default'

  @Property({ name: 'thread_id', type: 'uuid', nullable: true })
  threadId?: string | null

  @Property({ name: 'parent_message_id', type: 'uuid', nullable: true })
  parentMessageId?: string | null

  @Property({ name: 'sender_user_id', type: 'uuid' })
  senderUserId!: string

  @Property({ name: 'subject', type: 'text' })
  subject!: string

  @Property({ name: 'body', type: 'text' })
  body!: string

  @Property({ name: 'body_format', type: 'text' })
  bodyFormat: MessageBodyFormat = 'text'

  @Property({ name: 'priority', type: 'text' })
  priority: MessagePriority = 'normal'

  @Property({ name: 'status', type: 'text' })
  status: MessageStatus = 'draft'

  @Property({ name: 'is_draft', type: 'boolean' })
  isDraft: boolean = true

  @Property({ name: 'sent_at', type: Date, nullable: true })
  sentAt?: Date | null

  @Property({ name: 'action_data', type: 'json', nullable: true })
  actionData?: MessageActionData | null

  @Property({ name: 'action_result', type: 'json', nullable: true })
  actionResult?: Record<string, unknown> | null

  @Property({ name: 'action_taken', type: 'text', nullable: true })
  actionTaken?: string | null

  @Property({ name: 'action_taken_by_user_id', type: 'uuid', nullable: true })
  actionTakenByUserId?: string | null

  @Property({ name: 'action_taken_at', type: Date, nullable: true })
  actionTakenAt?: Date | null

  @Property({ name: 'send_via_email', type: 'boolean', default: false })
  sendViaEmail: boolean = false

  @Property({ name: 'email_send_separately', type: 'boolean', default: false })
  emailSendSeparately: boolean = false

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'organization_id', type: 'uuid', nullable: true })
  organizationId?: string | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onUpdate: () => new Date() })
  updatedAt: Date = new Date()

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt?: Date | null

  @Property({ name: 'visibility', type: 'text', nullable: true })
  visibility?: 'public' | 'internal' | null

  @Property({ name: 'source_entity_type', type: 'text', nullable: true })
  sourceEntityType?: string | null

  @Property({ name: 'source_entity_id', type: 'uuid', nullable: true })
  sourceEntityId?: string | null

  @Property({ name: 'external_email', type: 'text', nullable: true })
  externalEmail?: string | null

  @Property({ name: 'external_email_hash', type: 'text', nullable: true })
  externalEmailHash?: string | null

  // Stable per-source idempotency key (inbound email = channel + provider
  // message id). Lets a retried `compose` return the message created by the
  // first attempt instead of duplicating it. Partial-unique per tenant.
  @Property({ name: 'idempotency_key', type: 'text', nullable: true })
  idempotencyKey?: string | null

  @Property({ name: 'external_name', type: 'text', nullable: true })
  externalName?: string | null

  @Property({ name: 'external_email_sent_at', type: Date, nullable: true })
  externalEmailSentAt?: Date | null

  @Property({ name: 'external_email_failed_at', type: Date, nullable: true })
  externalEmailFailedAt?: Date | null

  @Property({ name: 'external_email_error', type: 'text', nullable: true })
  externalEmailError?: string | null

  @Property({ name: 'scheduled_at', type: Date, nullable: true })
  scheduledAt?: Date | null

  @Property({ name: 'scheduled_release_attempts', type: 'int', default: 0 })
  scheduledReleaseAttempts: number = 0

  @Property({ name: 'sender_channel_id', type: 'uuid', nullable: true })
  senderChannelId?: string | null

  @Property({ name: 'sender_delivery_options', type: 'json', nullable: true })
  senderDeliveryOptions?: { channelMetadata?: Record<string, unknown>; inReplyTo?: string | null; references?: string[] } | null

  @Property({ name: 'email_delivery_route', type: 'text', nullable: true })
  emailDeliveryRoute?: EmailDeliveryRoute | null
}

@Entity({ tableName: 'message_external_recipient_days' })
@Unique({
  name: 'message_external_recipient_days_unique',
  properties: ['tenantId', 'utcDay', 'recipientHash'],
})
export class MessageExternalRecipientDay {
  [OptionalProps]?: 'createdAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'utc_day', type: 'text' })
  utcDay!: string

  @Property({ name: 'recipient_hash', type: 'text' })
  recipientHash!: string

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()
}

@Entity({ tableName: 'message_external_email_windows' })
@Unique({
  name: 'message_external_email_windows_unique',
  properties: ['scope', 'tenantId', 'subjectId', 'windowStart'],
})
export class MessageExternalEmailWindow {
  [OptionalProps]?: 'count' | 'createdAt' | 'updatedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'scope', type: 'text' })
  scope!: 'user' | 'tenant'

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'subject_id', type: 'uuid' })
  subjectId!: string

  @Property({ name: 'window_start', type: 'int' })
  windowStart!: number

  @Property({ name: 'count', type: 'int', default: 0 })
  count: number = 0

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onCreate: () => new Date(), onUpdate: () => new Date() })
  updatedAt: Date = new Date()
}

export type RecipientType = 'to' | 'cc' | 'bcc'
export type RecipientStatus = 'unread' | 'read' | 'archived' | 'deleted'

@Entity({ tableName: 'message_channel_inbox_states' })
@Index({ name: 'message_channel_inbox_states_archive_idx', properties: ['tenantId', 'organizationId', 'recipientUserId', 'archivedAt'] })
@Unique({ name: 'message_channel_inbox_states_message_user_unique', properties: ['messageId', 'recipientUserId'] })
export class MessageChannelInboxState {
  [OptionalProps]?: 'updatedAt' | 'status' | 'createdAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'organization_id', type: 'uuid', nullable: true })
  organizationId!: string | null

  @Property({ name: 'message_id', type: 'uuid' })
  messageId!: string

  @Property({ name: 'recipient_user_id', type: 'uuid' })
  recipientUserId!: string

  @Property({ name: 'status', type: 'text' })
  status: RecipientStatus = 'unread'

  @Property({ name: 'read_at', type: Date, nullable: true })
  readAt?: Date | null

  @Property({ name: 'archived_at', type: Date, nullable: true })
  archivedAt?: Date | null

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt?: Date | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onUpdate: () => new Date() })
  updatedAt: Date = new Date()
}

@Entity({ tableName: 'message_recipients' })
@Index({ name: 'message_recipients_user_idx', properties: ['recipientUserId', 'status'] })
@Index({ name: 'message_recipients_message_idx', properties: ['messageId'] })
@Unique({ name: 'message_recipients_message_user_unique', properties: ['messageId', 'recipientUserId'] })
export class MessageRecipient {
  [OptionalProps]?: 'recipientType' | 'status' | 'createdAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'message_id', type: 'uuid' })
  messageId!: string

  @Property({ name: 'recipient_user_id', type: 'uuid' })
  recipientUserId!: string

  @Property({ name: 'recipient_type', type: 'text' })
  recipientType: RecipientType = 'to'

  @Property({ name: 'status', type: 'text' })
  status: RecipientStatus = 'unread'

  @Property({ name: 'read_at', type: Date, nullable: true })
  readAt?: Date | null

  @Property({ name: 'archived_at', type: Date, nullable: true })
  archivedAt?: Date | null

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt?: Date | null

  @Property({ name: 'email_claimed_at', type: Date, nullable: true })
  emailClaimedAt?: Date | null

  @Property({ name: 'email_sent_at', type: Date, nullable: true })
  emailSentAt?: Date | null

  @Property({ name: 'email_delivered_at', type: Date, nullable: true })
  emailDeliveredAt?: Date | null

  @Property({ name: 'email_opened_at', type: Date, nullable: true })
  emailOpenedAt?: Date | null

  @Property({ name: 'email_failed_at', type: Date, nullable: true })
  emailFailedAt?: Date | null

  @Property({ name: 'email_error', type: 'text', nullable: true })
  emailError?: string | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()
}

@Entity({ tableName: 'message_objects' })
@Index({ name: 'message_objects_message_idx', properties: ['messageId'] })
@Index({ name: 'message_objects_entity_idx', properties: ['entityType', 'entityId'] })
export class MessageObject {
  [OptionalProps]?: 'actionRequired' | 'createdAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'message_id', type: 'uuid' })
  messageId!: string

  @Property({ name: 'entity_module', type: 'text' })
  entityModule!: string

  @Property({ name: 'entity_type', type: 'text' })
  entityType!: string

  @Property({ name: 'entity_id', type: 'uuid' })
  entityId!: string

  @Property({ name: 'action_required', type: 'boolean' })
  actionRequired: boolean = false

  @Property({ name: 'action_type', type: 'text', nullable: true })
  actionType?: string | null

  @Property({ name: 'action_label', type: 'text', nullable: true })
  actionLabel?: string | null

  @Property({ name: 'entity_snapshot', type: 'json', nullable: true })
  entitySnapshot?: Record<string, unknown> | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()
}

@Entity({ tableName: 'message_access_tokens' })
@Index({ name: 'message_access_tokens_token_idx', properties: ['token'] })
@Index({ name: 'message_access_tokens_message_idx', properties: ['messageId'] })
@Index({ name: 'message_access_tokens_expires_at_idx', properties: ['expiresAt'] })
export class MessageAccessToken {
  [OptionalProps]?: 'createdAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'message_id', type: 'uuid' })
  messageId!: string

  @Property({ name: 'recipient_user_id', type: 'uuid' })
  recipientUserId!: string

  @Property({ name: 'token', type: 'text', unique: true })
  token!: string

  @Property({ name: 'expires_at', type: Date })
  expiresAt!: Date

  @Property({ name: 'used_at', type: Date, nullable: true })
  usedAt?: Date | null

  @Property({ name: 'use_count', type: 'int', default: 0 })
  useCount: number = 0

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()
}

@Entity({ tableName: 'message_confirmations' })
@Index({ name: 'message_confirmations_message_idx', properties: ['messageId'] })
@Index({ name: 'message_confirmations_scope_idx', properties: ['tenantId', 'organizationId'] })
@Unique({ name: 'message_confirmations_message_unique', properties: ['messageId'] })
export class MessageConfirmation {
  [OptionalProps]?: 'confirmed' | 'createdAt' | 'updatedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'message_id', type: 'uuid' })
  messageId!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'organization_id', type: 'uuid', nullable: true })
  organizationId?: string | null

  @Property({ name: 'confirmed', type: 'boolean' })
  confirmed: boolean = true

  @Property({ name: 'confirmed_by_user_id', type: 'uuid', nullable: true })
  confirmedByUserId?: string | null

  @Property({ name: 'confirmed_at', type: Date, nullable: true })
  confirmedAt?: Date | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onUpdate: () => new Date() })
  updatedAt: Date = new Date()
}

export type ExternalParticipantRole = 'to' | 'cc' | 'bcc'
export type ExternalParticipantDeliveryStatus = 'pending' | 'sent' | 'failed'

@Entity({ tableName: 'message_external_participants' })
@Index({ name: 'message_external_participants_message_idx', properties: ['messageId'] })
@Index({ name: 'message_external_participants_email_hash_idx', properties: ['tenantId', 'organizationId', 'emailHash'] })
@Index({
  name: 'message_external_participants_pending_idx',
  expression:
    'create index "message_external_participants_pending_idx" on "message_external_participants" ("next_attempt_at") where "delivery_status" = \'pending\'',
})
@Unique({ name: 'message_external_participants_message_role_email_unique', properties: ['messageId', 'role', 'emailHash'] })
export class MessageExternalParticipant {
  [OptionalProps]?: 'createdAt' | 'updatedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @ManyToOne(() => Message, { fieldName: 'message_id', mapToPk: true, deleteRule: 'cascade' })
  messageId!: string

  @Property({ name: 'role', type: 'text' })
  role!: ExternalParticipantRole

  @Property({ name: 'email', type: 'text' })
  email!: string

  @Property({ name: 'email_hash', type: 'text' })
  emailHash!: string

  @Property({ name: 'name', type: 'text', nullable: true })
  name?: string | null

  @Property({ name: 'delivery_status', type: 'text', nullable: true })
  deliveryStatus?: ExternalParticipantDeliveryStatus | null

  @Property({ name: 'delivery_error', type: 'text', nullable: true })
  deliveryError?: string | null

  @Property({ name: 'next_attempt_at', type: Date, nullable: true })
  nextAttemptAt?: Date | null

  @Property({ name: 'sent_at', type: Date, nullable: true })
  sentAt?: Date | null

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'organization_id', type: 'uuid', nullable: true })
  organizationId?: string | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onUpdate: () => new Date() })
  updatedAt: Date = new Date()
}

const messageEntities = [
  Message,
  MessageChannelInboxState,
  MessageRecipient,
  MessageObject,
  MessageAccessToken,
  MessageConfirmation,
  MessageExternalRecipientDay,
  MessageExternalEmailWindow,
  MessageExternalParticipant,
]

export default messageEntities
