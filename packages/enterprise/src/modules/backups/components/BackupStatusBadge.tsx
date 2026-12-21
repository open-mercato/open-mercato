'use client'

import { useT } from '@open-mercato/shared/lib/i18n/context'
import { StatusBadge, type StatusMap } from '@open-mercato/ui/primitives/status-badge'
import type { BackupRunStatus, BackupVerifyStatus } from '../data/entities'

const RUN_STATUS_MAP: StatusMap<BackupRunStatus> = {
  pending: 'info',
  running: 'info',
  completed: 'success',
  failed: 'error',
  interrupted: 'warning',
  expired: 'neutral',
  deleted: 'neutral',
}

const VERIFY_STATUS_MAP: StatusMap<BackupVerifyStatus> = {
  none: 'neutral',
  running: 'info',
  passed: 'success',
  failed: 'error',
}

export function BackupRunStatusBadge({ status }: { status: BackupRunStatus }) {
  const t = useT()
  return (
    <StatusBadge variant={RUN_STATUS_MAP[status] ?? 'neutral'} dot>
      {t(`backups.ui.status.${status}`, status)}
    </StatusBadge>
  )
}

export function BackupVerifyStatusBadge({ status }: { status: BackupVerifyStatus }) {
  const t = useT()
  if (status === 'none') {
    return <span className="text-sm text-muted-foreground">—</span>
  }
  return (
    <StatusBadge variant={VERIFY_STATUS_MAP[status] ?? 'neutral'} appearance="light">
      {t(`backups.ui.verifyStatus.${status}`, status)}
    </StatusBadge>
  )
}
