import { OptionalProps } from '@mikro-orm/core'
import { Entity, Index, PrimaryKey, Property, Unique } from '@mikro-orm/decorators/legacy'

export type ElevenLabsChannel = 'browser'

export type ElevenLabsVariableMappingEntry =
  | { kind: 'subject'; field: string }
  | { kind: 'input'; path: string }
  | { kind: 'literal'; value: string | number | boolean }

export type ElevenLabsProvisionedTools = Record<string, string>

export type ElevenLabsConfigSnapshot = Record<string, unknown>

/**
 * One ElevenLabs agent (optionally a branch) bound to one Open Mercato agent. ElevenLabs stays the
 * source of truth for prompt, voice, language and LLM; OM only stores a read-only mirror
 * (`config_snapshot`) plus the OM-owned settings: allowed tools, variable mapping and limits.
 */
@Entity({ tableName: 'elevenlabs_agent_bindings' })
@Index({ name: 'elevenlabs_agent_bindings_scope_idx', properties: ['tenantId', 'organizationId'] })
@Index({
  name: 'elevenlabs_agent_bindings_key_unique',
  expression:
    'create unique index "elevenlabs_agent_bindings_key_unique" on "elevenlabs_agent_bindings" ("tenant_id", "organization_id", "key") where deleted_at is null',
})
@Index({
  name: 'elevenlabs_agent_bindings_route_key_unique',
  expression:
    'create unique index "elevenlabs_agent_bindings_route_key_unique" on "elevenlabs_agent_bindings" ("route_key")',
})
export class ElevenLabsAgentBinding {
  [OptionalProps]?:
    | 'aoAgentId'
    | 'remoteBranchId'
    | 'channels'
    | 'allowedTools'
    | 'variableMapping'
    | 'maxDurationSeconds'
    | 'ringTimeoutSeconds'
    | 'configSnapshot'
    | 'snapshotVersionId'
    | 'snapshotFetchedAt'
    | 'remoteUpdatedAt'
    | 'provisionedTools'
    | 'pendingToolRemovals'
    | 'provisioningStartedAt'
    | 'writeSubjectNote'
    | 'isActive'
    | 'createdAt'
    | 'updatedAt'
    | 'deletedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'key', type: 'text' })
  key!: string

  @Property({ name: 'route_key', type: 'text' })
  routeKey!: string

  @Property({ name: 'name', type: 'text' })
  name!: string

  @Property({ name: 'ao_agent_id', type: 'text', default: 'elevenlabs.voice_conversation' })
  aoAgentId: string = 'elevenlabs.voice_conversation'

  @Property({ name: 'remote_agent_id', type: 'text' })
  remoteAgentId!: string

  @Property({ name: 'remote_branch_id', type: 'text', nullable: true })
  remoteBranchId?: string | null

  @Property({ name: 'channels', type: 'json' })
  channels: ElevenLabsChannel[] = ['browser']

  @Property({ name: 'allowed_tools', type: 'json' })
  allowedTools: string[] = []

  @Property({ name: 'variable_mapping', type: 'json' })
  variableMapping: Record<string, ElevenLabsVariableMappingEntry> = {}

  @Property({ name: 'max_duration_seconds', type: 'integer', default: 600 })
  maxDurationSeconds: number = 600

  @Property({ name: 'ring_timeout_seconds', type: 'integer', default: 60 })
  ringTimeoutSeconds: number = 60

  @Property({ name: 'config_snapshot', type: 'json', nullable: true })
  configSnapshot?: ElevenLabsConfigSnapshot | null

  @Property({ name: 'snapshot_version_id', type: 'text', nullable: true })
  snapshotVersionId?: string | null

  @Property({ name: 'snapshot_fetched_at', type: Date, nullable: true })
  snapshotFetchedAt?: Date | null

  @Property({ name: 'remote_updated_at', type: Date, nullable: true })
  remoteUpdatedAt?: Date | null

  @Property({ name: 'provisioned_tools', type: 'json' })
  provisionedTools: ElevenLabsProvisionedTools = {}

  /** Remote tool ids detached from the agent whose deletion failed; retried on the next provision or removal. */
  @Property({ name: 'pending_tool_removals', type: 'json' })
  pendingToolRemovals: string[] = []

  /** Per-binding provisioning lease: set by a conditional claim, cleared when the run ends, expires on its own. */
  @Property({ name: 'provisioning_started_at', type: Date, nullable: true })
  provisioningStartedAt?: Date | null

  /** Post a call summary note on the conversation subject's customer timeline when the call is finalized. */
  @Property({ name: 'write_subject_note', type: 'boolean', default: true })
  writeSubjectNote: boolean = true

  @Property({ name: 'is_active', type: 'boolean', default: true })
  isActive: boolean = true

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onUpdate: () => new Date() })
  updatedAt: Date = new Date()

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt?: Date | null
}

export type ElevenLabsConversationStatus =
  | 'requested'
  | 'in_progress'
  | 'ending'
  | 'completed'
  | 'declined'
  | 'missed'
  | 'failed'
  | 'expired'

/**
 * One voice conversation, from the OM request until the post-call webhook. Written from Phase 3 on;
 * Phase 2 only creates the table so later phases ship without a schema change.
 */
@Entity({ tableName: 'elevenlabs_conversations' })
@Index({ name: 'elevenlabs_conversations_status_idx', properties: ['organizationId', 'status', 'createdAt'] })
@Index({ name: 'elevenlabs_conversations_binding_idx', properties: ['bindingId'] })
@Index({
  name: 'elevenlabs_conversations_remote_unique',
  expression:
    'create unique index "elevenlabs_conversations_remote_unique" on "elevenlabs_conversations" ("remote_conversation_id") where remote_conversation_id is not null',
})
export class ElevenLabsConversation {
  [OptionalProps]?:
    | 'agentRunId'
    | 'phoneCallId'
    | 'remoteConversationId'
    | 'subjectEntityType'
    | 'subjectId'
    | 'context'
    | 'outcome'
    | 'answeredAt'
    | 'endedAt'
    | 'lastError'
    | 'subjectNoteId'
    | 'subjectNoteClaimedAt'
    | 'createdAt'
    | 'updatedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'binding_id', type: 'uuid' })
  bindingId!: string

  @Property({ name: 'agent_run_id', type: 'uuid', nullable: true })
  agentRunId?: string | null

  @Property({ name: 'phone_call_id', type: 'uuid', nullable: true })
  phoneCallId?: string | null

  @Property({ name: 'remote_conversation_id', type: 'text', nullable: true })
  remoteConversationId?: string | null

  @Property({ name: 'channel', type: 'text' })
  channel!: ElevenLabsChannel

  @Property({ name: 'status', type: 'text' })
  status!: ElevenLabsConversationStatus

  @Property({ name: 'subject_entity_type', type: 'text', nullable: true })
  subjectEntityType?: string | null

  @Property({ name: 'subject_id', type: 'uuid', nullable: true })
  subjectId?: string | null

  @Property({ name: 'invitee_kind', type: 'text' })
  inviteeKind!: string

  @Property({ name: 'invitee_ref', type: 'text' })
  inviteeRef!: string

  @Property({ name: 'context', type: 'json', nullable: true })
  context?: Record<string, unknown> | null

  @Property({ name: 'deadline_at', type: Date })
  deadlineAt!: Date

  @Property({ name: 'outcome', type: 'text', nullable: true })
  outcome?: string | null

  @Property({ name: 'requested_at', type: Date })
  requestedAt!: Date

  @Property({ name: 'answered_at', type: Date, nullable: true })
  answeredAt?: Date | null

  @Property({ name: 'ended_at', type: Date, nullable: true })
  endedAt?: Date | null

  @Property({ name: 'last_error', type: 'text', nullable: true })
  lastError?: string | null

  /** Customer note written for this conversation (FK id into `customers`, no ORM relation). */
  @Property({ name: 'subject_note_id', type: 'uuid', nullable: true })
  subjectNoteId?: string | null

  /** Claim taken before the subject note is written, so the webhook and the fallback never both write it. */
  @Property({ name: 'subject_note_claimed_at', type: Date, nullable: true })
  subjectNoteClaimedAt?: Date | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onUpdate: () => new Date() })
  updatedAt: Date = new Date()
}

export type ElevenLabsWebhookReceiptStatus = 'received' | 'processed' | 'ignored' | 'failed'

/**
 * Idempotency ledger for post-call webhooks. Tenant columns stay nullable: the receipt is written
 * before the conversation (and therefore the tenant) is resolved.
 */
@Entity({ tableName: 'elevenlabs_webhook_receipts' })
@Unique({ name: 'elevenlabs_webhook_receipts_event_unique', properties: ['remoteConversationId', 'eventType'] })
export class ElevenLabsWebhookReceipt {
  [OptionalProps]?: 'tenantId' | 'organizationId' | 'processedAt' | 'status' | 'createdAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'tenant_id', type: 'uuid', nullable: true })
  tenantId?: string | null

  @Property({ name: 'organization_id', type: 'uuid', nullable: true })
  organizationId?: string | null

  @Property({ name: 'remote_conversation_id', type: 'text' })
  remoteConversationId!: string

  @Property({ name: 'event_type', type: 'text' })
  eventType!: string

  @Property({ name: 'received_at', type: Date })
  receivedAt!: Date

  @Property({ name: 'processed_at', type: Date, nullable: true })
  processedAt?: Date | null

  @Property({ name: 'status', type: 'text', default: 'received' })
  status: ElevenLabsWebhookReceiptStatus = 'received'

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()
}

/**
 * Post-call webhook route keys this installation issued (`/api/elevenlabs/webhooks/post-call/{routeKey}`):
 * the key derived from the stored API key and the key stored when the workspace webhook was registered.
 * The public webhook route checks the key here before it reads the request body. One row per key: tenants
 * that share an ElevenLabs workspace (env preset) share the key; the row keeps the first registrant's
 * scope, whose credential set verifies signatures of deliveries for conversations OM does not know.
 */
@Entity({ tableName: 'elevenlabs_webhook_route_keys' })
@Unique({ name: 'elevenlabs_webhook_route_keys_route_key_unique', properties: ['routeKey'] })
export class ElevenLabsWebhookRouteKey {
  [OptionalProps]?: 'createdAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'route_key', type: 'text' })
  routeKey!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()
}
