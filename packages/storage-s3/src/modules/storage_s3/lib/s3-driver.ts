import { randomUUID } from 'crypto'
import os from 'os'
import path from 'path'
import { promises as fs } from 'fs'
import { Readable } from 'stream'
import {
  S3Client,
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  UploadPartCommand,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
  ListMultipartUploadsCommand,
  ListObjectsV2Command,
  HeadBucketCommand,
  type GetObjectCommandOutput,
} from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'
import {
  StorageDriverError,
  isStorageDriverError,
  scrubStorageSecrets,
  type StorageCapabilities,
  type StorageDriverErrorCode,
  type StorageDriverInstance,
} from '@open-mercato/shared/lib/storage/storage-driver'
import {
  isAmbientAuthAllowed,
  isBucketAllowedForOperatorCredentials,
  isEndpointAllowedForOperatorCredentials,
  readAllowedCredentialPrefixes,
} from '@open-mercato/shared/lib/storage/storage-host'
import type {
  DownloadUrlOptions,
  PrepareFilePayload,
  StorageDriver,
  StoreFilePayload,
  StoreFileStreamPayload,
  StoredFile,
  ReadFileResult,
} from '@open-mercato/core/modules/attachments/lib/drivers'
import {
  assertSafeS3Endpoint,
  assertStaticallySafeS3Endpoint,
  createSafeS3RequestHandler,
} from './endpoint-safety'
import {
  assertS3KeyAddressableByTenantScope,
  assertS3KeyScopedToTenant,
  assertS3ListPrefixScopedToTenant,
  filterS3ObjectsToTenant,
  normalizeS3PathPrefix,
  type S3TenantScope,
} from './key-scope'
import { tenantS3AuthenticationSchema } from '../data/validators'

export type S3DriverConfig = {
  bucket: string
  region?: string
  endpoint?: string
  pathPrefix?: string
  forcePathStyle?: boolean
  /**
   * authMode:
   * - access_keys: use explicit credentials (direct values or env prefix)
   * - ambient: let AWS SDK resolve credentials from the default chain (STS/IRSA/instance profile/etc.)
   *
   * Backward compat: missing authMode behaves like access_keys when keys are provided; otherwise ambient.
   */
  authMode?: 'access_keys' | 'ambient'
  /** Resolve access key + secret from env vars: {PREFIX}_ACCESS_KEY_ID / {PREFIX}_SECRET_ACCESS_KEY */
  credentialsEnvPrefix?: string
  /** Direct credentials (used when passed from Integration Marketplace) */
  accessKeyId?: string
  secretAccessKey?: string
  sessionToken?: string
  organizationId?: string | null
  tenantId?: string | null
  /** Explicit provenance for credential policy enforcement. */
  credentialSource?: 'operator' | 'tenant_integration'
  /** Optional operator-configured default bucket from deployment settings */
  operatorDefaultBucket?: string
  /** Optional operator-configured default endpoint from deployment settings */
  operatorDefaultEndpoint?: string
  /** Optional operator-configured bucket allowlist */
  allowedBuckets?: readonly string[]
  /** Optional env map override for credentialsEnvPrefix resolution */
  env?: Record<string, string | undefined>
}

export const S3_STORAGE_PROVIDER_ID = 'open-mercato/s3' as const

export const S3_STORAGE_CAPABILITIES: StorageCapabilities = Object.freeze({
  streamingUpload: true,
  streamingDownload: true,
  conditionalCreateOnly: true,
  signedUrls: true,
  listObjects: true,
  pendingUploadCleanup: true,
})

function mapS3Error(error: unknown, operation: 'read' | 'write'): unknown {
  if (isStorageDriverError(error)) return error
  if (!error || typeof error !== 'object') return error
  const errObj = error as {
    name?: unknown
    code?: unknown
    Code?: unknown
    message?: unknown
    $metadata?: { httpStatusCode?: number }
  }
  const name = typeof errObj.name === 'string' ? errObj.name : undefined
  const awsCode = typeof errObj.Code === 'string'
    ? errObj.Code
    : (typeof errObj.code === 'string' ? errObj.code : undefined)
  const status = errObj.$metadata?.httpStatusCode
  const rawMessage = typeof errObj.message === 'string' && errObj.message.length > 0
    ? errObj.message
    : name ?? awsCode ?? 'S3 operation failed'

  if (
    operation === 'read' &&
    (name === 'NoSuchKey' ||
      name === 'NotFound' ||
      awsCode === 'NoSuchKey' ||
      awsCode === 'NotFound' ||
      status === 404)
  ) {
    const mapped = new StorageDriverError('object_not_found', rawMessage, { cause: error })
    if (name === 'NoSuchKey' || name === 'NotFound') {
      mapped.name = name
    }
    if (awsCode) {
      Object.defineProperty(mapped, 'Code', { value: awsCode, enumerable: true, configurable: true })
    }
    if (errObj.$metadata) {
      Object.defineProperty(mapped, '$metadata', { value: errObj.$metadata, enumerable: true, configurable: true })
    }
    return mapped
  }

  if (
    operation === 'write' &&
    (name === 'PreconditionFailed' ||
      name === 'ConditionalRequestConflict' ||
      awsCode === 'PreconditionFailed' ||
      awsCode === 'ConditionalRequestConflict' ||
      status === 412)
  ) {
    const mapped = new StorageDriverError('object_already_exists', rawMessage, { cause: error })
    if (name === 'PreconditionFailed' || name === 'ConditionalRequestConflict') {
      mapped.name = name
    }
    if (awsCode) {
      Object.defineProperty(mapped, 'Code', { value: awsCode, enumerable: true, configurable: true })
    }
    if (errObj.$metadata) {
      Object.defineProperty(mapped, '$metadata', { value: errObj.$metadata, enumerable: true, configurable: true })
    }
    return mapped
  }

  return error
}

function classifyS3ProbeError(error: unknown, signal?: AbortSignal): StorageDriverErrorCode {
  if (signal?.aborted) return 'timeout'
  if (isStorageDriverError(error)) return error.code
  const errObj = error && typeof error === 'object'
    ? (error as { name?: unknown; code?: unknown; Code?: unknown; $metadata?: { httpStatusCode?: number } })
    : null
  const name = typeof errObj?.name === 'string' ? errObj.name : ''
  const code = typeof errObj?.Code === 'string'
    ? errObj.Code
    : (typeof errObj?.code === 'string' ? errObj.code : '')
  const status = errObj?.$metadata?.httpStatusCode
  if (name === 'AbortError' || name === 'TimeoutError' || code === 'TimeoutError') return 'timeout'
  if (
    status === 401 ||
    name === 'InvalidAccessKeyId' ||
    name === 'SignatureDoesNotMatch' ||
    name === 'ExpiredToken' ||
    name === 'CredentialsProviderError' ||
    code === 'InvalidAccessKeyId' ||
    code === 'SignatureDoesNotMatch'
  ) {
    return 'auth_failed'
  }
  if (status === 403 || name === 'AccessDenied' || name === 'Forbidden' || code === 'AccessDenied') {
    return 'permission_denied'
  }
  return 'probe_failed'
}

function sanitizeFileName(fileName: string): string {
  if (!fileName) return 'file'
  return fileName.replace(/[^a-zA-Z0-9._-]/g, '_')
}

function resolveOrgSegment(orgId: string | null | undefined): string {
  if (typeof orgId === 'string') {
    const trimmed = orgId.trim()
    if (trimmed.length > 0) return `org_${trimmed}`
  }
  return 'org_shared'
}

function resolveTenantSegment(tenantId: string | null | undefined): string {
  if (typeof tenantId === 'string') {
    const trimmed = tenantId.trim()
    if (trimmed.length > 0) return `tenant_${trimmed}`
  }
  return 'tenant_shared'
}

async function streamToBuffer(stream: NodeJS.ReadableStream): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    stream.on('data', (chunk: Buffer) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
    stream.on('end', () => resolve(Buffer.concat(chunks)))
    stream.on('error', reject)
  })
}

export const S3_MULTIPART_CHUNK_BYTES = 16 * 1024 * 1024

async function* fixedSizeChunks(stream: Readable, size: number): AsyncGenerator<Buffer> {
  let pending: Buffer[] = []
  let pendingBytes = 0
  for await (const chunk of stream) {
    let buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    while (pendingBytes + buffer.length >= size) {
      const take = size - pendingBytes
      pending.push(buffer.subarray(0, take))
      yield Buffer.concat(pending)
      pending = []
      pendingBytes = 0
      buffer = buffer.subarray(take)
    }
    if (buffer.length > 0) {
      pending.push(buffer)
      pendingBytes += buffer.length
    }
  }
  if (pendingBytes > 0) yield Buffer.concat(pending)
}

export class S3StorageDriver implements StorageDriver, StorageDriverInstance {
  readonly key = 's3'
  readonly providerId = S3_STORAGE_PROVIDER_ID
  readonly capabilities: StorageCapabilities = S3_STORAGE_CAPABILITIES
  private readonly client: S3Client
  private readonly bucket: string
  private readonly endpoint?: string
  private readonly pathPrefix: string
  private readonly scope: S3TenantScope | null

  constructor(config: Record<string, unknown>) {
    const cfg = config as S3DriverConfig
    const hasOwn = (key: keyof S3DriverConfig): boolean =>
      Object.prototype.hasOwnProperty.call(cfg, key)
    const ownEnv = hasOwn('env') ? cfg.env : undefined
    const ownCredentialSource = hasOwn('credentialSource') ? cfg.credentialSource : undefined
    const ownOperatorDefaultBucket = hasOwn('operatorDefaultBucket') ? cfg.operatorDefaultBucket : undefined
    const ownOperatorDefaultEndpoint = hasOwn('operatorDefaultEndpoint') ? cfg.operatorDefaultEndpoint : undefined
    const ownAllowedBuckets = hasOwn('allowedBuckets') ? cfg.allowedBuckets : undefined

    const env = ownEnv ?? process.env
    this.bucket = typeof cfg.bucket === 'string' ? cfg.bucket.trim() : cfg.bucket
    this.endpoint = cfg.endpoint
    this.pathPrefix = normalizeS3PathPrefix(cfg.pathPrefix)
    this.scope = cfg.organizationId && cfg.tenantId
      ? { organizationId: cfg.organizationId, tenantId: cfg.tenantId }
      : null

    const isScoped = Boolean(cfg.organizationId || cfg.tenantId)
    const isOperatorAuthorized = ownCredentialSource === 'operator'

    if (ownCredentialSource === 'tenant_integration') {
      if (
        cfg.credentialsEnvPrefix !== undefined
        || cfg.authMode === 'ambient'
        || !tenantS3AuthenticationSchema.safeParse(cfg).success
      ) {
        throw new Error('[internal] Tenant S3 storage requires explicit access keys')
      }
    }

    const authMode = typeof cfg.authMode === 'string' ? cfg.authMode.trim() : undefined
    const credentialsEnvPrefix =
      typeof cfg.credentialsEnvPrefix === 'string' && cfg.credentialsEnvPrefix.trim().length > 0
        ? cfg.credentialsEnvPrefix.trim()
        : undefined
    const directAccessKeyId =
      typeof cfg.accessKeyId === 'string' && cfg.accessKeyId.trim().length > 0
        ? cfg.accessKeyId
        : undefined
    const directSecretAccessKey =
      typeof cfg.secretAccessKey === 'string' && cfg.secretAccessKey.trim().length > 0
        ? cfg.secretAccessKey
        : undefined
    const directSessionToken =
      typeof cfg.sessionToken === 'string' && cfg.sessionToken.trim().length > 0
        ? cfg.sessionToken
        : undefined

    const bucketPolicyOptions = {
      defaultBucket: ownOperatorDefaultBucket,
      allowedBuckets: ownAllowedBuckets,
    }
    const endpointPolicyOptions = {
      defaultEndpoint: ownOperatorDefaultEndpoint,
    }

    let credentials: { accessKeyId: string; secretAccessKey: string; sessionToken?: string } | undefined

    if (authMode === 'ambient') {
      if (isScoped && !isOperatorAuthorized) {
        if (!isAmbientAuthAllowed('s3', env)) {
          throw new StorageDriverError(
            'permission_denied',
            '[internal] Ambient AWS credentials are not allowed for scoped S3 storage',
          )
        }
        if (!this.bucket || !isBucketAllowedForOperatorCredentials('s3', this.bucket, env, bucketPolicyOptions)) {
          throw new StorageDriverError(
            'permission_denied',
            '[internal] S3 bucket is not allowed with operator credentials',
          )
        }
        if (cfg.endpoint && !isEndpointAllowedForOperatorCredentials('s3', cfg.endpoint, env, endpointPolicyOptions)) {
          throw new StorageDriverError(
            'permission_denied',
            '[internal] S3 endpoint override is not allowed with operator credentials',
          )
        }
      }
    } else if (credentialsEnvPrefix) {
      if (isScoped && !isOperatorAuthorized) {
        if (!readAllowedCredentialPrefixes('s3', env).includes(credentialsEnvPrefix)) {
          throw new StorageDriverError(
            'permission_denied',
            '[internal] S3 credentialsEnvPrefix requires superadmin privileges or an operator-declared allowlist',
          )
        }
        if (!this.bucket || !isBucketAllowedForOperatorCredentials('s3', this.bucket, env, bucketPolicyOptions)) {
          throw new StorageDriverError(
            'permission_denied',
            '[internal] S3 bucket is not allowed with operator credentials',
          )
        }
        if (cfg.endpoint && !isEndpointAllowedForOperatorCredentials('s3', cfg.endpoint, env, endpointPolicyOptions)) {
          throw new StorageDriverError(
            'permission_denied',
            '[internal] S3 endpoint override is not allowed with operator credentials',
          )
        }
      }
      const accessKeyId = env[`${credentialsEnvPrefix}_ACCESS_KEY_ID`]?.trim()
      const secretAccessKey = env[`${credentialsEnvPrefix}_SECRET_ACCESS_KEY`]?.trim()
      const sessionToken = env[`${credentialsEnvPrefix}_SESSION_TOKEN`]?.trim()
      if (!accessKeyId || !secretAccessKey) {
        throw new StorageDriverError(
          'invalid_config',
          '[internal] S3 credentialsEnvPrefix requires configured access key environment variables',
        )
      }
      credentials = { accessKeyId, secretAccessKey, ...(sessionToken ? { sessionToken } : {}) }
    } else if (cfg.accessKeyId !== undefined || cfg.secretAccessKey !== undefined) {
      if (!directAccessKeyId || !directSecretAccessKey) {
        throw new StorageDriverError(
          'invalid_config',
          '[internal] S3 requires both non-blank accessKeyId and secretAccessKey',
        )
      }
      credentials = {
        accessKeyId: directAccessKeyId,
        secretAccessKey: directSecretAccessKey,
        ...(directSessionToken ? { sessionToken: directSessionToken } : {}),
      }
    } else if (authMode === 'access_keys') {
      throw new StorageDriverError(
        'invalid_config',
        '[internal] S3 access_keys mode requires explicit accessKeyId and secretAccessKey',
      )
    } else if (authMode) {
      throw new StorageDriverError(
        'invalid_config',
        '[internal] Unsupported S3 authMode',
      )
    } else if (isScoped && !isOperatorAuthorized) {
      if (
        !isAmbientAuthAllowed('s3', env) ||
        !this.bucket ||
        !isBucketAllowedForOperatorCredentials('s3', this.bucket, env, bucketPolicyOptions) ||
        (cfg.endpoint && !isEndpointAllowedForOperatorCredentials('s3', cfg.endpoint, env, endpointPolicyOptions))
      ) {
        throw new StorageDriverError(
          'permission_denied',
          '[internal] Scoped S3 storage requires explicit access keys and cannot use the default AWS credential chain',
        )
      }
    }

    assertStaticallySafeS3Endpoint(cfg.endpoint)
    const requestHandler = createSafeS3RequestHandler(cfg.endpoint)

    this.client = new S3Client({
      region: cfg.region ?? 'us-east-1',
      endpoint: cfg.endpoint,
      forcePathStyle: cfg.forcePathStyle ?? false,
      credentials,
      ...(requestHandler ? { requestHandler } : {}),
    })
  }

  private assertSafePath(storagePath: string): void {
    const segments = storagePath.replace(/\\/g, '/').split('/')
    if (segments.some((seg) => seg === '..')) {
      throw new StorageDriverError('path_traversal', 'S3 storage path contains disallowed traversal segment.')
    }
  }

  private assertKeyScoped(storagePath: string, scope?: S3TenantScope | null): void {
    assertS3KeyScopedToTenant(storagePath, scope ?? this.scope, this.pathPrefix)
  }

  private assertKeyAddressable(storagePath: string, scope?: S3TenantScope | null): void {
    assertS3KeyAddressableByTenantScope(storagePath, scope ?? this.scope, this.pathPrefix)
  }

  private assertPartitionScoped(partitionCode: string, storagePath: string): void {
    if (!partitionCode) return
    const prefix = this.pathPrefix && storagePath.startsWith(this.pathPrefix)
      ? storagePath.slice(this.pathPrefix.length).replace(/^\/+/, '')
      : storagePath.replace(/^\/+/, '')
    const segments = prefix.split('/').filter(Boolean)
    const firstSegment = segments[0]
    const matchesPartition =
      firstSegment === partitionCode ||
      (firstSegment === 'public' && segments[1] === partitionCode)
    if (!matchesPartition) {
      throw new Error('[internal] S3 key is not scoped to the requested partition')
    }
  }

  prepareStoragePath(payload: PrepareFilePayload): string {
    const orgSegment = resolveOrgSegment(payload.orgId ?? null)
    const tenantSegment = resolveTenantSegment(payload.tenantId ?? null)
    const safeName = sanitizeFileName(payload.fileName || 'file')
    const uniqueSuffix = randomUUID().replace(/-/g, '').slice(0, 12)
    const storedName = `${Date.now()}_${uniqueSuffix}_${safeName}`
    return `${this.pathPrefix}${payload.partitionCode}/${orgSegment}/${tenantSegment}/${storedName}`
  }

  async store(payload: StoreFilePayload & { contentType?: string }): Promise<StoredFile> {
    const key = payload.storagePath ?? this.prepareStoragePath(payload)
    this.assertSafePath(key)
    this.assertPartitionScoped(payload.partitionCode, key)
    this.assertKeyScoped(key)
    await this.assertEndpointSafe()

    try {
      await this.client.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: key,
          Body: payload.buffer,
          ...(payload.contentType ? { ContentType: payload.contentType } : {}),
          ContentLength: payload.buffer.length,
          IfNoneMatch: '*',
        }),
      )
    } catch (error) {
      throw mapS3Error(error, 'write')
    }

    return { storagePath: key }
  }

  async storeStream(payload: StoreFileStreamPayload): Promise<StoredFile> {
    const key = payload.storagePath ?? this.prepareStoragePath(payload)
    this.assertSafePath(key)
    this.assertPartitionScoped(payload.partitionCode, key)
    this.assertKeyScoped(key)
    await this.assertEndpointSafe()

    const created = await this.client.send(
      new CreateMultipartUploadCommand({ Bucket: this.bucket, Key: key, ContentType: payload.contentType }),
    )
    const uploadId = created.UploadId
    if (!uploadId) throw new Error('[internal] S3 did not return a multipart upload id')
    const parts: { ETag: string | undefined; PartNumber: number }[] = []
    try {
      let partNumber = 0
      for await (const body of fixedSizeChunks(payload.stream, S3_MULTIPART_CHUNK_BYTES)) {
        partNumber++
        const uploaded = await this.client.send(
          new UploadPartCommand({
            Bucket: this.bucket,
            Key: key,
            UploadId: uploadId,
            PartNumber: partNumber,
            Body: body,
            ContentLength: body.length,
          }),
        )
        parts.push({ ETag: uploaded.ETag, PartNumber: partNumber })
      }
      if (parts.length === 0) {
        const empty = await this.client.send(
          new UploadPartCommand({ Bucket: this.bucket, Key: key, UploadId: uploadId, PartNumber: 1, Body: Buffer.alloc(0), ContentLength: 0 }),
        )
        parts.push({ ETag: empty.ETag, PartNumber: 1 })
      }
      await this.client.send(
        new CompleteMultipartUploadCommand({
          Bucket: this.bucket,
          Key: key,
          UploadId: uploadId,
          MultipartUpload: { Parts: parts },
          IfNoneMatch: '*',
        }),
      )
    } catch (error) {
      await this.client
        .send(new AbortMultipartUploadCommand({ Bucket: this.bucket, Key: key, UploadId: uploadId }))
        .catch(() => undefined)
      throw mapS3Error(error, 'write')
    }
    return { storagePath: key }
  }

  async readStream(partitionCode: string, storagePath: string): Promise<Readable> {
    this.assertSafePath(storagePath)
    this.assertPartitionScoped(partitionCode, storagePath)
    this.assertKeyAddressable(storagePath)
    await this.assertEndpointSafe()
    let response: GetObjectCommandOutput
    try {
      response = await this.client.send(
        new GetObjectCommand({ Bucket: this.bucket, Key: storagePath }),
      )
    } catch (error) {
      throw mapS3Error(error, 'read')
    }
    if (!response.Body) {
      throw new Error(`[internal] S3 object body is empty for key: ${storagePath}`)
    }
    const body = response.Body as unknown
    if (body instanceof Readable) return body
    return Readable.from(body as AsyncIterable<Uint8Array>)
  }

  async read(partitionCode: string, storagePath: string): Promise<ReadFileResult> {
    this.assertSafePath(storagePath)
    this.assertPartitionScoped(partitionCode, storagePath)
    this.assertKeyAddressable(storagePath)
    await this.assertEndpointSafe()
    let response: GetObjectCommandOutput
    try {
      response = await this.client.send(
        new GetObjectCommand({ Bucket: this.bucket, Key: storagePath }),
      )
    } catch (error) {
      throw mapS3Error(error, 'read')
    }
    if (!response.Body) {
      throw new Error(`[internal] S3 object body is empty for key: ${storagePath}`)
    }
    const buffer = await streamToBuffer(response.Body as NodeJS.ReadableStream)
    return { buffer, contentType: response.ContentType }
  }

  async getDownloadUrl(partitionCode: string, storagePath: string, options: DownloadUrlOptions): Promise<string> {
    this.assertPartitionScoped(partitionCode, storagePath)
    this.assertKeyAddressable(storagePath)
    await this.assertEndpointSafe()
    const command = new GetObjectCommand({
      Bucket: this.bucket,
      Key: storagePath,
      ResponseContentType: options.contentType,
      ResponseContentDisposition: options.contentDisposition,
      ResponseCacheControl: 'no-store',
    })
    return getSignedUrl(this.client, command, { expiresIn: options.expiresInSeconds })
  }

  async delete(partitionCode: string, storagePath: string): Promise<void> {
    this.assertSafePath(storagePath)
    this.assertPartitionScoped(partitionCode, storagePath)
    this.assertKeyAddressable(storagePath)
    try {
      await this.deleteStrict(partitionCode, storagePath)
    } catch {
      // Backward-compatible best-effort deletion.
    }
  }

  async deleteStrict(partitionCode: string, storagePath: string): Promise<void> {
    this.assertSafePath(storagePath)
    this.assertPartitionScoped(partitionCode, storagePath)
    this.assertKeyAddressable(storagePath)
    await this.assertEndpointSafe()
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: storagePath }))
  }

  async deletePendingUpload(partitionCode: string, storagePath: string): Promise<void> {
    this.assertSafePath(storagePath)
    this.assertPartitionScoped(partitionCode, storagePath)
    this.assertKeyAddressable(storagePath)
    await this.assertEndpointSafe()

    let keyMarker: string | undefined
    let uploadIdMarker: string | undefined
    do {
      const page = await this.client.send(new ListMultipartUploadsCommand({
        Bucket: this.bucket,
        Prefix: storagePath,
        KeyMarker: keyMarker,
        UploadIdMarker: uploadIdMarker,
      }))
      for (const upload of page.Uploads ?? []) {
        if (upload.Key !== storagePath || !upload.UploadId) continue
        try {
          await this.client.send(new AbortMultipartUploadCommand({
            Bucket: this.bucket, Key: storagePath, UploadId: upload.UploadId,
          }))
        } catch (error) {
          if (!(error instanceof Error) || error.name !== 'NoSuchUpload') throw error
        }
      }
      if (!page.IsTruncated || !page.NextKeyMarker) break
      keyMarker = page.NextKeyMarker
      uploadIdMarker = page.NextUploadIdMarker
    } while (keyMarker)

    await this.deleteStrict(partitionCode, storagePath)
  }

  async toLocalPath(
    partitionCode: string,
    storagePath: string,
  ): Promise<{ filePath: string; cleanup: () => Promise<void> }> {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 's3-tmp-'))
    const cleanup = async () => {
      await fs.rm(tmpDir, { recursive: true, force: true })
    }

    try {
      const fileName = path.basename(storagePath) || 'download'
      const filePath = path.join(tmpDir, fileName)
      const { buffer } = await this.read(partitionCode, storagePath)
      await fs.writeFile(filePath, buffer, { flag: 'wx', mode: 0o600 })
      return { filePath, cleanup }
    } catch (error) {
      await Promise.allSettled([cleanup()])
      throw error
    }
  }

  /**
   * Put an object directly at a specific S3 key (for standalone usage).
   */
  async putObject(key: string, buffer: Buffer, contentType?: string): Promise<void> {
    this.assertSafePath(key)
    this.assertKeyScoped(key)
    await this.assertEndpointSafe()
    try {
      await this.client.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: key,
          Body: buffer,
          ContentType: contentType,
          ContentLength: buffer.length,
          IfNoneMatch: '*',
        }),
      )
    } catch (error) {
      throw mapS3Error(error, 'write')
    }
  }

  getBucket(): string {
    return this.bucket
  }

  getPathPrefix(): string {
    return this.pathPrefix
  }

  async listObjects(input: {
    prefix: string
    maxKeys?: number
    continuationToken?: string
  }): Promise<{
    files: Array<{ key: string; size: number; lastModified: Date }>
    truncated: boolean
    nextContinuationToken?: string
  }>
  async listObjects(
    prefix: string,
    maxKeys?: number,
    continuationToken?: string,
    scope?: S3TenantScope | null,
  ): Promise<{
    files: Array<{ key: string; size: number; lastModified: Date }>
    truncated: boolean
    nextContinuationToken?: string
  }>
  async listObjects(
    prefixOrInput: string | { prefix: string; maxKeys?: number; continuationToken?: string },
    maxKeysArg = 100,
    continuationTokenArg?: string,
    scopeArg?: S3TenantScope | null,
  ): Promise<{
    files: Array<{ key: string; size: number; lastModified: Date }>
    truncated: boolean
    nextContinuationToken?: string
  }> {
    const isObjectInput = typeof prefixOrInput === 'object' && prefixOrInput !== null
    const prefix = isObjectInput ? prefixOrInput.prefix : prefixOrInput
    const maxKeys = isObjectInput ? (prefixOrInput.maxKeys ?? 100) : maxKeysArg
    const continuationToken = isObjectInput ? prefixOrInput.continuationToken : continuationTokenArg
    const activeScope = (isObjectInput ? undefined : scopeArg) ?? this.scope
    assertS3ListPrefixScopedToTenant(prefix, activeScope, this.pathPrefix)
    await this.assertEndpointSafe()
    const response = await this.client.send(
      new ListObjectsV2Command({
        Bucket: this.bucket,
        Prefix: prefix,
        MaxKeys: maxKeys,
        ContinuationToken: continuationToken,
      }),
    )
    const files = (response.Contents ?? []).map((obj) => ({
      key: obj.Key ?? '',
      size: obj.Size ?? 0,
      lastModified: obj.LastModified ?? new Date(0),
    }))
    return {
      files: filterS3ObjectsToTenant(files, activeScope, this.pathPrefix),
      truncated: response.IsTruncated ?? false,
      nextContinuationToken: response.NextContinuationToken,
    }
  }

  /**
   * Generate a pre-signed URL for direct browser upload or download.
   */
  async getSignedUrl(input: {
    storagePath: string
    operation: 'upload' | 'download'
    expiresInSeconds?: number
    contentType?: string
    contentLength?: number
    createOnly?: boolean
  }): Promise<string>
  async getSignedUrl(
    storagePath: string,
    operation: 'upload' | 'download',
    expiresIn?: number,
    contentType?: string,
    contentLength?: number,
    createOnly?: boolean,
    scope?: S3TenantScope | null,
  ): Promise<string>
  async getSignedUrl(
    storagePath: string,
    operation: 'upload' | 'download',
    expiresIn: number,
    contentType: string | undefined,
    scope?: S3TenantScope | null,
  ): Promise<string>
  async getSignedUrl(
    storagePathOrInput:
      | string
      | {
          storagePath: string
          operation: 'upload' | 'download'
          expiresInSeconds?: number
          contentType?: string
          contentLength?: number
          createOnly?: boolean
        },
    operationArg?: 'upload' | 'download',
    expiresInArg = 3600,
    contentTypeArg?: string,
    contentLengthOrScope?: number | S3TenantScope | null,
    createOnlyArg = false,
    explicitScope?: S3TenantScope | null,
  ): Promise<string> {
    const isObjectInput = typeof storagePathOrInput === 'object' && storagePathOrInput !== null
    const storagePath = isObjectInput ? storagePathOrInput.storagePath : storagePathOrInput
    const operation = isObjectInput ? storagePathOrInput.operation : operationArg!
    const expiresIn = isObjectInput ? (storagePathOrInput.expiresInSeconds ?? 3600) : expiresInArg
    const contentType = isObjectInput ? storagePathOrInput.contentType : contentTypeArg
    const contentLength = isObjectInput
      ? storagePathOrInput.contentLength
      : (typeof contentLengthOrScope === 'number' ? contentLengthOrScope : undefined)
    const createOnly = isObjectInput ? Boolean(storagePathOrInput.createOnly) : createOnlyArg
    const scope = isObjectInput
      ? undefined
      : (typeof contentLengthOrScope === 'number' ? explicitScope : contentLengthOrScope)

    this.assertSafePath(storagePath)
    if (operation === 'upload') {
      this.assertKeyScoped(storagePath, scope)
    } else {
      this.assertKeyAddressable(storagePath, scope)
    }
    await this.assertEndpointSafe()
    if (operation === 'upload') {
      const command = new PutObjectCommand({
        Bucket: this.bucket,
        Key: storagePath,
        ContentType: contentType,
        ContentLength: contentLength,
        ...(createOnly ? { IfNoneMatch: '*' } : {}),
      })
      return getSignedUrl(this.client, command, { expiresIn })
    }
    const command = new GetObjectCommand({ Bucket: this.bucket, Key: storagePath })
    return getSignedUrl(this.client, command, { expiresIn })
  }

  async probe(signal?: AbortSignal): Promise<{ ok: boolean; code?: StorageDriverErrorCode; detail?: string }> {
    try {
      await this.assertEndpointSafe()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return {
        ok: false,
        code: 'unsafe_endpoint',
        detail: scrubStorageSecrets(message),
      }
    }

    try {
      const command = new HeadBucketCommand({ Bucket: this.bucket })
      if (signal) {
        await this.client.send(command, { abortSignal: signal })
      } else {
        await this.client.send(command)
      }
      return { ok: true }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return {
        ok: false,
        code: classifyS3ProbeError(error, signal),
        detail: scrubStorageSecrets(message),
      }
    }
  }

  async close(): Promise<void> {
    if (typeof this.client.destroy === 'function') {
      this.client.destroy()
    }
  }

  private async assertEndpointSafe(): Promise<void> {
    await assertSafeS3Endpoint(this.endpoint)
  }
}
