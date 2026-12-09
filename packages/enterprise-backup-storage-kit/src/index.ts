import { createHash, createHmac, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { chmod, lstat, mkdir, open, realpath, rename, rm, stat, statfs } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'
import {
  BackupStorageDriverError,
  type BackupStorageDownloadOptions,
  type BackupStorageDriverErrorCode,
  type BackupStorageProbeResult,
} from '@open-mercato/shared/lib/backups/storage-driver'

export const DEFAULT_MULTIPART_THRESHOLD_BYTES = 8 * 1024 * 1024
export const DEFAULT_MULTIPART_PART_SIZE_BYTES = 8 * 1024 * 1024
export const DEFAULT_REMOTE_TIMEOUT_MS = 60 * 60 * 1000

/** Enforces Enterprise backup activation flags before constructing any Enterprise storage driver. */
export function requireEnterpriseBackupStorageEnabled(
  env: Record<string, string | undefined> = process.env,
): void {
  const enterpriseEnabled = parseBooleanWithDefault(env.OM_ENABLE_ENTERPRISE_MODULES, false)
  const backupsEnabled = parseBooleanWithDefault(env.OM_ENABLE_ENTERPRISE_MODULES_BACKUPS, false)
  if (!enterpriseEnabled || !backupsEnabled) {
    throw new BackupStorageDriverError(
      'enterprise_required',
      'Enterprise backup storage drivers require OM_ENABLE_ENTERPRISE_MODULES=true and OM_ENABLE_ENTERPRISE_MODULES_BACKUPS=true.',
    )
  }
}

export function trimTrailingSlashes(value: string): string {
  let end = value.length
  while (end > 0 && value.charCodeAt(end - 1) === 47) end -= 1
  return value.slice(0, end)
}

export function trimBoundarySlashes(value: string): string {
  let start = 0
  let end = value.length
  while (start < end && value.charCodeAt(start) === 47) start += 1
  while (end > start && value.charCodeAt(end - 1) === 47) end -= 1
  return value.slice(start, end)
}

export function normalizeStoragePrefix(raw: string | null | undefined, fallback = 'backups'): string {
  const cleaned = trimBoundarySlashes((raw ?? fallback).trim())
  if (!cleaned) return fallback
  const parts = cleaned.split('/').filter(Boolean)
  for (const part of parts) {
    if (part === '.' || part === '..' || part.includes('\0') || part.includes('\\')) {
      throw new BackupStorageDriverError('invalid_settings', 'Storage prefix contains unsafe path segments.')
    }
  }
  return parts.join('/')
}

export function normalizeRelativeArtifactPath(relPath: string): string {
  const trimmed = relPath.trim()
  if (!trimmed || trimmed.includes('\0') || trimmed.includes('\\') || trimmed.startsWith('/')) {
    throw new BackupStorageDriverError('invalid_settings', 'Invalid artifact relative path.')
  }
  const parts = trimmed.split('/')
  if (parts.some((p) => !p || p === '.' || p === '..')) {
    throw new BackupStorageDriverError('invalid_settings', 'Artifact path must not traverse parent directories.')
  }
  return parts.join('/')
}

export async function ensurePrivateDirectory(dirPath: string): Promise<string> {
  if (!isAbsolute(dirPath)) {
    throw new BackupStorageDriverError('invalid_settings', 'Staging directory must be an absolute path.')
  }
  await mkdir(dirPath, { recursive: true, mode: 0o700 })
  await chmod(dirPath, 0o700)
  const info = await lstat(dirPath)
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new BackupStorageDriverError('custody_permissions_unsafe', 'Staging directory must not be a symlink.')
  }
  if ((info.mode & 0o077) !== 0) {
    throw new BackupStorageDriverError('custody_permissions_unsafe', 'Staging directory must be owner-only (0700).')
  }
  return realpath(dirPath)
}

export async function ensureContainedLocalPath(rootDir: string, relativePath: string): Promise<string> {
  const cleanRel = normalizeRelativeArtifactPath(relativePath)
  const realRoot = await ensurePrivateDirectory(rootDir)
  const candidate = resolve(realRoot, cleanRel)
  const relCheck = relative(realRoot, candidate)
  if (!relCheck || relCheck.startsWith('..') || isAbsolute(relCheck)) {
    throw new BackupStorageDriverError('invalid_settings', 'Target path escapes staging root.')
  }
  const parentDir = dirname(candidate)
  if (parentDir !== realRoot) {
    await mkdir(parentDir, { recursive: true, mode: 0o700 })
  }
  const realParent = await realpath(parentDir)
  const parentCheck = relative(realRoot, realParent)
  if (parentCheck.startsWith('..') || isAbsolute(parentCheck)) {
    throw new BackupStorageDriverError('invalid_settings', 'Resolved parent directory escapes staging root.')
  }
  return join(realParent, cleanRel.split('/').at(-1)!)
}

/** Validates an owner-only (0600), non-symlink custody file (private key, known_hosts, GCP key file). */
export async function assertPrivateCustodyFile(filePath: string, label: string): Promise<string> {
  if (!isAbsolute(filePath)) {
    throw new BackupStorageDriverError('invalid_settings', `${label} must be an absolute path.`)
  }
  let info
  try {
    info = await lstat(filePath)
  } catch (error) {
    throw new BackupStorageDriverError('custody_permissions_unsafe', `${label} does not exist or is unreadable.`, {
      cause: error,
    })
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new BackupStorageDriverError('custody_permissions_unsafe', `${label} must be a regular non-symlink file.`)
  }
  if ((info.mode & 0o077) !== 0) {
    throw new BackupStorageDriverError(
      'custody_permissions_unsafe',
      `${label} must have owner-only permissions (0600).`,
    )
  }
  return filePath
}

export function computeCanonicalTargetFingerprint(parts: readonly (string | null | undefined)[]): string {
  return createHash('sha256')
    .update(JSON.stringify(parts.map((p) => p ?? null)))
    .digest('hex')
}

export function extractEndpointHost(endpoint: string | null | undefined): string | null {
  if (!endpoint) return null
  try {
    const parsed = new URL(endpoint)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    return parsed.host.toLowerCase()
  } catch {
    return null
  }
}

export async function digestLocalFile(
  filePath: string,
  signal?: AbortSignal,
): Promise<{ sha256: string; bytes: bigint }> {
  const hash = createHash('sha256')
  let bytes = 0n
  for await (const chunk of createReadStream(filePath, { highWaterMark: 256 * 1024 })) {
    signal?.throwIfAborted()
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    bytes += BigInt(buf.byteLength)
    hash.update(buf)
  }
  return { sha256: hash.digest('hex'), bytes }
}

export async function digestAsyncIterable(
  stream: AsyncIterable<Uint8Array>,
  signal?: AbortSignal,
): Promise<{ sha256: string; bytes: bigint }> {
  const hash = createHash('sha256')
  let bytes = 0n
  for await (const chunk of stream) {
    signal?.throwIfAborted()
    bytes += BigInt(chunk.byteLength)
    hash.update(chunk)
  }
  return { sha256: hash.digest('hex'), bytes }
}

export async function writeStreamToPrivateFile(
  destPath: string,
  stream: AsyncIterable<Uint8Array>,
  options: BackupStorageDownloadOptions = {},
): Promise<{ bytes: bigint }> {
  const parent = dirname(destPath)
  await mkdir(parent, { recursive: true, mode: 0o700 })
  const reserveBytes = options.reserveBytes ?? 0n
  const tmpPath = join(parent, `.tmp.${randomUUID()}`)
  let bytes = 0n

  async function checkDiskReserve(nextBytes: bigint): Promise<void> {
    if (reserveBytes <= 0n) return
    const fsInfo = await statfs(parent, { bigint: true }).catch((error: unknown) => {
      throw new BackupStorageDriverError(
        'staging_limit_exceeded',
        'Could not check free disk space in staging directory to honor reserveBytes.',
        { cause: error },
      )
    })
    const blockSize = fsInfo.frsize || fsInfo.bsize
    const usedBlocks = (bytes + blockSize - 1n) / blockSize
    const nextBlocks = (nextBytes + blockSize - 1n) / blockSize
    if ((fsInfo.bavail - (nextBlocks - usedBlocks)) * blockSize < reserveBytes) {
      throw new BackupStorageDriverError(
        'staging_limit_exceeded',
        'Insufficient free disk space in staging directory to honor reserveBytes.',
      )
    }
  }

  await checkDiskReserve(0n)
  options.signal?.throwIfAborted()
  const handle = await open(tmpPath, 'wx', 0o600)

  try {
    try {
      await pipeline(stream, async (source: AsyncIterable<Uint8Array>, { signal } = {}) => {
        for await (const chunk of source) {
          signal?.throwIfAborted()
          const nextBytes = bytes + BigInt(chunk.byteLength)
          if (options.maxDownloadBytes !== undefined && nextBytes > options.maxDownloadBytes) {
            throw new BackupStorageDriverError(
              'staging_limit_exceeded',
              `Remote download exceeded maxDownloadBytes (${options.maxDownloadBytes.toString()}).`,
            )
          }
          await checkDiskReserve(nextBytes)
          signal?.throwIfAborted()
          await handle.writeFile(chunk, { signal })
          bytes = nextBytes
        }
      }, { signal: options.signal })
      await handle.chmod(0o600)
    } finally {
      await handle.close()
    }
    options.signal?.throwIfAborted()
    await rename(tmpPath, destPath)
    return { bytes }
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => undefined)
    throw error
  }
}

export async function* webReadableToAsyncIterable(
  body: ReadableStream<Uint8Array>,
): AsyncIterable<Uint8Array> {
  const reader = body.getReader()
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (value && value.byteLength > 0) yield value
    }
  } finally {
    reader.releaseLock()
  }
}

// ---------------------------------------------------------------------------
// Reusable zero-dependency AWS SigV4 S3-compatible streaming client (R2 / S3)
// ---------------------------------------------------------------------------

export interface SigV4StorageConfig {
  readonly bucket: string
  readonly region: string
  readonly endpoint: string | null
  readonly prefix: string
  readonly accessKeyId: string
  readonly secretAccessKey: string
  readonly sessionToken?: string | null
  readonly forcePathStyle: boolean
  readonly timeoutMs?: number
}

function sha256Hex(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex')
}

function hmacSha256(key: string | Buffer, data: string): Buffer {
  return createHmac('sha256', key).update(data, 'utf8').digest()
}

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
}

function encodeS3KeyPath(key: string): string {
  return key
    .split('/')
    .map((segment) => encodeRfc3986(segment))
    .join('/')
}

function buildS3ObjectUrl(
  config: SigV4StorageConfig,
  key: string,
  queryParams?: Record<string, string>,
): { url: URL; canonicalUri: string; canonicalQuery: string } {
  const encodedKey = key ? encodeS3KeyPath(key) : ''
  const base = config.endpoint
    ? new URL(config.endpoint)
    : new URL(`https://${config.bucket}.s3.${config.region}.amazonaws.com`)

  let url: URL
  let canonicalUri: string
  if (config.endpoint && config.forcePathStyle) {
    const basePath = trimTrailingSlashes(base.pathname)
    const fullPath = `${basePath}/${encodeRfc3986(config.bucket)}${encodedKey ? `/${encodedKey}` : ''}`
    url = new URL(base.origin)
    url.pathname = fullPath
    canonicalUri = fullPath
  } else if (config.endpoint) {
    url = new URL(`${base.protocol}//${config.bucket}.${base.host}`)
    const basePath = trimTrailingSlashes(base.pathname)
    const fullPath = `${basePath}/${encodedKey}`
    url.pathname = fullPath
    canonicalUri = fullPath
  } else {
    url = new URL(base.origin)
    url.pathname = `/${encodedKey}`
    canonicalUri = `/${encodedKey}`
  }

  const sortedQuery = Object.entries(queryParams ?? {})
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`)
    .join('&')
  if (sortedQuery) {
    url.search = `?${sortedQuery}`
  }
  return { url, canonicalUri, canonicalQuery: sortedQuery }
}

function signSigV4(params: {
  method: string
  url: URL
  canonicalUri: string
  canonicalQuery: string
  headers: Record<string, string>
  payloadHash: string
  config: SigV4StorageConfig
  now?: Date
}): Record<string, string> {
  const now = params.now ?? new Date()
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '')
  const dateStamp = amzDate.slice(0, 8)
  const host = params.url.host

  const baseHeaders: Record<string, string> = {
    host,
    'x-amz-date': amzDate,
    'x-amz-content-sha256': params.payloadHash,
  }
  if (params.config.sessionToken) {
    baseHeaders['x-amz-security-token'] = params.config.sessionToken
  }
  for (const [k, v] of Object.entries(params.headers)) {
    baseHeaders[k.toLowerCase()] = v.trim()
  }

  const sortedHeaderKeys = Object.keys(baseHeaders).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  const canonicalHeaders = sortedHeaderKeys.map((k) => `${k}:${baseHeaders[k]}\n`).join('')
  const signedHeaders = sortedHeaderKeys.join(';')

  const canonicalRequest = [
    params.method.toUpperCase(),
    params.canonicalUri,
    params.canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    params.payloadHash,
  ].join('\n')

  const credentialScope = `${dateStamp}/${params.config.region}/s3/aws4_request`
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, credentialScope, sha256Hex(canonicalRequest)].join('\n')

  const kDate = hmacSha256(`AWS4${params.config.secretAccessKey}`, dateStamp)
  const kRegion = hmacSha256(kDate, params.config.region)
  const kService = hmacSha256(kRegion, 's3')
  const kSigning = hmacSha256(kService, 'aws4_request')
  const signature = createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex')

  const authorization =
    `AWS4-HMAC-SHA256 Credential=${params.config.accessKeyId}/${credentialScope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`

  return { ...baseHeaders, authorization }
}

const XML_ENTITY_MAP: Record<string, string> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&apos;': "'",
}

function decodeXmlEntities(text: string): string {
  return text.replace(/&(?:amp|lt|gt|quot|apos);/g, (entity) => XML_ENTITY_MAP[entity] ?? entity)
}

function extractXmlTag(xml: string, tag: string): string | null {
  const re = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`)
  const match = re.exec(xml)
  return match ? decodeXmlEntities(match[1]) : null
}

function extractAllXmlTags(xml: string, tag: string): string[] {
  const re = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'g')
  const results: string[] = []
  let match: RegExpExecArray | null
  while ((match = re.exec(xml)) !== null) {
    results.push(decodeXmlEntities(match[1]))
  }
  return results
}

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
}

export class SigV4ObjectStorageClient {
  private readonly fetchImpl: typeof fetch
  private readonly timeoutMs: number

  constructor(
    readonly config: SigV4StorageConfig,
    fetchImpl: typeof fetch = fetch,
  ) {
    this.fetchImpl = fetchImpl
    this.timeoutMs = config.timeoutMs ?? DEFAULT_REMOTE_TIMEOUT_MS
  }

  storagePrefixForBackup(engineBackupId: string): string {
    return `${this.config.prefix}/${engineBackupId}`
  }

  private createTimeoutSignal(signal?: AbortSignal): { signal: AbortSignal; cleanup: () => void } {
    const controller = new AbortController()
    const timer = setTimeout(() => {
      controller.abort(new BackupStorageDriverError('timeout', 'Object storage request timed out.'))
    }, this.timeoutMs)
    timer.unref()
    const onAbort = () => controller.abort(signal?.reason)
    if (signal) {
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    }
    return {
      signal: controller.signal,
      cleanup: () => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
      },
    }
  }

  private async request(params: {
    method: string
    key: string
    queryParams?: Record<string, string>
    headers?: Record<string, string>
    body?: Uint8Array | string
    signal?: AbortSignal
  }): Promise<Response> {
    const { url, canonicalUri, canonicalQuery } = buildS3ObjectUrl(this.config, params.key, params.queryParams)
    const bodyBytes =
      typeof params.body === 'string'
        ? Buffer.from(params.body, 'utf8')
        : params.body
          ? Buffer.from(params.body)
          : Buffer.alloc(0)
    const payloadHash = sha256Hex(bodyBytes)
    const signed = signSigV4({
      method: params.method,
      url,
      canonicalUri,
      canonicalQuery,
      headers: params.headers ?? {},
      payloadHash,
      config: this.config,
    })
    const { host: _host, ...fetchHeaders } = signed
    const timed = this.createTimeoutSignal(params.signal)
    try {
      return await this.fetchImpl(url.toString(), {
        method: params.method,
        headers: fetchHeaders,
        body: params.body !== undefined ? bodyBytes : undefined,
        signal: timed.signal,
      })
    } catch (error) {
      if (error instanceof BackupStorageDriverError) throw error
      const isAbort =
        timed.signal.aborted ||
        (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError'))
      const fallbackCode: BackupStorageDriverErrorCode = isAbort
        ? 'timeout'
        : params.method === 'GET' || params.method === 'HEAD'
          ? 'download_failed'
          : params.method === 'DELETE'
            ? 'delete_failed'
            : 'upload_failed'
      throw new BackupStorageDriverError(fallbackCode, `Object storage request failed (${params.method})`, {
        cause: error,
      })
    } finally {
      timed.cleanup()
    }
  }

  async probe(operation: 'read' | 'write', signal?: AbortSignal): Promise<BackupStorageProbeResult> {
    try {
      const res = await this.request({
        method: 'GET',
        key: '',
        queryParams: { 'list-type': '2', 'max-keys': '1', prefix: `${this.config.prefix}/` },
        signal,
      })
      void res.body?.cancel().catch(() => undefined)
      if (res.status === 401) {
        return { ok: false, code: 'auth_failed', detail: `Bucket authentication failed (HTTP 401).` }
      }
      if (res.status === 403) {
        return { ok: false, code: 'permission_denied', detail: `Bucket access denied (HTTP 403).` }
      }
      if (!res.ok) {
        return { ok: false, code: 'probe_failed', detail: `Bucket probe failed (HTTP ${res.status}).` }
      }
      return { ok: true, detail: `Bucket ${this.config.bucket} reachable (${operation})` }
    } catch (error) {
      if (error instanceof BackupStorageDriverError) {
        return { ok: false, code: error.code, detail: error.message }
      }
      return { ok: false, code: 'probe_failed', detail: error instanceof Error ? error.message : String(error) }
    }
  }

  async uploadFile(
    storagePrefix: string,
    relativePath: string,
    localPath: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const cleanPrefix = normalizeStoragePrefix(storagePrefix, this.config.prefix)
    const cleanRel = normalizeRelativeArtifactPath(relativePath)
    const key = `${cleanPrefix}/${cleanRel}`
    const fileInfo = await stat(localPath)
    const contentType = cleanRel.endsWith('.json') ? 'application/json' : 'application/octet-stream'

    if (fileInfo.size < DEFAULT_MULTIPART_THRESHOLD_BYTES) {
      const fh = await open(localPath, 'r')
      try {
        const buf = Buffer.allocUnsafe(fileInfo.size)
        let offset = 0
        while (offset < fileInfo.size) {
          const { bytesRead } = await fh.read(buf, offset, fileInfo.size - offset, offset)
          if (bytesRead === 0) break
          offset += bytesRead
        }
        const res = await this.request({
          method: 'PUT',
          key,
          headers: { 'content-type': contentType },
          body: buf.subarray(0, offset),
          signal,
        })
        void res.body?.cancel().catch(() => undefined)
        if (!res.ok) {
          throw new BackupStorageDriverError('upload_failed', `PutObject failed for ${cleanRel} (HTTP ${res.status}).`)
        }
      } finally {
        await fh.close()
      }
      return
    }

    // Multipart upload for >= 8 MiB files
    const initRes = await this.request({
      method: 'POST',
      key,
      queryParams: { uploads: '' },
      headers: { 'content-type': contentType },
      signal,
    })
    if (!initRes.ok) {
      void initRes.body?.cancel().catch(() => undefined)
      throw new BackupStorageDriverError('upload_failed', `CreateMultipartUpload failed (HTTP ${initRes.status}).`)
    }
    const uploadId = extractXmlTag(await initRes.text(), 'UploadId')
    if (!uploadId) {
      throw new BackupStorageDriverError('upload_failed', 'CreateMultipartUpload response missing UploadId.')
    }

    const parts: Array<{ partNumber: number; etag: string }> = []
    const fh = await open(localPath, 'r')
    try {
      let partNumber = 1
      let offset = 0
      while (offset < fileInfo.size) {
        const chunkLen = Math.min(DEFAULT_MULTIPART_PART_SIZE_BYTES, fileInfo.size - offset)
        const buf = Buffer.allocUnsafe(chunkLen)
        let readTotal = 0
        while (readTotal < chunkLen) {
          const { bytesRead } = await fh.read(buf, readTotal, chunkLen - readTotal, offset + readTotal)
          if (bytesRead === 0) break
          readTotal += bytesRead
        }
        if (readTotal === 0) break
        const partRes = await this.request({
          method: 'PUT',
          key,
          queryParams: { partNumber: String(partNumber), uploadId },
          body: buf.subarray(0, readTotal),
          signal,
        })
        void partRes.body?.cancel().catch(() => undefined)
        if (!partRes.ok) {
          throw new BackupStorageDriverError(
            'upload_failed',
            `UploadPart ${partNumber} failed (HTTP ${partRes.status}).`,
          )
        }
        const etag = partRes.headers.get('etag')
        if (!etag) {
          throw new BackupStorageDriverError('upload_failed', `UploadPart ${partNumber} missing ETag.`)
        }
        parts.push({ partNumber, etag })
        offset += readTotal
        partNumber++
      }

      const completeXml =
        '<CompleteMultipartUpload>' +
        parts
          .map((p) => `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>${escapeXml(p.etag)}</ETag></Part>`)
          .join('') +
        '</CompleteMultipartUpload>'

      const completeRes = await this.request({
        method: 'POST',
        key,
        queryParams: { uploadId },
        headers: { 'content-type': 'application/xml' },
        body: completeXml,
        signal,
      })
      if (!completeRes.ok) {
        throw new BackupStorageDriverError(
          'upload_failed',
          `CompleteMultipartUpload failed (HTTP ${completeRes.status}).`,
        )
      }
    } catch (error) {
      await this.request({ method: 'DELETE', key, queryParams: { uploadId } }).catch(() => undefined)
      throw error
    } finally {
      await fh.close()
    }
  }

  async verifyUploadedChunk(
    storagePrefix: string,
    relativePath: string,
    expected: { sha256: string; cipherBytes: string },
    signal?: AbortSignal,
  ): Promise<boolean> {
    const cleanRel = normalizeRelativeArtifactPath(relativePath)
    const key = `${trimTrailingSlashes(storagePrefix)}/${cleanRel}`
    const res = await this.request({ method: 'GET', key, signal })
    if (res.status === 404) return false
    if (!res.ok) {
      throw new BackupStorageDriverError('download_failed', `GetObject verify failed (HTTP ${res.status}).`)
    }
    const stream = res.body
      ? webReadableToAsyncIterable(res.body)
      : (async function* () {
          yield Buffer.from(await res.arrayBuffer())
        })()
    const actual = await digestAsyncIterable(stream, signal)
    return actual.sha256 === expected.sha256 && actual.bytes.toString() === expected.cipherBytes
  }

  async listUploadedPaths(storagePrefix: string, signal?: AbortSignal): Promise<Set<string>> {
    const normalizedPrefix = `${normalizeStoragePrefix(storagePrefix, this.config.prefix)}/`
    const paths = new Set<string>()
    const seenTokens = new Set<string>()
    let continuationToken: string | null = null
    do {
      const queryParams: Record<string, string> = {
        'list-type': '2',
        prefix: normalizedPrefix,
      }
      if (continuationToken) queryParams['continuation-token'] = continuationToken
      const res = await this.request({ method: 'GET', key: '', queryParams, signal })
      if (!res.ok) {
        throw new BackupStorageDriverError('download_failed', `ListObjectsV2 failed (HTTP ${res.status}).`)
      }
      const xml = await res.text()
      for (const key of extractAllXmlTags(xml, 'Key')) {
        if (key.startsWith(normalizedPrefix)) {
          const rel = key.slice(normalizedPrefix.length)
          if (rel) paths.add(rel)
        }
      }
      const isTruncated = extractXmlTag(xml, 'IsTruncated') === 'true'
      const nextToken = isTruncated ? extractXmlTag(xml, 'NextContinuationToken') : null
      if (isTruncated && !nextToken) {
        throw new BackupStorageDriverError('download_failed', 'ListObjectsV2 truncated without NextContinuationToken.')
      }
      if (nextToken && seenTokens.has(nextToken)) {
        throw new BackupStorageDriverError('download_failed', 'ListObjectsV2 returned duplicate continuation token.')
      }
      if (nextToken) seenTokens.add(nextToken)
      continuationToken = nextToken
    } while (continuationToken)
    return paths
  }

  async downloadFile(
    storagePrefix: string,
    relativePath: string,
    destPath: string,
    options: BackupStorageDownloadOptions = {},
  ): Promise<{ bytes: bigint } | null> {
    const cleanRel = normalizeRelativeArtifactPath(relativePath)
    const key = `${trimTrailingSlashes(storagePrefix)}/${cleanRel}`
    const res = await this.request({ method: 'GET', key, signal: options.signal })
    if (res.status === 404) return null
    if (!res.ok) {
      throw new BackupStorageDriverError('download_failed', `GetObject failed for ${cleanRel} (HTTP ${res.status}).`)
    }
    const stream = res.body
      ? webReadableToAsyncIterable(res.body)
      : (async function* () {
          yield Buffer.from(await res.arrayBuffer())
        })()
    return writeStreamToPrivateFile(destPath, stream, options)
  }

  async downloadArtifact(
    storagePrefix: string,
    stagingDir: string,
    options: BackupStorageDownloadOptions = {},
  ): Promise<string> {
    const root = await ensurePrivateDirectory(stagingDir)
    const paths = await this.listUploadedPaths(storagePrefix, options.signal)
    if (paths.size === 0) {
      throw new BackupStorageDriverError('artifact_not_found', 'Backup artifact not found in remote storage.')
    }
    let totalBytes = 0n
    for (const relPath of paths) {
      const destPath = await ensureContainedLocalPath(root, relPath)
      const remaining =
        options.maxDownloadBytes !== undefined
          ? options.maxDownloadBytes - totalBytes
          : undefined
      if (remaining !== undefined && remaining < 0n) {
        throw new BackupStorageDriverError('staging_limit_exceeded', 'Remote download exceeded maxDownloadBytes.')
      }
      const downloaded = await this.downloadFile(storagePrefix, relPath, destPath, {
        signal: options.signal,
        maxDownloadBytes: remaining,
        reserveBytes: options.reserveBytes,
      })
      if (downloaded) {
        totalBytes += downloaded.bytes
      }
    }
    return root
  }

  async deleteArtifact(storagePrefix: string, signal?: AbortSignal): Promise<void> {
    const normalizedPrefix = `${trimTrailingSlashes(storagePrefix)}/`
    const paths = await this.listUploadedPaths(storagePrefix, signal)
    for (const relPath of paths) {
      const res = await this.request({
        method: 'DELETE',
        key: `${normalizedPrefix}${relPath}`,
        signal,
      })
      void res.body?.cancel().catch(() => undefined)
      if (!res.ok && res.status !== 404) {
        throw new BackupStorageDriverError('delete_failed', `DeleteObject failed (HTTP ${res.status}).`)
      }
    }
    await this.cleanupOrphanedUploads(storagePrefix, signal)
  }

  async cleanupOrphanedUploads(storagePrefix: string, signal?: AbortSignal): Promise<void> {
    const normalizedPrefix = `${normalizeStoragePrefix(storagePrefix, this.config.prefix)}/`
    const seenMarkers = new Set<string>()
    let keyMarker: string | null = null
    let uploadIdMarker: string | null = null
    do {
      const res = await this.request({
        method: 'GET',
        key: '',
        queryParams: {
          uploads: '',
          prefix: normalizedPrefix,
          ...(keyMarker ? { 'key-marker': keyMarker } : {}),
          ...(uploadIdMarker ? { 'upload-id-marker': uploadIdMarker } : {}),
        },
        signal,
      })
      if (!res.ok) {
        void res.body?.cancel().catch(() => undefined)
        return
      }
      const xml = await res.text()
      for (const block of extractAllXmlTags(xml, 'Upload')) {
        const key = extractXmlTag(block, 'Key')
        const uploadId = extractXmlTag(block, 'UploadId')
        if (!key || !uploadId || !key.startsWith(normalizedPrefix)) continue
        const abortRes = await this.request({
          method: 'DELETE',
          key,
          queryParams: { uploadId },
          signal,
        }).catch(() => null)
        void abortRes?.body?.cancel().catch(() => undefined)
      }
      const isTruncated = extractXmlTag(xml, 'IsTruncated') === 'true'
      if (!isTruncated) break
      keyMarker = extractXmlTag(xml, 'NextKeyMarker')
      uploadIdMarker = extractXmlTag(xml, 'NextUploadIdMarker')
      const cursorKey = `${keyMarker ?? ''}:${uploadIdMarker ?? ''}`
      if (!keyMarker || seenMarkers.has(cursorKey)) break
      seenMarkers.add(cursorKey)
    } while (keyMarker)
  }
}

export { sep }
