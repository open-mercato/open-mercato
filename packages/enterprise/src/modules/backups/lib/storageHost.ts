import { chmod, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'
import { createLogger } from '@open-mercato/shared/lib/logger'
import {
  BACKUP_STORAGE_DRIVER_CONTRACT_VERSION,
  BACKUP_STORAGE_PROVIDER_ENV,
  BackupStorageDriverError,
  readBackupStorageProviderManifest,
  type BackupStorageCapabilities,
  type BackupStorageDownloadOptions,
  type BackupStorageDriverDefinition,
  type BackupStorageDriverInstance,
  type BackupStorageEnvHint,
  type BackupStorageKind,
  type BackupStorageMode,
  type BackupStorageProbeResult,
  type BackupStorageProviderRegistration,
  type BackupStorageTargetDescriptor,
} from '@open-mercato/shared/lib/backups/storage-driver'
import { manifestSchema, type Manifest } from './engine/schemas'

export const BUILTIN_DIRECTORY_PROVIDER_ID = 'open-mercato/directory' as const
export const BUILTIN_S3_PROVIDER_ID = 'open-mercato/s3' as const
const MAX_MANIFEST_BYTES = 1024 * 1024

const logger = createLogger('backups').child({ component: 'storageHost' })

export const BUILTIN_DIRECTORY_CAPABILITIES: BackupStorageCapabilities = {
  multipartUpload: false,
  chunkVerification: false,
  orphanedUploadCleanup: false,
  atomicManifestPublish: true,
}

export const BUILTIN_S3_CAPABILITIES: BackupStorageCapabilities = {
  multipartUpload: true,
  chunkVerification: true,
  orphanedUploadCleanup: true,
  atomicManifestPublish: true,
}

export interface PluginBackupStorageResolution {
  readonly ok: boolean
  readonly providerId: string
  readonly driver?: BackupStorageDriverInstance
  readonly descriptor?: BackupStorageTargetDescriptor
  readonly missing: string[]
  readonly missingHints: BackupStorageEnvHint[]
  readonly errorCode?: string
  readonly errorMessage?: string
}

export function isEnterpriseBackupsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return (
    parseBooleanWithDefault(env.OM_ENABLE_ENTERPRISE_MODULES, false) &&
    parseBooleanWithDefault(env.OM_ENABLE_ENTERPRISE_MODULES_BACKUPS, false)
  )
}

export function collectStaleLegacyBackupTargetWarnings(
  explicitProviderId: string,
  env: Record<string, string | undefined> = process.env,
): string[] {
  const warnings: string[] = []
  const hasS3Bucket = Boolean(env.OM_BACKUP_S3_BUCKET?.trim())
  const hasOutputDir = Boolean(env.OM_BACKUP_OUTPUT_DIR?.trim())
  if (explicitProviderId !== BUILTIN_S3_PROVIDER_ID && hasS3Bucket) {
    warnings.push(
      `OM_BACKUP_S3_BUCKET is set alongside explicit ${BACKUP_STORAGE_PROVIDER_ENV}=${explicitProviderId} and will be ignored.`,
    )
  }
  if (explicitProviderId !== BUILTIN_DIRECTORY_PROVIDER_ID && hasOutputDir) {
    warnings.push(
      `OM_BACKUP_OUTPUT_DIR is set alongside explicit ${BACKUP_STORAGE_PROVIDER_ENV}=${explicitProviderId} and will be ignored.`,
    )
  }
  return warnings
}

function findUnsetRequiredEnv(
  requiredEnv: readonly BackupStorageEnvHint[],
  env: Record<string, string | undefined>,
): BackupStorageEnvHint[] {
  return requiredEnv.filter((hint) => !env[hint.envVar]?.trim())
}

function validateLoadedDriverDefinition(
  registration: BackupStorageProviderRegistration,
  definition: unknown,
): BackupStorageDriverDefinition {
  if (!definition || typeof definition !== 'object') {
    throw new BackupStorageDriverError(
      'incompatible_driver',
      `Backup storage driver "${registration.id}" did not export a valid driver definition.`,
    )
  }
  const def = definition as Partial<BackupStorageDriverDefinition>
  if (def.contractVersion !== BACKUP_STORAGE_DRIVER_CONTRACT_VERSION) {
    throw new BackupStorageDriverError(
      'incompatible_driver',
      `Backup storage driver "${registration.id}" uses unsupported contractVersion=${String(def.contractVersion)}.`,
    )
  }
  if (
    def.id !== registration.id ||
    def.kind !== registration.kind ||
    def.mode !== registration.mode ||
    def.edition !== registration.edition
  ) {
    throw new BackupStorageDriverError(
      'incompatible_driver',
      `Backup storage driver "${registration.id}" metadata does not match its package registration.`,
    )
  }
  if (!def.settingsSchema || typeof def.settingsSchema.safeParse !== 'function' || typeof def.create !== 'function') {
    throw new BackupStorageDriverError(
      'incompatible_driver',
      `Backup storage driver "${registration.id}" is missing settingsSchema or create().`,
    )
  }
  return def as BackupStorageDriverDefinition
}

/**
 * Resolves a registered non-built-in backup storage provider from the app manifest (or test overrides).
 * Enforces Enterprise edition gates BEFORE calling `settings()` or `load()`.
 */
export async function resolveRegisteredBackupStorageProvider(
  providerId: string,
  env: Record<string, string | undefined> = process.env,
  options: {
    registrations?: readonly BackupStorageProviderRegistration[]
    staticOnly?: boolean
    describeOnly?: boolean
  } = {},
): Promise<PluginBackupStorageResolution> {
  const registrations = options.registrations ?? (await readBackupStorageProviderManifest())
  const registration = registrations.find((entry) => entry.id === providerId)
  if (!registration) {
    return {
      ok: false,
      providerId,
      missing: [BACKUP_STORAGE_PROVIDER_ENV],
      missingHints: [
        {
          envVar: BACKUP_STORAGE_PROVIDER_ENV,
          hintKey: 'backups.ui.unconfigured.items.OM_BACKUP_STORAGE_PROVIDER_UNREGISTERED',
          defaultHint: `Register backup storage provider "${providerId}" in src/providers/backup-storage.ts and run yarn generate`,
        },
      ],
      errorCode: 'not_registered',
      errorMessage: `Backup storage provider "${providerId}" is not registered.`,
    }
  }

  if (registration.edition === 'enterprise' && !isEnterpriseBackupsEnabled(env)) {
    return {
      ok: false,
      providerId,
      missing: ['OM_ENABLE_ENTERPRISE_MODULES', 'OM_ENABLE_ENTERPRISE_MODULES_BACKUPS'],
      missingHints: [
        {
          envVar: 'OM_ENABLE_ENTERPRISE_MODULES',
          defaultHint: 'Enable Enterprise modules to activate Enterprise backup storage providers',
        },
        {
          envVar: 'OM_ENABLE_ENTERPRISE_MODULES_BACKUPS',
          defaultHint: 'Enable the Enterprise Backups module',
        },
      ],
      errorCode: 'enterprise_required',
      errorMessage: `Backup storage provider "${providerId}" requires Enterprise Backups to be enabled.`,
    }
  }

  if (options.staticOnly) {
    const unsetHints = findUnsetRequiredEnv(registration.requiredEnv, env)
    return {
      ok: unsetHints.length === 0,
      providerId,
      missing: unsetHints.map((h) => h.envVar),
      missingHints: unsetHints,
    }
  }

  let rawSettings: unknown
  try {
    rawSettings = registration.settings(env)
  } catch (error) {
    const unsetHints = findUnsetRequiredEnv(registration.requiredEnv, env)
    return {
      ok: false,
      providerId,
      missing: unsetHints.length > 0 ? unsetHints.map((h) => h.envVar) : [BACKUP_STORAGE_PROVIDER_ENV],
      missingHints: unsetHints,
      errorCode: 'invalid_settings',
      errorMessage: error instanceof Error ? error.message : 'Failed to read provider settings.',
    }
  }

  let definition: BackupStorageDriverDefinition
  try {
    const loaded = await registration.load()
    definition = validateLoadedDriverDefinition(registration, loaded)
  } catch (error) {
    const err =
      error instanceof BackupStorageDriverError
        ? error
        : new BackupStorageDriverError(
            'incompatible_driver',
            `Failed to load backup storage driver "${providerId}".`,
            { cause: error },
          )
    return {
      ok: false,
      providerId,
      missing: [BACKUP_STORAGE_PROVIDER_ENV],
      missingHints: [
        {
          envVar: BACKUP_STORAGE_PROVIDER_ENV,
          defaultHint: err.message,
        },
      ],
      errorCode: err.code,
      errorMessage: err.message,
    }
  }

  const parsed = definition.settingsSchema.safeParse(rawSettings)
  if (!parsed.success) {
    const unsetHints = findUnsetRequiredEnv(registration.requiredEnv, env)
    const fallbackMissing =
      unsetHints.length > 0
        ? unsetHints.map((h) => h.envVar)
        : Array.from(
            new Set(
              parsed.error.issues
                .map((issue) => {
                  const match = issue.message.match(/\bOM_BACKUP_[A-Z0-9_]+\b/)
                  return match ? match[0] : BACKUP_STORAGE_PROVIDER_ENV
                })
                .filter(Boolean),
            ),
          )
    const hintMap = new Map(registration.requiredEnv.map((h) => [h.envVar, h]))
    const missingHints: BackupStorageEnvHint[] = fallbackMissing.map(
      (envVar) =>
        hintMap.get(envVar) ?? {
          envVar,
          defaultHint: `Check ${envVar} configuration for provider ${providerId}`,
        },
    )
    return {
      ok: false,
      providerId,
      missing: fallbackMissing,
      missingHints,
      errorCode: 'invalid_settings',
      errorMessage: `Invalid configuration for backup storage provider "${providerId}".`,
    }
  }

  if (options.describeOnly && definition.resolveStaticDescriptor) {
    try {
      return {
        ok: true,
        providerId,
        descriptor: definition.resolveStaticDescriptor(parsed.data),
        missing: [],
        missingHints: [],
      }
    } catch {
      const message = `Invalid configuration for backup storage provider "${providerId}".`
      return {
        ok: false,
        providerId,
        missing: [BACKUP_STORAGE_PROVIDER_ENV],
        missingHints: [{ envVar: BACKUP_STORAGE_PROVIDER_ENV, defaultHint: message }],
        errorCode: 'invalid_settings',
        errorMessage: message,
      }
    }
  }

  try {
    const driver = await definition.create(parsed.data, { logger })
    return {
      ok: true,
      providerId,
      driver,
      descriptor: driver.descriptor,
      missing: [],
      missingHints: [],
    }
  } catch (error) {
    const err =
      error instanceof BackupStorageDriverError
        ? error
        : new BackupStorageDriverError(
            'invalid_settings',
            error instanceof Error ? error.message : 'Failed to initialize backup storage driver.',
            { cause: error },
          )
    const missing = err.missing.length > 0 ? [...err.missing] : [BACKUP_STORAGE_PROVIDER_ENV]
    return {
      ok: false,
      providerId,
      missing,
      missingHints: missing.map((envVar) => ({ envVar, defaultHint: err.message })),
      errorCode: err.code,
      errorMessage: err.message,
    }
  }
}

export interface AdaptedBackupArtifactStorage {
  readonly kind: BackupStorageKind
  readonly mode: BackupStorageMode
  readonly providerId: string
  readonly descriptor: BackupStorageTargetDescriptor
  storagePrefixForBackup(engineBackupId: string): string
  probe(operation: 'read' | 'write', signal?: AbortSignal): Promise<BackupStorageProbeResult>
  uploadFile(storagePrefix: string, relativePath: string, localPath: string, signal?: AbortSignal): Promise<void>
  verifyUploadedChunk?(
    storagePrefix: string,
    relativePath: string,
    expected: { sha256: string; cipherBytes: string },
    signal?: AbortSignal,
  ): Promise<boolean>
  listUploadedPaths(storagePrefix: string, signal?: AbortSignal): Promise<Set<string>>
  readManifest(storagePrefix: string, signal?: AbortSignal): Promise<Manifest | null>
  downloadFile(
    storagePrefix: string,
    relativePath: string,
    destPath: string,
    options?: BackupStorageDownloadOptions,
  ): Promise<{ bytes: bigint } | null>
  downloadArtifact(
    storagePrefix: string,
    stagingDir: string,
    signalOrOptions?: AbortSignal | BackupStorageDownloadOptions,
  ): Promise<string>
  deleteArtifact(storagePrefix: string, signal?: AbortSignal): Promise<void>
  cleanupOrphanedUploads?(storagePrefix: string, signal?: AbortSignal): Promise<void>
  close?(): Promise<void>
}

function normalizeDownloadOptions(
  signalOrOptions?: AbortSignal | BackupStorageDownloadOptions,
): BackupStorageDownloadOptions {
  if (!signalOrOptions) return {}
  if (typeof AbortSignal !== 'undefined' && signalOrOptions instanceof AbortSignal) {
    return { signal: signalOrOptions }
  }
  return signalOrOptions as BackupStorageDownloadOptions
}

/**
 * Adapts a primitive-only `BackupStorageDriverInstance` into the Enterprise `BackupArtifactStorage`
 * contract, implementing `readManifest` strictly on the Enterprise host side via `downloadFile('manifest.json')`.
 */
export function adaptDriverToBackupArtifactStorage(
  driver: BackupStorageDriverInstance,
): AdaptedBackupArtifactStorage {
  return {
    kind: driver.descriptor.kind,
    mode: driver.descriptor.mode,
    providerId: driver.descriptor.providerId,
    descriptor: driver.descriptor,

    storagePrefixForBackup(engineBackupId: string): string {
      return driver.storagePrefixForBackup(engineBackupId)
    },

    probe(operation, signal) {
      return driver.probe(operation, signal)
    },

    uploadFile(storagePrefix, relativePath, localPath, signal) {
      return driver.uploadFile(storagePrefix, relativePath, localPath, signal)
    },

    verifyUploadedChunk: driver.verifyUploadedChunk
      ? (storagePrefix, relativePath, expected, signal) =>
          driver.verifyUploadedChunk!(storagePrefix, relativePath, expected, signal)
      : undefined,

    listUploadedPaths(storagePrefix, signal) {
      return driver.listUploadedPaths(storagePrefix, signal)
    },

    async readManifest(storagePrefix: string, signal?: AbortSignal): Promise<Manifest | null> {
      const tmpDir = await mkdtemp(join(tmpdir(), 'om-backup-manifest-'))
      await chmod(tmpDir, 0o700)
      const manifestPath = join(tmpDir, 'manifest.json')
      try {
        const downloaded = await driver.downloadFile(storagePrefix, 'manifest.json', manifestPath, {
          signal,
          maxDownloadBytes: BigInt(MAX_MANIFEST_BYTES),
        })
        if (!downloaded) return null
        const raw = await readFile(manifestPath, 'utf8')
        if (Buffer.byteLength(raw, 'utf8') > MAX_MANIFEST_BYTES) {
          throw new BackupStorageDriverError('staging_limit_exceeded', 'Backup manifest exceeds size limit.')
        }
        return manifestSchema.parse(JSON.parse(raw))
      } finally {
        await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined)
      }
    },

    downloadFile(storagePrefix, relativePath, destPath, options) {
      return driver.downloadFile(storagePrefix, relativePath, destPath, options)
    },

    downloadArtifact(storagePrefix, stagingDir, signalOrOptions) {
      return driver.downloadArtifact(storagePrefix, stagingDir, normalizeDownloadOptions(signalOrOptions))
    },

    deleteArtifact(storagePrefix, signal) {
      return driver.deleteArtifact(storagePrefix, signal)
    },

    cleanupOrphanedUploads: driver.cleanupOrphanedUploads
      ? (storagePrefix, signal) => driver.cleanupOrphanedUploads!(storagePrefix, signal)
      : undefined,

    close: driver.close ? () => driver.close!() : undefined,
  }
}
