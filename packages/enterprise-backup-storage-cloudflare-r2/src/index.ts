import { z } from 'zod'
import {
  BACKUP_STORAGE_DRIVER_CONTRACT_VERSION,
  defineBackupStorageDriver,
  type BackupStorageDriverInstance,
  type BackupStorageEnvHint,
  type BackupStorageTargetDescriptor,
} from '@open-mercato/shared/lib/backups/storage-driver'
import {
  DEFAULT_REMOTE_TIMEOUT_MS,
  SigV4ObjectStorageClient,
  computeCanonicalTargetFingerprint,
  extractEndpointHost,
  normalizeStoragePrefix,
  requireEnterpriseBackupStorageEnabled,
  trimTrailingSlashes,
} from '@open-mercato/enterprise-backup-storage-kit'

export const CLOUDFLARE_R2_PROVIDER_ID = 'open-mercato/cloudflare-r2' as const

export const CLOUDFLARE_R2_REQUIRED_ENV: readonly BackupStorageEnvHint[] = [
  {
    envVar: 'OM_BACKUP_R2_ACCOUNT_ID',
    hintKey: 'backups.ui.unconfigured.items.OM_BACKUP_R2_ACCOUNT_ID',
    defaultHint: 'Cloudflare account ID for the R2 storage endpoint',
  },
  {
    envVar: 'OM_BACKUP_R2_BUCKET',
    hintKey: 'backups.ui.unconfigured.items.OM_BACKUP_R2_BUCKET',
    defaultHint: 'Target Cloudflare R2 bucket name',
  },
  {
    envVar: 'OM_BACKUP_R2_ACCESS_KEY_ID',
    hintKey: 'backups.ui.unconfigured.items.OM_BACKUP_R2_ACCESS_KEY_ID',
    defaultHint: 'Cloudflare R2 S3-API access key ID',
  },
  {
    envVar: 'OM_BACKUP_R2_SECRET_ACCESS_KEY',
    hintKey: 'backups.ui.unconfigured.items.OM_BACKUP_R2_SECRET_ACCESS_KEY',
    defaultHint: 'Cloudflare R2 S3-API secret access key',
  },
] as const

export const cloudflareR2SettingsSchema = z.object({
  accountId: z
    .string()
    .trim()
    .min(1, 'OM_BACKUP_R2_ACCOUNT_ID is required')
    .regex(/^[a-zA-Z0-9_-]+$/, 'OM_BACKUP_R2_ACCOUNT_ID must be alphanumeric'),
  bucket: z
    .string()
    .trim()
    .min(1, 'OM_BACKUP_R2_BUCKET is required'),
  accessKeyId: z
    .string()
    .trim()
    .min(1, 'OM_BACKUP_R2_ACCESS_KEY_ID is required'),
  secretAccessKey: z
    .string()
    .trim()
    .min(1, 'OM_BACKUP_R2_SECRET_ACCESS_KEY is required'),
  prefix: z.string().trim().optional().default('backups'),
  jurisdiction: z.enum(['eu', 'fedramp']).optional(),
  endpoint: z
    .string()
    .trim()
    .url('OM_BACKUP_R2_ENDPOINT must be a valid HTTP(S) URL')
    .optional(),
  timeoutMs: z.coerce.number().int().positive().max(24 * 60 * 60 * 1000).optional(),
})

export type CloudflareR2Settings = z.infer<typeof cloudflareR2SettingsSchema>

export function readCloudflareR2SettingsFromEnv(
  env: Record<string, string | undefined> = process.env,
): Record<string, unknown> {
  const jurisdictionRaw = env.OM_BACKUP_R2_JURISDICTION?.trim().toLowerCase()
  return {
    accountId: env.OM_BACKUP_R2_ACCOUNT_ID?.trim() ?? '',
    bucket: env.OM_BACKUP_R2_BUCKET?.trim() ?? '',
    accessKeyId: env.OM_BACKUP_R2_ACCESS_KEY_ID?.trim() ?? '',
    secretAccessKey: env.OM_BACKUP_R2_SECRET_ACCESS_KEY?.trim() ?? '',
    prefix: env.OM_BACKUP_R2_PREFIX?.trim() || 'backups',
    jurisdiction: jurisdictionRaw || undefined,
    endpoint: env.OM_BACKUP_R2_ENDPOINT?.trim() || undefined,
    timeoutMs: env.OM_BACKUP_R2_TIMEOUT_MS?.trim() || undefined,
  }
}

export function resolveCloudflareR2Endpoint(settings: CloudflareR2Settings): string {
  if (settings.endpoint) return trimTrailingSlashes(settings.endpoint)
  const acct = settings.accountId.toLowerCase()
  return settings.jurisdiction
    ? `https://${acct}.${settings.jurisdiction}.r2.cloudflarestorage.com`
    : `https://${acct}.r2.cloudflarestorage.com`
}

export function computeCloudflareR2Fingerprint(settings: CloudflareR2Settings): string {
  const normalizedPrefix = normalizeStoragePrefix(settings.prefix, 'backups')
  const normalizedEndpointHost = settings.endpoint ? extractEndpointHost(settings.endpoint) : null
  return computeCanonicalTargetFingerprint([
    CLOUDFLARE_R2_PROVIDER_ID,
    settings.accountId.toLowerCase(),
    settings.jurisdiction ?? 'default',
    settings.bucket,
    normalizedPrefix,
    normalizedEndpointHost ?? 'default',
  ])
}

function resolveCloudflareR2Descriptor(settings: CloudflareR2Settings) {
  const normalizedPrefix = normalizeStoragePrefix(settings.prefix, 'backups')
  const endpoint = resolveCloudflareR2Endpoint(settings)
  const endpointHost = extractEndpointHost(endpoint)
  const timeoutMs = settings.timeoutMs ?? DEFAULT_REMOTE_TIMEOUT_MS
  const fingerprint = computeCloudflareR2Fingerprint(settings)

  return {
    providerId: CLOUDFLARE_R2_PROVIDER_ID,
    kind: 'cloudflare-r2',
    mode: 'remote',
    label: `Cloudflare R2 · ${settings.bucket}`,
    fingerprint,
    timeoutMs,
    capabilities: {
      multipartUpload: true,
      chunkVerification: true,
      orphanedUploadCleanup: true,
      atomicManifestPublish: true,
    },
    destination: {
      bucket: settings.bucket,
      region: settings.jurisdiction ? `auto (${settings.jurisdiction})` : 'auto',
      prefix: normalizedPrefix,
      endpointHost,
    },
  } satisfies BackupStorageTargetDescriptor
}

export const cloudflareR2BackupStorageDriver = defineBackupStorageDriver<CloudflareR2Settings>({
  contractVersion: BACKUP_STORAGE_DRIVER_CONTRACT_VERSION,
  id: CLOUDFLARE_R2_PROVIDER_ID,
  kind: 'cloudflare-r2',
  mode: 'remote',
  edition: 'enterprise',
  settingsSchema: cloudflareR2SettingsSchema,
  resolveStaticDescriptor: resolveCloudflareR2Descriptor,
  create(settings): BackupStorageDriverInstance {
    requireEnterpriseBackupStorageEnabled()
    const endpoint = resolveCloudflareR2Endpoint(settings)
    const descriptor = resolveCloudflareR2Descriptor(settings)
    const { timeoutMs, destination: { prefix: normalizedPrefix } } = descriptor

    const client = new SigV4ObjectStorageClient({
      bucket: settings.bucket,
      region: 'auto',
      endpoint,
      prefix: normalizedPrefix,
      accessKeyId: settings.accessKeyId,
      secretAccessKey: settings.secretAccessKey,
      forcePathStyle: true,
      timeoutMs,
    })

    return {
      descriptor,
      storagePrefixForBackup(engineBackupId: string): string {
        return `${normalizedPrefix}/${engineBackupId}`
      },
      probe(operation, signal) {
        return client.probe(operation, signal)
      },
      uploadFile(storagePrefix, relativePath, localPath, signal) {
        return client.uploadFile(storagePrefix, relativePath, localPath, signal)
      },
      verifyUploadedChunk(storagePrefix, relativePath, expected, signal) {
        return client.verifyUploadedChunk(storagePrefix, relativePath, expected, signal)
      },
      listUploadedPaths(storagePrefix, signal) {
        return client.listUploadedPaths(storagePrefix, signal)
      },
      downloadFile(storagePrefix, relativePath, destPath, options) {
        return client.downloadFile(storagePrefix, relativePath, destPath, options)
      },
      downloadArtifact(storagePrefix, stagingDir, options) {
        return client.downloadArtifact(storagePrefix, stagingDir, options)
      },
      deleteArtifact(storagePrefix, signal) {
        return client.deleteArtifact(storagePrefix, signal)
      },
      cleanupOrphanedUploads(storagePrefix, signal) {
        return client.cleanupOrphanedUploads(storagePrefix, signal)
      },
    }
  },
})

export default cloudflareR2BackupStorageDriver
