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
  'queued',
  'running',
  'completed',
  'incomplete',
  'failed',
  'cancelled',
  'expired',
] as const
export type DataExitRunStatus = (typeof DATA_EXIT_RUN_STATUSES)[number]

export const DATA_EXIT_ACTIVE_STATUSES: readonly DataExitRunStatus[] = ['scheduled', 'queued', 'running']
export const DATA_EXIT_TERMINAL_STATUSES: readonly DataExitRunStatus[] = [
  'completed',
  'incomplete',
  'failed',
  'cancelled',
  'expired',
]

export const DATA_EXIT_ITEM_STATUSES = ['queued', 'running', 'done', 'failed', 'skipped'] as const
export type DataExitItemStatus = (typeof DATA_EXIT_ITEM_STATUSES)[number]
