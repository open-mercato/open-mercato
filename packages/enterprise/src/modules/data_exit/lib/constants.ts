export const DATA_EXIT_MODULE_ID = 'data_exit'
export const DATA_EXIT_RUN_QUEUE = 'data-exit-run'
export const DATA_EXIT_DISPATCH_QUEUE = 'data-exit-dispatch-due'
export const DATA_EXIT_EXPIRE_QUEUE = 'data-exit-expire'
export const DATA_EXIT_STORAGE_PARTITION = 'data_exit'
export const DATA_EXIT_PROGRESS_JOB_TYPE = 'data_exit.run.export'
export const DATA_EXIT_DEFAULT_PART_SIZE_BYTES = 1024 * 1024 * 1024
export const DATA_EXIT_MIN_PART_SIZE_BYTES = 64 * 1024 * 1024
export const DATA_EXIT_MAX_PART_SIZE_BYTES = 50 * 1024 * 1024 * 1024
export const DATA_EXIT_BATCH_SIZE = 1000
export const DATA_EXIT_MAX_ATTEMPTS = 3
export const DATA_EXIT_HEARTBEAT_INTERVAL_MS = 5000
export const DATA_EXIT_MANIFEST_SCHEMA_VERSION = 1

export const DATA_EXIT_RUN_STATUSES = [
  'scheduled',
  'pending_approval',
  'queued',
  'running',
  'completed',
  'incomplete',
  'refused',
  'failed',
  'cancelled',
  'expired',
] as const
export type DataExitRunStatus = (typeof DATA_EXIT_RUN_STATUSES)[number]

export const DATA_EXIT_ACTIVE_STATUSES: readonly DataExitRunStatus[] = ['scheduled', 'queued', 'running']
export const DATA_EXIT_ACTIVE_ERASURE_STATUSES: readonly DataExitRunStatus[] = [
  'pending_approval',
  'queued',
  'running',
  'incomplete',
]
export const DATA_EXIT_TERMINAL_STATUSES: readonly DataExitRunStatus[] = [
  'completed',
  'incomplete',
  'refused',
  'failed',
  'cancelled',
  'expired',
]

export const DATA_EXIT_ITEM_STATUSES = ['queued', 'running', 'done', 'incomplete', 'failed', 'skipped'] as const
export type DataExitItemStatus = (typeof DATA_EXIT_ITEM_STATUSES)[number]

export const DATA_EXIT_ERASURE_REASON_CODES = [
  'dsr_art17_request',
  'retention_review',
  'account_closure',
  'duplicate_cleanup',
  'other',
] as const
export type DataExitErasureReasonCode = (typeof DATA_EXIT_ERASURE_REASON_CODES)[number]

export const DATA_EXIT_ERASURE_REJECT_REASONS = ['other', 'wrong_subject', 'legal_hold'] as const
export type DataExitErasureRejectReason = (typeof DATA_EXIT_ERASURE_REJECT_REASONS)[number]

export const DATA_EXIT_ERASURE_PLAN_TTL_MS = 15 * 60_000
export const DATA_EXIT_ERASURE_APPROVAL_TTL_MS = 72 * 3_600_000
export const DATA_EXIT_ERASURE_INCOMPLETE_SCRUB_MS = 30 * 86_400_000
export const DATA_EXIT_ERASURE_REPORT_RETENTION_DAYS_DEFAULT = 90
export const DATA_EXIT_REQUIRE_TWO_PERSON_APPROVAL_KEY = 'data_exit.requireTwoPersonErasureApproval'

export function isErasureRunKind(kind: string | null | undefined): kind is 'subject_anonymize' | 'subject_delete' {
  return kind === 'subject_anonymize' || kind === 'subject_delete'
}
