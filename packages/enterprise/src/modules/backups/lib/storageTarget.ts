import { createHash } from 'node:crypto'
import type { BackupStorageMode } from '@open-mercato/shared/lib/backups/storage-driver'
import type {
  BackupTargetConfig,
  ResolvedBackupConfig,
  ResolvedBackupDestination,
} from './config'
import { BUILTIN_DIRECTORY_PROVIDER_ID, BUILTIN_S3_PROVIDER_ID } from './storageHost'

/**
 * Computes the canonical target fingerprint for a resolved backup target.
 *
 * Built-in `directory` and `s3` targets (whether selected implicitly via legacy env vars or
 * explicitly via `OM_BACKUP_STORAGE_PROVIDER=open-mercato/directory|open-mercato/s3`) produce
 * the exact byte-for-byte legacy SHA-256 fingerprint for zero-friction backward compatibility.
 */
export function backupTargetFingerprint(target: BackupTargetConfig): string {
  if (target.kind === 'directory' && 'outputDir' in target) {
    return createHash('sha256').update(JSON.stringify([target.kind, target.outputDir])).digest('hex')
  }
  if (target.kind === 's3' && 'bucket' in target) {
    return createHash('sha256')
      .update(
        JSON.stringify([
          target.kind,
          target.bucket,
          target.region,
          target.endpoint,
          target.prefix,
          target.forcePathStyle,
        ]),
      )
      .digest('hex')
  }
  return target.fingerprint
}

export function getBackupTargetMode(target: BackupTargetConfig | null | undefined): BackupStorageMode | null {
  if (!target) return null
  if ('mode' in target && target.mode) return target.mode
  return target.kind === 'directory' ? 'local' : 'remote'
}

export function isRemoteBackupTarget(target: BackupTargetConfig | null | undefined): boolean {
  return getBackupTargetMode(target) === 'remote'
}

export function getBackupTargetProviderId(target: BackupTargetConfig | null | undefined): string | null {
  if (!target) return null
  if ('providerId' in target && target.providerId) return target.providerId
  if (target.kind === 'directory') return BUILTIN_DIRECTORY_PROVIDER_ID
  if (target.kind === 's3') return BUILTIN_S3_PROVIDER_ID
  return null
}

export function getBackupTargetTimeoutMs(target: BackupTargetConfig | null | undefined): number {
  if (!target) return 0
  if ('timeoutMs' in target && typeof target.timeoutMs === 'number') return target.timeoutMs
  return 0
}

export function getEffectiveDestinations(config: ResolvedBackupConfig): ResolvedBackupDestination[] {
  if (Array.isArray(config.destinations) && config.destinations.length > 0) {
    if (
      !config.multiDestination &&
      config.destinations.length === 1 &&
      config.destinations[0].target !== config.target
    ) {
      const { capabilities: _prevCapabilities, ...base } = config.destinations[0]
      const target = config.target
      return [
        {
          ...base,
          configured: target !== null,
          providerId: getBackupTargetProviderId(target) ?? base.providerId,
          kind: target?.kind ?? null,
          mode: getBackupTargetMode(target),
          ...(target?.capabilities ? { capabilities: target.capabilities } : {}),
          target,
          fingerprint: target ? backupTargetFingerprint(target) : null,
          label: target?.label ?? base.label,
        },
      ]
    }
    return config.destinations
  }
  const target = config.target
  const fingerprint = target ? backupTargetFingerprint(target) : null
  return [
    {
      id: config.defaultDestinationId ?? 'default',
      envKey: null,
      label: target?.label ?? (config.defaultDestinationId ?? 'default'),
      isDefault: true,
      configured: Boolean(config.configured && target),
      missing: config.missing ?? [],
      missingHints: config.missingHints ?? [],
      errorCode: config.providerErrorCode ?? null,
      providerId: getBackupTargetProviderId(target) ?? config.providerId ?? null,
      kind: target?.kind ?? null,
      mode: getBackupTargetMode(target),
      ...(target?.capabilities ? { capabilities: target.capabilities } : {}),
      target,
      fingerprint,
      locationSummary: target?.label ?? null,
      bucket: null,
      container: null,
      host: null,
      region: null,
      prefix: null,
      endpointHost: null,
      directoryName: null,
      retentionDays: config.retentionDays,
      freshnessHours: config.freshnessHours,
    },
  ]
}

export function findDestinationById(
  config: ResolvedBackupConfig,
  destinationId: string | null | undefined,
): ResolvedBackupDestination | null {
  if (!destinationId) return null
  return getEffectiveDestinations(config).find((dest) => dest.id === destinationId) ?? null
}

export function findDestinationByFingerprint(
  config: ResolvedBackupConfig,
  fingerprint: string | null | undefined,
): ResolvedBackupDestination | null {
  if (!fingerprint) return null
  return (
    getEffectiveDestinations(config).find(
      (dest) => dest.configured && dest.target !== null && dest.fingerprint === fingerprint,
    ) ?? null
  )
}

export function resolveRunDestination(
  config: ResolvedBackupConfig,
  run: {
    storageTargetFingerprint?: string | null
    storageDestinationId?: string | null
  },
): ResolvedBackupDestination | null {
  const destinations = getEffectiveDestinations(config)
  if (run.storageTargetFingerprint) {
    const byFp = destinations.find(
      (dest) => dest.configured && dest.target !== null && dest.fingerprint === run.storageTargetFingerprint,
    )
    if (byFp) return byFp
    // Fingerprint exists and does not match any currently configured destination -> foreign target
    return null
  }
  if (run.storageDestinationId) {
    const byId = destinations.find((dest) => dest.id === run.storageDestinationId)
    if (byId && byId.configured && byId.target) return byId
    return null
  }
  const defaultId = config.defaultDestinationId ?? 'default'
  const byDefault = destinations.find((dest) => dest.id === defaultId)
  if (byDefault && byDefault.configured && byDefault.target) return byDefault
  return destinations.find((dest) => dest.configured && dest.target !== null) ?? null
}

export function resolveRunTargetConfig(
  config: ResolvedBackupConfig,
  run: {
    storageTargetFingerprint?: string | null
    storageDestinationId?: string | null
  },
): BackupTargetConfig | null {
  return resolveRunDestination(config, run)?.target ?? null
}

export function withDestinationConfig(
  config: ResolvedBackupConfig,
  destination: ResolvedBackupDestination,
): ResolvedBackupConfig {
  const target = destination.target
  return {
    ...config,
    configured:
      config.recipients.length > 0 &&
      config.workspaceDir !== null &&
      config.sourceService !== null &&
      destination.configured &&
      target !== null,
    target,
    providerId: destination.providerId,
    retentionDays: destination.retentionDays,
    freshnessHours: destination.freshnessHours,
    targetSummary: target
      ? {
          kind: target.kind,
          providerId: getBackupTargetProviderId(target) ?? undefined,
          mode: getBackupTargetMode(target) ?? undefined,
          label: destination.label,
          ...(target.capabilities ? { capabilities: target.capabilities } : {}),
        }
      : null,
  }
}
