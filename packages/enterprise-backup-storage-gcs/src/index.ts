import { createReadStream } from 'node:fs'
import { addAbortSignal, type Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { z } from 'zod'
import {
  BACKUP_STORAGE_DRIVER_CONTRACT_VERSION,
  BackupStorageDriverError,
  defineBackupStorageDriver,
  type BackupStorageDownloadOptions,
  type BackupStorageDriverInstance,
  type BackupStorageEnvHint,
  type BackupStorageTargetDescriptor,
} from '@open-mercato/shared/lib/backups/storage-driver'
import {
  DEFAULT_REMOTE_TIMEOUT_MS,
  assertPrivateCustodyFile,
  computeCanonicalTargetFingerprint,
  digestAsyncIterable,
  ensureContainedLocalPath,
  ensurePrivateDirectory,
  extractEndpointHost,
  normalizeRelativeArtifactPath,
  normalizeStoragePrefix,
  requireEnterpriseBackupStorageEnabled,
  writeStreamToPrivateFile,
} from '@open-mercato/enterprise-backup-storage-kit'

export const GCS_PROVIDER_ID = 'open-mercato/gcs' as const

export const GCS_REQUIRED_ENV: readonly BackupStorageEnvHint[] = [
  {
    envVar: 'OM_BACKUP_GCS_BUCKET',
    hintKey: 'backups.ui.unconfigured.items.OM_BACKUP_GCS_BUCKET',
    defaultHint: 'Target Google Cloud Storage bucket name',
  },
] as const

export const gcsSettingsSchema = z.object({
  bucket: z.string().trim().min(1, 'OM_BACKUP_GCS_BUCKET is required'),
  prefix: z.string().trim().optional().default('backups'),
  projectId: z.string().trim().min(1).optional(),
  keyFilename: z.string().trim().min(1).optional(),
  endpoint: z
    .string()
    .trim()
    .url('OM_BACKUP_GCS_ENDPOINT must be a valid HTTP(S) URL')
    .optional(),
  timeoutMs: z.coerce.number().int().positive().max(24 * 60 * 60 * 1000).optional(),
})

export type GcsBackupStorageSettings = z.infer<typeof gcsSettingsSchema>

export function readGcsSettingsFromEnv(
  env: Record<string, string | undefined> = process.env,
): Record<string, unknown> {
  return {
    bucket: env.OM_BACKUP_GCS_BUCKET?.trim() ?? '',
    prefix: env.OM_BACKUP_GCS_PREFIX?.trim() || 'backups',
    projectId: env.OM_BACKUP_GCS_PROJECT_ID?.trim() || undefined,
    keyFilename: env.OM_BACKUP_GCS_KEY_FILE?.trim() || undefined,
    endpoint: env.OM_BACKUP_GCS_ENDPOINT?.trim() || undefined,
    timeoutMs: env.OM_BACKUP_GCS_TIMEOUT_MS?.trim() || undefined,
  }
}

export function computeGcsFingerprint(settings: GcsBackupStorageSettings): string {
  const normalizedPrefix = normalizeStoragePrefix(settings.prefix, 'backups')
  const normalizedEndpointHost = settings.endpoint ? extractEndpointHost(settings.endpoint) : null
  return computeCanonicalTargetFingerprint([
    GCS_PROVIDER_ID,
    settings.bucket,
    normalizedPrefix,
    normalizedEndpointHost ?? 'default',
  ])
}

interface GcsFileLike {
  readonly name: string
  exists(): Promise<[boolean]>
  createWriteStream(options?: Record<string, unknown>): NodeJS.WritableStream
  createReadStream(): Readable & AsyncIterable<Uint8Array>
  delete(options?: { ignoreNotFound?: boolean }): Promise<unknown>
}

interface GcsBucketLike {
  exists(): Promise<[boolean]>
  file(name: string): GcsFileLike
  getFiles(options?: { prefix?: string; maxResults?: number; pageToken?: string; autoPaginate?: boolean }): Promise<[GcsFileLike[], Record<string, unknown> | null | undefined]>
}

interface GcsStorageLike {
  bucket(name: string): GcsBucketLike
}

async function waitForGcsRequest<Result>(request: () => Promise<Result>, signal: AbortSignal): Promise<Result> {
  signal.throwIfAborted()
  let onAbort: () => void = () => undefined
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    return await Promise.race([aborted, Promise.resolve().then(() => {
      signal.throwIfAborted()
      return request()
    })])
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

async function* readGcsFile(file: GcsFileLike, signal: AbortSignal): AsyncIterable<Uint8Array> {
  signal.throwIfAborted()
  const stream = addAbortSignal(signal, file.createReadStream())
  try {
    yield* stream
  } finally {
    stream.destroy()
  }
}

function classifyGcsError(error: unknown, fallback: 'auth_failed' | 'permission_denied' | 'upload_failed' | 'download_failed' | 'delete_failed' | 'probe_failed'): BackupStorageDriverError {
  if (error instanceof BackupStorageDriverError) return error
  const status = (error as { code?: number | string })?.code
  const message = error instanceof Error ? error.message : String(error)
  if (status === 401 || /unauthenticated|invalid_grant/i.test(message)) {
    return new BackupStorageDriverError('auth_failed', `GCS authentication failed: ${message}`, { cause: error })
  }
  if (status === 403 || /permission|forbidden/i.test(message)) {
    return new BackupStorageDriverError('permission_denied', `GCS permission denied: ${message}`, { cause: error })
  }
  return new BackupStorageDriverError(fallback, `GCS operation failed: ${message}`, { cause: error })
}

function resolveGcsDescriptor(settings: GcsBackupStorageSettings) {
  const normalizedPrefix = normalizeStoragePrefix(settings.prefix, 'backups')
  const endpointHost = settings.endpoint ? extractEndpointHost(settings.endpoint) : null
  const timeoutMs = settings.timeoutMs ?? DEFAULT_REMOTE_TIMEOUT_MS
  const fingerprint = computeGcsFingerprint(settings)

  return {
    providerId: GCS_PROVIDER_ID,
    kind: 'gcs',
    mode: 'remote',
    label: `Google Cloud Storage · ${settings.bucket}`,
    fingerprint,
    timeoutMs,
    capabilities: {
      multipartUpload: true,
      chunkVerification: true,
      orphanedUploadCleanup: false,
      atomicManifestPublish: true,
    },
    destination: {
      bucket: settings.bucket,
      prefix: normalizedPrefix,
      endpointHost,
    },
  } satisfies BackupStorageTargetDescriptor
}

export function createGcsDriverFromClient(
  settings: GcsBackupStorageSettings,
  storageClient: GcsStorageLike,
): BackupStorageDriverInstance {
  const descriptor = resolveGcsDescriptor(settings)
  const normalizedPrefix = descriptor.destination.prefix
  const { timeoutMs } = descriptor

  const bucket = storageClient.bucket(settings.bucket)

  async function withDeadline<Result>(
    signal: AbortSignal | undefined,
    operation: (operationSignal: AbortSignal) => Promise<Result>,
  ): Promise<Result> {
    signal?.throwIfAborted()
    const deadline = new AbortController()
    const operationSignal = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal
    const timer = setTimeout(() => {
      deadline.abort(new BackupStorageDriverError('timeout', 'GCS operation timed out.'))
    }, timeoutMs)
    timer.unref()
    try {
      return await operation(operationSignal)
    } catch (error) {
      operationSignal.throwIfAborted()
      throw error
    } finally {
      clearTimeout(timer)
    }
  }


  const objectKey = (storagePrefix: string, relativePath: string): string => {
    const cleanPrefix = normalizeStoragePrefix(storagePrefix, normalizedPrefix)
    const cleanRel = normalizeRelativeArtifactPath(relativePath)
    return `${cleanPrefix}/${cleanRel}`
  }

  return {
    descriptor,
    storagePrefixForBackup(engineBackupId: string): string {
      return `${normalizedPrefix}/${engineBackupId}`
    },

    async probe(operation, signal) {
      signal?.throwIfAborted()
      try {
        return await withDeadline(signal, async (operationSignal) => {
          const [exists] = await waitForGcsRequest(() => bucket.exists(), operationSignal)
          if (!exists) {
            return { ok: false, code: 'probe_failed' as const, detail: `GCS bucket "${settings.bucket}" does not exist.` }
          }
          await waitForGcsRequest(
            () => bucket.getFiles({ prefix: `${normalizedPrefix}/`, maxResults: 1 }),
            operationSignal,
          )
          return { ok: true, detail: `GCS bucket reachable for ${operation}.` }
        })
      } catch (error) {
        const mapped = classifyGcsError(error, 'probe_failed')
        return { ok: false, code: mapped.code, detail: mapped.message }
      }
    },

    async uploadFile(storagePrefix, relativePath, localPath, signal) {
      signal?.throwIfAborted()
      const key = objectKey(storagePrefix, relativePath)
      try {
        await withDeadline(signal, async (operationSignal) => {
          const file = bucket.file(key)
          const stream = file.createWriteStream({
            resumable: true,
            validation: 'crc32c',
            contentType: relativePath.endsWith('.json') ? 'application/json' : 'application/octet-stream',
          })
          await pipeline(createReadStream(localPath), stream, { signal: operationSignal })
        })
      } catch (error) {
        throw classifyGcsError(error, 'upload_failed')
      }
    },

    async verifyUploadedChunk(storagePrefix, relativePath, expected, signal) {
      signal?.throwIfAborted()
      const key = objectKey(storagePrefix, relativePath)
      try {
        return await withDeadline(signal, async (operationSignal) => {
          const file = bucket.file(key)
          const [exists] = await waitForGcsRequest(() => file.exists(), operationSignal)
          if (!exists) return false
          const { sha256, bytes } = await digestAsyncIterable(readGcsFile(file, operationSignal), operationSignal)
          return sha256 === expected.sha256 && bytes.toString() === expected.cipherBytes
        })
      } catch (error) {
        const code = (error as { code?: number })?.code
        if (code === 404) return false
        throw classifyGcsError(error, 'download_failed')
      }
    },

    async listUploadedPaths(storagePrefix, signal) {
      signal?.throwIfAborted()
      const cleanPrefix = `${normalizeStoragePrefix(storagePrefix, normalizedPrefix)}/`
      const paths = new Set<string>()
      try {
        let pageToken: string | undefined
        do {
          const [files, nextQuery] = await withDeadline(signal, (operationSignal) =>
            waitForGcsRequest(() => bucket.getFiles({
              prefix: cleanPrefix,
              autoPaginate: false,
              ...(pageToken ? { pageToken } : {}),
            }), operationSignal),
          )
          for (const file of files) {
            if (file.name.startsWith(cleanPrefix)) {
              const rel = file.name.slice(cleanPrefix.length)
              if (rel) paths.add(rel)
            }
          }
          pageToken = typeof nextQuery?.pageToken === 'string' ? nextQuery.pageToken : undefined
        } while (pageToken)
        return paths
      } catch (error) {
        throw classifyGcsError(error, 'download_failed')
      }
    },

    async downloadFile(
      storagePrefix,
      relativePath,
      destPath,
      options: BackupStorageDownloadOptions = {},
    ) {
      options.signal?.throwIfAborted()
      const key = objectKey(storagePrefix, relativePath)
      try {
        return await withDeadline(options.signal, async (operationSignal) => {
          const file = bucket.file(key)
          const [exists] = await waitForGcsRequest(() => file.exists(), operationSignal)
          if (!exists) return null
          return await writeStreamToPrivateFile(destPath, readGcsFile(file, operationSignal), {
            ...options,
            signal: operationSignal,
          })
        })
      } catch (error) {
        const code = (error as { code?: number })?.code
        if (code === 404) return null
        throw classifyGcsError(error, 'download_failed')
      }
    },

    async downloadArtifact(storagePrefix, stagingDir, options = {}) {
      const root = await ensurePrivateDirectory(stagingDir)
      const paths = await this.listUploadedPaths(storagePrefix, options.signal)
      if (paths.size === 0) {
        throw new BackupStorageDriverError('artifact_not_found', 'Backup artifact not found in GCS.')
      }
      let totalBytes = 0n
      for (const relPath of paths) {
        const destPath = await ensureContainedLocalPath(root, relPath)
        const remaining =
          options.maxDownloadBytes !== undefined ? options.maxDownloadBytes - totalBytes : undefined
        if (remaining !== undefined && remaining < 0n) {
          throw new BackupStorageDriverError('staging_limit_exceeded', 'Remote download exceeded maxDownloadBytes.')
        }
        const res = await this.downloadFile(storagePrefix, relPath, destPath, {
          signal: options.signal,
          maxDownloadBytes: remaining,
          reserveBytes: options.reserveBytes,
        })
        if (res) totalBytes += res.bytes
      }
      return root
    },

    async deleteArtifact(storagePrefix, signal) {
      const cleanPrefix = `${normalizeStoragePrefix(storagePrefix, normalizedPrefix)}/`
      const paths = await this.listUploadedPaths(storagePrefix, signal)
      try {
        for (const relPath of paths) {
          await withDeadline(signal, (operationSignal) =>
            waitForGcsRequest(
              () => bucket.file(`${cleanPrefix}${relPath}`).delete({ ignoreNotFound: true }),
              operationSignal,
            ),
          )
        }
      } catch (error) {
        throw classifyGcsError(error, 'delete_failed')
      }
    },
  }
}

export const gcsBackupStorageDriver = defineBackupStorageDriver<GcsBackupStorageSettings>({
  contractVersion: BACKUP_STORAGE_DRIVER_CONTRACT_VERSION,
  id: GCS_PROVIDER_ID,
  kind: 'gcs',
  mode: 'remote',
  edition: 'enterprise',
  settingsSchema: gcsSettingsSchema,
  resolveStaticDescriptor: resolveGcsDescriptor,
  async create(settings): Promise<BackupStorageDriverInstance> {
    requireEnterpriseBackupStorageEnabled()
    if (settings.keyFilename) {
      await assertPrivateCustodyFile(settings.keyFilename, 'OM_BACKUP_GCS_KEY_FILE')
    }
    const { Storage } = await import('@google-cloud/storage')
    const timeoutMs = settings.timeoutMs ?? DEFAULT_REMOTE_TIMEOUT_MS
    const client = new Storage({
      timeout: timeoutMs,
      retryOptions: { totalTimeout: timeoutMs / 1000 },
      ...(settings.projectId ? { projectId: settings.projectId } : {}),
      ...(settings.keyFilename ? { keyFilename: settings.keyFilename } : {}),
      ...(settings.endpoint ? { apiEndpoint: settings.endpoint } : {}),
    })
    return createGcsDriverFromClient(settings, client as unknown as GcsStorageLike)
  },
})

export default gcsBackupStorageDriver
