'use client'

import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { KpiCard } from '@open-mercato/ui/backend/charts'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import { formatBytes, formatHoursAgo, shortFingerprint } from './format'
import type { BackupStatusDto } from './types'

interface BackupKpiRowProps {
  status: BackupStatusDto | null
  loading: boolean
}

export function BackupKpiRow({ status, loading }: BackupKpiRowProps) {
  const t = useT()
  const locale = useLocale()

  const freshnessLabel = status
    ? status.freshnessState === 'ok'
      ? t('backups.ui.kpi.freshness.ok', 'Fresh')
      : status.freshnessState === 'stale'
        ? t('backups.ui.kpi.freshness.stale', 'Stale')
        : t('backups.ui.kpi.freshness.never', 'Never')
    : '—'

  const freshnessVariant =
    status?.freshnessState === 'ok'
      ? 'success'
      : status?.freshnessState === 'stale'
        ? 'warning'
        : 'neutral'

  const ageText = formatHoursAgo(status?.lastCompletedAt, locale)
  const freshnessFooter = status
    ? ageText
      ? t('backups.ui.kpi.freshness.lastAgo', 'Last backup {age} ago (threshold {hours} h)', {
          age: ageText,
          hours: status.freshnessThresholdHours,
        })
      : t('backups.ui.kpi.freshness.noCompleted', 'No completed backups yet (threshold {hours} h)', {
          hours: status.freshnessThresholdHours,
        })
    : undefined

  const encryptionValue = status
    ? status.recipientCount > 0
      ? t('backups.ui.kpi.encryption.recipients', 'age · {count} recipients', {
          count: status.recipientCount,
        })
      : t('backups.ui.kpi.notConfigured', 'Not configured')
    : '—'

  const encryptionFooter = status?.recipientSetFingerprint
    ? t('backups.ui.kpi.encryption.fingerprint', 'Recipient set {fingerprint}', {
        fingerprint: shortFingerprint(status.recipientSetFingerprint),
      })
    : t('backups.ui.kpi.encryption.missing', 'Set OM_BACKUP_RECIPIENTS_FILE')

  const retentionValue = status
    ? t('backups.ui.kpi.retention.days', '{days} days', { days: status.retentionDays })
    : '—'

  const retentionFooter = status
    ? t('backups.ui.kpi.retention.summary', 'Retention · {count} archives · {size}', {
        count: status.archiveCount,
        size: formatBytes(status.totalSizeBytes, locale),
      })
    : undefined

  const targetValue = status?.target?.label ?? t('backups.ui.kpi.notConfigured', 'Not configured')
  const targetProviderId = status?.target?.providerId ?? status?.destination?.providerId ?? null
  const targetFooter = status?.target
    ? targetProviderId
      ? targetProviderId
      : t('backups.ui.kpi.target.fromEnv', 'Target from environment')
    : t('backups.ui.kpi.target.missing', 'Set backup storage provider or directory in environment')

  return (
    <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-4" data-testid="backups-kpi-row">
      <KpiCard
        title={t('backups.ui.kpi.freshness.title', 'Freshness')}
        value={status ? 1 : null}
        loading={loading}
        formatValue={() => freshnessLabel}
        headerAction={
          status ? (
            <StatusBadge variant={freshnessVariant} dot>
              {freshnessLabel}
            </StatusBadge>
          ) : undefined
        }
        footer={
          freshnessFooter ? (
            <span className="text-xs text-muted-foreground">{freshnessFooter}</span>
          ) : undefined
        }
      />

      <KpiCard
        title={t('backups.ui.kpi.encryption.title', 'Encryption')}
        value={status ? status.recipientCount : null}
        loading={loading}
        formatValue={() => encryptionValue}
        footer={<span className="text-xs text-muted-foreground">{encryptionFooter}</span>}
      />

      <KpiCard
        title={t('backups.ui.kpi.retention.title', 'Retention')}
        value={status ? status.retentionDays : null}
        loading={loading}
        formatValue={() => retentionValue}
        footer={
          retentionFooter ? (
            <span className="text-xs text-muted-foreground">{retentionFooter}</span>
          ) : undefined
        }
      />

      <KpiCard
        title={t('backups.ui.kpi.target.title', 'Target')}
        value={status ? 1 : null}
        loading={loading}
        formatValue={() => targetValue}
        headerAction={
          status?.target?.mode ? (
            <StatusBadge variant="neutral">
              {status.target.mode === 'remote'
                ? t('backups.ui.kpi.target.modeRemote', 'Remote')
                : t('backups.ui.kpi.target.modeLocal', 'Local')}
            </StatusBadge>
          ) : undefined
        }
        footer={
          <span
            className={targetProviderId ? 'font-mono text-xs text-muted-foreground' : 'text-xs text-muted-foreground'}
            data-testid="backups-kpi-target-provider"
          >
            {targetFooter}
          </span>
        }
      />
    </div>
  )
}
