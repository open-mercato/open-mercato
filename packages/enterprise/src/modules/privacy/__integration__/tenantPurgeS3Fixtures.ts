import { createHash, randomUUID } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { expect, type APIRequestContext } from '@playwright/test'
import { apiRequest } from '@open-mercato/core/helpers/integration/api'
import { apiRequestWithSelectedOrg } from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

type StoredS3Object = {
  body: Buffer
  contentType: string
  etag: string
  lastModified: Date
}

export type DisposablePurgeS3Server = {
  bucket: string
  endpoint: string
  readonly listRequests: number
  readonly headBucketRequests: number
  readonly putRequests: string[]
  readonly deleteRequests: string[]
  readonly failDeleteKeys: Set<string>
  has(key: string): boolean
  read(key: string): Buffer | null
  putDirect(key: string, body: Buffer, contentType?: string): void
  keys(): string[]
  close(): Promise<void>
}

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
}

function decodeAwsChunkedBody(raw: Buffer): Buffer {
  const chunks: Buffer[] = []
  let offset = 0
  while (offset < raw.length) {
    const lineEnd = raw.indexOf('\r\n', offset, 'utf8')
    if (lineEnd === -1) break
    const headerLine = raw.subarray(offset, lineEnd).toString('utf8')
    const semiIdx = headerLine.indexOf(';')
    const sizeHex = (semiIdx === -1 ? headerLine : headerLine.slice(0, semiIdx)).trim()
    const chunkSize = Number.parseInt(sizeHex, 16)
    if (!Number.isFinite(chunkSize) || chunkSize < 0) break
    offset = lineEnd + 2
    if (chunkSize === 0) break
    chunks.push(raw.subarray(offset, offset + chunkSize))
    offset += chunkSize + 2
  }
  return Buffer.concat(chunks)
}

async function readRequestBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  const raw = Buffer.concat(chunks)
  const amzSha = String(req.headers['x-amz-content-sha256'] ?? '')
  const contentEncoding = String(req.headers['content-encoding'] ?? '')
  if (amzSha.startsWith('STREAMING-') || contentEncoding.includes('aws-chunked')) {
    return decodeAwsChunkedBody(raw)
  }
  return raw
}

/**
 * Starts a disposable loopback-only (`127.0.0.1:0`) S3-compatible HTTP server for tenant purge
 * integration proofs. Bucket enumeration (`GET /<bucket>` / `ListObjectsV2`) is explicitly
 * rejected with HTTP 403 `AccessDenied` and counted via `listRequests` so tests prove zero
 * bucket enumeration. Keys added to `failDeleteKeys` return HTTP 503 `ServiceUnavailable` on
 * `DELETE` to exercise acknowledged cleanup and fail-closed `incomplete` retry behavior.
 */
export async function startDisposablePurgeS3Server(bucket: string): Promise<DisposablePurgeS3Server> {
  const objects = new Map<string, StoredS3Object>()
  const putRequests: string[] = []
  const deleteRequests: string[] = []
  const failDeleteKeys = new Set<string>()
  let listRequests = 0
  let headBucketRequests = 0

  const makeEntry = (body: Buffer, contentType = 'application/octet-stream'): StoredS3Object => ({
    body: Buffer.from(body),
    contentType,
    etag: `"${createHash('md5').update(body).digest('hex')}"`,
    lastModified: new Date(),
  })

  const sendXml = (res: ServerResponse, status: number, xml: string) => {
    const payload = Buffer.from(xml, 'utf8')
    res.writeHead(status, {
      'Content-Type': 'application/xml',
      'Content-Length': String(payload.length),
    })
    res.end(payload)
  }

  const server: Server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const segments = url.pathname
        .split('/')
        .filter(Boolean)
        .map((segment) => decodeURIComponent(segment))
      const reqBucket = segments[0] ?? ''
      const key = segments.slice(1).join('/')

      if (reqBucket !== bucket) {
        sendXml(
          res,
          404,
          `<?xml version="1.0" encoding="UTF-8"?><Error><Code>NoSuchBucket</Code><Message>Bucket not found</Message><BucketName>${escapeXml(reqBucket)}</BucketName></Error>`,
        )
        return
      }

      if (!key) {
        if (req.method === 'HEAD') {
          headBucketRequests += 1
          res.writeHead(200, { 'Content-Length': '0' })
          res.end()
          return
        }
        if (req.method === 'GET' && url.searchParams.has('uploads')) {
          sendXml(
            res,
            200,
            `<?xml version="1.0" encoding="UTF-8"?><ListMultipartUploadsResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Bucket>${escapeXml(bucket)}</Bucket><IsTruncated>false</IsTruncated></ListMultipartUploadsResult>`,
          )
          return
        }
        if (req.method === 'GET') {
          listRequests += 1
          sendXml(
            res,
            403,
            `<?xml version="1.0" encoding="UTF-8"?><Error><Code>AccessDenied</Code><Message>Bucket enumeration is forbidden during tenant purge</Message></Error>`,
          )
          return
        }
        res.writeHead(405)
        res.end()
        return
      }

      if (req.method === 'GET' && url.searchParams.has('list-type')) {
        listRequests += 1
        sendXml(
          res,
          403,
          `<?xml version="1.0" encoding="UTF-8"?><Error><Code>AccessDenied</Code><Message>Bucket enumeration is forbidden during tenant purge</Message></Error>`,
        )
        return
      }

      if (req.method === 'PUT') {
        const body = await readRequestBody(req)
        if (req.headers['if-none-match'] === '*' && objects.has(key)) {
          sendXml(
            res,
            412,
            `<?xml version="1.0" encoding="UTF-8"?><Error><Code>PreconditionFailed</Code><Message>Object already exists</Message></Error>`,
          )
          return
        }
        const entry = makeEntry(body, String(req.headers['content-type'] ?? 'application/octet-stream'))
        objects.set(key, entry)
        putRequests.push(key)
        res.writeHead(200, { ETag: entry.etag, 'Content-Length': '0' })
        res.end()
        return
      }

      if (req.method === 'GET' || req.method === 'HEAD') {
        const entry = objects.get(key)
        if (!entry) {
          if (req.method === 'HEAD') {
            res.writeHead(404)
            res.end()
            return
          }
          sendXml(
            res,
            404,
            `<?xml version="1.0" encoding="UTF-8"?><Error><Code>NoSuchKey</Code><Message>The specified key does not exist.</Message><Key>${escapeXml(key)}</Key></Error>`,
          )
          return
        }
        res.writeHead(200, {
          'Content-Type': entry.contentType,
          'Content-Length': String(entry.body.length),
          ETag: entry.etag,
          'Last-Modified': entry.lastModified.toUTCString(),
        })
        if (req.method === 'HEAD') {
          res.end()
          return
        }
        res.end(entry.body)
        return
      }

      if (req.method === 'DELETE') {
        deleteRequests.push(key)
        if (failDeleteKeys.has(key)) {
          sendXml(
            res,
            503,
            `<?xml version="1.0" encoding="UTF-8"?><Error><Code>ServiceUnavailable</Code><Message>Injected disposable S3 503 outage</Message></Error>`,
          )
          return
        }
        objects.delete(key)
        res.writeHead(204)
        res.end()
        return
      }

      res.writeHead(405)
      res.end()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      sendXml(
        res,
        500,
        `<?xml version="1.0" encoding="UTF-8"?><Error><Code>InternalError</Code><Message>${escapeXml(message)}</Message></Error>`,
      )
    }
  })

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', rejectListen)
      resolveListen()
    })
  })

  const address = server.address()
  if (!address || typeof address === 'string') {
    server.close()
    throw new Error('Failed to bind disposable loopback S3 server')
  }

  return {
    bucket,
    endpoint: `http://127.0.0.1:${address.port}`,
    get listRequests() {
      return listRequests
    },
    get headBucketRequests() {
      return headBucketRequests
    },
    putRequests,
    deleteRequests,
    failDeleteKeys,
    has(key: string) {
      return objects.has(key)
    },
    read(key: string) {
      const entry = objects.get(key)
      return entry ? Buffer.from(entry.body) : null
    },
    putDirect(key: string, body: Buffer, contentType = 'application/octet-stream') {
      objects.set(key, makeEntry(body, contentType))
    },
    keys() {
      return [...objects.keys()].sort((a, b) => a.localeCompare(b))
    },
    async close() {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
    },
  }
}

export async function isStorageS3EnabledOnServer(
  request: APIRequestContext,
  token: string,
): Promise<boolean> {
  const res = await apiRequest(request, 'GET', '/api/integrations/storage_s3', { token })
  return res.status() === 200
}

export async function configureTenantOrgS3Credentials(
  request: APIRequestContext,
  tenantUserToken: string,
  scope: { tenantId: string; organizationId: string },
  s3: DisposablePurgeS3Server,
  cleanup: Array<() => Promise<unknown>>,
  options: { verifyHealth?: boolean } = {},
): Promise<void> {
  const keySuffix = randomUUID().replaceAll('-', '').slice(0, 10)
  const saveRes = await apiRequestWithSelectedOrg(request, 'PUT', '/api/integrations/storage_s3/credentials', {
    token: tenantUserToken,
    selectedOrgId: scope.organizationId,
    data: {
      credentials: {
        authMode: 'access_keys',
        accessKeyId: `qa-purge-ak-${keySuffix}`,
        secretAccessKey: `qa-purge-sk-${keySuffix}`,
        region: 'us-east-1',
        bucket: s3.bucket,
        endpoint: s3.endpoint,
        forcePathStyle: true,
      },
    },
  })
  const saveBody = await readJsonSafe<Record<string, unknown>>(saveRes)
  expect(
    saveRes.ok(),
    `PUT /api/integrations/storage_s3/credentials failed (${saveRes.status()}): ${JSON.stringify(saveBody)}`,
  ).toBeTruthy()

  cleanup.unshift(() =>
    withClient(async (client) => {
      await client.query(
        `delete from integration_logs where integration_id = 'storage_s3' and organization_id = $1 and tenant_id = $2`,
        [scope.organizationId, scope.tenantId],
      )
      await client.query(
        `delete from integration_credentials where integration_id = 'storage_s3' and organization_id = $1 and tenant_id = $2`,
        [scope.organizationId, scope.tenantId],
      )
    }),
  )

  if (options.verifyHealth !== false) {
    const healthRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/integrations/storage_s3/health', {
      token: tenantUserToken,
      selectedOrgId: scope.organizationId,
      data: {},
    })
    const healthBody = await readJsonSafe<{ status?: string; message?: string }>(healthRes)
    expect(
      healthRes.status(),
      `POST /api/integrations/storage_s3/health failed: ${JSON.stringify(healthBody)}`,
    ).toBe(200)
    expect(
      healthBody?.status,
      `storage_s3 health check must be healthy against loopback S3 (ensure OM_STORAGE_S3_ALLOW_INTERNAL_ENDPOINTS=true): ${JSON.stringify(healthBody)}`,
    ).toBe('healthy')
  }
}

export async function createTenantS3AttachmentPartition(
  scope: { tenantId: string; organizationId?: string | null },
  code: string,
  s3: DisposablePurgeS3Server,
  cleanup: Array<() => Promise<unknown>>,
): Promise<string> {
  const partitionId = randomUUID()
  const configJson = {
    bucket: s3.bucket,
    region: 'us-east-1',
    endpoint: s3.endpoint,
    forcePathStyle: true,
  }
  await withClient((client) =>
    client.query(
      `insert into attachment_partitions
         (id, code, title, storage_driver, config_json, is_public, requires_ocr, tenant_id, organization_id, created_at, updated_at)
       values ($1, $2, 'QA Privacy Purge S3', 's3', $3::jsonb, false, false, $4, $5, now(), now())`,
      [partitionId, code, JSON.stringify(configJson), scope.tenantId, scope.organizationId ?? null],
    ),
  )
  cleanup.unshift(() =>
    withClient((client) => client.query('delete from attachment_partitions where id = $1', [partitionId])),
  )
  return partitionId
}
