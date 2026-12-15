'use client'

import { Database, KeyRound, Lock, ShieldCheck } from 'lucide-react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import { shortFingerprint } from './format'
import type { BackupStatusDto } from './types'

export interface BackupCustodyBarProps {
  status: BackupStatusDto | null
}

export function BackupCustodyBar({ status }: BackupCustodyBarProps) {
  const t = useT()
  if (!status) return null

  const destination = status.destination
  const recipientCount = destination?.recipientCount ?? status.recipientCount
  const fingerprint = destination?.recipientSetFingerprint ?? status.recipientSetFingerprint
  const verifyReady = destination?.verifyIdentityConfigured ?? false
  const sourceReady = destination?.sourceServiceConfigured ?? status.configured

  return (
    <section
      className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-border bg-card px-4 py-3 shadow-sm"
      data-testid="backups-custody-bar"
      aria-label={t('backups.ui.custody.ariaLabel', 'Shared encryption and custody')}
    >
      <div className="flex flex-wrap items-center gap-4 text-xs">
        <div className="flex items-center gap-2">
          <KeyRound className="size-4 shrink-0 text-muted-foreground" aria-hidden />
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium text-foreground">
              {recipientCount > 0
                ? t('backups.ui.custody.recipientsCount', 'age X25519 — {count} public keys', {
                    count: recipientCount,
                  })
                : t('backups.ui.kpi.notConfigured', 'Not configured')}
            </span>
            <span
              className="font-mono text-muted-foreground"
              title={fingerprint ?? undefined}
            >
              {fingerprint
                ? t('backups.ui.destination.fingerprint', 'Fingerprint {fingerprint}', {
                    fingerprint: shortFingerprint(fingerprint),
                  })
                : t('backups.ui.kpi.encryption.missing', 'Set OM_BACKUP_RECIPIENTS_FILE')}
            </span>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <ShieldCheck className="size-4 shrink-0 text-muted-foreground" aria-hidden />
          <span className="text-muted-foreground">
            {t('backups.ui.destination.verifyLabel', 'Offline verification')}
          </span>
          <StatusBadge variant={verifyReady ? 'success' : 'neutral'} dot>
            {verifyReady
              ? t('backups.ui.destination.verifyReady', 'Identity ready')
              : t('backups.ui.destination.verifyMissing', 'Identity not set')}
          </StatusBadge>
        </div>

        <div className="flex items-center gap-2">
          <Database className="size-4 shrink-0 text-muted-foreground" aria-hidden />
          <span className="font-medium text-foreground">
            {sourceReady
              ? t('backups.ui.destination.sourceReady', 'PostgreSQL service bound')
              : t('backups.ui.destination.sourceMissing', 'Source service missing')}
          </span>
        </div>
      </div>

      <span className="inline-flex items-center gap-1 rounded-full border border-border bg-muted/50 px-3 py-1 text-xs font-medium text-muted-foreground">
        <Lock className="size-3" aria-hidden />
        {t('backups.ui.custody.credentialsHidden', 'Credentials hidden — env-only')}
      </span>
    </section>
  )
}
