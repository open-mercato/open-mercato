import { OptionalProps } from '@mikro-orm/core'
import { Entity, Index, PrimaryKey, Property, Unique } from '@mikro-orm/decorators/legacy'

export type BackupRunStatus =
  | 'pending'
  | 'running'
  | 'completed'
  | 'failed'
  | 'interrupted'
  | 'expired'
  | 'deleted'

export type BackupRunTrigger = 'schedule' | 'manual' | 'cli'

export type BackupConsistencyMode = 'single-snapshot' | 'quiesced' | 'multi-snapshot'

export type BackupVerifyStatus = 'none' | 'running' | 'passed' | 'failed'

export type BackupDeletionClaim = {
  id: string
  targetFingerprint: string | null
  workerOwned: boolean
}

export interface BackupEntityProgressState {
  entityKey: string
  label: string
  status: 'running' | 'done' | 'failed'
  rowsDone: string
  rowsTotal: string
  rowsTotalExact: boolean
  bytesDone: string
  chunksDone: number
  percent: number
  updatedAt: string
}

export interface BackupRunProgress {
  phase: string
  percent: number
  entitiesTotal: number
  entitiesDone: number
  entitiesQueued: number
  overallRowsDone: string
  overallRowsTotal: string
  overallRowsTotalExact: boolean
  bytesDone: string
  chunksDone: number
  runningEntities: BackupEntityProgressState[]
  recentCompleted: BackupEntityProgressState[]
  failedEntities: BackupEntityProgressState[]
  uploadedChunks?: number
  updatedAt: string
}

/**
 * Instance-scoped whole-database backup execution ledger.
 *
 * Intentionally omits `tenant_id` and `organization_id` because whole-database
 * physical archives span every tenant in the PostgreSQL cluster.
 * Compensating controls:
 * 1. Accessible only through `backups.*`-gated superadmin routes and Settings UI.
 * 2. Never indexed in the tenant query index.
 * 3. System-managed lifecycle rows (exempt from optimistic-locking edit-form contract).
 * 4. Never stores credentials, key material, or raw connection strings (only fingerprints and codes).
 */
@Entity({ tableName: 'backup_runs' })
@Index({ name: 'backup_runs_status_created_idx', properties: ['status', 'createdAt'] })
@Index({ name: 'backup_runs_destination_status_finished_idx', properties: ['storageDestinationId', 'status', 'finishedAt'] })
@Index({
  name: 'backup_runs_pending_enqueue_seq_idx',
  expression:
    `create index "backup_runs_pending_enqueue_seq_idx" on "backup_runs" ("enqueue_sequence", "created_at", "id") where "status" = 'pending'`,
})
@Unique({ name: 'backup_runs_schedule_delivery_key_unique', properties: ['scheduleDeliveryKey'] })
@Index({
  name: 'backup_runs_retention_completed_idx',
  expression:
    `create index "backup_runs_retention_completed_idx" on "backup_runs" ("retention_expires_at") where "status" = 'completed'`,
})
export class BackupRun {
  [OptionalProps]?:
    | 'scheduleId'
    | 'scheduleDeliveryKey'
    | 'triggeredByUserId'
    | 'label'
    | 'progressJobId'
    | 'engineBackupId'
    | 'startedAt'
    | 'finishedAt'
    | 'sizeBytes'
    | 'chunkCount'
    | 'manifestSha256'
    | 'recipientSetFingerprint'
    | 'consistency'
    | 'engineVersion'
    | 'storagePrefix'
    | 'storageTargetFingerprint'
    | 'storageProviderId'
    | 'storageDestinationId'
    | 'executionContext'
    | 'enqueueSequence'
    | 'progress'
    | 'lastHeartbeatAt'
    | 'resumable'
    | 'recoveryWorkspace'
    | 'deletionClaim'
    | 'verifyStatus'
    | 'runAttemptId'
    | 'verifyAttemptId'
    | 'verifyStartedAt'
    | 'verifyHeartbeatAt'
    | 'verifiedAt'
    | 'retentionExpiresAt'
    | 'errorCode'
    | 'createdAt'
    | 'updatedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ type: 'text' })
  status!: BackupRunStatus

  @Property({ type: 'text' })
  trigger!: BackupRunTrigger

  @Property({ name: 'schedule_id', type: 'uuid', nullable: true })
  scheduleId?: string | null

  @Property({ name: 'schedule_delivery_key', type: 'text', nullable: true })
  scheduleDeliveryKey?: string | null

  @Property({ name: 'triggered_by_user_id', type: 'uuid', nullable: true })
  triggeredByUserId?: string | null

  @Property({ type: 'text', nullable: true })
  label?: string | null

  @Property({ name: 'progress_job_id', type: 'uuid', nullable: true })
  progressJobId?: string | null

  @Property({ name: 'engine_backup_id', type: 'uuid', nullable: true })
  engineBackupId?: string | null

  @Property({ name: 'started_at', type: Date, nullable: true })
  startedAt?: Date | null

  @Property({ name: 'finished_at', type: Date, nullable: true })
  finishedAt?: Date | null

  @Property({ name: 'size_bytes', type: 'bigint', nullable: true })
  sizeBytes?: string | null

  @Property({ name: 'chunk_count', type: 'int', nullable: true })
  chunkCount?: number | null

  @Property({ name: 'manifest_sha256', type: 'text', nullable: true })
  manifestSha256?: string | null

  @Property({ name: 'recipient_set_fingerprint', type: 'text', nullable: true })
  recipientSetFingerprint?: string | null

  @Property({ type: 'text', nullable: true })
  consistency?: BackupConsistencyMode | null

  @Property({ name: 'engine_version', type: 'text', nullable: true })
  engineVersion?: string | null

  @Property({ name: 'storage_prefix', type: 'text', nullable: true })
  storagePrefix?: string | null

  @Property({ name: 'storage_target_fingerprint', type: 'text', nullable: true })
  storageTargetFingerprint?: string | null

  @Property({ name: 'storage_provider_id', type: 'text', nullable: true })
  storageProviderId?: string | null

  @Property({ name: 'storage_destination_id', type: 'text', nullable: true })
  storageDestinationId?: string | null

  @Property({ name: 'execution_context', type: 'jsonb', nullable: true })
  executionContext?: { tenantId: string | null; verifyAfter: boolean } | null

  @Property({ name: 'enqueue_sequence', type: 'bigint', nullable: true })
  enqueueSequence?: string | null

  @Property({ type: 'jsonb', nullable: true })
  progress?: BackupRunProgress | null

  @Property({ name: 'run_attempt_id', type: 'uuid', nullable: true })
  runAttemptId?: string | null

  @Property({ name: 'last_heartbeat_at', type: Date, nullable: true })
  lastHeartbeatAt?: Date | null

  @Property({ type: 'boolean', default: false })
  resumable: boolean = false

  @Property({ name: 'recovery_workspace', type: 'jsonb', nullable: true })
  recoveryWorkspace?: { id: string; mode: 'partial' | 'upload-only' } | null

  @Property({ name: 'deletion_claim', type: 'jsonb', nullable: true })
  deletionClaim?: BackupDeletionClaim | null

  @Property({ name: 'verify_status', type: 'text', default: 'none' })
  verifyStatus: BackupVerifyStatus = 'none'

  @Property({ name: 'verify_attempt_id', type: 'uuid', nullable: true })
  verifyAttemptId?: string | null

  @Property({ name: 'verify_started_at', type: Date, nullable: true })
  verifyStartedAt?: Date | null

  @Property({ name: 'verify_heartbeat_at', type: Date, nullable: true })
  verifyHeartbeatAt?: Date | null

  @Property({ name: 'verified_at', type: Date, nullable: true })
  verifiedAt?: Date | null

  @Property({ name: 'retention_expires_at', type: Date, nullable: true })
  retentionExpiresAt?: Date | null

  @Property({ name: 'error_code', type: 'text', nullable: true })
  errorCode?: string | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onCreate: () => new Date(), onUpdate: () => new Date() })
  updatedAt: Date = new Date()
}
