import { Entity, Index, PrimaryKey, Property, Unique } from '@mikro-orm/decorators/legacy'
import type { ActionLogProjectionType, ActionLogSourceKey } from '@open-mercato/core/modules/audit_logs/lib/projections'

export type ActionLogExecutionState = 'done' | 'undoing' | 'undone' | 'failed' | 'redoing' | 'redone'

@Entity({ tableName: 'action_logs' })
@Index({ name: 'action_logs_tenant_idx', properties: ['tenantId', 'createdAt'] })
@Index({ name: 'action_logs_actor_idx', properties: ['actorUserId', 'createdAt'] })
@Index({ name: 'action_logs_obo_idx', properties: ['onBehalfOfUserId'] })
@Index({ name: 'action_logs_resource_idx', properties: ['tenantId', 'resourceKind', 'resourceId', 'createdAt'] })
@Index({ name: 'action_logs_parent_resource_idx', properties: ['tenantId', 'parentResourceKind', 'parentResourceId', 'createdAt'] })
@Index({ name: 'action_logs_action_type_idx', properties: ['tenantId', 'organizationId', 'actionType', 'createdAt'] })
@Index({ name: 'action_logs_source_key_idx', properties: ['tenantId', 'organizationId', 'sourceKey', 'createdAt'] })
@Index({ name: 'action_logs_primary_changed_field_idx', properties: ['tenantId', 'organizationId', 'primaryChangedField', 'createdAt'] })
@Index({ name: 'action_logs_changed_fields_idx', properties: ['changedFields'], type: 'gin' })
@Index({ name: 'action_logs_correlation_keys_idx', properties: ['correlationKeys'], type: 'gin' })
@Index({ name: 'action_logs_related_resource_idx', properties: ['tenantId', 'relatedResourceKind', 'relatedResourceId', 'createdAt'] })
export class ActionLog {
  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'tenant_id', type: 'uuid', nullable: true })
  tenantId: string | null = null

  @Property({ name: 'organization_id', type: 'uuid', nullable: true })
  organizationId: string | null = null

  @Property({ name: 'actor_user_id', type: 'uuid', nullable: true })
  actorUserId: string | null = null

  /**
   * The human (or system) principal an agent acted on behalf of. Null for direct
   * human/system/api actions; set to the invoking human's `auth.User` id when the
   * actor (`actorUserId`) is an agent principal running under `runAs` with
   * `sourceKey = 'agent'`. FK id → `auth.User` (no cross-module ORM relation).
   * Additive, nullable, indexed (`action_logs_obo_idx`); existing rows default null
   * so no existing audit reader breaks (Agent Identity & On-Behalf-Of, Wave 4 P2).
   */
  @Property({ name: 'on_behalf_of_user_id', type: 'uuid', nullable: true })
  onBehalfOfUserId: string | null = null

  @Property({ name: 'command_id', type: 'text' })
  commandId!: string

  @Property({ name: 'action_label', type: 'text', nullable: true })
  actionLabel: string | null = null

  @Property({ name: 'action_type', type: 'text', nullable: true })
  actionType: ActionLogProjectionType | null = null

  @Property({ name: 'resource_kind', type: 'text', nullable: true })
  resourceKind: string | null = null

  @Property({ name: 'resource_id', type: 'text', nullable: true })
  resourceId: string | null = null

  @Property({ name: 'parent_resource_kind', type: 'text', nullable: true })
  parentResourceKind: string | null = null

  @Property({ name: 'parent_resource_id', type: 'text', nullable: true })
  parentResourceId: string | null = null

  @Property({ name: 'execution_state', type: 'text', default: 'done' })
  executionState: ActionLogExecutionState = 'done'

  @Property({ name: 'undo_token', type: 'text', nullable: true })
  undoToken: string | null = null

  @Property({ name: 'command_payload', type: 'jsonb', nullable: true })
  commandPayload: unknown | null = null

  @Property({ name: 'snapshot_before', type: 'jsonb', nullable: true })
  snapshotBefore: unknown | null = null

  @Property({ name: 'snapshot_after', type: 'jsonb', nullable: true })
  snapshotAfter: unknown | null = null

  @Property({ name: 'changes_json', type: 'jsonb', nullable: true })
  changesJson: Record<string, unknown> | null = null

  @Property({ name: 'changed_fields', type: 'text[]', nullable: true })
  changedFields: string[] | null = null

  @Property({ name: 'primary_changed_field', type: 'text', nullable: true })
  primaryChangedField: string | null = null

  @Property({ name: 'context_json', type: 'jsonb', nullable: true })
  contextJson: Record<string, unknown> | null = null

  @Property({ name: 'correlation_keys', type: 'text[]', nullable: true })
  correlationKeys: string[] | null = null

  @Property({ name: 'source_key', type: 'text', nullable: true })
  sourceKey: ActionLogSourceKey | null = null

  @Property({ name: 'related_resource_kind', type: 'text', nullable: true })
  relatedResourceKind: string | null = null

  @Property({ name: 'related_resource_id', type: 'text', nullable: true })
  relatedResourceId: string | null = null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onUpdate: () => new Date() })
  updatedAt: Date = new Date()

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt: Date | null = null

  @Property({ name: 'stripped_at', type: Date, nullable: true })
  strippedAt: Date | null = null
}

@Entity({ tableName: 'access_logs' })
@Index({ name: 'access_logs_tenant_idx', properties: ['tenantId', 'createdAt'] })
@Index({ name: 'access_logs_actor_idx', properties: ['actorUserId', 'createdAt'] })
@Index({ name: 'access_logs_created_at_idx', properties: ['createdAt'] })
export class AccessLog {
  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'tenant_id', type: 'uuid', nullable: true })
  tenantId: string | null = null

  @Property({ name: 'organization_id', type: 'uuid', nullable: true })
  organizationId: string | null = null

  @Property({ name: 'actor_user_id', type: 'uuid', nullable: true })
  actorUserId: string | null = null

  @Property({ name: 'resource_kind', type: 'text' })
  resourceKind!: string

  @Property({ name: 'resource_id', type: 'text' })
  resourceId!: string

  @Property({ name: 'access_type', type: 'text' })
  accessType!: string

  @Property({ name: 'fields_json', type: 'jsonb', nullable: true })
  fieldsJson: string[] | null = null

  @Property({ name: 'context_json', type: 'jsonb', nullable: true })
  contextJson: Record<string, unknown> | null = null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt: Date | null = null
}

@Entity({ tableName: 'audit_log_recovery_namespaces' })
@Unique({ name: 'audit_recovery_namespace_scope_realm_unique', properties: ['scopeKey', 'realm'] })
@Index({ name: 'audit_recovery_namespace_tenant_org_idx', properties: ['tenantId', 'organizationId'] })
export class CommandRecoveryNamespace {
  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'organization_id', type: 'uuid', nullable: true })
  organizationId: string | null = null

  @Property({ name: 'scope_key', type: 'text' })
  scopeKey!: string

  @Property({ type: 'text' })
  realm!: string

  @Property({ type: 'text' })
  state: 'initializing' | 'active' | 'retiring' | 'retired' = 'initializing'

  @Property({ type: 'integer' })
  generation = 1

  @Property({ name: 'protected_writers', type: 'jsonb' })
  protectedWriters: Array<{ commandId: string; mode: 'execute' | 'redo' | 'undo' }> = []

  @Property({ name: 'payload_retention_hours', type: 'integer', nullable: true })
  payloadRetentionHours: number | null = null

  @Property({ name: 'admission_capacity', type: 'integer', nullable: true })
  admissionCapacity: number | null = null

  @Property({ name: 'created_at', type: Date })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onUpdate: () => new Date() })
  updatedAt: Date = new Date()
}

@Entity({ tableName: 'audit_log_recovery_operations' })
@Unique({ name: 'audit_recovery_operation_identity_unique', properties: ['namespaceId', 'operationId'] })
@Index({ name: 'audit_recovery_operation_scope_idx', properties: ['tenantId', 'organizationId', 'state'] })
export class CommandRecoveryOperation {
  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'organization_id', type: 'uuid', nullable: true })
  organizationId: string | null = null

  @Property({ name: 'namespace_id', type: 'uuid' })
  namespaceId!: string

  @Property({ name: 'operation_id', type: 'uuid' })
  operationId!: string

  @Property({ name: 'issuance_id', type: 'uuid' })
  issuanceId!: string

  @Property({ type: 'text' })
  state: 'issued_unattempted' | 'reserved' | 'executing' | 'outcome_unknown' | 'domain_committed' | 'effects_pending' | 'completed' | 'rolled_back_proven' = 'issued_unattempted'

  @Property({ type: 'integer' })
  generation!: number

  @Property({ type: 'integer' })
  revision = 1

  @Property({ name: 'revision_token', type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  revisionToken!: string

  @Property({ type: 'integer' })
  attempt = 0

  @Property({ name: 'owner_token', type: 'uuid', nullable: true })
  ownerToken: string | null = null

  @Property({ name: 'dispatch_stage_id', type: 'uuid', nullable: true })
  dispatchStageId: string | null = null

  @Property({ name: 'quiescence_proof_id', type: 'text', nullable: true })
  quiescenceProofId: string | null = null

  @Property({ name: 'key_id', type: 'text' })
  keyId!: string

  @Property({ type: 'text' })
  fingerprint!: string

  @Property({ name: 'payload_expires_at', type: Date })
  payloadExpiresAt!: Date

  @Property({ name: 'versions_json', type: 'jsonb' })
  versionsJson!: Record<string, string>

  @Property({ name: 'evidence_json', type: 'jsonb', nullable: true })
  evidenceJson: Record<string, unknown> | null = null

  @Property({ name: 'created_at', type: Date })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onUpdate: () => new Date() })
  updatedAt: Date = new Date()
}
