import { createHash, createHmac } from 'node:crypto'
import { Readable } from 'node:stream'
import {
  StorageDriverError,
  isStorageDriverError,
  scrubStorageSecrets,
  type StorageDriverErrorCode,
} from '@open-mercato/shared/lib/storage/storage-driver'
import {
  assertSafeStorageEndpoint,
  assertStaticallySafeStorageEndpoint,
  safeStorageFetch,
  type HostLookup,
} from './endpoint-safety'

export const DEFAULT_SIGV4_MULTIPART_PART_SIZE_BYTES = 8 * 1024 * 1024
export const DEFAULT_SIGV4_TIMEOUT_MS = 30_000
export const DEFAULT_SIGV4_PRESIGN_EXPIRES_SECONDS = 3_600
export const MAX_SIGV4_PRESIGN_EXPIRES_SECONDS = 604_800

export interface SigV4StorageClientConfig {
  readonly bucket: string
  readonly region: string
  readonly endpoint: string
  readonly accessKeyId: string
  readonly secretAccessKey: string
  readonly sessionToken?: string | null
  readonly forcePathStyle?: boolean
  readonly timeoutMs?: number
  readonly partSizeBytes?: number
  readonly allowInternalEndpoints?: boolean
  readonly env?: Record<string, string | undefined>
  readonly lookupHost?: HostLookup
  readonly fetchImpl?: typeof fetch
}

export interface SigV4PutObjectInput {
  readonly key: string
  readonly body: Uint8Array | Buffer
  readonly contentType?: string
  readonly createOnly?: boolean
  readonly signal?: AbortSignal
}

export interface SigV4PutStreamInput {
  readonly key: string
  readonly stream: Readable | AsyncIterable<Uint8Array>
  readonly contentType?: string
  readonly createOnly?: boolean
  readonly signal?: AbortSignal
}

export interface SigV4ListObjectsInput {
  readonly prefix?: string
  readonly maxKeys?: number
  readonly continuationToken?: string
  readonly signal?: AbortSignal
}

export interface SigV4ListObjectsResult {
  readonly files: Array<{ readonly key: string; readonly size: number; readonly lastModified: Date }>
  readonly truncated: boolean
  readonly nextContinuationToken?: string
}

export interface SigV4MultipartUploadEntry {
  readonly key: string
  readonly uploadId: string
}

export interface SigV4ListMultipartUploadsResult {
  readonly uploads: SigV4MultipartUploadEntry[]
  readonly truncated: boolean
  readonly nextKeyMarker?: string
  readonly nextUploadIdMarker?: string
}

export interface SigV4PresignInput {
  readonly key: string
  readonly operation: 'upload' | 'download'
  readonly expiresInSeconds?: number
  readonly contentType?: string
  readonly contentLength?: number
  readonly createOnly?: boolean
  readonly now?: Date
}

function sha256Hex(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex')
}

function hmacSha256(key: string | Buffer, data: string): Buffer {
  return createHmac('sha256', key).update(data, 'utf8').digest()
}

function trimTrailingSlashes(value: string): string {
  let end = value.length
  while (end > 0 && value.charCodeAt(end - 1) === 47) end -= 1
  return value.slice(0, end)
}

export function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  )
}

function encodeS3KeyPath(key: string): string {
  return key
    .split('/')
    .map((segment) => encodeRfc3986(segment))
    .join('/')
}

function formatCanonicalQuery(queryParams?: Record<string, string>): string {
  if (!queryParams) return ''
  return Object.entries(queryParams)
    .map(([k, v]) => [encodeRfc3986(k), encodeRfc3986(v)] as const)
    .sort(([ka, va], [kb, vb]) => {
      if (ka !== kb) return ka < kb ? -1 : 1
      return va < vb ? -1 : va > vb ? 1 : 0
    })
    .map(([k, v]) => `${k}=${v}`)
    .join('&')
}

export function buildSigV4Url(
  config: Pick<SigV4StorageClientConfig, 'bucket' | 'endpoint' | 'forcePathStyle'>,
  key: string,
  queryParams?: Record<string, string>,
): { readonly url: URL; readonly canonicalUri: string; readonly canonicalQuery: string } {
  const encodedKey = key ? encodeS3KeyPath(key) : ''
  const base = new URL(config.endpoint)
  const usePathStyle = config.forcePathStyle !== false

  let url: URL
  let canonicalUri: string
  if (usePathStyle) {
    const basePath = trimTrailingSlashes(base.pathname)
    const fullPath = `${basePath}/${encodeRfc3986(config.bucket)}${encodedKey ? `/${encodedKey}` : ''}`
    url = new URL(base.origin)
    url.pathname = fullPath
    canonicalUri = fullPath
  } else {
    url = new URL(`${base.protocol}//${config.bucket}.${base.host}`)
    const basePath = trimTrailingSlashes(base.pathname)
    const fullPath = `${basePath}/${encodedKey}`
    url.pathname = fullPath
    canonicalUri = fullPath
  }

  const canonicalQuery = formatCanonicalQuery(queryParams)
  if (canonicalQuery) {
    url.search = `?${canonicalQuery}`
  }

  return { url, canonicalUri, canonicalQuery }
}

function formatAmzDate(date: Date): { amzDate: string; dateStamp: string } {
  const amzDate = date.toISOString().replace(/[:-]|\.\d{3}/g, '')
  return { amzDate, dateStamp: amzDate.slice(0, 8) }
}

function deriveSigningKey(secretAccessKey: string, dateStamp: string, region: string): Buffer {
  const kDate = hmacSha256(`AWS4${secretAccessKey}`, dateStamp)
  const kRegion = hmacSha256(kDate, region)
  const kService = hmacSha256(kRegion, 's3')
  return hmacSha256(kService, 'aws4_request')
}

export function signSigV4Headers(params: {
  readonly method: string
  readonly url: URL
  readonly canonicalUri: string
  readonly canonicalQuery: string
  readonly headers: Record<string, string>
  readonly payloadHash: string
  readonly config: Pick<
    SigV4StorageClientConfig,
    'region' | 'accessKeyId' | 'secretAccessKey' | 'sessionToken'
  >
  readonly now?: Date
}): Record<string, string> {
  const { amzDate, dateStamp } = formatAmzDate(params.now ?? new Date())
  const baseHeaders: Record<string, string> = {
    host: params.url.host,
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
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n')

  const signingKey = deriveSigningKey(params.config.secretAccessKey, dateStamp, params.config.region)
  const signature = createHmac('sha256', signingKey).update(stringToSign, 'utf8').digest('hex')

  const authorization =
    `AWS4-HMAC-SHA256 Credential=${params.config.accessKeyId}/${credentialScope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`

  return { ...baseHeaders, authorization }
}

/**
 * Generates an AWS Signature Version 4 query-string presigned URL (`UNSIGNED-PAYLOAD`).
 */
export function signSigV4PresignedUrl(params: {
  readonly method: 'GET' | 'PUT'
  readonly key: string
  readonly config: Pick<
    SigV4StorageClientConfig,
    'bucket' | 'region' | 'endpoint' | 'accessKeyId' | 'secretAccessKey' | 'sessionToken' | 'forcePathStyle'
  >
  readonly expiresInSeconds?: number
  readonly headers?: Record<string, string>
  readonly now?: Date
}): string {
  const expires = Math.max(
    1,
    Math.min(
      MAX_SIGV4_PRESIGN_EXPIRES_SECONDS,
      Math.floor(params.expiresInSeconds ?? DEFAULT_SIGV4_PRESIGN_EXPIRES_SECONDS),
    ),
  )
  const { amzDate, dateStamp } = formatAmzDate(params.now ?? new Date())
  const credentialScope = `${dateStamp}/${params.config.region}/s3/aws4_request`

  const { url, canonicalUri } = buildSigV4Url(params.config, params.key)

  const headerMap: Record<string, string> = {
    host: url.host,
  }
  for (const [k, v] of Object.entries(params.headers ?? {})) {
    if (v !== undefined && v !== '') {
      headerMap[k.toLowerCase()] = v.trim()
    }
  }

  const sortedHeaderKeys = Object.keys(headerMap).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  const canonicalHeaders = sortedHeaderKeys.map((k) => `${k}:${headerMap[k]}\n`).join('')
  const signedHeaders = sortedHeaderKeys.join(';')

  const queryParams: Record<string, string> = {
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${params.config.accessKeyId}/${credentialScope}`,
    'X-Amz-Date': amzDate,
    'X-Amz-Expires': String(expires),
    'X-Amz-SignedHeaders': signedHeaders,
  }
  if (params.config.sessionToken) {
    queryParams['X-Amz-Security-Token'] = params.config.sessionToken
  }

  const canonicalQuery = formatCanonicalQuery(queryParams)
  const canonicalRequest = [
    params.method,
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    'UNSIGNED-PAYLOAD',
  ].join('\n')

  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n')

  const signingKey = deriveSigningKey(params.config.secretAccessKey, dateStamp, params.config.region)
  const signature = createHmac('sha256', signingKey).update(stringToSign, 'utf8').digest('hex')

  url.search = `?${canonicalQuery}&X-Amz-Signature=${signature}`
  return url.toString()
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

async function* webReadableToAsyncIterable(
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

async function* fixedSizeChunks(
  stream: Readable | AsyncIterable<Uint8Array>,
  partSizeBytes: number,
  signal?: AbortSignal,
): AsyncGenerator<Buffer> {
  let pending: Buffer[] = []
  let pendingBytes = 0
  for await (const rawChunk of stream) {
    signal?.throwIfAborted()
    let buffer = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk)
    while (pendingBytes + buffer.length >= partSizeBytes) {
      const take = partSizeBytes - pendingBytes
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
  if (pendingBytes > 0) {
    yield Buffer.concat(pending)
  }
}

function mapHttpErrorToStorageDriverError(params: {
  readonly status: number
  readonly bodyText: string
  readonly operation: string
  readonly fallbackCode: StorageDriverErrorCode
}): StorageDriverError {
  const xmlCode = extractXmlTag(params.bodyText, 'Code')?.trim() ?? ''
  const xmlMessage = extractXmlTag(params.bodyText, 'Message')?.trim() ?? ''
  const detailSuffix = xmlCode
    ? ` (${xmlCode}${xmlMessage ? `: ${xmlMessage}` : ''})`
    : ''
  const message = scrubStorageSecrets(
    `${params.operation} failed (HTTP ${params.status})${detailSuffix}.`,
  )

  if (
    params.status === 412 ||
    params.status === 409 ||
    xmlCode === 'PreconditionFailed' ||
    xmlCode === 'ConditionalRequestConflict'
  ) {
    return new StorageDriverError('object_already_exists', message)
  }
  if (
    params.status === 404 ||
    xmlCode === 'NoSuchKey' ||
    xmlCode === 'NotFound'
  ) {
    return new StorageDriverError('object_not_found', message)
  }
  if (
    params.status === 401 ||
    xmlCode === 'InvalidAccessKeyId' ||
    xmlCode === 'SignatureDoesNotMatch' ||
    xmlCode === 'ExpiredToken'
  ) {
    return new StorageDriverError('auth_failed', message)
  }
  if (params.status === 403 || xmlCode === 'AccessDenied') {
    return new StorageDriverError('permission_denied', message)
  }
  if (params.status === 408 || params.status === 504 || xmlCode === 'RequestTimeout') {
    return new StorageDriverError('timeout', message)
  }
  return new StorageDriverError(params.fallbackCode, message)
}

export class SigV4StorageClient {
  private readonly timeoutMs: number
  private readonly partSizeBytes: number

  constructor(readonly config: SigV4StorageClientConfig) {
    if (!config.bucket?.trim()) {
      throw new StorageDriverError('invalid_settings', 'SigV4 storage client requires a non-empty bucket.')
    }
    if (!config.region?.trim()) {
      throw new StorageDriverError('invalid_settings', 'SigV4 storage client requires a non-empty region.')
    }
    if (!config.endpoint?.trim()) {
      throw new StorageDriverError('invalid_settings', 'SigV4 storage client requires a non-empty endpoint.')
    }
    if (!config.accessKeyId?.trim() || !config.secretAccessKey?.trim()) {
      throw new StorageDriverError(
        'invalid_settings',
        'SigV4 storage client requires accessKeyId and secretAccessKey.',
      )
    }

    assertStaticallySafeStorageEndpoint(config.endpoint, {
      allowInternal: config.allowInternalEndpoints,
      env: config.env,
    })

    this.timeoutMs = config.timeoutMs ?? DEFAULT_SIGV4_TIMEOUT_MS
    this.partSizeBytes = Math.max(1, config.partSizeBytes ?? DEFAULT_SIGV4_MULTIPART_PART_SIZE_BYTES)
  }

  private createTimeoutSignal(signal?: AbortSignal): { signal: AbortSignal; cleanup: () => void } {
    const controller = new AbortController()
    const timer = setTimeout(() => {
      controller.abort(new StorageDriverError('timeout', 'Object storage request timed out.'))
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
    readonly method: string
    readonly key: string
    readonly queryParams?: Record<string, string>
    readonly headers?: Record<string, string>
    readonly body?: Uint8Array | string
    readonly signal?: AbortSignal
    readonly fallbackCode: StorageDriverErrorCode
  }): Promise<Response> {
    const { url, canonicalUri, canonicalQuery } = buildSigV4Url(
      this.config,
      params.key,
      params.queryParams,
    )
    const bodyBytes =
      typeof params.body === 'string'
        ? Buffer.from(params.body, 'utf8')
        : params.body
          ? Buffer.from(params.body)
          : Buffer.alloc(0)
    const payloadHash = sha256Hex(bodyBytes)
    const signed = signSigV4Headers({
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
      return await safeStorageFetch(
        url.toString(),
        {
          method: params.method,
          headers: fetchHeaders,
          body: params.body !== undefined ? bodyBytes : undefined,
          signal: timed.signal,
        },
        {
          allowInternal: this.config.allowInternalEndpoints,
          env: this.config.env,
          lookupHost: this.config.lookupHost,
          fetchImpl: this.config.fetchImpl,
        },
      )
    } catch (error) {
      if (isStorageDriverError(error)) throw error
      const isAbort =
        timed.signal.aborted ||
        (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError'))
      throw new StorageDriverError(
        isAbort ? 'timeout' : params.fallbackCode,
        `Object storage ${params.method} request failed.`,
        { cause: error },
      )
    } finally {
      timed.cleanup()
    }
  }

  async putObject(input: SigV4PutObjectInput): Promise<{ readonly etag?: string }> {
    const headers: Record<string, string> = {
      'content-type': input.contentType ?? 'application/octet-stream',
    }
    if (input.createOnly !== false) {
      headers['if-none-match'] = '*'
    }
    const res = await this.request({
      method: 'PUT',
      key: input.key,
      headers,
      body: input.body,
      signal: input.signal,
      fallbackCode: 'upload_failed',
    })
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      throw mapHttpErrorToStorageDriverError({
        status: res.status,
        bodyText: text,
        operation: 'PutObject',
        fallbackCode: 'upload_failed',
      })
    }
    void res.body?.cancel().catch(() => undefined)
    const etag = res.headers.get('etag') ?? undefined
    return etag ? { etag } : {}
  }

  async putStream(input: SigV4PutStreamInput): Promise<{
    readonly etag?: string
    readonly bytes: number
    readonly multipart: boolean
  }> {
    const iterator = fixedSizeChunks(input.stream, this.partSizeBytes, input.signal)
    const first = await iterator.next()

    // Empty stream -> single conditional PutObject
    if (first.done) {
      const putResult = await this.putObject({
        key: input.key,
        body: Buffer.alloc(0),
        contentType: input.contentType,
        createOnly: input.createOnly,
        signal: input.signal,
      })
      return { ...putResult, bytes: 0, multipart: false }
    }

    // Peek second chunk: if stream fits in a single chunk, use atomic PutObject
    const second = await iterator.next()
    if (second.done) {
      const putResult = await this.putObject({
        key: input.key,
        body: first.value,
        contentType: input.contentType,
        createOnly: input.createOnly,
        signal: input.signal,
      })
      return { ...putResult, bytes: first.value.byteLength, multipart: false }
    }

    // Multipart upload (CreateMultipartUpload -> UploadPart* -> CompleteMultipartUpload with If-None-Match: *)
    const initRes = await this.request({
      method: 'POST',
      key: input.key,
      queryParams: { uploads: '' },
      headers: {
        'content-type': input.contentType ?? 'application/octet-stream',
      },
      signal: input.signal,
      fallbackCode: 'upload_failed',
    })
    if (!initRes.ok) {
      const text = await initRes.text().catch(() => '')
      throw mapHttpErrorToStorageDriverError({
        status: initRes.status,
        bodyText: text,
        operation: 'CreateMultipartUpload',
        fallbackCode: 'upload_failed',
      })
    }
    const initXml = await initRes.text()
    const uploadId = extractXmlTag(initXml, 'UploadId')
    if (!uploadId) {
      throw new StorageDriverError('upload_failed', 'CreateMultipartUpload response missing UploadId.')
    }

    const parts: Array<{ partNumber: number; etag: string }> = []
    let totalBytes = 0

    const uploadPart = async (partNumber: number, chunk: Buffer): Promise<void> => {
      const partRes = await this.request({
        method: 'PUT',
        key: input.key,
        queryParams: { partNumber: String(partNumber), uploadId },
        body: chunk,
        signal: input.signal,
        fallbackCode: 'upload_failed',
      })
      if (!partRes.ok) {
        const text = await partRes.text().catch(() => '')
        throw mapHttpErrorToStorageDriverError({
          status: partRes.status,
          bodyText: text,
          operation: `UploadPart(${partNumber})`,
          fallbackCode: 'upload_failed',
        })
      }
      void partRes.body?.cancel().catch(() => undefined)
      const etag = partRes.headers.get('etag')
      if (!etag) {
        throw new StorageDriverError('upload_failed', `UploadPart ${partNumber} response missing ETag.`)
      }
      parts.push({ partNumber, etag })
      totalBytes += chunk.byteLength
    }

    try {
      await uploadPart(1, first.value)
      await uploadPart(2, second.value)
      let partNumber = 3
      while (true) {
        const next = await iterator.next()
        if (next.done) break
        await uploadPart(partNumber, next.value)
        partNumber += 1
      }

      const completeXml =
        '<CompleteMultipartUpload>' +
        parts
          .map(
            (p) =>
              `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>${escapeXml(p.etag)}</ETag></Part>`,
          )
          .join('') +
        '</CompleteMultipartUpload>'

      const completeHeaders: Record<string, string> = {
        'content-type': 'application/xml',
      }
      if (input.createOnly !== false) {
        completeHeaders['if-none-match'] = '*'
      }

      const completeRes = await this.request({
        method: 'POST',
        key: input.key,
        queryParams: { uploadId },
        headers: completeHeaders,
        body: completeXml,
        signal: input.signal,
        fallbackCode: 'upload_failed',
      })
      const completeBody = await completeRes.text().catch(() => '')
      if (!completeRes.ok) {
        throw mapHttpErrorToStorageDriverError({
          status: completeRes.status,
          bodyText: completeBody,
          operation: 'CompleteMultipartUpload',
          fallbackCode: 'upload_failed',
        })
      }
      // S3-compatible services can return 200 OK with an XML <Error> body on CompleteMultipartUpload
      if (completeBody.includes('<Error>') && extractXmlTag(completeBody, 'Code')) {
        throw mapHttpErrorToStorageDriverError({
          status: 500,
          bodyText: completeBody,
          operation: 'CompleteMultipartUpload',
          fallbackCode: 'upload_failed',
        })
      }
      const etag = extractXmlTag(completeBody, 'ETag') ?? completeRes.headers.get('etag') ?? undefined
      return { ...(etag ? { etag } : {}), bytes: totalBytes, multipart: true }
    } catch (error) {
      await this.abortMultipartUpload({ key: input.key, uploadId }).catch(() => undefined)
      if (isStorageDriverError(error)) throw error
      throw new StorageDriverError('upload_failed', 'Multipart upload failed.', { cause: error })
    }
  }

  async getObject(input: {
    readonly key: string
    readonly signal?: AbortSignal
  }): Promise<{ readonly buffer: Buffer; readonly contentType?: string; readonly etag?: string }> {
    const res = await this.request({
      method: 'GET',
      key: input.key,
      signal: input.signal,
      fallbackCode: 'download_failed',
    })
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      throw mapHttpErrorToStorageDriverError({
        status: res.status,
        bodyText: text,
        operation: 'GetObject',
        fallbackCode: 'download_failed',
      })
    }
    const buffer = Buffer.from(await res.arrayBuffer())
    const contentType = res.headers.get('content-type') ?? undefined
    const etag = res.headers.get('etag') ?? undefined
    return {
      buffer,
      ...(contentType ? { contentType } : {}),
      ...(etag ? { etag } : {}),
    }
  }

  async getStream(input: {
    readonly key: string
    readonly signal?: AbortSignal
  }): Promise<{ readonly stream: Readable; readonly contentType?: string; readonly etag?: string }> {
    const res = await this.request({
      method: 'GET',
      key: input.key,
      signal: input.signal,
      fallbackCode: 'download_failed',
    })
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      throw mapHttpErrorToStorageDriverError({
        status: res.status,
        bodyText: text,
        operation: 'GetObject',
        fallbackCode: 'download_failed',
      })
    }
    const contentType = res.headers.get('content-type') ?? undefined
    const etag = res.headers.get('etag') ?? undefined
    const stream = res.body
      ? Readable.from(webReadableToAsyncIterable(res.body))
      : Readable.from([Buffer.from(await res.arrayBuffer())])
    return {
      stream,
      ...(contentType ? { contentType } : {}),
      ...(etag ? { etag } : {}),
    }
  }

  async deleteObject(input: { readonly key: string; readonly signal?: AbortSignal }): Promise<void> {
    const res = await this.request({
      method: 'DELETE',
      key: input.key,
      signal: input.signal,
      fallbackCode: 'delete_failed',
    })
    if (res.status === 404) {
      void res.body?.cancel().catch(() => undefined)
      return
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      throw mapHttpErrorToStorageDriverError({
        status: res.status,
        bodyText: text,
        operation: 'DeleteObject',
        fallbackCode: 'delete_failed',
      })
    }
    void res.body?.cancel().catch(() => undefined)
  }

  async listObjects(input: SigV4ListObjectsInput = {}): Promise<SigV4ListObjectsResult> {
    const queryParams: Record<string, string> = { 'list-type': '2' }
    if (input.prefix) queryParams.prefix = input.prefix
    if (input.maxKeys !== undefined) {
      queryParams['max-keys'] = String(Math.max(1, Math.min(1000, Math.floor(input.maxKeys))))
    }
    if (input.continuationToken) {
      queryParams['continuation-token'] = input.continuationToken
    }

    const res = await this.request({
      method: 'GET',
      key: '',
      queryParams,
      signal: input.signal,
      fallbackCode: 'download_failed',
    })
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      throw mapHttpErrorToStorageDriverError({
        status: res.status,
        bodyText: text,
        operation: 'ListObjectsV2',
        fallbackCode: 'download_failed',
      })
    }

    const xml = await res.text()
    const files: Array<{ readonly key: string; readonly size: number; readonly lastModified: Date }> = []
    for (const block of extractAllXmlTags(xml, 'Contents')) {
      const key = extractXmlTag(block, 'Key')
      if (!key) continue
      const sizeRaw = extractXmlTag(block, 'Size')
      const parsedSize = sizeRaw ? Number.parseInt(sizeRaw, 10) : 0
      const lastModifiedRaw = extractXmlTag(block, 'LastModified')
      const lastModified = lastModifiedRaw ? new Date(lastModifiedRaw) : new Date(0)
      files.push({
        key,
        size: Number.isFinite(parsedSize) ? parsedSize : 0,
        lastModified: Number.isNaN(lastModified.getTime()) ? new Date(0) : lastModified,
      })
    }
    const truncated = extractXmlTag(xml, 'IsTruncated') === 'true'
    const nextContinuationToken = truncated
      ? extractXmlTag(xml, 'NextContinuationToken') ?? undefined
      : undefined
    return {
      files,
      truncated,
      ...(nextContinuationToken ? { nextContinuationToken } : {}),
    }
  }

  async listMultipartUploads(input: {
    readonly prefix?: string
    readonly keyMarker?: string
    readonly uploadIdMarker?: string
    readonly signal?: AbortSignal
  } = {}): Promise<SigV4ListMultipartUploadsResult> {
    const queryParams: Record<string, string> = { uploads: '' }
    if (input.prefix) queryParams.prefix = input.prefix
    if (input.keyMarker) queryParams['key-marker'] = input.keyMarker
    if (input.uploadIdMarker) queryParams['upload-id-marker'] = input.uploadIdMarker

    const res = await this.request({
      method: 'GET',
      key: '',
      queryParams,
      signal: input.signal,
      fallbackCode: 'delete_failed',
    })
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      throw mapHttpErrorToStorageDriverError({
        status: res.status,
        bodyText: text,
        operation: 'ListMultipartUploads',
        fallbackCode: 'delete_failed',
      })
    }
    const xml = await res.text()
    const uploads: SigV4MultipartUploadEntry[] = []
    for (const block of extractAllXmlTags(xml, 'Upload')) {
      const key = extractXmlTag(block, 'Key')
      const uploadId = extractXmlTag(block, 'UploadId')
      if (key && uploadId) {
        uploads.push({ key, uploadId })
      }
    }
    const truncated = extractXmlTag(xml, 'IsTruncated') === 'true'
    const nextKeyMarker = truncated ? extractXmlTag(xml, 'NextKeyMarker') ?? undefined : undefined
    const nextUploadIdMarker = truncated
      ? extractXmlTag(xml, 'NextUploadIdMarker') ?? undefined
      : undefined
    return {
      uploads,
      truncated,
      ...(nextKeyMarker ? { nextKeyMarker } : {}),
      ...(nextUploadIdMarker ? { nextUploadIdMarker } : {}),
    }
  }

  async abortMultipartUpload(input: {
    readonly key: string
    readonly uploadId: string
    readonly signal?: AbortSignal
  }): Promise<void> {
    const res = await this.request({
      method: 'DELETE',
      key: input.key,
      queryParams: { uploadId: input.uploadId },
      signal: input.signal,
      fallbackCode: 'delete_failed',
    })
    if (res.status === 404) {
      void res.body?.cancel().catch(() => undefined)
      return
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      const xmlCode = extractXmlTag(text, 'Code')?.trim()
      if (xmlCode === 'NoSuchUpload') return
      throw mapHttpErrorToStorageDriverError({
        status: res.status,
        bodyText: text,
        operation: 'AbortMultipartUpload',
        fallbackCode: 'delete_failed',
      })
    }
    void res.body?.cancel().catch(() => undefined)
  }

  async deletePendingUpload(input: {
    readonly key: string
    readonly signal?: AbortSignal
  }): Promise<void> {
    const seenCursors = new Set<string>()
    let keyMarker: string | undefined
    let uploadIdMarker: string | undefined

    do {
      const page = await this.listMultipartUploads({
        prefix: input.key,
        keyMarker,
        uploadIdMarker,
        signal: input.signal,
      })
      for (const upload of page.uploads) {
        if (upload.key !== input.key) continue
        await this.abortMultipartUpload({
          key: input.key,
          uploadId: upload.uploadId,
          signal: input.signal,
        })
      }
      if (!page.truncated || !page.nextKeyMarker) break
      const cursor = `${page.nextKeyMarker}:${page.nextUploadIdMarker ?? ''}`
      if (seenCursors.has(cursor)) break
      seenCursors.add(cursor)
      keyMarker = page.nextKeyMarker
      uploadIdMarker = page.nextUploadIdMarker
    } while (keyMarker)

    await this.deleteObject({ key: input.key, signal: input.signal })
  }

  async probe(
    signal?: AbortSignal,
  ): Promise<{ readonly ok: boolean; readonly code?: StorageDriverErrorCode; readonly detail?: string }> {
    try {
      const res = await this.request({
        method: 'HEAD',
        key: '',
        signal,
        fallbackCode: 'probe_failed',
      })
      void res.body?.cancel().catch(() => undefined)
      if (res.ok) {
        return { ok: true, detail: `Bucket ${this.config.bucket} reachable.` }
      }
      if (res.status === 401) {
        return { ok: false, code: 'auth_failed', detail: 'Bucket authentication failed (HTTP 401).' }
      }
      if (res.status === 403) {
        return { ok: false, code: 'permission_denied', detail: 'Bucket access denied (HTTP 403).' }
      }
      return { ok: false, code: 'probe_failed', detail: `Bucket probe failed (HTTP ${res.status}).` }
    } catch (error) {
      if (isStorageDriverError(error)) {
        return { ok: false, code: error.code, detail: error.message }
      }
      return {
        ok: false,
        code: 'probe_failed',
        detail: scrubStorageSecrets(error instanceof Error ? error.message : String(error)),
      }
    }
  }

  async getSignedUrl(input: SigV4PresignInput): Promise<string> {
    await assertSafeStorageEndpoint(this.config.endpoint, {
      allowInternal: this.config.allowInternalEndpoints,
      env: this.config.env,
      lookupHost: this.config.lookupHost,
    })

    const headers: Record<string, string> = {}
    if (input.operation === 'upload') {
      if (input.contentType) headers['content-type'] = input.contentType
      if (typeof input.contentLength === 'number' && Number.isFinite(input.contentLength)) {
        headers['content-length'] = String(Math.max(0, Math.floor(input.contentLength)))
      }
      if (input.createOnly) headers['if-none-match'] = '*'
    }

    return signSigV4PresignedUrl({
      method: input.operation === 'upload' ? 'PUT' : 'GET',
      key: input.key,
      config: this.config,
      expiresInSeconds: input.expiresInSeconds,
      headers,
      now: input.now,
    })
  }
}
