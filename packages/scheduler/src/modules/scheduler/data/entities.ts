import type { Opt } from '@mikro-orm/core'
import { Entity, Index, PrimaryKey, Property, Unique } from '@mikro-orm/decorators/legacy'

@Entity({ tableName: 'scheduled_jobs' })
@Index({ name: 'scheduled_jobs_org_tenant_idx', properties: ['organizationId', 'tenantId'] })
@Index({ name: 'scheduled_jobs_next_run_idx', properties: ['nextRunAt'] })
@Index({ name: 'scheduled_jobs_scope_idx', properties: ['scopeType', 'isEnabled'] })
export class ScheduledJob {
  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'organization_id', type: 'uuid', nullable: true })
  organizationId?: string | null

  @Property({ name: 'tenant_id', type: 'uuid', nullable: true })
  tenantId?: string | null

  @Property({ name: 'scope_type', type: 'text', default: 'tenant' })
  scopeType!: 'system' | 'organization' | 'tenant'

  @Property({ type: 'text' })
  name!: string

  @Property({ type: 'text', nullable: true })
  description?: string | null

  @Property({ name: 'schedule_type', type: 'text' })
  scheduleType!: 'cron' | 'interval'

  @Property({ name: 'schedule_value', type: 'text' })
  scheduleValue!: string

  @Property({ type: 'text', default: 'UTC' })
  timezone!: string

  @Property({ name: 'target_type', type: 'text' })
  targetType!: 'queue' | 'command'

  @Property({ name: 'target_queue', type: 'text', nullable: true })
  targetQueue?: string | null

  @Property({ name: 'target_command', type: 'text', nullable: true })
  targetCommand?: string | null

  @Property({ name: 'target_payload', type: 'jsonb', nullable: true })
  targetPayload?: Record<string, unknown> | null

  @Property({ name: 'require_feature', type: 'text', nullable: true })
  requireFeature?: string | null

  @Property({ name: 'is_enabled', type: 'boolean', default: true })
  isEnabled!: boolean

  @Property({ name: 'trigger_revision', type: 'int', default: 1 })
  triggerRevision: number & Opt = 1

  @Property({ name: 'last_run_at', type: Date, nullable: true })
  lastRunAt?: Date | null

  @Property({ name: 'next_run_at', type: Date, nullable: true })
  nextRunAt?: Date | null

  @Property({ name: 'source_type', type: 'text', default: 'user' })
  sourceType!: 'user' | 'module'

  @Property({ name: 'source_module', type: 'text', nullable: true })
  sourceModule?: string | null

  @Property({ name: 'created_at', type: Date, defaultRaw: 'now()' })
  createdAt!: Date

  @Property({ name: 'updated_at', type: Date, defaultRaw: 'now()', onUpdate: () => new Date() })
  updatedAt!: Date

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt?: Date | null

  @Property({ name: 'created_by_user_id', type: 'uuid', nullable: true })
  createdByUserId?: string | null

  @Property({ name: 'updated_by_user_id', type: 'uuid', nullable: true })
  updatedByUserId?: string | null
}

/**
 * Host-owned durable occurrence reservations and claim fencing for active-clock
 * trigger providers (such as `@open-mercato/scheduler-provider-postgres`).
 *
 * Intentionally stores no target payloads, credentials, or raw error stacks.
 */
@Entity({ tableName: 'scheduled_job_occurrences' })
@Unique({
  name: 'scheduled_job_occurrences_dedupe_uniq',
  properties: ['scheduledJobId', 'triggerRevision', 'scheduledAt'],
})
@Index({
  name: 'scheduled_job_occurrences_delivery_idx',
  properties: ['deliveryState', 'nextRetryAt', 'leaseExpiresAt'],
})
@Index({
  name: 'scheduled_job_occurrences_execution_idx',
  properties: ['executionState', 'claimedAt'],
})
@Index({
  name: 'scheduled_job_occurrences_settled_idx',
  properties: ['settledAt'],
})
@Index({
  name: 'scheduled_job_occurrences_scope_idx',
  properties: ['tenantId', 'organizationId'],
})
export class ScheduledJobOccurrence {
  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'scheduled_job_id', type: 'uuid' })
  scheduledJobId!: string

  @Property({ name: 'tenant_id', type: 'uuid', nullable: true })
  tenantId?: string | null

  @Property({ name: 'organization_id', type: 'uuid', nullable: true })
  organizationId?: string | null

  @Property({ name: 'scope_type', type: 'text', default: 'tenant' })
  scopeType!: 'system' | 'organization' | 'tenant'

  @Property({ name: 'trigger_revision', type: 'int', default: 1 })
  triggerRevision!: number

  @Property({ name: 'scheduled_at', type: Date })
  scheduledAt!: Date

  @Property({ name: 'delivery_state', type: 'text', default: 'pending' })
  deliveryState: 'pending' | 'accepted' | 'superseded' | 'failed' = 'pending'

  @Property({ name: 'execution_state', type: 'text', default: 'pending' })
  executionState: 'pending' | 'claimed' | 'completed' | 'failed' | 'skipped' | 'attention_required' = 'pending'

  @Property({ name: 'lease_owner', type: 'text', nullable: true })
  leaseOwner?: string | null

  @Property({ name: 'lease_expires_at', type: Date, nullable: true })
  leaseExpiresAt?: Date | null

  @Property({ name: 'attempt_count', type: 'int', default: 0 })
  attemptCount: number = 0

  @Property({ name: 'next_retry_at', type: Date, nullable: true })
  nextRetryAt?: Date | null

  @Property({ name: 'claimed_at', type: Date, nullable: true })
  claimedAt?: Date | null

  @Property({ name: 'settled_at', type: Date, nullable: true })
  settledAt?: Date | null

  @Property({ name: 'attention_reason', type: 'text', nullable: true })
  attentionReason?: string | null

  @Property({ name: 'resolved_at', type: Date, nullable: true })
  resolvedAt?: Date | null

  @Property({ name: 'resolved_by_user_id', type: 'uuid', nullable: true })
  resolvedByUserId?: string | null

  @Property({ name: 'resolution_outcome', type: 'text', nullable: true })
  resolutionOutcome?: 'confirmed_completed' | 'confirmed_no_effect' | 'unconfirmed' | null

  @Property({ name: 'queue_job_id', type: 'text', nullable: true })
  queueJobId?: string | null

  @Property({ name: 'trigger_source', type: 'text', default: 'scheduled' })
  triggerSource: 'scheduled' | 'manual' = 'scheduled'

  @Property({ name: 'triggered_by_user_id', type: 'uuid', nullable: true })
  triggeredByUserId?: string | null

  @Property({ name: 'created_at', type: Date, defaultRaw: 'now()' })
  createdAt!: Date

  @Property({ name: 'updated_at', type: Date, defaultRaw: 'now()', onUpdate: () => new Date() })
  updatedAt!: Date
}

/**
 * Deployment-scoped sanitized controller heartbeats written by active-clock
 * scheduler controllers and read by web status endpoints without requiring
 * maintenance credentials or cross-tenant reads.
 */
@Entity({ tableName: 'scheduler_trigger_heartbeats' })
@Unique({
  name: 'scheduler_trigger_heartbeats_instance_uniq',
  properties: ['deploymentId', 'providerId', 'processInstanceId'],
})
@Index({
  name: 'scheduler_trigger_heartbeats_lookup_idx',
  properties: ['deploymentId', 'providerId', 'lastSeenAt'],
})
export class SchedulerTriggerHeartbeat {
  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'deployment_id', type: 'text' })
  deploymentId!: string

  @Property({ name: 'provider_id', type: 'text' })
  providerId!: string

  @Property({ name: 'process_instance_id', type: 'text' })
  processInstanceId!: string

  @Property({ name: 'last_seen_at', type: Date, defaultRaw: 'now()' })
  lastSeenAt!: Date

  @Property({ name: 'oldest_pending_at', type: Date, nullable: true })
  oldestPendingAt?: Date | null

  @Property({ name: 'pending_count', type: 'int', default: 0 })
  pendingCount: number = 0

  @Property({ name: 'attention_required_count', type: 'int', default: 0 })
  attentionRequiredCount: number = 0

  @Property({ name: 'unclaimed_count', type: 'int', nullable: true })
  unclaimedCount?: number | null

  @Property({ name: 'oldest_unclaimed_at', type: Date, nullable: true })
  oldestUnclaimedAt?: Date | null

  @Property({ name: 'last_error_code', type: 'text', nullable: true })
  lastErrorCode?: string | null

  @Property({ name: 'updated_at', type: Date, defaultRaw: 'now()', onUpdate: () => new Date() })
  updatedAt!: Date
}

@Entity({ tableName: 'scheduled_job_executions' })
@Index({ name: 'scheduled_job_executions_history_idx', properties: ['scheduledJobId', 'startedAt', 'runId'] })
@Unique({ name: 'scheduled_job_executions_run_uniq', properties: ['scheduledJobId', 'runId'] })
export class ScheduledJobExecution {
  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'scheduled_job_id', type: 'uuid' })
  scheduledJobId!: string

  @Property({ name: 'run_id', type: 'text' })
  runId!: string

  @Property({ name: 'tenant_id', type: 'uuid', nullable: true })
  tenantId?: string | null

  @Property({ name: 'organization_id', type: 'uuid', nullable: true })
  organizationId?: string | null

  @Property({ name: 'scope_type', type: 'text' })
  scopeType!: ScheduledJob['scopeType']

  @Property({ name: 'queue_job_id', type: 'text' })
  queueJobId!: string

  @Property({ name: 'trigger_source', type: 'text' })
  triggerSource!: 'scheduled' | 'manual'

  @Property({ name: 'triggered_by_user_id', type: 'uuid', nullable: true })
  triggeredByUserId?: string | null

  @Property({ name: 'started_at', type: Date })
  startedAt!: Date

  @Property({ name: 'finished_at', type: Date, nullable: true })
  finishedAt?: Date | null

  @Property({ name: 'attempts_made', type: 'int' })
  attemptsMade!: number

  @Property({ type: 'text', nullable: true })
  outcome?: 'completed' | 'dispatched' | 'failed' | 'skipped' | null

  @Property({ type: 'text', nullable: true })
  reason?: string | null

  @Property({ type: 'boolean', default: false })
  retryable = false

  @Property({ name: 'write_token', type: 'uuid' })
  writeToken!: string
}
