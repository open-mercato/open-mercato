import { OptionalProps } from '@mikro-orm/core'
import { Entity, Index, PrimaryKey, Property } from '@mikro-orm/decorators/legacy'

export type TeamsUserLinkStatus = 'pending' | 'active' | 'blocked' | 'uninstalled'
export type TeamsDeliveryStatus = 'pending' | 'sending' | 'sent' | 'failed' | 'expired' | 'skipped'

@Entity({ tableName: 'channel_teams_user_links' })
@Index({
  name: 'channel_teams_user_links_tenant_aad_unique',
  expression:
    'create unique index "channel_teams_user_links_tenant_aad_unique" on "channel_teams_user_links" ("tenant_id", "aad_object_id") where "deleted_at" is null',
})
@Index({
  name: 'channel_teams_user_links_tenant_user_unique',
  expression:
    'create unique index "channel_teams_user_links_tenant_user_unique" on "channel_teams_user_links" ("tenant_id", "user_id") where "deleted_at" is null and "user_id" is not null',
})
@Index({ name: 'channel_teams_user_links_code_digest_idx', properties: ['linkTokenHash'] })
export class TeamsUserLink {
  [OptionalProps]?:
    | 'userId'
    | 'status'
    | 'displayName'
    | 'linkTokenHash'
    | 'linkTokenExpiresAt'
    | 'lastError'
    | 'linkedAt'
    | 'createdAt'
    | 'updatedAt'
    | 'deletedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'user_id', type: 'uuid', nullable: true })
  userId?: string | null

  @Property({ name: 'status', type: 'text', default: 'pending' })
  status: TeamsUserLinkStatus = 'pending'

  @Property({ name: 'teams_tenant_id', type: 'text' })
  teamsTenantId!: string

  @Property({ name: 'aad_object_id', type: 'text' })
  aadObjectId!: string

  @Property({ name: 'teams_user_id', type: 'text' })
  teamsUserId!: string

  @Property({ name: 'conversation_id', type: 'text' })
  conversationId!: string

  @Property({ name: 'service_url', type: 'text' })
  serviceUrl!: string

  @Property({ name: 'display_name', type: 'text', nullable: true })
  displayName?: string | null

  @Property({ name: 'link_code_digest', type: 'text', nullable: true })
  linkTokenHash?: string | null

  @Property({ name: 'link_code_expires_at', type: Date, nullable: true })
  linkTokenExpiresAt?: Date | null

  @Property({ name: 'last_error', type: 'text', nullable: true })
  lastError?: string | null

  @Property({ name: 'linked_at', type: Date, nullable: true })
  linkedAt?: Date | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onCreate: () => new Date(), onUpdate: () => new Date() })
  updatedAt: Date = new Date()

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt?: Date | null
}

/**
 * Delivery log for one Teams notification attempt. Stores no card payload: the worker rebuilds the
 * card from the notification. Server-driven status transitions, so exempt from optimistic locking.
 */
@Entity({ tableName: 'channel_teams_notification_deliveries' })
@Index({ name: 'channel_teams_notification_deliveries_tenant_status_idx', properties: ['tenantId', 'status', 'createdAt'] })
@Index({ name: 'channel_teams_notification_deliveries_notification_idx', properties: ['notificationId'] })
export class TeamsNotificationDelivery {
  [OptionalProps]?:
    | 'status'
    | 'attempts'
    | 'lastError'
    | 'nextRetryAt'
    | 'sentAt'
    | 'activityId'
    | 'createdAt'
    | 'updatedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'notification_id', type: 'uuid' })
  notificationId!: string

  @Property({ name: 'notification_type_id', type: 'text' })
  notificationTypeId!: string

  @Property({ name: 'user_id', type: 'uuid' })
  userId!: string

  @Property({ name: 'link_id', type: 'uuid' })
  linkId!: string

  @Property({ name: 'status', type: 'text', default: 'pending' })
  status: TeamsDeliveryStatus = 'pending'

  @Property({ name: 'attempts', type: 'int', default: 0 })
  attempts: number = 0

  @Property({ name: 'last_error', type: 'text', nullable: true })
  lastError?: string | null

  @Property({ name: 'next_retry_at', type: Date, nullable: true })
  nextRetryAt?: Date | null

  @Property({ name: 'sent_at', type: Date, nullable: true })
  sentAt?: Date | null

  @Property({ name: 'activity_id', type: 'text', nullable: true })
  activityId?: string | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onCreate: () => new Date(), onUpdate: () => new Date() })
  updatedAt: Date = new Date()
}
