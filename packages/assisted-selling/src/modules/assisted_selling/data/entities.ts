import { OptionalProps } from '@mikro-orm/core'
import { Entity, Index, PrimaryKey, Property, Unique } from '@mikro-orm/decorators/legacy'

// §5.6: `ai` and `both` stay reserved in the column so Phase 3 adds behaviour without a
// migration; the Release 5 write path accepts `rep | off` only (S10, D-R5-15).
export type AssistedSellingStoreMode = 'ai' | 'rep' | 'both' | 'off'

@Entity({ tableName: 'assisted_selling_store_settings' })
@Unique({
  name: 'assisted_selling_store_settings_scope_unique',
  properties: ['tenantId', 'organizationId', 'storeId'],
})
export class AssistedSellingStoreSettings {
  [OptionalProps]?:
    | 'mode'
    | 'aiProposalsRequireRepApproval'
    | 'proposalTtlSeconds'
    | 'maxProposalLines'
    | 'aiMaxProposalsPerThreadPerHour'
    | 'aiMaxTurnsPerThreadPerHour'
    | 'conversationRetentionDays'
    | 'idleCloseDays'
    | 'aiAgentUserId'
    | 'createdAt'
    | 'updatedAt'
    | 'deletedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'store_id', type: 'uuid' })
  storeId!: string

  @Property({ type: 'text', default: 'off' })
  mode: AssistedSellingStoreMode = 'off'

  @Property({ name: 'ai_proposals_require_rep_approval', type: 'boolean', default: false })
  aiProposalsRequireRepApproval: boolean = false

  @Property({ name: 'proposal_ttl_seconds', type: 'int', default: 259200 })
  proposalTtlSeconds: number = 259200

  @Property({ name: 'max_proposal_lines', type: 'int', default: 50 })
  maxProposalLines: number = 50

  @Property({ name: 'ai_max_proposals_per_thread_per_hour', type: 'int', default: 4 })
  aiMaxProposalsPerThreadPerHour: number = 4

  @Property({ name: 'ai_max_turns_per_thread_per_hour', type: 'int', default: 20 })
  aiMaxTurnsPerThreadPerHour: number = 20

  @Property({ name: 'conversation_retention_days', type: 'int', default: 365 })
  conversationRetentionDays: number = 365

  @Property({ name: 'idle_close_days', type: 'int', default: 30 })
  idleCloseDays: number = 30

  @Property({ name: 'ai_agent_user_id', type: 'uuid', nullable: true })
  aiAgentUserId?: string | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date })
  updatedAt: Date = new Date()

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt?: Date | null
}

export type AssistedSellingThreadStatus = 'open' | 'closed'

@Entity({ tableName: 'assisted_selling_threads' })
@Index({ name: 'assisted_selling_threads_tenant_org_idx', properties: ['tenantId', 'organizationId'] })
@Index({ name: 'assisted_selling_threads_store_status_activity_idx', properties: ['tenantId', 'storeId', 'status', 'lastActivityAt'] })
@Index({ name: 'assisted_selling_threads_store_assignee_status_idx', properties: ['tenantId', 'storeId', 'assignedActorId', 'status'] })
@Index({
  name: 'assisted_selling_threads_open_buyer_cart_unique_idx',
  expression:
    'create unique index "assisted_selling_threads_open_buyer_cart_unique_idx" on "assisted_selling_threads" ("tenant_id", "buyer_cart_id") where "status" = \'open\'',
})
export class AssistedSellingThread {
  [OptionalProps]?:
    | 'customerId'
    | 'customerUserId'
    | 'status'
    | 'assignedActorId'
    | 'liveProposalCount'
    | 'lastActivityAt'
    | 'closedAt'
    | 'createdAt'
    | 'updatedAt'
    | 'deletedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'store_id', type: 'uuid' })
  storeId!: string

  @Property({ name: 'buyer_cart_id', type: 'uuid' })
  buyerCartId!: string

  @Property({ name: 'customer_id', type: 'uuid', nullable: true })
  customerId?: string | null

  @Property({ name: 'customer_user_id', type: 'uuid', nullable: true })
  customerUserId?: string | null

  @Property({ type: 'text', default: 'open' })
  status: AssistedSellingThreadStatus = 'open'

  @Property({ name: 'mode_snapshot', type: 'text' })
  modeSnapshot!: string

  @Property({ name: 'assigned_actor_id', type: 'uuid', nullable: true })
  assignedActorId?: string | null

  @Property({ name: 'live_proposal_count', type: 'int', default: 0 })
  liveProposalCount: number = 0

  @Property({ name: 'last_activity_at', type: Date, onCreate: () => new Date() })
  lastActivityAt: Date = new Date()

  @Property({ name: 'closed_at', type: Date, nullable: true })
  closedAt?: Date | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onUpdate: () => new Date() })
  updatedAt: Date = new Date()

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt?: Date | null
}

export type AssistedSellingParticipantActorType = 'buyer' | 'rep' | 'ai_agent'
export type AssistedSellingParticipantPresenceState = 'absent' | 'present'

@Entity({ tableName: 'assisted_selling_participants' })
@Index({ name: 'assisted_selling_participants_tenant_org_idx', properties: ['tenantId', 'organizationId'] })
@Index({ name: 'assisted_selling_participants_thread_idx', properties: ['threadId'] })
@Index({
  name: 'assisted_selling_participants_thread_actor_unique_idx',
  expression:
    'create unique index "assisted_selling_participants_thread_actor_unique_idx" on "assisted_selling_participants" ("thread_id", "actor_type", "actor_id") nulls not distinct where "deleted_at" is null',
})
export class AssistedSellingParticipant {
  [OptionalProps]?:
    | 'actorId'
    | 'displayName'
    | 'joinedAt'
    | 'leftAt'
    | 'presenceState'
    | 'presenceUpdatedAt'
    | 'createdAt'
    | 'updatedAt'
    | 'deletedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'thread_id', type: 'uuid' })
  threadId!: string

  @Property({ name: 'actor_type', type: 'text' })
  actorType!: AssistedSellingParticipantActorType

  @Property({ name: 'actor_id', type: 'uuid', nullable: true })
  actorId?: string | null

  @Property({ name: 'display_name', type: 'text', nullable: true })
  displayName?: string | null

  @Property({ name: 'joined_at', type: Date, onCreate: () => new Date() })
  joinedAt: Date = new Date()

  @Property({ name: 'left_at', type: Date, nullable: true })
  leftAt?: Date | null

  @Property({ name: 'presence_state', type: 'text', default: 'absent' })
  presenceState: AssistedSellingParticipantPresenceState = 'absent'

  @Property({ name: 'presence_updated_at', type: Date, nullable: true })
  presenceUpdatedAt?: Date | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onUpdate: () => new Date() })
  updatedAt: Date = new Date()

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt?: Date | null
}

export type AssistedSellingMessageBodyFormat = 'text'

@Entity({ tableName: 'assisted_selling_messages' })
@Index({ name: 'assisted_selling_messages_thread_sent_idx', properties: ['tenantId', 'threadId', 'sentAt', 'id'] })
export class AssistedSellingMessage {
  [OptionalProps]?:
    | 'participantId'
    | 'bodyFormat'
    | 'proposalId'
    | 'sentAt'
    | 'aiInputFlaggedAt'
    | 'aiReadByTurnId'
    | 'createdAt'
    | 'updatedAt'
    | 'deletedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'thread_id', type: 'uuid' })
  threadId!: string

  @Property({ name: 'participant_id', type: 'uuid', nullable: true })
  participantId?: string | null

  @Property({ type: 'text' })
  body!: string

  @Property({ name: 'body_format', type: 'text', default: 'text' })
  bodyFormat: AssistedSellingMessageBodyFormat = 'text'

  @Property({ name: 'proposal_id', type: 'uuid', nullable: true })
  proposalId?: string | null

  @Property({ name: 'sent_at', type: Date, onCreate: () => new Date() })
  sentAt: Date = new Date()

  @Property({ name: 'ai_input_flagged_at', type: Date, nullable: true })
  aiInputFlaggedAt?: Date | null

  @Property({ name: 'ai_read_by_turn_id', type: 'uuid', nullable: true })
  aiReadByTurnId?: string | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onUpdate: () => new Date() })
  updatedAt: Date = new Date()

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt?: Date | null
}

export type AssistedSellingProposalAuthoredByActorType = 'rep' | 'ai_agent'
export type AssistedSellingProposalStatus =
  | 'published'
  | 'accepted'
  | 'rejected'
  | 'withdrawn'
  | 'expired'
  | 'superseded'

@Entity({ tableName: 'assisted_selling_proposals' })
@Unique({ name: 'assisted_selling_proposals_proposal_cart_id_unique', properties: ['tenantId', 'proposalCartId'] })
@Unique({ name: 'assisted_selling_proposals_thread_idempotency_key_unique', properties: ['tenantId', 'threadId', 'idempotencyKey'] })
@Index({ name: 'assisted_selling_proposals_target_status_idx', properties: ['tenantId', 'targetCartId', 'status'] })
@Index({ name: 'assisted_selling_proposals_status_expires_idx', properties: ['tenantId', 'status', 'expiresAt'] })
export class AssistedSellingProposal {
  [OptionalProps]?:
    | 'approvedByActorId'
    | 'status'
    | 'publishedAt'
    | 'responseSnapshot'
    | 'resolvedAt'
    | 'rejectionReason'
    | 'aiPendingActionId'
    | 'supersededByProposalId'
    | 'mergeLogId'
    | 'createdAt'
    | 'updatedAt'
    | 'deletedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'thread_id', type: 'uuid' })
  threadId!: string

  @Property({ name: 'proposal_cart_id', type: 'uuid' })
  proposalCartId!: string

  @Property({ name: 'target_cart_id', type: 'uuid' })
  targetCartId!: string

  @Property({ name: 'authored_by_actor_type', type: 'text' })
  authoredByActorType!: AssistedSellingProposalAuthoredByActorType

  @Property({ name: 'authored_by_actor_id', type: 'uuid' })
  authoredByActorId!: string

  @Property({ name: 'approved_by_actor_id', type: 'uuid', nullable: true })
  approvedByActorId?: string | null

  @Property({ type: 'text', default: 'published' })
  status: AssistedSellingProposalStatus = 'published'

  @Property({ name: 'published_at', type: Date, onCreate: () => new Date() })
  publishedAt: Date = new Date()

  @Property({ name: 'expires_at', type: Date })
  expiresAt!: Date

  @Property({ name: 'idempotency_key', type: 'text' })
  idempotencyKey!: string

  @Property({ name: 'request_digest', type: 'text' })
  requestDigest!: string

  @Property({ name: 'response_snapshot', type: 'jsonb', nullable: true })
  responseSnapshot?: Record<string, unknown> | null

  @Property({ name: 'resolved_at', type: Date, nullable: true })
  resolvedAt?: Date | null

  @Property({ name: 'rejection_reason', type: 'text', nullable: true })
  rejectionReason?: string | null

  @Property({ name: 'ai_pending_action_id', type: 'uuid', nullable: true })
  aiPendingActionId?: string | null

  @Property({ name: 'superseded_by_proposal_id', type: 'uuid', nullable: true })
  supersededByProposalId?: string | null

  @Property({ name: 'merge_log_id', type: 'uuid', nullable: true })
  mergeLogId?: string | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onUpdate: () => new Date() })
  updatedAt: Date = new Date()

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt?: Date | null
}
