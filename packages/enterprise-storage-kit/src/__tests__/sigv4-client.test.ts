import { createHash } from 'node:crypto'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Readable } from 'node:stream'
import {
  isStorageDriverError,
  type StorageDriverInstance,
} from '@open-mercato/shared/lib/storage/storage-driver'
import {
  ALLOW_INTERNAL_STORAGE_ENDPOINTS_ENV,
  SigV4StorageClient,
  assertEnterpriseStorageEnabled,
  assertStorageKeyScoped,
  buildSigV4Url,
  buildStorageObjectKey,
  signSigV4Headers,
  signSigV4PresignedUrl,
  toLocalPathFromStream,
} from '../index'
import { describeEnterpriseStorageDriverContract } from '../conformance'

interface StoredRecord {
  body: Buffer
  contentType: string
  etag: string
  lastModified: Date
}

interface MockS3Server {
  readonly baseUrl: string
  readonly objects: Map<string, StoredRecord>
  readonly multipartUploads: Map<string, { key: string; contentType: string; parts: Map<number, { body: Buffer; etag: string }> }>
  readonly abortedUploadIds: string[]
  readonly requests: Array<{ method: string; url: string; headers: http.IncomingHttpHeaders }>
  nextStatusOverride: { method?: string; pathIncludes?: string; status: number; body?: string; location?: string } | null
  close(): Promise<void>
}

function readRequestBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

function escapeXml(val: string): string {
  return val
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
}

async function startMockS3Server(bucket: string): Promise<MockS3Server> {
  const objects = new Map<string, StoredRecord>()
  const multipartUploads = new Map<
    string,
    { key: string; contentType: string; parts: Map<number, { body: Buffer; etag: string }> }
  >()
  const abortedUploadIds: string[] = []
  const requests: Array<{ method: string; url: string; headers: http.IncomingHttpHeaders }> = []
  let uploadSeq = 0

  const state: {
    nextStatusOverride: MockS3Server['nextStatusOverride']
  } = { nextStatusOverride: null }

  const server = http.createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const method = req.method ?? 'GET'
    const rawUrl = req.url ?? '/'
    const parsedUrl = new URL(rawUrl, 'http://127.0.0.1')
    requests.push({ method, url: rawUrl, headers: req.headers })

    const body = await readRequestBody(req)

    if (
      state.nextStatusOverride &&
      (!state.nextStatusOverride.method || state.nextStatusOverride.method === method) &&
      (!state.nextStatusOverride.pathIncludes || rawUrl.includes(state.nextStatusOverride.pathIncludes))
    ) {
      const override = state.nextStatusOverride
      state.nextStatusOverride = null
      const headers: Record<string, string> = {}
      if (override.location) headers.location = override.location
      res.writeHead(override.status, headers)
      res.end(override.body ?? '')
      return
    }

    // Verify SigV4 auth (either Authorization header or query-string X-Amz-Signature)
    const hasAuthHeader = typeof req.headers.authorization === 'string' &&
      req.headers.authorization.startsWith('AWS4-HMAC-SHA256 ')
    const hasPresignQuery = parsedUrl.searchParams.has('X-Amz-Signature')
    if (!hasAuthHeader && !hasPresignQuery) {
      res.writeHead(401, { 'content-type': 'application/xml' })
      res.end('<Error><Code>InvalidAccessKeyId</Code><Message>Missing signature</Message></Error>')
      return
    }

    const prefix = `/${encodeURIComponent(bucket)}`
    if (!parsedUrl.pathname.startsWith(prefix)) {
      res.writeHead(404, { 'content-type': 'application/xml' })
      res.end('<Error><Code>NoSuchBucket</Code></Error>')
      return
    }

    const rawKey = parsedUrl.pathname.slice(prefix.length).replace(/^\/+/, '')
    const key = rawKey
      .split('/')
      .filter(Boolean)
      .map((s) => decodeURIComponent(s))
      .join('/')

    // HeadBucket
    if (method === 'HEAD' && !key) {
      res.writeHead(200)
      res.end()
      return
    }

    // ListMultipartUploads: GET /<bucket>?uploads=
    if (method === 'GET' && !key && parsedUrl.searchParams.has('uploads')) {
      const filterPrefix = parsedUrl.searchParams.get('prefix') ?? ''
      const keyMarker = parsedUrl.searchParams.get('key-marker') ?? ''
      const uploadIdMarker = parsedUrl.searchParams.get('upload-id-marker') ?? ''
      const allMatching = Array.from(multipartUploads.entries())
        .filter(([, u]) => u.key.startsWith(filterPrefix))
        .sort(([idA, a], [idB, b]) =>
          a.key !== b.key ? a.key.localeCompare(b.key) : idA.localeCompare(idB),
        )
        .filter(([id, u]) => {
          if (!keyMarker) return true
          if (u.key > keyMarker) return true
          return u.key === keyMarker && id > uploadIdMarker
        })

      // Paginate 1 per page to exercise continuation cursor handling in tests
      const pageItems = allMatching.slice(0, 1)
      const truncated = allMatching.length > 1
      const last = pageItems.at(-1)
      const xml =
        '<ListMultipartUploadsResult>' +
        `<IsTruncated>${truncated ? 'true' : 'false'}</IsTruncated>` +
        (truncated && last
          ? `<NextKeyMarker>${escapeXml(last[1].key)}</NextKeyMarker><NextUploadIdMarker>${escapeXml(last[0])}</NextUploadIdMarker>`
          : '') +
        pageItems
          .map(
            ([id, u]) =>
              `<Upload><Key>${escapeXml(u.key)}</Key><UploadId>${escapeXml(id)}</UploadId></Upload>`,
          )
          .join('') +
        '</ListMultipartUploadsResult>'
      res.writeHead(200, { 'content-type': 'application/xml' })
      res.end(xml)
      return
    }

    // ListObjectsV2: GET /<bucket>?list-type=2
    if (method === 'GET' && !key && parsedUrl.searchParams.get('list-type') === '2') {
      const filterPrefix = parsedUrl.searchParams.get('prefix') ?? ''
      const maxKeys = Number.parseInt(parsedUrl.searchParams.get('max-keys') ?? '1000', 10)
      const continuationToken = parsedUrl.searchParams.get('continuation-token') ?? ''
      const startIndex = continuationToken ? Number.parseInt(continuationToken, 10) : 0

      const matched = Array.from(objects.entries())
        .filter(([k]) => k.startsWith(filterPrefix))
        .sort(([a], [b]) => a.localeCompare(b))
      const slice = matched.slice(startIndex, startIndex + maxKeys)
      const truncated = startIndex + maxKeys < matched.length
      const xml =
        '<ListBucketResult>' +
        `<IsTruncated>${truncated ? 'true' : 'false'}</IsTruncated>` +
        (truncated
          ? `<NextContinuationToken>${startIndex + maxKeys}</NextContinuationToken>`
          : '') +
        slice
          .map(
            ([k, rec]) =>
              `<Contents><Key>${escapeXml(k)}</Key><Size>${rec.body.byteLength}</Size><LastModified>${rec.lastModified.toISOString()}</LastModified></Contents>`,
          )
          .join('') +
        '</ListBucketResult>'
      res.writeHead(200, { 'content-type': 'application/xml' })
      res.end(xml)
      return
    }

    // CreateMultipartUpload: POST /<bucket>/<key>?uploads=
    if (method === 'POST' && key && parsedUrl.searchParams.has('uploads')) {
      uploadSeq += 1
      const uploadId = `upload-${uploadSeq}`
      multipartUploads.set(uploadId, {
        key,
        contentType: String(req.headers['content-type'] ?? 'application/octet-stream'),
        parts: new Map(),
      })
      res.writeHead(200, { 'content-type': 'application/xml' })
      res.end(`<InitiateMultipartUploadResult><UploadId>${uploadId}</UploadId></InitiateMultipartUploadResult>`)
      return
    }

    // UploadPart: PUT /<bucket>/<key>?partNumber=N&uploadId=ID
    if (method === 'PUT' && key && parsedUrl.searchParams.has('uploadId')) {
      const uploadId = parsedUrl.searchParams.get('uploadId')!
      const partNumber = Number.parseInt(parsedUrl.searchParams.get('partNumber') ?? '0', 10)
      const upload = multipartUploads.get(uploadId)
      if (!upload || upload.key !== key) {
        res.writeHead(404, { 'content-type': 'application/xml' })
        res.end('<Error><Code>NoSuchUpload</Code></Error>')
        return
      }
      const etag = `"${createHash('md5').update(body).digest('hex')}"`
      upload.parts.set(partNumber, { body, etag })
      res.writeHead(200, { etag })
      res.end()
      return
    }

    // CompleteMultipartUpload: POST /<bucket>/<key>?uploadId=ID
    if (method === 'POST' && key && parsedUrl.searchParams.has('uploadId')) {
      const uploadId = parsedUrl.searchParams.get('uploadId')!
      const upload = multipartUploads.get(uploadId)
      if (!upload || upload.key !== key) {
        res.writeHead(404, { 'content-type': 'application/xml' })
        res.end('<Error><Code>NoSuchUpload</Code></Error>')
        return
      }
      if (req.headers['if-none-match'] === '*' && objects.has(key)) {
        res.writeHead(412, { 'content-type': 'application/xml' })
        res.end('<Error><Code>PreconditionFailed</Code><Message>Object already exists</Message></Error>')
        return
      }
      const orderedParts = Array.from(upload.parts.entries())
        .sort(([a], [b]) => a - b)
        .map(([, p]) => p.body)
      const combined = Buffer.concat(orderedParts)
      const etag = `"${createHash('md5').update(combined).digest('hex')}-${orderedParts.length}"`
      objects.set(key, {
        body: combined,
        contentType: upload.contentType,
        etag,
        lastModified: new Date(),
      })
      multipartUploads.delete(uploadId)
      res.writeHead(200, { 'content-type': 'application/xml', etag })
      res.end(`<CompleteMultipartUploadResult><ETag>${escapeXml(etag)}</ETag></CompleteMultipartUploadResult>`)
      return
    }

    // AbortMultipartUpload: DELETE /<bucket>/<key>?uploadId=ID
    if (method === 'DELETE' && key && parsedUrl.searchParams.has('uploadId')) {
      const uploadId = parsedUrl.searchParams.get('uploadId')!
      multipartUploads.delete(uploadId)
      abortedUploadIds.push(uploadId)
      res.writeHead(204)
      res.end()
      return
    }

    // PutObject: PUT /<bucket>/<key>
    if (method === 'PUT' && key) {
      if (req.headers['if-none-match'] === '*' && objects.has(key)) {
        res.writeHead(412, { 'content-type': 'application/xml' })
        res.end('<Error><Code>PreconditionFailed</Code><Message>Object already exists</Message></Error>')
        return
      }
      const etag = `"${createHash('md5').update(body).digest('hex')}"`
      objects.set(key, {
        body,
        contentType: String(req.headers['content-type'] ?? 'application/octet-stream'),
        etag,
        lastModified: new Date(),
      })
      res.writeHead(200, { etag })
      res.end()
      return
    }

    // GetObject: GET /<bucket>/<key>
    if (method === 'GET' && key) {
      const rec = objects.get(key)
      if (!rec) {
        res.writeHead(404, { 'content-type': 'application/xml' })
        res.end('<Error><Code>NoSuchKey</Code><Message>The specified key does not exist.</Message></Error>')
        return
      }
      res.writeHead(200, {
        'content-type': rec.contentType,
        etag: rec.etag,
        'content-length': String(rec.body.byteLength),
      })
      res.end(rec.body)
      return
    }

    // DeleteObject: DELETE /<bucket>/<key>
    if (method === 'DELETE' && key) {
      objects.delete(key)
      res.writeHead(204)
      res.end()
      return
    }

    res.writeHead(400)
    res.end()
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as AddressInfo

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    objects,
    multipartUploads,
    abortedUploadIds,
    requests,
    get nextStatusOverride() {
      return state.nextStatusOverride
    },
    set nextStatusOverride(val) {
      state.nextStatusOverride = val
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()))
      }),
  }
}

async function readAll(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  return Buffer.concat(chunks)
}

describe('SigV4StorageClient (zero-SDK streaming client)', () => {
  const bucket = 'test-bucket'
  let mockServer: MockS3Server

  beforeEach(async () => {
    mockServer = await startMockS3Server(bucket)
  })

  afterEach(async () => {
    await mockServer.close()
  })

  function createClient(overrides: Partial<ConstructorParameters<typeof SigV4StorageClient>[0]> = {}) {
    return new SigV4StorageClient({
      bucket,
      region: 'auto',
      endpoint: mockServer.baseUrl,
      accessKeyId: 'AKIA_TEST_KEY',
      secretAccessKey: 'SENTINEL_SECRET_ACCESS_KEY_999',
      forcePathStyle: true,
      env: { [ALLOW_INTERNAL_STORAGE_ENDPOINTS_ENV]: 'true' },
      ...overrides,
    })
  }

  it('rejects internal endpoints in constructor when OM_STORAGE_ALLOW_INTERNAL_ENDPOINTS is not true', () => {
    expect(
      () =>
        new SigV4StorageClient({
          bucket,
          region: 'auto',
          endpoint: mockServer.baseUrl,
          accessKeyId: 'AKIA_TEST',
          secretAccessKey: 'SECRET',
          env: {},
        }),
    ).toThrow(/not allowed|private|reserved/i)
  })

  it('supports PutObject with If-None-Match: *, GetObject, getStream, ListObjectsV2, and DeleteObject', async () => {
    const client = createClient({ sessionToken: 'SESSION_TOK_123' })
    const key = 'invoices/org_o1/tenant_t1/1700_abc_report & summary.pdf'
    const payload = Buffer.from('pdf-payload-bytes', 'utf8')

    const put = await client.putObject({
      key,
      body: payload,
      contentType: 'application/pdf',
    })
    expect(put.etag).toBeDefined()

    // Verify SigV4 headers & session token on PUT request
    const putReq = mockServer.requests[0]
    expect(putReq.headers.authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIA_TEST_KEY\/\d{8}\/auto\/s3\/aws4_request, SignedHeaders=/,
    )
    expect(putReq.headers['if-none-match']).toBe('*')
    expect(putReq.headers['x-amz-security-token']).toBe('SESSION_TOK_123')

    // Conditional create collision -> object_already_exists
    await expect(
      client.putObject({ key, body: Buffer.from('overwrite'), contentType: 'application/pdf' }),
    ).rejects.toMatchObject({ code: 'object_already_exists' })

    // GetObject
    const fetched = await client.getObject({ key })
    expect(fetched.buffer.equals(payload)).toBe(true)
    expect(fetched.contentType).toBe('application/pdf')

    // GetStream
    const streamed = await client.getStream({ key })
    expect((await readAll(streamed.stream)).equals(payload)).toBe(true)

    // ListObjectsV2 (including XML entity decoding for '&' in key)
    const listed = await client.listObjects({ prefix: 'invoices/org_o1/tenant_t1/', maxKeys: 10 })
    expect(listed.truncated).toBe(false)
    expect(listed.files).toHaveLength(1)
    expect(listed.files[0].key).toBe(key)
    expect(listed.files[0].size).toBe(payload.byteLength)

    // DeleteObject (idempotent)
    await client.deleteObject({ key })
    await expect(client.deleteObject({ key })).resolves.toBeUndefined()

    // Missing object -> object_not_found
    await expect(client.getObject({ key })).rejects.toMatchObject({ code: 'object_not_found' })
    await expect(client.getStream({ key })).rejects.toMatchObject({ code: 'object_not_found' })
  })

  it('streams multi-part uploads (> partSizeBytes) with If-None-Match: * and aborts on failure', async () => {
    const client = createClient({ partSizeBytes: 64 })
    const key = 'exports/org_o1/tenant_t1/1700_multi_big.bin'
    const fullBody = Buffer.alloc(160, 0x61) // 3 parts: 64 + 64 + 32

    const result = await client.putStream({
      key,
      stream: Readable.from([fullBody.subarray(0, 50), fullBody.subarray(50, 110), fullBody.subarray(110)]),
      contentType: 'application/octet-stream',
    })
    expect(result.multipart).toBe(true)
    expect(result.bytes).toBe(160)
    expect(mockServer.multipartUploads.size).toBe(0)

    const readBack = await client.getObject({ key })
    expect(readBack.buffer.equals(fullBody)).toBe(true)

    // Second multipart upload to the same key fails at CompleteMultipartUpload with 412 and aborts!
    await expect(
      client.putStream({
        key,
        stream: Readable.from([Buffer.alloc(140, 0x62)]),
        contentType: 'application/octet-stream',
      }),
    ).rejects.toMatchObject({ code: 'object_already_exists' })
    expect(mockServer.abortedUploadIds.length).toBeGreaterThanOrEqual(1)
    expect(mockServer.multipartUploads.size).toBe(0)

    // Mid-upload part failure aborts cleanly
    mockServer.nextStatusOverride = {
      method: 'PUT',
      pathIncludes: 'partNumber=2',
      status: 500,
      body: '<Error><Code>InternalError</Code><Message>SecretAccessKey=LEAKED_SECRET</Message></Error>',
    }
    let partErr: unknown
    try {
      await client.putStream({
        key: 'exports/org_o1/tenant_t1/1700_abort_me.bin',
        stream: Readable.from([Buffer.alloc(140, 0x63)]),
      })
    } catch (caught) {
      partErr = caught
    }
    expect(isStorageDriverError(partErr)).toBe(true)
    if (isStorageDriverError(partErr)) {
      expect(partErr.code).toBe('upload_failed')
      expect(partErr.message).not.toContain('LEAKED_SECRET')
    }
    expect(mockServer.multipartUploads.size).toBe(0)
  })

  it('aborts all paginated pending multipart uploads for target key via deletePendingUpload without touching sibling keys', async () => {
    const client = createClient()
    const targetKey = 'uploads/org_o1/tenant_t1/1700_pending.bin'
    const siblingKey = 'uploads/org_o1/tenant_t1/1700_pending.bin.keep'

    mockServer.multipartUploads.set('up-1', { key: targetKey, contentType: 'application/octet-stream', parts: new Map() })
    mockServer.multipartUploads.set('up-2', { key: targetKey, contentType: 'application/octet-stream', parts: new Map() })
    mockServer.multipartUploads.set('up-3', { key: siblingKey, contentType: 'application/octet-stream', parts: new Map() })

    await client.putObject({ key: targetKey, body: Buffer.from('partial') })
    await client.deletePendingUpload({ key: targetKey })

    expect(mockServer.abortedUploadIds).toEqual(['up-1', 'up-2'])
    expect(mockServer.multipartUploads.has('up-3')).toBe(true)
    expect(mockServer.objects.has(targetKey)).toBe(false)
  })

  it('probes bucket health via HeadBucket and maps 401/403/404 cleanly', async () => {
    const client = createClient()
    await expect(client.probe()).resolves.toMatchObject({ ok: true })

    mockServer.nextStatusOverride = { method: 'HEAD', status: 401 }
    await expect(client.probe()).resolves.toMatchObject({ ok: false, code: 'auth_failed' })

    mockServer.nextStatusOverride = { method: 'HEAD', status: 403 }
    await expect(client.probe()).resolves.toMatchObject({ ok: false, code: 'permission_denied' })

    mockServer.nextStatusOverride = { method: 'HEAD', status: 404 }
    await expect(client.probe()).resolves.toMatchObject({ ok: false, code: 'probe_failed' })
  })

  it('generates deterministic SigV4 query-string presigned URLs for download and upload', async () => {
    const client = createClient({ sessionToken: 'TOK_PRESIGN' })
    const key = 'docs/org_o1/tenant_t1/1700_signed.txt'
    const fixedNow = new Date('2026-12-14T12:00:00.000Z')

    const uploadUrl = await client.getSignedUrl({
      key,
      operation: 'upload',
      expiresInSeconds: 300,
      contentType: 'text/plain',
      contentLength: 11,
      createOnly: true,
      now: fixedNow,
    })
    const parsedUpload = new URL(uploadUrl)
    expect(parsedUpload.searchParams.get('X-Amz-Algorithm')).toBe('AWS4-HMAC-SHA256')
    expect(parsedUpload.searchParams.get('X-Amz-Credential')).toBe(
      'AKIA_TEST_KEY/20261214/auto/s3/aws4_request',
    )
    expect(parsedUpload.searchParams.get('X-Amz-Date')).toBe('20261214T120000Z')
    expect(parsedUpload.searchParams.get('X-Amz-Expires')).toBe('300')
    expect(parsedUpload.searchParams.get('X-Amz-Security-Token')).toBe('TOK_PRESIGN')
    expect(parsedUpload.searchParams.get('X-Amz-SignedHeaders')).toBe(
      'content-length;content-type;host;if-none-match',
    )
    expect(parsedUpload.searchParams.get('X-Amz-Signature')).toMatch(/^[a-f0-9]{64}$/)

    // Execute real upload via presigned URL against mock server
    const putRes = await fetch(uploadUrl, {
      method: 'PUT',
      headers: { 'content-type': 'text/plain', 'if-none-match': '*' },
      body: 'hello world',
    })
    expect(putRes.ok).toBe(true)

    const downloadUrl = await client.getSignedUrl({
      key,
      operation: 'download',
      expiresInSeconds: 9999999, // clamped to 604800
      now: fixedNow,
    })
    const parsedDownload = new URL(downloadUrl)
    expect(parsedDownload.searchParams.get('X-Amz-Expires')).toBe('604800')
    expect(parsedDownload.searchParams.get('X-Amz-SignedHeaders')).toBe('host')

    const getRes = await fetch(downloadUrl)
    expect(getRes.ok).toBe(true)
    expect(await getRes.text()).toBe('hello world')

    // Deterministic output for identical inputs
    const secondPresign = signSigV4PresignedUrl({
      method: 'GET',
      key,
      config: {
        bucket,
        region: 'auto',
        endpoint: mockServer.baseUrl,
        accessKeyId: 'AKIA_TEST_KEY',
        secretAccessKey: 'SENTINEL_SECRET_ACCESS_KEY_999',
        sessionToken: 'TOK_PRESIGN',
        forcePathStyle: true,
      },
      expiresInSeconds: 604800,
      now: fixedNow,
    })
    expect(secondPresign).toBe(downloadUrl)
  })

  it('blocks HTTP 3xx redirects during client requests', async () => {
    const client = createClient()
    mockServer.nextStatusOverride = {
      method: 'GET',
      status: 302,
      location: 'http://169.254.169.254/latest/meta-data/',
    }
    await expect(client.getObject({ key: 'any/key.txt' })).rejects.toMatchObject({
      code: 'unsafe_endpoint',
    })
  })

  it('validates bucket syntax to block virtual-hosted authority injection and validates presign origin against SSRF', async () => {
    for (const badVirtualBucket of [
      '169.254.169.254#',
      'evil.com?@',
      'bad_underscore',
      'a..b',
      'UPPERCASE',
      'bad/slash',
    ]) {
      expect(() =>
        buildSigV4Url(
          { bucket: badVirtualBucket, endpoint: 'https://s3.example.com', forcePathStyle: false },
          'k.txt',
        ),
      ).toThrow(/bucket/i)

      expect(
        () =>
          new SigV4StorageClient({
            bucket: badVirtualBucket,
            region: 'auto',
            endpoint: 'https://s3.example.com',
            accessKeyId: 'AK',
            secretAccessKey: 'SK',
            forcePathStyle: false,
            env: {},
          }),
      ).toThrow(/bucket/i)
    }

    // Virtual-hosted presign must validate the derived <bucket>.<host> origin, not just config.endpoint
    const lookedUpHosts: string[] = []
    const vhostClient = new SigV4StorageClient({
      bucket: 'tenant-bucket',
      region: 'auto',
      endpoint: 'https://s3.storage.example.com',
      accessKeyId: 'AK',
      secretAccessKey: 'SK',
      forcePathStyle: false,
      env: {},
      lookupHost: async (hostname) => {
        lookedUpHosts.push(hostname)
        if (hostname === 'tenant-bucket.s3.storage.example.com') {
          return [{ address: '169.254.169.254', family: 4 }]
        }
        return [{ address: '93.184.216.34', family: 4 }]
      },
    })

    await expect(
      vhostClient.getSignedUrl({ key: 'k.txt', operation: 'download' }),
    ).rejects.toMatchObject({ code: 'unsafe_endpoint' })
    expect(lookedUpHosts).toContain('tenant-bucket.s3.storage.example.com')
  })

  it('collapses multi-space header values, rejects CR/LF headers, and validates finite expiresInSeconds >= 1', async () => {
    const fixedNow = new Date('2026-12-14T12:00:00.000Z')
    const baseCfg = {
      bucket,
      region: 'auto',
      endpoint: mockServer.baseUrl,
      accessKeyId: 'AK',
      secretAccessKey: 'SK',
      forcePathStyle: true,
    }
    const built = buildSigV4Url(baseCfg, 'file.txt')
    const h1 = signSigV4Headers({
      method: 'PUT',
      url: built.url,
      canonicalUri: built.canonicalUri,
      canonicalQuery: built.canonicalQuery,
      headers: { 'content-type': '  text/plain;   charset=utf-8  ' },
      payloadHash: 'UNSIGNED-PAYLOAD',
      config: baseCfg,
      now: fixedNow,
    })
    const h2 = signSigV4Headers({
      method: 'PUT',
      url: built.url,
      canonicalUri: built.canonicalUri,
      canonicalQuery: built.canonicalQuery,
      headers: { 'content-type': 'text/plain; charset=utf-8' },
      payloadHash: 'UNSIGNED-PAYLOAD',
      config: baseCfg,
      now: fixedNow,
    })
    expect(h1['content-type']).toBe('text/plain; charset=utf-8')
    expect(h1.authorization).toBe(h2.authorization)

    expect(() =>
      signSigV4Headers({
        method: 'PUT',
        url: built.url,
        canonicalUri: built.canonicalUri,
        canonicalQuery: built.canonicalQuery,
        headers: { 'x-test': 'bad\r\ninjected: 1' },
        payloadHash: 'UNSIGNED-PAYLOAD',
        config: baseCfg,
      }),
    ).toThrow(/CR or LF/i)

    for (const badExpiry of [0, -10, 0.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(() =>
        signSigV4PresignedUrl({
          method: 'GET',
          key: 'file.txt',
          config: baseCfg,
          expiresInSeconds: badExpiry,
        }),
      ).toThrow(/expiresInSeconds/i)
    }
  })

  it('cancels the underlying Web ReadableStream reader when getStream consumer exits early', async () => {
    let cancelled = false
    const webStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2, 3, 4]))
        controller.enqueue(new Uint8Array([5, 6, 7, 8]))
      },
      cancel() {
        cancelled = true
      },
    })

    const client = createClient({
      fetchImpl: async () => new Response(webStream, { status: 200, headers: { 'content-type': 'application/octet-stream' } }),
    })

    const { stream } = await client.getStream({ key: 'docs/early-exit.bin' })
    for await (const chunk of stream) {
      expect(Buffer.from(chunk).byteLength).toBeGreaterThan(0)
      break
    }
    expect(cancelled).toBe(true)
  })

  it('does not map NoSuchBucket 404 to object_not_found or silent delete/abort success', async () => {
    const client = createClient()
    const noSuchBucketXml = '<Error><Code>NoSuchBucket</Code><Message>Bucket does not exist</Message></Error>'

    mockServer.nextStatusOverride = { method: 'GET', status: 404, body: noSuchBucketXml }
    await expect(client.getObject({ key: 'docs/a.txt' })).rejects.toMatchObject({
      code: 'download_failed',
    })

    mockServer.nextStatusOverride = { method: 'GET', status: 404, body: noSuchBucketXml }
    await expect(client.getStream({ key: 'docs/a.txt' })).rejects.toMatchObject({
      code: 'download_failed',
    })

    mockServer.nextStatusOverride = { method: 'DELETE', status: 404, body: noSuchBucketXml }
    await expect(client.deleteObject({ key: 'docs/a.txt' })).rejects.toMatchObject({
      code: 'delete_failed',
    })

    mockServer.nextStatusOverride = { method: 'DELETE', status: 404, body: noSuchBucketXml }
    await expect(
      client.abortMultipartUpload({ key: 'docs/a.txt', uploadId: 'u-1' }),
    ).rejects.toMatchObject({
      code: 'delete_failed',
    })

    // Regular NoSuchKey 404 on DELETE remains idempotent
    mockServer.nextStatusOverride = {
      method: 'DELETE',
      status: 404,
      body: '<Error><Code>NoSuchKey</Code></Error>',
    }
    await expect(client.deleteObject({ key: 'docs/a.txt' })).resolves.toBeUndefined()
  })

  it('keeps credentials in private fields and scrubs raw credential literals from error messages', async () => {
    const secretLiteral = 'UNIQUE_RAW_SECRET_VALUE_987654'
    const tokenLiteral = 'UNIQUE_RAW_SESSION_TOKEN_4321'
    const client = createClient({
      accessKeyId: 'UNIQUE_RAW_AK_1122',
      secretAccessKey: secretLiteral,
      sessionToken: tokenLiteral,
    })

    expect('config' in client).toBe(false)
    const serialized = JSON.stringify(client)
    expect(serialized).not.toContain(secretLiteral)
    expect(serialized).not.toContain(tokenLiteral)
    expect(serialized).not.toContain('UNIQUE_RAW_AK_1122')

    mockServer.nextStatusOverride = {
      method: 'GET',
      status: 500,
      body: `<Error><Code>InternalError</Code><Message>Echoed ${secretLiteral} and ${tokenLiteral}</Message></Error>`,
    }
    let caught: unknown
    try {
      await client.getObject({ key: 'docs/a.txt' })
    } catch (err) {
      caught = err
    }
    expect(isStorageDriverError(caught)).toBe(true)
    if (isStorageDriverError(caught)) {
      expect(caught.code).toBe('download_failed')
      expect(caught.message).not.toContain(secretLiteral)
      expect(caught.message).not.toContain(tokenLiteral)
    }
  })

  it('maps aborted multipart stream uploads to timeout and aborts the in-progress multipart upload', async () => {
    const client = createClient({ partSizeBytes: 32 })
    const abortController = new AbortController()

    async function* abortingStream(): AsyncGenerator<Buffer> {
      yield Buffer.alloc(32, 0x41)
      yield Buffer.alloc(32, 0x42)
      abortController.abort(new DOMException('User aborted', 'AbortError'))
      yield Buffer.alloc(32, 0x43)
    }

    await expect(
      client.putStream({
        key: 'exports/org_o1/tenant_t1/1700_aborted.bin',
        stream: abortingStream(),
        signal: abortController.signal,
      }),
    ).rejects.toMatchObject({ code: 'timeout' })

    expect(mockServer.abortedUploadIds.length).toBeGreaterThanOrEqual(1)
    expect(mockServer.multipartUploads.size).toBe(0)
  })
})

describe('Enterprise StorageDriver conformance suite integration', () => {
  const bucket = 'conformance-bucket'
  const orgId = '11111111-1111-4111-8111-111111111111'
  const tenantId = '22222222-2222-4222-8222-222222222222'
  let mockServer: MockS3Server

  describeEnterpriseStorageDriverContract({
    name: 'SigV4StorageClient harness',
    partitionCode: 'conformance',
    orgId,
    tenantId,
    foreignTenantStoragePath: 'conformance/org_other/tenant_other/1700_abc_secret.txt',
    createDriver: async (): Promise<StorageDriverInstance> => {
      mockServer = await startMockS3Server(bucket)
      const scope = { organizationId: orgId, tenantId }
      const client = new SigV4StorageClient({
        bucket,
        region: 'auto',
        endpoint: mockServer.baseUrl,
        accessKeyId: 'CONF_KEY',
        secretAccessKey: 'CONF_SECRET',
        partSizeBytes: 16,
        env: { [ALLOW_INTERNAL_STORAGE_ENDPOINTS_ENV]: 'true' },
      })

      const prepareStoragePath: StorageDriverInstance['prepareStoragePath'] = (payload) =>
        buildStorageObjectKey({
          partitionCode: payload.partitionCode,
          orgId: payload.orgId,
          tenantId: payload.tenantId,
          fileName: payload.fileName,
        })

      return {
        key: 'sigv4-test',
        providerId: 'open-mercato/sigv4-test',
        capabilities: {
          streamingUpload: true,
          streamingDownload: true,
          conditionalCreateOnly: true,
          signedUrls: true,
          listObjects: true,
          pendingUploadCleanup: true,
        },
        prepareStoragePath,
        async store(payload) {
          const key = payload.storagePath ?? prepareStoragePath(payload)
          assertStorageKeyScoped(key, scope, { partitionCode: payload.partitionCode })
          await client.putObject({ key, body: payload.buffer, contentType: payload.contentType })
          return { storagePath: key }
        },
        async storeStream(payload) {
          const key = payload.storagePath ?? prepareStoragePath(payload)
          assertStorageKeyScoped(key, scope, { partitionCode: payload.partitionCode })
          await client.putStream({ key, stream: payload.stream, contentType: payload.contentType })
          return { storagePath: key }
        },
        async read(partitionCode, storagePath) {
          assertStorageKeyScoped(storagePath, scope, { partitionCode })
          const res = await client.getObject({ key: storagePath })
          return { buffer: res.buffer, contentType: res.contentType }
        },
        async readStream(partitionCode, storagePath) {
          assertStorageKeyScoped(storagePath, scope, { partitionCode })
          const res = await client.getStream({ key: storagePath })
          return res.stream
        },
        async delete(partitionCode, storagePath) {
          assertStorageKeyScoped(storagePath, scope, { partitionCode })
          await client.deleteObject({ key: storagePath }).catch(() => undefined)
        },
        async deleteStrict(partitionCode, storagePath) {
          assertStorageKeyScoped(storagePath, scope, { partitionCode })
          await client.deleteObject({ key: storagePath })
        },
        async deletePendingUpload(partitionCode, storagePath) {
          assertStorageKeyScoped(storagePath, scope, { partitionCode })
          await client.deletePendingUpload({ key: storagePath })
        },
        async toLocalPath(partitionCode, storagePath) {
          assertStorageKeyScoped(storagePath, scope, { partitionCode })
          const { stream } = await client.getStream({ key: storagePath })
          return toLocalPathFromStream(stream, storagePath)
        },
        async listObjects(input) {
          return client.listObjects(input)
        },
        async probe(signal) {
          return client.probe(signal)
        },
      }
    },
    cleanup: async () => {
      await mockServer?.close()
    },
    createWithEnterpriseDisabled: () => {
      assertEnterpriseStorageEnabled({}, '@open-mercato/enterprise-storage-kit')
      throw new Error('unreachable')
    },
    createWithUnsafeEndpoint: () => {
      new SigV4StorageClient({
        bucket,
        region: 'auto',
        endpoint: 'http://169.254.169.254/latest/meta-data/',
        accessKeyId: 'K',
        secretAccessKey: 'S',
        env: {},
      })
      throw new Error('unreachable')
    },
  })
})
