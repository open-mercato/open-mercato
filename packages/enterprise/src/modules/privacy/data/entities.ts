import { OptionalProps } from '@mikro-orm/core'
import { Entity, Index, PrimaryKey, Property, Unique } from '@mikro-orm/decorators/legacy'
import type { DataExitSubjectAction, DataExitSubjectTarget } from '../../../lib/data-exit-subject-contract'
import type {
  PrivacyActionConfirmationState,
  PrivacyCloseDisposition,
  PrivacyDecisionCode,
  PrivacyIdentityAssuranceState,
  PrivacyIpAttribution,
  PrivacyOperationKind,
  PrivacyOperationStatus,
  PrivacyOperationTriggerSource,
  PrivacyPlanTokenStatus,
  PrivacyRecorderActorKind,
  PrivacyRequestSource,
  PrivacyRequestState,
  PrivacyRequestedRight,
  PrivacyRequesterActorKind,
  PrivacyVerificationMethod,
} from '../lib/constants'

@Entity({ tableName: 'privacy_requests' })
@Unique({ name: 'privacy_requests_receipt_unique', properties: ['receipt'] })
@Index({ name: 'privacy_requests_tenant_org_created_idx', properties: ['tenantId', 'organizationId', 'createdAt'] })
@Index({ name: 'privacy_requests_tenant_state_created_idx', properties: ['tenantId', 'state', 'createdAt'] })
@Index({ name: 'privacy_requests_tenant_requester_idx', properties: ['tenantId', 'requesterActorId', 'id'] })
@Index({ name: 'privacy_requests_tenant_recorder_idx', properties: ['tenantId', 'recordedByUserId', 'id'] })
@Index({ name: 'privacy_requests_tenant_verifier_idx', properties: ['tenantId', 'verifiedByUserId', 'id'] })
@Index({
  name: 'privacy_requests_encrypted_links_idx',
  expression: 'create index "privacy_requests_encrypted_links_idx" on "privacy_requests" ("tenant_id", "id") where "deleted_at" is null and ("candidate_subject" is not null or "verified_subject" is not null)',
})
export class PrivacyRequest {
  [OptionalProps]?:
    | 'createdAt'
    | 'updatedAt'
    | 'appliedDestructiveEffect'
    | 'state'
    | 'sourceIpAttribution'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ type: 'text' })
  receipt!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'organization_id', type: 'uuid', nullable: true })
  organizationId?: string | null

  @Property({ name: 'requested_right', type: 'text' })
  requestedRight!: PrivacyRequestedRight

  @Property({ type: 'text' })
  source!: PrivacyRequestSource

  @Property({ name: 'requester_actor_kind', type: 'text' })
  requesterActorKind!: PrivacyRequesterActorKind

  @Property({ name: 'requester_actor_id', type: 'uuid', nullable: true })
  requesterActorId?: string | null

  @Property({ name: 'recorder_actor_kind', type: 'text' })
  recorderActorKind!: PrivacyRecorderActorKind

  @Property({ name: 'recorded_by_user_id', type: 'uuid', nullable: true })
  recordedByUserId?: string | null

  @Property({ name: 'approved_by_user_id', type: 'uuid', nullable: true })
  approvedByUserId?: string | null

  @Property({ name: 'identity_assurance_state', type: 'text' })
  identityAssuranceState!: PrivacyIdentityAssuranceState

  @Property({ name: 'candidate_subject', type: 'jsonb', nullable: true })
  candidateSubject?: DataExitSubjectTarget | null

  @Property({ name: 'verified_subject', type: 'jsonb', nullable: true })
  verifiedSubject?: DataExitSubjectTarget | null

  @Property({ name: 'controller_reference', type: 'text', nullable: true })
  controllerReference?: string | null

  @Property({ name: 'verification_method', type: 'text', nullable: true })
  verificationMethod?: PrivacyVerificationMethod | null

  @Property({ name: 'verified_by_user_id', type: 'uuid', nullable: true })
  verifiedByUserId?: string | null

  @Property({ name: 'verified_at', type: Date, nullable: true })
  verifiedAt?: Date | null

  @Property({ name: 'source_ip', type: 'text', nullable: true })
  sourceIp?: string | null

  @Property({ name: 'source_ip_attribution', type: 'text', default: 'unavailable_no_proxy' })
  sourceIpAttribution: PrivacyIpAttribution = 'unavailable_no_proxy'

  @Property({ name: 'source_ip_expires_at', type: Date, nullable: true })
  sourceIpExpiresAt?: Date | null

  @Property({ name: 'source_ip_scrubbed_at', type: Date, nullable: true })
  sourceIpScrubbedAt?: Date | null

  @Property({ name: 'intake_idempotency_key', type: 'text', nullable: true })
  intakeIdempotencyKey?: string | null

  @Property({ name: 'idempotency_actor_key', type: 'text', nullable: true })
  idempotencyActorKey?: string | null

  @Property({ name: 'intake_payload_hash', type: 'text', nullable: true })
  intakePayloadHash?: string | null

  @Property({ type: 'text', default: 'received' })
  state: PrivacyRequestState = 'received'

  @Property({ name: 'active_action_id', type: 'uuid', nullable: true })
  activeActionId?: string | null

  @Property({ name: 'linked_run_id', type: 'uuid', nullable: true })
  linkedRunId?: string | null

  @Property({ name: 'linked_run_status', type: 'text', nullable: true })
  linkedRunStatus?: string | null

  @Property({ name: 'linked_run_action', type: 'text', nullable: true })
  linkedRunAction?: DataExitSubjectAction | null

  @Property({ name: 'applied_destructive_effect', type: 'boolean', default: false })
  appliedDestructiveEffect: boolean = false

  @Property({ type: 'text', nullable: true })
  disposition?: PrivacyCloseDisposition | null

  @Property({ name: 'closed_by_user_id', type: 'uuid', nullable: true })
  closedByUserId?: string | null

  @Property({ name: 'closed_at', type: Date, nullable: true })
  closedAt?: Date | null

  @Property({ name: 'response_recorded_at', type: Date, nullable: true })
  responseRecordedAt?: Date | null

  @Property({ name: 'evidence_scrubbed_at', type: Date, nullable: true })
  evidenceScrubbedAt?: Date | null

  @Property({ name: 'retention_expires_at', type: Date, nullable: true })
  retentionExpiresAt?: Date | null

  @Property({ name: 'received_at', type: Date })
  receivedAt!: Date

  @Property({ name: 'review_target_at', type: Date })
  reviewTargetAt!: Date

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onCreate: () => new Date() })
  updatedAt: Date = new Date()

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt?: Date | null
}

@Entity({ tableName: 'privacy_request_actions' })
@Unique({ name: 'privacy_request_actions_attempt_id_unique', properties: ['attemptId'] })
@Index({ name: 'privacy_request_actions_request_created_idx', properties: ['requestId', 'createdAt'] })
@Index({ name: 'privacy_request_actions_state_lease_idx', properties: ['confirmationState', 'leaseExpiresAt'] })
export class PrivacyRequestAction {
  [OptionalProps]?:
    | 'createdAt'
    | 'updatedAt'
    | 'actorIsApiKey'
    | 'requiresIndependentApproval'
    | 'appliedEffects'
    | 'dispatchAttempts'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'request_id', type: 'uuid' })
  requestId!: string

  @Property({ name: 'attempt_id', type: 'uuid' })
  attemptId!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'organization_id', type: 'uuid', nullable: true })
  organizationId?: string | null

  @Property({ name: 'actor_user_id', type: 'text', nullable: true })
  actorUserId?: string | null

  @Property({ name: 'actor_is_api_key', type: 'boolean', default: false })
  actorIsApiKey: boolean = false

  @Property({ type: 'text' })
  action!: DataExitSubjectAction

  @Property({ name: 'target_subject', type: 'jsonb', nullable: true })
  targetSubject?: DataExitSubjectTarget | null

  @Property({ name: 'request_version', type: 'text' })
  requestVersion!: string

  @Property({ name: 'plan_reference', type: 'text', nullable: true })
  planReference?: string | null

  @Property({ name: 'plan_digest', type: 'text' })
  planDigest!: string

  @Property({ name: 'review_token_hash', type: 'text', nullable: true })
  reviewTokenHash?: string | null

  @Property({ name: 'confirmation_phrase', type: 'text', nullable: true })
  confirmationPhrase?: string | null

  @Property({ name: 'requires_independent_approval', type: 'boolean', default: false })
  requiresIndependentApproval: boolean = false

  @Property({ name: 'confirmation_state', type: 'text' })
  confirmationState!: PrivacyActionConfirmationState

  @Property({ name: 'expires_at', type: Date })
  expiresAt!: Date

  @Property({ name: 'confirmed_at', type: Date, nullable: true })
  confirmedAt?: Date | null

  @Property({ name: 'consumed_at', type: Date, nullable: true })
  consumedAt?: Date | null

  @Property({ name: 'dispatch_origin_key', type: 'text', nullable: true })
  dispatchOriginKey?: string | null

  @Property({ name: 'linked_run_id', type: 'uuid', nullable: true })
  linkedRunId?: string | null

  @Property({ name: 'linked_run_status', type: 'text', nullable: true })
  linkedRunStatus?: string | null

  @Property({ name: 'applied_effects', type: 'boolean', default: false })
  appliedEffects: boolean = false

  @Property({ name: 'delivery_expired_at', type: Date, nullable: true })
  deliveryExpiredAt?: Date | null

  @Property({ name: 'lease_id', type: 'uuid', nullable: true })
  leaseId?: string | null

  @Property({ name: 'lease_expires_at', type: Date, nullable: true })
  leaseExpiresAt?: Date | null

  @Property({ name: 'dispatch_attempts', type: 'integer', default: 0 })
  dispatchAttempts: number = 0

  @Property({ name: 'last_error_code', type: 'text', nullable: true })
  lastErrorCode?: string | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onCreate: () => new Date(), onUpdate: () => new Date() })
  updatedAt: Date = new Date()
}

@Entity({ tableName: 'privacy_request_events' })
@Index({ name: 'privacy_request_events_request_created_idx', properties: ['requestId', 'createdAt'] })
@Index({ name: 'privacy_request_events_tenant_created_idx', properties: ['tenantId', 'createdAt'] })
export class PrivacyRequestEvent {
  [OptionalProps]?: 'createdAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'request_id', type: 'uuid' })
  requestId!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'organization_id', type: 'uuid', nullable: true })
  organizationId?: string | null

  @Property({ name: 'transition_id', type: 'text', nullable: true })
  transitionId?: string | null

  @Property({ name: 'actor_user_id', type: 'uuid', nullable: true })
  actorUserId?: string | null

  @Property({ name: 'actor_kind', type: 'text' })
  actorKind!: 'customer' | 'staff' | 'system' | 'mcp'

  @Property({ name: 'decision_code', type: 'text' })
  decisionCode!: PrivacyDecisionCode

  @Property({ type: 'text', nullable: true })
  action?: DataExitSubjectAction | null

  @Property({ name: 'attempt_id', type: 'uuid', nullable: true })
  attemptId?: string | null

  @Property({ name: 'linked_run_id', type: 'uuid', nullable: true })
  linkedRunId?: string | null

  @Property({ type: 'text', nullable: true })
  disposition?: PrivacyCloseDisposition | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()
}

@Entity({ tableName: 'privacy_governance_plans' })
@Unique({ name: 'privacy_governance_plans_token_hash_unique', properties: ['tokenHash'] })
@Index({ name: 'privacy_governance_plans_tenant_kind_expires_idx', properties: ['tenantId', 'kind', 'expiresAt'] })
@Index({ name: 'privacy_governance_plans_actor_kind_idx', properties: ['actorUserId', 'kind', 'createdAt'] })
export class PrivacyGovernancePlan {
  [OptionalProps]?: 'createdAt' | 'updatedAt' | 'actorIsApiKey' | 'canApply' | 'status'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'token_hash', type: 'text' })
  tokenHash!: string

  @Property({ name: 'plan_digest', type: 'text' })
  planDigest!: string

  @Property({ type: 'text' })
  kind!: PrivacyOperationKind

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'actor_user_id', type: 'text' })
  actorUserId!: string

  @Property({ name: 'actor_is_api_key', type: 'boolean', default: false })
  actorIsApiKey: boolean = false

  @Property({ name: 'policy_snapshot_json', type: 'jsonb' })
  policySnapshotJson!: Record<string, unknown>

  @Property({ name: 'target_deleted_at', type: Date, nullable: true })
  targetDeletedAt?: Date | null

  @Property({ name: 'confirmation_phrase', type: 'text', nullable: true })
  confirmationPhrase?: string | null

  @Property({ name: 'can_apply', type: 'boolean', default: true })
  canApply: boolean = true

  @Property({ type: 'text', default: 'active' })
  status: PrivacyPlanTokenStatus = 'active'

  @Property({ name: 'expires_at', type: Date })
  expiresAt!: Date

  @Property({ name: 'consumed_at', type: Date, nullable: true })
  consumedAt?: Date | null

  @Property({ name: 'consumed_operation_id', type: 'uuid', nullable: true })
  consumedOperationId?: string | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onCreate: () => new Date(), onUpdate: () => new Date() })
  updatedAt: Date = new Date()
}

@Entity({ tableName: 'privacy_governance_operations' })
@Index({ name: 'privacy_governance_operations_tenant_kind_created_idx', properties: ['tenantId', 'kind', 'createdAt'] })
@Index({ name: 'privacy_governance_operations_status_lease_idx', properties: ['status', 'leaseExpiresAt'] })
@Index({
  name: 'privacy_governance_operations_one_active_per_tenant_kind',
  expression:
    'create unique index "privacy_governance_operations_one_active_per_tenant_kind" on "privacy_governance_operations" ("tenant_id", "kind") where "status" in (\'queued\', \'running\')',
})
export class PrivacyGovernanceOperation {
  [OptionalProps]?:
    | 'createdAt'
    | 'updatedAt'
    | 'triggerSource'
    | 'actorIsApiKey'
    | 'attemptCount'
    | 'countsJson'
    | 'unresolvedStoresJson'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ type: 'text' })
  kind!: PrivacyOperationKind

  @Property({ name: 'trigger_source', type: 'text', default: 'manual_api' })
  triggerSource: PrivacyOperationTriggerSource = 'manual_api'

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'actor_user_id', type: 'text', nullable: true })
  actorUserId?: string | null

  @Property({ name: 'actor_is_api_key', type: 'boolean', default: false })
  actorIsApiKey: boolean = false

  @Property({ name: 'plan_id', type: 'uuid', nullable: true })
  planId?: string | null

  @Property({ name: 'plan_digest', type: 'text' })
  planDigest!: string

  @Property({ type: 'text' })
  status!: PrivacyOperationStatus

  @Property({ name: 'lease_id', type: 'uuid', nullable: true })
  leaseId?: string | null

  @Property({ name: 'lease_expires_at', type: Date, nullable: true })
  leaseExpiresAt?: Date | null

  @Property({ name: 'attempt_count', type: 'integer', default: 0 })
  attemptCount: number = 0

  @Property({ name: 'counts_json', type: 'jsonb', defaultRaw: `'{}'::jsonb` })
  countsJson: Record<string, unknown> = {}

  @Property({ name: 'unresolved_stores_json', type: 'jsonb', defaultRaw: `'[]'::jsonb` })
  unresolvedStoresJson: Array<Record<string, unknown>> = []

  @Property({ name: 'policy_snapshot_json', type: 'jsonb', nullable: true })
  policySnapshotJson?: Record<string, unknown> | null

  @Property({ name: 'last_error_code', type: 'text', nullable: true })
  lastErrorCode?: string | null

  @Property({ name: 'started_at', type: Date, nullable: true })
  startedAt?: Date | null

  @Property({ name: 'completed_at', type: Date, nullable: true })
  completedAt?: Date | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onCreate: () => new Date(), onUpdate: () => new Date() })
  updatedAt: Date = new Date()
}
