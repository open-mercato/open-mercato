import { createLogger } from '@open-mercato/shared/lib/logger'
import {
  readRetentionDays,
  type ReadRetentionWindowOptions,
} from '@open-mercato/shared/lib/retention/windows'

export const AUDIT_LOGS_MODULE_ID = 'audit_logs'
export const ACTION_LOGS_TABLE = 'action_logs'
export const AUDIT_LOGS_RETENTION_WORKER_ID = 'audit_logs:retention-prune'
export const AUDIT_LOGS_RETENTION_SCHEDULE_KEY = 'audit_logs:retention-prune'

export const ACTION_LOGS_RETENTION_ENV_VAR = 'OM_AUDIT_LOGS_ACTION_LOGS_RETENTION_DAYS'
export const DEFAULT_ACTION_LOGS_RETENTION_DAYS = 365

export const ACTION_LOGS_TENANT_CONFIG_NAME = 'retention.actionLogDays'
export const ACTION_LOGS_LEGACY_CONFIG_NAME = 'audit_logs.retention.actionLogDays'

const logger = createLogger(AUDIT_LOGS_MODULE_ID).child({ component: 'retention' })

export function readActionLogsRetentionDays(
  options?: ReadRetentionWindowOptions,
): number | null {
  return readRetentionDays(
    ACTION_LOGS_RETENTION_ENV_VAR,
    DEFAULT_ACTION_LOGS_RETENTION_DAYS,
    {
      logger,
      ...options,
    },
  )
}
