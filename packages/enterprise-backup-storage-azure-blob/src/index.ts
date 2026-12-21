import { createReadStream } from 'node:fs'
import { open, stat } from 'node:fs/promises'
import { z } from 'zod'
import {
  BACKUP_STORAGE_DRIVER_CONTRACT_VERSION,
  BackupStorageDriverError,
  defineBackupStorageDriver,
  scrubBackupStorageSecrets,
  type BackupStorageDownloadOptions,
  type BackupStorageDriverInstance,
  type BackupStorageEnvHint,
  type BackupStorageTargetDescriptor,
} from '@open-mercato/shared/lib/backups/storage-driver'
import {
  DEFAULT_MULTIPART_PART_SIZE_BYTES,
  DEFAULT_MULTIPART_THRESHOLD_BYTES,
  DEFAULT_REMOTE_TIMEOUT_MS,
  computeCanonicalTargetFingerprint,
  digestAsyncIterable,
  ensureContainedLocalPath,
  ensurePrivateDirectory,
  extractEndpointHost,
  normalizeRelativeArtifactPath,
  normalizeStoragePrefix,
  requireEnterpriseBackupStorageEnabled,
  trimTrailingSlashes,
  writeStreamToPrivateFile,
} from '@open-mercato/enterprise-backup-storage-kit'

export const AZURE_BLOB_PROVIDER_ID = 'open-mercato/azure-blob' as const

export const AZURE_BLOB_REQUIRED_ENV: readonly BackupStorageEnvHint[] = [
  {
    envVar: 'OM_BACKUP_AZURE_CONTAINER',
    hintKey: 'backups.ui.unconfigured.items.OM_BACKUP_AZURE_CONTAINER',
    defaultHint: 'Target Azure Blob Storage container name',
  },
  {
    envVar: 'OM_BACKUP_AZURE_ACCOUNT',
    hintKey: 'backups.ui.unconfigured.items.OM_BACKUP_AZURE_ACCOUNT',
    defaultHint: 'Azure storage account name (or set OM_BACKUP_AZURE_CONNECTION_STRING)',
  },
] as const

export function parseAzureConnectionStringIdentity(connectionString: string): {
  accountName: string | null
  blobEndpoint: string | null
} {
  if (connectionString.startsWith('UseDevelopmentStorage=true')) {
    return { accountName: 'devstoreaccount1', blobEndpoint: 'http://127.0.0.1:10000/devstoreaccount1' }
  }

  const fields = new Map<string, string>()
  for (const segment of connectionString.split(';')) {
    const field = segment.trim()
    const separator = field.indexOf('=')
    if (separator <= 0) continue
    const name = field.slice(0, separator)
    if (!fields.has(name)) fields.set(name, field.slice(separator + 1))
  }

  const accountName = fields.get('AccountName') || null
  const explicitEndpoint = fields.get('BlobEndpoint')
  if (explicitEndpoint) {
    const blobEndpoint = explicitEndpoint.endsWith('/') ? explicitEndpoint.slice(0, -1) : explicitEndpoint
    return { accountName, blobEndpoint }
  }

  const protocol = fields.get('DefaultEndpointsProtocol')
  const suffix = fields.get('EndpointSuffix')
  const blobEndpoint = accountName && protocol && suffix
    ? `${protocol}://${accountName}.blob.${suffix}`
    : null
  return { accountName, blobEndpoint }
}

export const azureBlobSettingsSchema = z
  .object({
    container: z.string().trim().min(1, 'OM_BACKUP_AZURE_CONTAINER is required'),
    accountName: z.string().trim().min(1).optional(),
    connectionString: z.string().trim().min(1).optional(),
    accountKey: z.string().trim().min(1).optional(),
    sasToken: z.string().trim().min(1).optional(),
    prefix: z.string().trim().optional().default('backups'),
    endpoint: z
      .string()
      .trim()
      .url('OM_BACKUP_AZURE_ENDPOINT must be a valid HTTP(S) URL')
      .optional(),
    timeoutMs: z.coerce.number().int().positive().max(24 * 60 * 60 * 1000).optional(),
  })
  .superRefine((val, ctx) => {
    if (val.connectionString) {
      const { blobEndpoint } = parseAzureConnectionStringIdentity(val.connectionString)
      if (!extractEndpointHost(blobEndpoint)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['connectionString'],
          message: 'OM_BACKUP_AZURE_CONNECTION_STRING must identify an Azure Blob endpoint',
        })
      }
    } else if (!val.accountName) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['accountName'],
        message: 'OM_BACKUP_AZURE_ACCOUNT or OM_BACKUP_AZURE_CONNECTION_STRING is required',
      })
    }
  })

export type AzureBlobBackupStorageSettings = z.infer<typeof azureBlobSettingsSchema>

export function readAzureBlobSettingsFromEnv(
  env: Record<string, string | undefined> = process.env,
): Record<string, unknown> {
  return {
    container: env.OM_BACKUP_AZURE_CONTAINER?.trim() ?? '',
    accountName: env.OM_BACKUP_AZURE_ACCOUNT?.trim() || undefined,
    connectionString: env.OM_BACKUP_AZURE_CONNECTION_STRING?.trim() || undefined,
    accountKey: env.OM_BACKUP_AZURE_ACCOUNT_KEY?.trim() || undefined,
    sasToken: env.OM_BACKUP_AZURE_SAS_TOKEN?.trim() || undefined,
    prefix: env.OM_BACKUP_AZURE_PREFIX?.trim() || 'backups',
    endpoint: env.OM_BACKUP_AZURE_ENDPOINT?.trim() || undefined,
    timeoutMs: env.OM_BACKUP_AZURE_TIMEOUT_MS?.trim() || undefined,
  }
}

export function resolveAzureIdentity(settings: AzureBlobBackupStorageSettings): {
  accountName: string
  endpoint: string | null
  endpointHost: string | null
} {
  const target = settings.connectionString
    ? parseAzureConnectionStringIdentity(settings.connectionString)
    : { accountName: settings.accountName, blobEndpoint: settings.endpoint && trimTrailingSlashes(settings.endpoint) }
  const endpoint = target.blobEndpoint ?? null
  const accountName = target.accountName?.toLowerCase() ?? extractEndpointHost(endpoint) ?? ''
  const endpointHost = endpoint ? extractEndpointHost(endpoint) : `${accountName}.blob.core.windows.net`
  return { accountName, endpoint, endpointHost }
}

function azureEndpointIdentity(accountName: string, endpoint: string | null): string {
  if (!endpoint) return 'default'
  const { host, pathname, protocol } = new URL(endpoint)
  const path = pathname.endsWith('/') ? pathname.slice(0, -1) : pathname
  if (protocol === 'https:' && !path && host === `${accountName}.blob.core.windows.net`) return 'default'
  return `${protocol === 'http:' ? 'http://' : ''}${host}${path}`
}

export function computeAzureBlobFingerprint(settings: AzureBlobBackupStorageSettings): string {
  const normalizedPrefix = normalizeStoragePrefix(settings.prefix, 'backups')
  const { accountName, endpoint } = resolveAzureIdentity(settings)
  return computeCanonicalTargetFingerprint([
    AZURE_BLOB_PROVIDER_ID,
    accountName,
    settings.container,
    normalizedPrefix,
    azureEndpointIdentity(accountName, endpoint),
  ])
}

interface AzureBlockBlobClientLike {
  uploadStream(stream: NodeJS.ReadableStream, bufferSize?: number, maxConcurrency?: number, options?: Record<string, unknown>): Promise<unknown>
  stageBlock(blockId: string, body: Buffer, contentLength: number, options?: Record<string, unknown>): Promise<unknown>
  commitBlockList(blockIds: string[], options?: Record<string, unknown>): Promise<unknown>
  exists(options?: Record<string, unknown>): Promise<boolean>
  download(offset?: number, count?: number, options?: Record<string, unknown>): Promise<{ readableStreamBody?: AsyncIterable<Uint8Array> | null }>
  deleteIfExists(options?: Record<string, unknown>): Promise<unknown>
}

interface AzureContainerClientLike {
  exists(options?: Record<string, unknown>): Promise<boolean>
  getBlockBlobClient(blobName: string): AzureBlockBlobClientLike
  listBlobsFlat(options?: { prefix?: string }): AsyncIterable<{ name: string }>
}

function classifyAzureError(
  error: unknown,
  fallback: 'auth_failed' | 'permission_denied' | 'upload_failed' | 'download_failed' | 'delete_failed' | 'probe_failed',
): BackupStorageDriverError {
  if (error instanceof BackupStorageDriverError) return error
  const status = (error as { statusCode?: number })?.statusCode
  const rawMessage = error instanceof Error ? error.message : String(error)
  const message = scrubBackupStorageSecrets(rawMessage)
  if (status === 401 || /AuthenticationFailed|CredentialUnavailable/i.test(message)) {
    return new BackupStorageDriverError('auth_failed', `Azure Blob authentication failed: ${message}`, { cause: error })
  }
  if (status === 403 || /AuthorizationPermissionMismatch|AuthorizationFailure/i.test(message)) {
    return new BackupStorageDriverError('permission_denied', `Azure Blob permission denied: ${message}`, { cause: error })
  }
  return new BackupStorageDriverError(fallback, `Azure Blob operation failed: ${message}`, { cause: error })
}

function resolveAzureBlobDescriptor(settings: AzureBlobBackupStorageSettings) {
  const normalizedPrefix = normalizeStoragePrefix(settings.prefix, 'backups')
  const { accountName, endpointHost } = resolveAzureIdentity(settings)
  const timeoutMs = settings.timeoutMs ?? DEFAULT_REMOTE_TIMEOUT_MS
  const fingerprint = computeAzureBlobFingerprint(settings)

  return {
    providerId: AZURE_BLOB_PROVIDER_ID,
    kind: 'azure-blob',
    mode: 'remote',
    label: `Azure Blob · ${accountName}/${settings.container}`,
    fingerprint,
    timeoutMs,
    capabilities: {
      multipartUpload: true,
      chunkVerification: true,
      orphanedUploadCleanup: false,
      atomicManifestPublish: true,
    },
    destination: {
      container: settings.container,
      prefix: normalizedPrefix,
      endpointHost,
    },
  } satisfies BackupStorageTargetDescriptor
}

export function createAzureBlobDriverFromContainer(
  settings: AzureBlobBackupStorageSettings,
  containerClient: AzureContainerClientLike,
): BackupStorageDriverInstance {
  const descriptor = resolveAzureBlobDescriptor(settings)
  const normalizedPrefix = descriptor.destination.prefix
  const { timeoutMs } = descriptor

  const blobName = (storagePrefix: string, relativePath: string): string => {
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
        const exists = await containerClient.exists({ abortSignal: signal })
        if (!exists) {
          return {
            ok: false,
            code: 'probe_failed',
            detail: `Azure Blob container "${settings.container}" does not exist.`,
          }
        }
        return { ok: true, detail: `Azure Blob container reachable for ${operation}.` }
      } catch (error) {
        const mapped = classifyAzureError(error, 'probe_failed')
        return { ok: false, code: mapped.code, detail: mapped.message }
      }
    },

    async uploadFile(storagePrefix, relativePath, localPath, signal) {
      signal?.throwIfAborted()
      const name = blobName(storagePrefix, relativePath)
      const blobClient = containerClient.getBlockBlobClient(name)
      const contentType = relativePath.endsWith('.json') ? 'application/json' : 'application/octet-stream'

      try {
        const info = await stat(localPath)
        if (info.size < DEFAULT_MULTIPART_THRESHOLD_BYTES) {
          await blobClient.uploadStream(createReadStream(localPath), 4 * 1024 * 1024, 2, {
            blobHTTPHeaders: { blobContentType: contentType },
            abortSignal: signal,
          })
          return
        }

        // Large files: explicit 8 MiB stageBlock + commitBlockList
        const fh = await open(localPath, 'r')
        const blockIds: string[] = []
        try {
          const partSize = DEFAULT_MULTIPART_PART_SIZE_BYTES
          const buf = Buffer.allocUnsafe(partSize)
          let blockIndex = 0
          let offset = 0
          while (offset < info.size) {
            signal?.throwIfAborted()
            const toRead = Math.min(partSize, info.size - offset)
            const { bytesRead } = await fh.read(buf, 0, toRead, offset)
            if (bytesRead <= 0) break
            const slice = buf.subarray(0, bytesRead)
            const blockId = Buffer.from(`blk-${String(blockIndex).padStart(8, '0')}`).toString('base64')
            await blobClient.stageBlock(blockId, slice, bytesRead, { abortSignal: signal })
            blockIds.push(blockId)
            offset += bytesRead
            blockIndex += 1
          }
        } finally {
          await fh.close()
        }
        await blobClient.commitBlockList(blockIds, {
          blobHTTPHeaders: { blobContentType: contentType },
          abortSignal: signal,
        })
      } catch (error) {
        throw classifyAzureError(error, 'upload_failed')
      }
    },

    async verifyUploadedChunk(storagePrefix, relativePath, expected, signal) {
      signal?.throwIfAborted()
      const name = blobName(storagePrefix, relativePath)
      const blobClient = containerClient.getBlockBlobClient(name)
      try {
        if (!(await blobClient.exists({ abortSignal: signal }))) return false
        const dl = await blobClient.download(0, undefined, { abortSignal: signal })
        if (!dl.readableStreamBody) return false
        const { sha256, bytes } = await digestAsyncIterable(dl.readableStreamBody, signal)
        return sha256 === expected.sha256 && bytes.toString() === expected.cipherBytes
      } catch (error) {
        const status = (error as { statusCode?: number })?.statusCode
        if (status === 404) return false
        throw classifyAzureError(error, 'download_failed')
      }
    },

    async listUploadedPaths(storagePrefix, signal) {
      signal?.throwIfAborted()
      const cleanPrefix = `${normalizeStoragePrefix(storagePrefix, normalizedPrefix)}/`
      const paths = new Set<string>()
      try {
        for await (const item of containerClient.listBlobsFlat({ prefix: cleanPrefix })) {
          signal?.throwIfAborted()
          if (item.name.startsWith(cleanPrefix)) {
            const rel = item.name.slice(cleanPrefix.length)
            if (rel) paths.add(rel)
          }
        }
        return paths
      } catch (error) {
        throw classifyAzureError(error, 'download_failed')
      }
    },

    async downloadFile(
      storagePrefix,
      relativePath,
      destPath,
      options: BackupStorageDownloadOptions = {},
    ) {
      options.signal?.throwIfAborted()
      const name = blobName(storagePrefix, relativePath)
      const blobClient = containerClient.getBlockBlobClient(name)
      try {
        if (!(await blobClient.exists({ abortSignal: options.signal }))) return null
        const dl = await blobClient.download(0, undefined, { abortSignal: options.signal })
        if (!dl.readableStreamBody) return null
        return await writeStreamToPrivateFile(destPath, dl.readableStreamBody, options)
      } catch (error) {
        const status = (error as { statusCode?: number })?.statusCode
        if (status === 404) return null
        throw classifyAzureError(error, 'download_failed')
      }
    },

    async downloadArtifact(storagePrefix, stagingDir, options = {}) {
      const root = await ensurePrivateDirectory(stagingDir)
      const paths = await this.listUploadedPaths(storagePrefix, options.signal)
      if (paths.size === 0) {
        throw new BackupStorageDriverError('artifact_not_found', 'Backup artifact not found in Azure Blob Storage.')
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
          signal?.throwIfAborted()
          await containerClient.getBlockBlobClient(`${cleanPrefix}${relPath}`).deleteIfExists({ abortSignal: signal })
        }
      } catch (error) {
        throw classifyAzureError(error, 'delete_failed')
      }
    },
  }
}

export const azureBlobBackupStorageDriver = defineBackupStorageDriver<AzureBlobBackupStorageSettings>({
  contractVersion: BACKUP_STORAGE_DRIVER_CONTRACT_VERSION,
  id: AZURE_BLOB_PROVIDER_ID,
  kind: 'azure-blob',
  mode: 'remote',
  edition: 'enterprise',
  settingsSchema: azureBlobSettingsSchema,
  resolveStaticDescriptor: resolveAzureBlobDescriptor,
  async create(settings): Promise<BackupStorageDriverInstance> {
    requireEnterpriseBackupStorageEnabled()
    const { BlobServiceClient, StorageSharedKeyCredential } = await import('@azure/storage-blob')
    const { accountName, endpoint } = resolveAzureIdentity(settings)

    let serviceClient: InstanceType<typeof BlobServiceClient>
    try {
      if (settings.connectionString) {
        serviceClient = BlobServiceClient.fromConnectionString(settings.connectionString)
      } else {
        const baseUrl = endpoint ?? `https://${accountName}.blob.core.windows.net`
        if (settings.sasToken) {
          const cleanSas = settings.sasToken.startsWith('?') ? settings.sasToken : `?${settings.sasToken}`
          serviceClient = new BlobServiceClient(`${baseUrl}${cleanSas}`)
        } else if (settings.accountKey) {
          serviceClient = new BlobServiceClient(
            baseUrl,
            new StorageSharedKeyCredential(accountName, settings.accountKey),
          )
        } else {
          const { DefaultAzureCredential } = await import('@azure/identity')
          serviceClient = new BlobServiceClient(baseUrl, new DefaultAzureCredential())
        }
      }
    } catch (error) {
      throw new BackupStorageDriverError(
        'invalid_settings',
        `Invalid Azure Blob Storage client configuration: ${scrubBackupStorageSecrets(error instanceof Error ? error.message : String(error))}`,
        { cause: error },
      )
    }

    const containerClient = serviceClient.getContainerClient(settings.container)
    return createAzureBlobDriverFromContainer(settings, containerClient as unknown as AzureContainerClientLike)
  },
})

export default azureBlobBackupStorageDriver
