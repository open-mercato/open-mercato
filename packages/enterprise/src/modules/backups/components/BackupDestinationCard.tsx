'use client'

import { Cloud, HardDrive, KeyRound, Lock, Server, ShieldCheck } from 'lucide-react'
import type { BackupStorageKind } from '@open-mercato/shared/lib/backups/storage-driver'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import { shortFingerprint } from './format'
import type { BackupStatusDto } from './types'

interface BackupDestinationCardProps {
  status: BackupStatusDto | null
}

function renderProviderTypeLabel(
  kind: BackupStorageKind | null,
  t: ReturnType<typeof useT>,
): string {
  switch (kind) {
    case 's3':
      return t('backups.ui.destination.typeS3', 'S3-compatible object storage')
    case 'cloudflare-r2':
      return t('backups.ui.destination.typeCloudflareR2', 'Cloudflare R2')
    case 'gcs':
      return t('backups.ui.destination.typeGcs', 'Google Cloud Storage')
    case 'azure-blob':
      return t('backups.ui.destination.typeAzureBlob', 'Azure Blob Storage')
    case 'ssh':
      return t('backups.ui.destination.typeSsh', 'SSH/SFTP storage host')
    case 'directory':
      return t('backups.ui.destination.typeDirectory', 'Private host directory')
    case 'custom':
      return t('backups.ui.destination.typeCustom', 'Custom storage provider')
    default:
      return t('backups.ui.destination.typeUnconfigured', 'Not configured')
  }
}

export function BackupDestinationCard({ status }: BackupDestinationCardProps) {
  const t = useT()
  if (!status) return null

  const destination = status.destination
  const kind = destination?.kind ?? status.target?.kind ?? null
  const providerId = destination?.providerId ?? status.target?.providerId ?? null
  const isDirectory = kind === 'directory'
  const isSsh = kind === 'ssh'

  const targetTypeLabel = renderProviderTypeLabel(kind, t)

  let locationSummary: string
  if (isSsh) {
    locationSummary = [
      destination?.host,
      destination?.prefix ?? destination?.directoryName,
    ]
      .filter(Boolean)
      .join(' · ') || status.target?.label || '—'
  } else if (kind === 'azure-blob') {
    locationSummary = [
      destination?.container
        ? `${destination.container}${destination.prefix ? `/${destination.prefix}` : ''}`
        : status.target?.label,
      destination?.endpointHost,
    ]
      .filter(Boolean)
      .join(' · ')
  } else if (kind && !isDirectory) {
    locationSummary = [
      destination?.bucket
        ? `${destination.bucket}${destination.prefix ? `/${destination.prefix}` : ''}`
        : status.target?.label,
      destination?.region,
      destination?.endpointHost,
    ]
      .filter(Boolean)
      .join(' · ')
  } else if (isDirectory) {
    locationSummary = status.target?.label ?? destination?.directoryName ?? '—'
  } else {
    locationSummary = t('backups.ui.destination.noTarget', 'Set storage provider or directory env vars on host')
  }

  const recipientCount = destination?.recipientCount ?? status.recipientCount
  const fingerprint = destination?.recipientSetFingerprint ?? status.recipientSetFingerprint
  const verifyReady = destination?.verifyIdentityConfigured ?? false
  const sourceReady = destination?.sourceServiceConfigured ?? status.configured

  return (
    <section
      className="flex flex-col gap-4 rounded-xl border border-border bg-card p-5"
      data-testid="backups-destination-card"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <div className="flex h-8 w-8 items-center justify-center rounded-lg border border-border bg-muted/50 text-foreground">
            {isSsh ? (
              <Server className="h-4 w-4" aria-hidden />
            ) : isDirectory ? (
              <HardDrive className="h-4 w-4" aria-hidden />
            ) : (
              <Cloud className="h-4 w-4" aria-hidden />
            )}
          </div>
          <div>
            <h2 className="text-sm font-semibold text-foreground">
              {t('backups.ui.destination.title', 'Archive destination & encryption custody')}
            </h2>
            <p className="text-xs text-muted-foreground">
              {t(
                'backups.ui.destination.subtitle',
                'Where encrypted backups are stored and who can decrypt them. Credentials and secret keys are never stored or displayed here.',
              )}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {providerId ? (
            <span
              className="inline-flex items-center rounded-full border border-border bg-muted/50 px-2.5 py-0.5 font-mono text-xs font-medium text-foreground"
              data-testid="backups-destination-provider-badge"
            >
              {providerId}
            </span>
          ) : null}
          <StatusBadge variant={status.configured ? 'success' : 'warning'} dot>
            {status.configured
              ? t('backups.ui.destination.ready', 'Target ready')
              : t('backups.ui.destination.incomplete', 'Setup incomplete')}
          </StatusBadge>
          <span className="inline-flex items-center gap-1 rounded-full border border-border bg-muted/40 px-2.5 py-0.5 text-xs font-medium text-muted-foreground">
            <Lock className="h-3 w-3" aria-hidden />
            {t('backups.ui.destination.credentialsHidden', 'Credentials hidden · env-only')}
          </span>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <div className="flex flex-col gap-1 rounded-lg border border-border bg-muted/20 p-3">
          <span className="text-xs font-medium text-muted-foreground">
            {t('backups.ui.destination.storageTarget', 'Storage destination')}
          </span>
          <span className="text-sm font-semibold text-foreground">{targetTypeLabel}</span>
          <span className="truncate font-mono text-xs text-muted-foreground" title={locationSummary}>
            {locationSummary}
          </span>
        </div>

        <div className="flex flex-col gap-1 rounded-lg border border-border bg-muted/20 p-3">
          <span className="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground">
            <KeyRound className="h-3.5 w-3.5" aria-hidden />
            {t('backups.ui.destination.recipientsLabel', 'Encryption recipients')}
          </span>
          <span className="text-sm font-semibold text-foreground">
            {recipientCount > 0
              ? t('backups.ui.destination.recipientsCount', 'age X25519 · {count} public keys', {
                  count: recipientCount,
                })
              : t('backups.ui.kpi.notConfigured', 'Not configured')}
          </span>
          <span
            className="truncate font-mono text-xs text-muted-foreground"
            title={fingerprint ?? undefined}
          >
            {fingerprint
              ? t('backups.ui.destination.fingerprint', 'Fingerprint {fingerprint}', {
                  fingerprint: shortFingerprint(fingerprint),
                })
              : t('backups.ui.kpi.encryption.missing', 'Set OM_BACKUP_RECIPIENTS_FILE')}
          </span>
        </div>

        <div className="flex flex-col gap-1 rounded-lg border border-border bg-muted/20 p-3">
          <span className="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground">
            <ShieldCheck className="h-3.5 w-3.5" aria-hidden />
            {t('backups.ui.destination.verifyLabel', 'Offline verification')}
          </span>
          <div className="flex items-center gap-2">
            <StatusBadge variant={verifyReady ? 'success' : 'neutral'} dot>
              {verifyReady
                ? t('backups.ui.destination.verifyReady', 'Identity ready')
                : t('backups.ui.destination.verifyMissing', 'Identity not set')}
            </StatusBadge>
          </div>
          <span className="text-xs text-muted-foreground">
            {verifyReady
              ? t('backups.ui.destination.verifyReadyHint', 'Cryptographic verify enabled')
              : t('backups.ui.destination.verifyMissingHint', 'Set OM_BACKUP_IDENTITY_FILE')}
          </span>
        </div>

        <div className="flex flex-col gap-1 rounded-lg border border-border bg-muted/20 p-3">
          <span className="text-xs font-medium text-muted-foreground">
            {t('backups.ui.destination.custodyLabel', 'Source & credentials')}
          </span>
          <span className="text-sm font-semibold text-foreground">
            {sourceReady
              ? t('backups.ui.destination.sourceReady', 'PostgreSQL service bound')
              : t('backups.ui.destination.sourceMissing', 'Source service missing')}
          </span>
          <span className="text-xs text-muted-foreground">
            {t('backups.ui.destination.custodyHint', 'Keys & secrets stay in host env')}
          </span>
        </div>
      </div>
    </section>
  )
}
