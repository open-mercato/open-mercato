import { createHash, createHmac } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { chmod, lstat, mkdir, readdir, readFile, rm, stat } from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import type {
  BackupStorageDownloadOptions,
  BackupStorageKind,
  BackupStorageMode,
  BackupStorageProbeResult,
} from '@open-mercato/shared/lib/backups/storage-driver'
import { atomicStream, contained, privateDirectory } from './engine/artifacts'
import { manifestSchema, type Manifest } from './engine/schemas'
import { DEFAULT_BACKUP_S3_TIMEOUT_MS, type BackupDirectoryTargetConfig, type BackupS3TargetConfig, type BackupTargetConfig } from './config'
import {
  BUILTIN_DIRECTORY_PROVIDER_ID,
  BUILTIN_S3_PROVIDER_ID,
  adaptDriverToBackupArtifactStorage,
} from './storageHost'

const MULTIPART_THRESHOLD_BYTES = 8 * 1024 * 1024
const MULTIPART_PART_SIZE_BYTES = 8 * 1024 * 1024
const MAX_MANIFEST_BYTES = 1024 * 1024
const MAX_S3_XML_BYTES = 16 * 1024 * 1024

export interface BackupArtifactStorage {
  readonly kind: BackupStorageKind
  readonly mode?: BackupStorageMode
  readonly providerId?: string
  storagePrefixForBackup(engineBackupId: string): string
  probe?(operation: 'read' | 'write', signal?: AbortSignal): Promise<BackupStorageProbeResult>
  uploadFile(storagePrefix: string, relativePath: string, localPath: string, signal?: AbortSignal): Promise<void>
  verifyUploadedChunk?(storagePrefix: string, relativePath: string, expected: { sha256: string; cipherBytes: string }, signal?: AbortSignal): Promise<boolean>
  listUploadedPaths(storagePrefix: string, signal?: AbortSignal): Promise<Set<string>>
  readManifest(storagePrefix: string, signal?: AbortSignal): Promise<Manifest | null>
  downloadFile?(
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

export class BackupStorageError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly cause?: unknown,
  ) {
    super(message)
    this.name = 'BackupStorageError'
  }
}

function sha256Hex(data: Buffer | Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex')
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return createHmac('sha256', key).update(data).digest()
}

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (character) =>
    `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  )
}

function encodeS3Path(key: string): string {
  return key
    .split('/')
    .map((segment) => encodeRfc3986(segment))
    .join('/')
}

function normalizeRelativePath(relPath: string): string {
  const cleaned = relPath.replaceAll('\\', '/').replace(/^\/+/, '')
  if (!cleaned || cleaned.includes('..') || cleaned.includes('\0')) {
    throw new BackupStorageError('invalid_storage_path', `Invalid artifact relative path: ${relPath}`)
  }
  return cleaned
}

function formatAmzDate(date: Date): { amzDate: string; dateStamp: string } {
  const iso = date.toISOString().replace(/[:-]|\.\d{3}/g, '')
  return {
    amzDate: iso,
    dateStamp: iso.slice(0, 8),
  }
}

export function buildS3ObjectUrl(
  config: BackupS3TargetConfig,
  key: string,
  queryParams?: Record<string, string>,
): URL {
  const encodedKey = key ? encodeS3Path(key) : ''
  let baseUrl: URL
  if (config.endpoint) {
    const endpointUrl = new URL(config.endpoint)
    if (config.forcePathStyle) {
      const basePath = endpointUrl.pathname.replace(/\/+$/, '')
      const suffix = encodedKey ? `/${encodedKey}` : ''
      baseUrl = new URL(`${basePath}/${encodeRfc3986(config.bucket)}${suffix}`, endpointUrl.origin)
    } else {
      const host = `${config.bucket}.${endpointUrl.host}`
      baseUrl = new URL(`${endpointUrl.protocol}//${host}/${encodedKey}`)
    }
  } else if (config.forcePathStyle) {
    baseUrl = new URL(`https://s3.${config.region}.amazonaws.com/${encodeRfc3986(config.bucket)}/${encodedKey}`)
  } else {
    baseUrl = new URL(`https://${config.bucket}.s3.${config.region}.amazonaws.com/${encodedKey}`)
  }

  if (queryParams) {
    const entries = Object.entries(queryParams).sort(([a], [b]) => a.localeCompare(b))
    for (const [paramKey, paramValue] of entries) {
      baseUrl.searchParams.append(paramKey, paramValue)
    }
  }
  return baseUrl
}

export function signAwsV4Headers(params: {
  method: string
  url: URL
  region: string
  accessKeyId: string
  secretAccessKey: string
  sessionToken?: string | null
  payloadHash: string
  contentType?: string
  now?: Date
}): Record<string, string> {
  const { amzDate, dateStamp } = formatAmzDate(params.now ?? new Date())
  const host = params.url.host

  const headerMap: Record<string, string> = {
    host,
    'x-amz-content-sha256': params.payloadHash,
    'x-amz-date': amzDate,
  }
  if (params.contentType) {
    headerMap['content-type'] = params.contentType
  }
  if (params.sessionToken) {
    headerMap['x-amz-security-token'] = params.sessionToken
  }

  const sortedHeaderKeys = Object.keys(headerMap).sort((left, right) => left < right ? -1 : left > right ? 1 : 0)
  const canonicalHeaders = sortedHeaderKeys.map((key) => `${key}:${headerMap[key].trim()}\n`).join('')
  const signedHeaders = sortedHeaderKeys.join(';')

  const queryPairs = Array.from(params.url.searchParams.entries())
    .map(([key, value]) => [encodeRfc3986(key), encodeRfc3986(value)] as const)
    .sort(([leftKey, leftValue], [rightKey, rightValue]) =>
      leftKey === rightKey ? leftValue.localeCompare(rightValue) : leftKey.localeCompare(rightKey),
    )
  const canonicalQuery = queryPairs.map(([key, value]) => `${key}=${value}`).join('&')

  const canonicalRequest = [
    params.method.toUpperCase(),
    params.url.pathname || '/',
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    params.payloadHash,
  ].join('\n')

  const credentialScope = `${dateStamp}/${params.region}/s3/aws4_request`
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n')

  const kDate = hmacSha256(`AWS4${params.secretAccessKey}`, dateStamp)
  const kRegion = hmacSha256(kDate, params.region)
  const kService = hmacSha256(kRegion, 's3')
  const kSigning = hmacSha256(kService, 'aws4_request')
  const signature = createHmac('sha256', kSigning).update(stringToSign).digest('hex')

  const authorization = `AWS4-HMAC-SHA256 Credential=${params.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`

  return {
    ...headerMap,
    Authorization: authorization,
  }
}

function extractXmlTag(xml: string, tag: string): string | null {
  const regex = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'i')
  const match = regex.exec(xml)
  return match ? decodeXmlEntities(match[1].trim()) : null
}

function extractAllXmlTags(xml: string, tag: string): string[] {
  const regex = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'gi')
  const values: string[] = []
  let match: RegExpExecArray | null
  while ((match = regex.exec(xml)) !== null) {
    values.push(match[1].trim())
  }
  return values
}

const XML_ENTITIES: Record<string, string> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&apos;': "'",
}

function decodeXmlEntities(value: string): string {
  return value.replace(/&(?:amp|lt|gt|quot|apos);/g, (entity) => XML_ENTITIES[entity])
}

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
}

type FetchLike = typeof fetch

async function ensureContainedFilePath(rootDir: string, relPath: string): Promise<string> {
  const cleanRel = normalizeRelativePath(relPath)
  const resolvedRoot = resolve(rootDir)
  const candidate = resolve(resolvedRoot, cleanRel)
  if (!candidate.startsWith(resolvedRoot + sep)) {
    throw new BackupStorageError('invalid_storage_path', `Path escapes root: ${relPath}`)
  }
  await mkdir(dirname(candidate), { recursive: true, mode: 0o700 })
  return contained(resolvedRoot, cleanRel)
}

function withAbort<T>(signal: AbortSignal, start: () => Promise<T>): Promise<T> {
  signal.throwIfAborted()
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    Promise.resolve().then(start).then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', onAbort))
  })
}

function discardBody(body: ReadableStream | null): void {
  if (!body) return
  void body.cancel().catch((error) => {
    reportTelemetryError(error, { module: 'backups', code: 'backups.s3_body_cancel_failed' })
  })
}

async function* webReadableToByteStream(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
): AsyncIterable<Uint8Array> {
  const reader = body.getReader()
  let finished = false
  try {
    for (;;) {
      const { done, value } = await withAbort(signal, () => reader.read())
      if (done) {
        finished = true
        break
      }
      if (value.byteLength > 0) yield value
    }
  } finally {
    if (!finished) {
      void reader.cancel().catch((error) => {
        reportTelemetryError(error, { module: 'backups', code: 'backups.s3_body_cancel_failed' })
      })
    }
    reader.releaseLock()
  }
}

async function readS3Text(
  response: Response,
  signal: AbortSignal,
  maxBytes = MAX_S3_XML_BYTES,
  overflowCode = 'invalid_s3_response',
): Promise<string> {
  if (!response.body) return ''
  const chunks: Buffer[] = []
  let length = 0
  for await (const chunk of webReadableToByteStream(response.body, signal)) {
    length += chunk.byteLength
    if (length > maxBytes) throw new BackupStorageError(overflowCode, 'S3 response exceeded size limit')
    chunks.push(Buffer.from(chunk))
  }
  return Buffer.concat(chunks).toString('utf8')
}

function ignoreMissingPath<T>(fallback: T, code: string): (error: unknown) => T {
  return (error) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return fallback
    reportTelemetryError(error, { module: 'backups', code })
    throw error
  }
}

export class S3BackupArtifactStorage implements BackupArtifactStorage {
  readonly kind = 's3' as const
  readonly mode = 'remote' as const
  readonly providerId = BUILTIN_S3_PROVIDER_ID
  private readonly fetchImpl: FetchLike

  constructor(
    private readonly config: BackupS3TargetConfig,
    fetchImpl?: FetchLike,
  ) {
    this.fetchImpl = fetchImpl ?? globalThis.fetch
  }

  storagePrefixForBackup(engineBackupId: string): string {
    return `${this.config.prefix}/${engineBackupId}`
  }

  private operationSignal(signal?: AbortSignal): AbortSignal {
    const timeout = AbortSignal.timeout(this.config.timeoutMs ?? DEFAULT_BACKUP_S3_TIMEOUT_MS)
    return signal ? AbortSignal.any([signal, timeout]) : timeout
  }

  private async request(params: {
    method: string
    key: string
    queryParams?: Record<string, string>
    body?: Buffer | Uint8Array | string
    contentType?: string
    signal: AbortSignal
  }): Promise<Response> {
    const url = buildS3ObjectUrl(this.config, params.key, params.queryParams)
    const bodyBuffer =
      params.body === undefined
        ? undefined
        : typeof params.body === 'string'
          ? Buffer.from(params.body, 'utf8')
          : Buffer.from(params.body)
    const payloadHash = sha256Hex(bodyBuffer ?? Buffer.alloc(0))
    const headers = signAwsV4Headers({
      method: params.method,
      url,
      region: this.config.region,
      accessKeyId: this.config.accessKeyId,
      secretAccessKey: this.config.secretAccessKey,
      sessionToken: this.config.sessionToken,
      payloadHash,
      contentType: params.contentType,
    })

    const response = await withAbort(params.signal, () => this.fetchImpl(url.toString(), {
      method: params.method,
      headers,
      body: bodyBuffer ? new Uint8Array(bodyBuffer) : undefined,
      signal: params.signal,
    }))
    return response
  }

  async uploadFile(
    storagePrefix: string,
    relativePath: string,
    localPath: string,
    signal?: AbortSignal,
  ): Promise<void> {
    signal = this.operationSignal(signal)
    const cleanRel = normalizeRelativePath(relativePath)
    const key = `${storagePrefix.replace(/\/+$/, '')}/${cleanRel}`
    const fileInfo = await stat(localPath)

    if (fileInfo.size <= MULTIPART_THRESHOLD_BYTES) {
      const payload = await readFile(localPath)
      const res = await this.request({
        method: 'PUT',
        key,
        body: payload,
        contentType: cleanRel.endsWith('.json') ? 'application/json' : 'application/octet-stream',
        signal,
      })
      if (!res.ok) {
        discardBody(res.body)
        throw new BackupStorageError('upload_failed', `S3 PutObject failed with status ${res.status}`)
      }
      return
    }

    // Multipart upload for chunks larger than 8 MiB
    const initRes = await this.request({
      method: 'POST',
      key,
      queryParams: { uploads: '' },
      contentType: 'application/octet-stream',
      signal,
    })
    if (!initRes.ok) {
      discardBody(initRes.body)
      throw new BackupStorageError('upload_failed', `S3 CreateMultipartUpload failed with status ${initRes.status}`)
    }
    const initXml = await readS3Text(initRes, signal)
    const uploadId = extractXmlTag(initXml, 'UploadId')
    if (!uploadId) {
      throw new BackupStorageError('upload_failed', 'S3 CreateMultipartUpload did not return UploadId')
    }

    const parts: Array<{ partNumber: number; etag: string }> = []
    try {
      const stream = createReadStream(localPath, { highWaterMark: MULTIPART_PART_SIZE_BYTES })
      let bufferChunks: Buffer[] = []
      let bufferedSize = 0
      let partNumber = 1

      const flushPart = async (partData: Buffer) => {
        const currentPart = partNumber++
        const partRes = await this.request({
          method: 'PUT',
          key,
          queryParams: { partNumber: String(currentPart), uploadId },
          body: partData,
          signal,
        })
        if (!partRes.ok) {
          discardBody(partRes.body)
          throw new BackupStorageError('upload_failed', `S3 UploadPart ${currentPart} failed with status ${partRes.status}`)
        }
        const etag = partRes.headers.get('etag')
        if (!etag) {
          throw new BackupStorageError('upload_failed', `S3 UploadPart ${currentPart} missing ETag`)
        }
        parts.push({ partNumber: currentPart, etag })
      }

      for await (const chunk of stream) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        bufferChunks.push(buf)
        bufferedSize += buf.byteLength
        while (bufferedSize >= MULTIPART_PART_SIZE_BYTES) {
          const combined = Buffer.concat(bufferChunks)
          await flushPart(combined.subarray(0, MULTIPART_PART_SIZE_BYTES))
          const remainder = combined.subarray(MULTIPART_PART_SIZE_BYTES)
          bufferChunks = remainder.byteLength > 0 ? [remainder] : []
          bufferedSize = remainder.byteLength
        }
      }
      if (bufferedSize > 0) {
        await flushPart(Buffer.concat(bufferChunks))
      }

      const completeXml = `<CompleteMultipartUpload>${parts
        .map((part) => `<Part><PartNumber>${part.partNumber}</PartNumber><ETag>${escapeXml(part.etag)}</ETag></Part>`)
        .join('')}</CompleteMultipartUpload>`
      const completeRes = await this.request({
        method: 'POST',
        key,
        queryParams: { uploadId },
        body: completeXml,
        contentType: 'application/xml',
        signal,
      })
      if (!completeRes.ok) {
        discardBody(completeRes.body)
        throw new BackupStorageError('upload_failed', `S3 CompleteMultipartUpload failed with status ${completeRes.status}`)
      }
      const completionBody = await readS3Text(completeRes, signal)
      const completionResult = /^\s*(?:<\?xml[^?]*\?>\s*)?<CompleteMultipartUploadResult(?:\s[^>]*)?>([\s\S]*)<\/CompleteMultipartUploadResult>\s*$/.exec(completionBody)
      if (!completionResult || !extractXmlTag(completionResult[1], 'ETag')) {
        throw new BackupStorageError('upload_failed', 'S3 did not confirm multipart upload completion')
      }
    } catch (error) {
      try {
        await this.abortMultipartUpload(key, uploadId, AbortSignal.timeout(5_000))
      } catch (abortError) {
        reportTelemetryError(abortError, { module: 'backups', code: 'backups.multipart_abort_failed' })
      }
      throw error
    }
  }

  async verifyUploadedChunk(
    storagePrefix: string,
    relativePath: string,
    expected: { sha256: string; cipherBytes: string },
    signal?: AbortSignal,
  ): Promise<boolean> {
    signal = this.operationSignal(signal)
    const key = `${storagePrefix.replace(/\/+$/, '')}/${normalizeRelativePath(relativePath)}`
    const response = await this.request({ method: 'GET', key, signal })
    if (!response.ok) {
      discardBody(response.body)
      if (response.status === 404) return false
      throw new BackupStorageError('download_failed', `S3 GetObject failed with status ${response.status}`)
    }
    if (!response.body) return false
    const expectedBytes = BigInt(expected.cipherBytes)
    const digest = createHash('sha256')
    let receivedBytes = 0n
    for await (const value of webReadableToByteStream(response.body, signal)) {
      receivedBytes += BigInt(value.byteLength)
      if (receivedBytes > expectedBytes) return false
      digest.update(value)
    }
    return receivedBytes === expectedBytes && digest.digest('hex') === expected.sha256
  }

  async listUploadedPaths(storagePrefix: string, signal?: AbortSignal): Promise<Set<string>> {
    signal = this.operationSignal(signal)
    const normalizedPrefix = `${storagePrefix.replace(/\/+$/, '')}/`
    const result = new Set<string>()
    let continuationToken: string | null = null
    const seenTokens = new Set<string>()

    for (;;) {
      const queryParams: Record<string, string> = {
        'list-type': '2',
        prefix: normalizedPrefix,
      }
      if (continuationToken) {
        queryParams['continuation-token'] = continuationToken
      }
      const res = await this.request({
        method: 'GET',
        key: '',
        queryParams,
        signal,
      })
      if (!res.ok) {
        discardBody(res.body)
        throw new BackupStorageError('list_failed', `S3 ListObjectsV2 failed with status ${res.status}`)
      }
      const xml = await readS3Text(res, signal)
      for (const rawKey of extractAllXmlTags(xml, 'Key')) {
        const fullKey = decodeXmlEntities(rawKey)
        if (fullKey.startsWith(normalizedPrefix)) {
          const rel = fullKey.slice(normalizedPrefix.length)
          if (rel) result.add(rel)
        }
      }
      const truncated = extractXmlTag(xml, 'IsTruncated')
      if (truncated === 'false') break
      const nextToken = extractXmlTag(xml, 'NextContinuationToken')
      if (truncated !== 'true' || !nextToken || seenTokens.has(nextToken)) {
        throw new BackupStorageError('list_failed', 'S3 ListObjectsV2 returned invalid pagination markers')
      }
      seenTokens.add(nextToken)
      continuationToken = nextToken
    }
    return result
  }

  async readManifest(storagePrefix: string, signal?: AbortSignal): Promise<Manifest | null> {
    signal = this.operationSignal(signal)
    const key = `${storagePrefix.replace(/\/+$/, '')}/manifest.json`
    const res = await this.request({ method: 'GET', key, signal })
    if (!res.ok) {
      discardBody(res.body)
      if (res.status === 404) return null
      throw new BackupStorageError('read_manifest_failed', `S3 GetObject manifest failed with status ${res.status}`)
    }
    const text = await readS3Text(res, signal, MAX_MANIFEST_BYTES, 'manifest_too_large')
    return manifestSchema.parse(JSON.parse(text))
  }

  async probe(operation: 'read' | 'write', signal?: AbortSignal): Promise<BackupStorageProbeResult> {
    signal = this.operationSignal(signal)
    try {
      const res = await this.request({ method: 'HEAD', key: '', signal })
      discardBody(res.body)
      if (res.status === 401) return { ok: false, code: 'auth_failed', detail: 'S3 authentication failed (HTTP 401).' }
      if (res.status === 403) return { ok: false, code: 'permission_denied', detail: 'S3 access denied (HTTP 403).' }
      if (!res.ok) return { ok: false, code: 'probe_failed', detail: `S3 HEAD bucket failed (HTTP ${res.status}).` }
      return { ok: true, detail: `S3 bucket reachable for ${operation}.` }
    } catch (error) {
      return { ok: false, code: 'probe_failed', detail: error instanceof Error ? error.message : String(error) }
    }
  }

  async downloadFile(
    storagePrefix: string,
    relativePath: string,
    destPath: string,
    options: BackupStorageDownloadOptions = {},
  ): Promise<{ bytes: bigint } | null> {
    const signal = this.operationSignal(options.signal)
    const cleanRel = normalizeRelativePath(relativePath)
    const normalizedPrefix = `${storagePrefix.replace(/\/+$/, '')}/`
    const res = await this.request({
      method: 'GET',
      key: `${normalizedPrefix}${cleanRel}`,
      signal,
    })
    if (res.status === 404) {
      discardBody(res.body)
      return null
    }
    if (!res.ok) {
      discardBody(res.body)
      throw new BackupStorageError('download_failed', `S3 GetObject failed for ${cleanRel} with status ${res.status}`)
    }
    if (!res.body) throw new BackupStorageError('download_failed', 'S3 GetObject returned no body')
    let downloadedBytes = 0n
    let limitError: BackupStorageError | null = null
    const rawStream = webReadableToByteStream(res.body, signal)
    const countedStream = (async function* () {
      for await (const chunk of rawStream) {
        downloadedBytes += BigInt(chunk.byteLength)
        if (options.maxDownloadBytes !== undefined && downloadedBytes > options.maxDownloadBytes) {
          limitError = new BackupStorageError(
            'staging_limit_exceeded',
            `Remote download exceeded maxDownloadBytes (${options.maxDownloadBytes.toString()})`,
          )
          throw limitError
        }
        yield chunk
      }
    })()
    try {
      await atomicStream(destPath, countedStream, { signal, reserveBytes: options.reserveBytes ?? 0n })
    } catch (error) {
      if (limitError) throw limitError
      throw error
    }
    await chmod(destPath, 0o600)
    return { bytes: downloadedBytes }
  }

  async downloadArtifact(
    storagePrefix: string,
    stagingDir: string,
    signalOrOptions?: AbortSignal | BackupStorageDownloadOptions,
  ): Promise<string> {
    const opts: BackupStorageDownloadOptions = !signalOrOptions
      ? {}
      : typeof AbortSignal !== 'undefined' && signalOrOptions instanceof AbortSignal
        ? { signal: signalOrOptions }
        : (signalOrOptions as BackupStorageDownloadOptions)
    const signal = this.operationSignal(opts.signal)
    await privateDirectory(stagingDir, true)
    const paths = await this.listUploadedPaths(storagePrefix, signal)
    if (paths.size === 0) {
      throw new BackupStorageError('artifact_not_found', 'Backup artifact not found in S3 storage')
    }
    let totalBytes = 0n
    for (const relPath of paths) {
      const cleanRel = normalizeRelativePath(relPath)
      const destPath = await ensureContainedFilePath(stagingDir, cleanRel)
      const remaining = opts.maxDownloadBytes !== undefined ? opts.maxDownloadBytes - totalBytes : undefined
      if (remaining !== undefined && remaining < 0n) {
        throw new BackupStorageError('staging_limit_exceeded', 'Remote download exceeded maxDownloadBytes')
      }
      const downloaded = await this.downloadFile(storagePrefix, cleanRel, destPath, {
        signal,
        maxDownloadBytes: remaining,
        reserveBytes: opts.reserveBytes,
      })
      if (downloaded) totalBytes += downloaded.bytes
    }
    return stagingDir
  }

  async deleteArtifact(storagePrefix: string, signal?: AbortSignal): Promise<void> {
    signal = this.operationSignal(signal)
    const normalizedPrefix = `${storagePrefix.replace(/\/+$/, '')}/`
    const paths = await this.listUploadedPaths(storagePrefix, signal)
    for (const relPath of paths) {
      const res = await this.request({
        method: 'DELETE',
        key: `${normalizedPrefix}${relPath}`,
        signal,
      })
      discardBody(res.body)
      if (!res.ok && res.status !== 404) {
        throw new BackupStorageError('delete_failed', `S3 DeleteObject failed with status ${res.status}`)
      }
    }
    await this.cleanupOrphanedUploads(storagePrefix, signal)
  }

  async cleanupOrphanedUploads(storagePrefix: string, signal?: AbortSignal): Promise<void> {
    signal = this.operationSignal(signal)
    const normalizedPrefix = `${storagePrefix.replace(/\/+$/, '')}/`
    const seenMarkers = new Set<string>()
    let keyMarker: string | null = null
    let uploadIdMarker: string | null = null
    for (;;) {
      const queryParams: Record<string, string> = { uploads: '', prefix: normalizedPrefix }
      if (keyMarker) queryParams['key-marker'] = keyMarker
      if (uploadIdMarker) queryParams['upload-id-marker'] = uploadIdMarker
      const response = await this.request({ method: 'GET', key: '', queryParams, signal })
      if (!response.ok) {
        discardBody(response.body)
        throw new BackupStorageError('delete_failed', `S3 ListMultipartUploads failed with status ${response.status}`)
      }
      const xml = await readS3Text(response, signal)
      const truncated = extractXmlTag(xml, 'IsTruncated')
      if (!/^\s*(?:<\?xml[^?]*\?>\s*)?<ListMultipartUploadsResult(?:\s[^>]*)?>[\s\S]*<\/ListMultipartUploadsResult>\s*$/.test(xml) ||
        (truncated !== 'false' && truncated !== 'true')) {
        throw new BackupStorageError('delete_failed', 'S3 ListMultipartUploads returned an invalid response')
      }
      for (const upload of extractAllXmlTags(xml, 'Upload')) {
        const key = extractXmlTag(upload, 'Key')
        const uploadId = extractXmlTag(upload, 'UploadId')
        if (!key?.startsWith(normalizedPrefix) || !uploadId) {
          throw new BackupStorageError('delete_failed', 'S3 ListMultipartUploads returned an invalid upload')
        }
        await this.abortMultipartUpload(key, uploadId, signal)
      }
      if (truncated === 'false') return
      keyMarker = extractXmlTag(xml, 'NextKeyMarker')
      uploadIdMarker = extractXmlTag(xml, 'NextUploadIdMarker')
      const markers = JSON.stringify([keyMarker, uploadIdMarker])
      if (!keyMarker || seenMarkers.has(markers)) {
        throw new BackupStorageError('delete_failed', 'S3 ListMultipartUploads returned invalid pagination markers')
      }
      seenMarkers.add(markers)
    }
  }

  private async abortMultipartUpload(key: string, uploadId: string, signal: AbortSignal): Promise<void> {
    const response = await this.request({ method: 'DELETE', key, queryParams: { uploadId }, signal })
    if (response.ok) {
      discardBody(response.body)
      return
    }
    if (response.status === 404 && extractXmlTag(await readS3Text(response, signal), 'Code') === 'NoSuchUpload') return
    discardBody(response.body)
    throw new BackupStorageError('delete_failed', `S3 AbortMultipartUpload failed with status ${response.status}`)
  }

}

async function listFilesRecursive(rootDir: string, currentDir = rootDir): Promise<string[]> {
  const entries = await readdir(currentDir, { withFileTypes: true }).catch(ignoreMissingPath([], 'backups.storage_list_failed'))
  const files: string[] = []
  for (const entry of entries) {
    const full = join(currentDir, entry.name)
    if (entry.isDirectory()) {
      files.push(...(await listFilesRecursive(rootDir, full)))
    } else if (entry.isFile()) {
      files.push(relative(rootDir, full).replaceAll(sep, '/'))
    }
  }
  return files
}

export class DirectoryBackupArtifactStorage implements BackupArtifactStorage {
  readonly kind = 'directory' as const
  readonly mode = 'local' as const
  readonly providerId = BUILTIN_DIRECTORY_PROVIDER_ID

  constructor(private readonly config: BackupDirectoryTargetConfig) {}

  async probe(operation: 'read' | 'write'): Promise<BackupStorageProbeResult> {
    try {
      await privateDirectory(this.config.outputDir, operation === 'write')
      return { ok: true, detail: `Local backup directory reachable for ${operation}.` }
    } catch (error) {
      return { ok: false, code: 'probe_failed', detail: error instanceof Error ? error.message : String(error) }
    }
  }

  storagePrefixForBackup(engineBackupId: string): string {
    return engineBackupId
  }

  private async resolveArtifactRoot(storagePrefix: string): Promise<string> {
    const cleanPrefix = normalizeRelativePath(storagePrefix)
    await privateDirectory(this.config.outputDir, true)
    return contained(this.config.outputDir, cleanPrefix)
  }

  async uploadFile(
    storagePrefix: string,
    relativePath: string,
    localPath: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const artifactRoot = await this.resolveArtifactRoot(storagePrefix)
    await mkdir(artifactRoot, { recursive: true, mode: 0o700 })
    const destPath = await ensureContainedFilePath(artifactRoot, relativePath)
    if (resolve(localPath) === resolve(destPath)) {
      return
    }
    await atomicStream(destPath, createReadStream(localPath), { signal, reserveBytes: 0n })
    await chmod(destPath, 0o600)
  }

  async listUploadedPaths(storagePrefix: string): Promise<Set<string>> {
    const artifactRoot = await this.resolveArtifactRoot(storagePrefix)
    const exists = await lstat(artifactRoot).catch(ignoreMissingPath(null, 'backups.storage_probe_failed'))
    if (!exists || !exists.isDirectory()) return new Set()
    const files = await listFilesRecursive(artifactRoot)
    return new Set(files)
  }

  async readManifest(storagePrefix: string): Promise<Manifest | null> {
    let raw: string
    try {
      const artifactRoot = await this.resolveArtifactRoot(storagePrefix)
      const manifestPath = await contained(artifactRoot, 'manifest.json')
      if (!(await lstat(manifestPath)).isFile()) return null
      raw = await readFile(manifestPath, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
    if (Buffer.byteLength(raw, 'utf8') > MAX_MANIFEST_BYTES) {
      throw new BackupStorageError('manifest_too_large', 'Backup manifest exceeds size limit')
    }
    return manifestSchema.parse(JSON.parse(raw))
  }

  async downloadFile(
    storagePrefix: string,
    relativePath: string,
    destPath: string,
    options: BackupStorageDownloadOptions = {},
  ): Promise<{ bytes: bigint } | null> {
    const artifactRoot = await this.resolveArtifactRoot(storagePrefix)
    const cleanRel = normalizeRelativePath(relativePath)
    let srcPath: string
    try {
      srcPath = await contained(artifactRoot, cleanRel)
      const st = await lstat(srcPath)
      if (!st.isFile()) return null
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
    const info = await stat(srcPath)
    if (resolve(srcPath) !== resolve(destPath)) {
      await atomicStream(destPath, createReadStream(srcPath), {
        signal: options.signal,
        reserveBytes: options.reserveBytes ?? 0n,
      })
      await chmod(destPath, 0o600)
    }
    return { bytes: BigInt(info.size) }
  }

  async downloadArtifact(storagePrefix: string): Promise<string> {
    const artifactRoot = await this.resolveArtifactRoot(storagePrefix)
    const info = await lstat(artifactRoot).catch(ignoreMissingPath(null, 'backups.storage_probe_failed'))
    if (!info || !info.isDirectory()) {
      throw new BackupStorageError('artifact_not_found', 'Backup artifact directory not found')
    }
    return artifactRoot
  }

  async deleteArtifact(storagePrefix: string): Promise<void> {
    const artifactRoot = await this.resolveArtifactRoot(storagePrefix)
    await rm(artifactRoot, { recursive: true, force: true })
    const cleanPrefix = normalizeRelativePath(storagePrefix)
    if (/^[a-f0-9-]{36}$/.test(cleanPrefix)) {
      const partialPath = await contained(this.config.outputDir, `.${cleanPrefix}.partial`).catch(ignoreMissingPath(null, 'backups.storage_partial_path_failed'))
      if (partialPath) {
        await rm(partialPath, { recursive: true, force: true })
      }
    }
  }
}

export function createBackupArtifactStorage(target: BackupTargetConfig, fetchImpl?: FetchLike): BackupArtifactStorage {
  if ('driver' in target && target.driver) {
    return adaptDriverToBackupArtifactStorage(target.driver)
  }
  if (target.kind === 's3' && 'bucket' in target) {
    return new S3BackupArtifactStorage(target, fetchImpl)
  }
  if (target.kind === 'directory' && 'outputDir' in target) {
    return new DirectoryBackupArtifactStorage(target)
  }
  throw new BackupStorageError('invalid_target', `Unsupported backup storage target kind: ${target.kind}`)
}

export function isRemoteBackupStorage(storage: Pick<BackupArtifactStorage, 'kind' | 'mode'>): boolean {
  if (storage.mode) return storage.mode === 'remote'
  return storage.kind !== 'directory'
}

export async function listLocalArtifactFiles(directory: string): Promise<string[]> {
  return listFilesRecursive(directory)
}
