import { OptionalProps } from '@mikro-orm/core'
import { Entity, Index, PrimaryKey, Property, Unique } from '@mikro-orm/decorators/legacy'
import type { DataExitProfile } from '@open-mercato/shared/modules/data-exit'
import type {
  PrivacyEraseBlocker,
  PrivacyEraseMode,
  PrivacyErasePending,
  PrivacyErasePhase,
  PrivacyEraseReceiptResults,
  PrivacyEraseTableBreakdown,
  PrivacyErasureRecordRef,
  PrivacyHardDeletePolicy,
  PrivacyRetainedEntry,
  PrivacySubject,
} from '@open-mercato/shared/modules/privacy'
import type {
  DataExitErasureReasonCode,
  DataExitItemStatus,
  DataExitRunStatus,
} from '../lib/constants'
import type { DataExitGdprReturnSummary } from '../lib/gdprReturn'
import type { ManifestExternalObjectEntry, ManifestUnresolvedSource } from '../lib/manifest'

export type DataExitRunTotals = {
  records: number
  files: number
  bytes: number
  parts: number
}

export type DataExitGdprReturnCheckpointState = {
  writtenExternalObjectKeys?: string[]
  completedExternalSources?: string[]
  externalObjectResults?: ManifestExternalObjectEntry[]
  runtimeUnresolvedSources?: ManifestUnresolvedSource[]
  runtimeOmittedColumns?: Record<string, string[]>
  runtimeOmittedNestedPaths?: Record<string, string[]>
}

export type DataExitRunCheckpointState = {
  failedFiles: Array<{ attachmentId: string; reason: string }>
  pendingAttachmentIds?: string[]
  pendingPartUploads?: string[]
  profile?: DataExitProfile
  gdprReturn?: DataExitGdprReturnCheckpointState
  gdprReturnSummary?: DataExitGdprReturnSummary | null
}

export type DataExitRunKind = 'scope' | 'subject' | 'subject_anonymize' | 'subject_delete'

export type DataExitErasureReportClassEntry = {
  classId: string
  moduleId: string
  erasePhase: PrivacyErasePhase
  status: DataExitItemStatus
  deleted: number
  anonymized: number
  retained: PrivacyRetainedEntry[]
  tableBreakdown: PrivacyEraseTableBreakdown[]
  errorCode?: string | null
}

export type DataExitErasureReport = {
  schemaVersion: 1
  runId: string
  mode: PrivacyEraseMode
  policy: PrivacyHardDeletePolicy
  via: 'ui' | 'api' | 'cli'
  reasonCode: DataExitErasureReasonCode | null
  ticketRef: string | null
  tenantId: string
  organizationId: string | null
  requestedByUserId: string | null
  approvedByUserId: string | null
  startedAt: string | null
  finishedAt: string | null
  subjects: PrivacySubject[]
  identifierKinds: string[]
  escalatedSubjects: PrivacySubject[]
  classes: DataExitErasureReportClassEntry[]
  notCovered: Array<{ moduleId: string; reason: string; tables?: string[] }>
  knownLimits: string[]
  backupRestoreNotice: string
  totals: {
    deleted: number
    anonymized: number
    retained: number
    filesDeleted: number
  }
  certificateSha256: string
}

export type DataExitErasureCheckpoint = {
  version: 1
  via: 'ui' | 'api' | 'cli'
  lockedSubjects: PrivacySubject[]
  escalatedSubjects: PrivacySubject[]
  touchedRefs: PrivacyErasureRecordRef[]
  deletedRefs: PrivacyErasureRecordRef[]
  anonymizedRefs: PrivacyErasureRecordRef[]
  attachmentOwnerRefs?: PrivacyErasureRecordRef[]
  filesToDelete: string[]
  receiptWatermark: number
  cleanupWatermark: number
  ownerReceipts?: { [Kind in keyof PrivacyEraseReceiptResults]?: Record<string, PrivacyEraseReceiptResults[Kind]> }
  effectsStarted?: boolean
  domainEffectsCommitted: boolean
  blockers?: PrivacyEraseBlocker[]
  notCovered?: Array<{ moduleId: string; reason: string; tables?: string[] }>
}

export type DataExitRunItemErasureCheckpoint = {
  version: 1
  erasePhase: PrivacyErasePhase
  deleted: number
  anonymized: number
  retained: PrivacyRetainedEntry[]
  tableBreakdown: PrivacyEraseTableBreakdown[]
  pending: PrivacyErasePending | null
  receiptId?: string
  completedSubjects?: string[]
  watermark?: number
}

export type DataExitSubjectRequestSubject = {
  kind: string
  id: string
  maskedLabel?: string
}

export type DataExitSubjectRequest = {
  subjects: DataExitSubjectRequestSubject[]
  identifiers?: Array<{ kind: string; value: string }>
  submittedByActorId?: string | null
  submittedByIsApiKey?: boolean
  sealedManifest?: {
    files: Array<{ attachmentId: string; fileName: string; path: string }>
    related: Array<{ kind: string; id: string }>
    legacyIncomplete?: boolean
  }
}

export type DataExitEstimateSnapshot = {
  modules: Array<{
    moduleId: string
    strategyId: string
    format: string
    records: number
    files: number
    bytes: number
    exact: boolean
  }>
  totals: { records: number; files: number; bytes: number }
  estimatedParts: number
  computedAt: string
}

@Entity({ tableName: 'data_exit_runs' })
@Index({ name: 'data_exit_runs_tenant_created_idx', properties: ['tenantId', 'createdAt'] })
@Index({ name: 'data_exit_runs_status_scheduled_idx', properties: ['status', 'scheduledFor'] })
export class DataExitRun {
  [OptionalProps]?: 'createdAt' | 'updatedAt' | 'kind' | 'includeFiles' | 'archiveEncrypted' | 'resumable' | 'attempt' | 'cancelRequested'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'organization_id', type: 'uuid', nullable: true })
  organizationId?: string | null

  @Property({ type: 'text', default: 'scope' })
  kind: DataExitRunKind = 'scope'

  @Property({ name: 'subject_request', type: 'jsonb', nullable: true })
  subjectRequest?: DataExitSubjectRequest | null

  @Property({ name: 'origin_key', type: 'text', nullable: true })
  originKey?: string | null

  @Property({ name: 'origin_ref', type: 'jsonb', nullable: true })
  originRef?: Record<string, unknown> | null

  @Property({ type: 'text' })
  mode!: 'encrypted' | 'plain'

  @Property({ name: 'include_files', type: 'boolean', default: true })
  includeFiles: boolean = true

  @Property({ name: 'archive_encrypted', type: 'boolean', default: false })
  archiveEncrypted: boolean = false

  @Property({ name: 'archive_password', type: 'text', nullable: true })
  archivePassword?: string | null

  @Property({ name: 'part_size_bytes', type: 'bigint' })
  partSizeBytes!: string

  @Property({ name: 'module_ids', type: 'jsonb', nullable: true })
  moduleIds?: string[] | null

  @Property({ type: 'text' })
  status!: DataExitRunStatus

  @Property({ name: 'scheduled_for', type: Date, nullable: true })
  scheduledFor?: Date | null

  @Property({ name: 'started_at', type: Date, nullable: true })
  startedAt?: Date | null

  @Property({ name: 'finished_at', type: Date, nullable: true })
  finishedAt?: Date | null

  @Property({ name: 'retention_expires_at', type: Date, nullable: true })
  retentionExpiresAt?: Date | null

  @Property({ name: 'requested_by_user_id', type: 'uuid', nullable: true })
  requestedByUserId?: string | null

  @Property({ name: 'progress_job_id', type: 'uuid', nullable: true })
  progressJobId?: string | null

  @Property({ type: 'jsonb', nullable: true })
  totals?: DataExitRunTotals | null

  @Property({ type: 'jsonb', nullable: true })
  estimate?: DataExitEstimateSnapshot | null

  @Property({ type: 'jsonb', nullable: true })
  checkpoint?: DataExitRunCheckpointState | null

  @Property({ type: 'boolean', default: false })
  resumable: boolean = false

  @Property({ type: 'integer', default: 0 })
  attempt: number = 0

  @Property({ name: 'lease_id', type: 'uuid', nullable: true })
  leaseId?: string | null

  @Property({ name: 'last_heartbeat_at', type: Date, nullable: true })
  lastHeartbeatAt?: Date | null

  @Property({ name: 'cancel_requested', type: 'boolean', default: false })
  cancelRequested: boolean = false

  @Property({ name: 'error_code', type: 'text', nullable: true })
  errorCode?: string | null

  @Property({ name: 'erasure_policy', type: 'text', nullable: true })
  erasurePolicy?: PrivacyHardDeletePolicy | null

  @Property({ name: 'reason_code', type: 'text', nullable: true })
  reasonCode?: DataExitErasureReasonCode | null

  @Property({ name: 'ticket_ref', type: 'text', nullable: true })
  ticketRef?: string | null

  @Property({ name: 'subject_keys', type: 'jsonb', nullable: true })
  subjectKeys?: string[] | null

  @Property({ name: 'plan_hash', type: 'text', nullable: true })
  planHash?: string | null

  @Property({ name: 'report_expires_at', type: Date, nullable: true })
  reportExpiresAt?: Date | null

  @Property({ name: 'approval_expires_at', type: Date, nullable: true })
  approvalExpiresAt?: Date | null

  @Property({ name: 'approved_by_user_id', type: 'uuid', nullable: true })
  approvedByUserId?: string | null

  @Property({ name: 'approved_at', type: Date, nullable: true })
  approvedAt?: Date | null

  @Property({ name: 'rejected_by_user_id', type: 'uuid', nullable: true })
  rejectedByUserId?: string | null

  @Property({ name: 'rejected_at', type: Date, nullable: true })
  rejectedAt?: Date | null

  @Property({ name: 'erasure_report', type: 'jsonb', nullable: true })
  erasureReport?: DataExitErasureReport | null

  @Property({ name: 'erasure_checkpoint', type: 'jsonb', nullable: true })
  erasureCheckpoint?: DataExitErasureCheckpoint | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onCreate: () => new Date(), onUpdate: () => new Date() })
  updatedAt: Date = new Date()

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt?: Date | null
}

@Entity({ tableName: 'data_exit_run_items' })
@Index({ name: 'data_exit_run_items_run_module_idx', properties: ['runId', 'moduleId'] })
export class DataExitRunItem {
  [OptionalProps]?: 'createdAt' | 'updatedAt' | 'format' | 'position' | 'recordsDone' | 'bytesDone' | 'filesDone' | 'restarted'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'run_id', type: 'uuid' })
  runId!: string

  @Property({ name: 'module_id', type: 'text' })
  moduleId!: string

  @Property({ name: 'strategy_id', type: 'text' })
  strategyId!: string

  @Property({ type: 'text', default: 'json' })
  format: string = 'json'

  @Property({ type: 'integer', default: 0 })
  position: number = 0

  @Property({ type: 'text' })
  status!: DataExitItemStatus

  @Property({ name: 'records_done', type: 'bigint', default: '0' })
  recordsDone: string = '0'

  @Property({ name: 'records_estimated', type: 'bigint', nullable: true })
  recordsEstimated?: string | null

  @Property({ name: 'bytes_done', type: 'bigint', default: '0' })
  bytesDone: string = '0'

  @Property({ name: 'files_done', type: 'integer', default: 0 })
  filesDone: number = 0

  @Property({ type: 'jsonb', nullable: true })
  cursor?: unknown

  @Property({ type: 'boolean', default: false })
  restarted: boolean = false

  @Property({ name: 'error_code', type: 'text', nullable: true })
  errorCode?: string | null

  @Property({ name: 'erasure_checkpoint', type: 'jsonb', nullable: true })
  erasureCheckpoint?: DataExitRunItemErasureCheckpoint | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onCreate: () => new Date(), onUpdate: () => new Date() })
  updatedAt: Date = new Date()

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt?: Date | null
}

@Entity({ tableName: 'data_exit_parts' })
@Unique({ name: 'data_exit_parts_run_seq_unique', properties: ['runId', 'seq'] })
export class DataExitPart {
  [OptionalProps]?: 'createdAt' | 'updatedAt' | 'entries' | 'oversize'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'run_id', type: 'uuid' })
  runId!: string

  @Property({ type: 'integer' })
  seq!: number

  @Property({ name: 'storage_key', type: 'text' })
  storageKey!: string

  @Property({ name: 'size_bytes', type: 'bigint' })
  sizeBytes!: string

  @Property({ type: 'text' })
  sha256!: string

  @Property({ type: 'integer', default: 0 })
  entries: number = 0

  @Property({ type: 'boolean', default: false })
  oversize: boolean = false

  @Property({ name: 'sealed_at', type: Date })
  sealedAt!: Date

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onCreate: () => new Date(), onUpdate: () => new Date() })
  updatedAt: Date = new Date()

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt?: Date | null
}

@Entity({ tableName: 'data_exit_part_files' })
@Unique({ name: 'data_exit_part_files_run_attachment_unique', properties: ['runId', 'attachmentId'] })
export class DataExitPartFile {
  [OptionalProps]?: 'createdAt' | 'updatedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'run_id', type: 'uuid' })
  runId!: string

  @Property({ name: 'part_seq', type: 'integer' })
  partSeq!: number

  @Property({ name: 'attachment_id', type: 'uuid' })
  attachmentId!: string

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onCreate: () => new Date(), onUpdate: () => new Date() })
  updatedAt: Date = new Date()

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt?: Date | null
}
