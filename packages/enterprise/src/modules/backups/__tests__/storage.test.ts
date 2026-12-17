import { createServer } from 'node:http'
import { once } from 'node:events'
import { createHash } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  buildS3ObjectUrl,
  createBackupArtifactStorage,
  S3BackupArtifactStorage,
  signAwsV4Headers,
} from '../lib/storage'
import type { BackupS3TargetConfig } from '../lib/config'

describe('backups artifact storage', () => {
  const s3Config: BackupS3TargetConfig = {
      kind: 's3',
      bucket: 'om-backups',
      region: 'eu-central-1',
      endpoint: 'https://s3.local.test',
      prefix: 'prod',
      accessKeyId: 'AKIA123',
      secretAccessKey: 'SECRET456',
      sessionToken: null,
      forcePathStyle: true,
      label: 'S3 · eu-central-1',
    }

  let tempDir: string

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'om-backups-storage-'))
    await chmod(tempDir, 0o700)
  })

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true })
  })

  it('uploads, lists, reads manifest, and deletes artifacts on directory storage', async () => {
    const outputDir = join(tempDir, 'out')
    const stagingDir = join(tempDir, 'stage')
    await mkdir(outputDir, { mode: 0o700 })
    await mkdir(stagingDir, { mode: 0o700 })

    const storage = createBackupArtifactStorage({
      kind: 'directory',
      outputDir,
      label: 'Directory · out',
    })
    const backupId = '11111111-1111-4111-8111-111111111111'
    const prefix = storage.storagePrefixForBackup(backupId)

    const chunkFile = join(stagingDir, '0.chunk')
    await writeFile(chunkFile, Buffer.from('encrypted-bytes'), { mode: 0o600 })
    await storage.uploadFile(prefix, 'data/public.users/0.chunk', chunkFile)

    const listed = await storage.listUploadedPaths(prefix)
    expect(listed.has('data/public.users/0.chunk')).toBe(true)

    const artifactDir = await storage.downloadArtifact(prefix, join(tempDir, 'dl'))
    const contents = await readFile(join(artifactDir, 'data/public.users/0.chunk'), 'utf8')
    expect(contents).toBe('encrypted-bytes')

    await storage.deleteArtifact(prefix)
    const afterDelete = await storage.listUploadedPaths(prefix)
    expect(afterDelete.size).toBe(0)
    await expect(storage.readManifest(prefix)).resolves.toBeNull()
  })

  it('signs SigV4 requests and executes S3 upload/list/download/delete via fetch', async () => {
    const url = buildS3ObjectUrl(s3Config, 'prod/id/manifest.json')
    expect(url.toString()).toBe('https://s3.local.test/om-backups/prod/id/manifest.json')
    const signed = signAwsV4Headers({
      method: 'PUT',
      url,
      region: s3Config.region,
      accessKeyId: s3Config.accessKeyId,
      secretAccessKey: s3Config.secretAccessKey,
      payloadHash: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
      now: new Date('2026-12-07T00:00:00.000Z'),
    })
    expect(signed.Authorization).toContain('AWS4-HMAC-SHA256 Credential=AKIA123/20261207/eu-central-1/s3/aws4_request')

    const objects = new Map<string, Uint8Array>()
    const mockFetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const reqUrl = new URL(String(input))
      const method = (init?.method ?? 'GET').toUpperCase()
      const key = decodeURIComponent(reqUrl.pathname.replace(/^\/om-backups\/?/, ''))

      if (method === 'PUT') {
        objects.set(key, new Uint8Array(init?.body as Uint8Array))
        return new Response('', { status: 200, headers: { etag: '"etag-1"' } })
      }
      if (method === 'GET' && reqUrl.searchParams.get('list-type') === '2') {
        const prefix = reqUrl.searchParams.get('prefix') ?? ''
        const matching = [...objects.keys()].filter((k) => k.startsWith(prefix))
        const xml = `<ListBucketResult><IsTruncated>false</IsTruncated>${matching
          .map((k) => `<Contents><Key>${k}</Key></Contents>`)
          .join('')}</ListBucketResult>`
        return new Response(xml, { status: 200 })
      }
      if (method === 'GET' && reqUrl.searchParams.has('uploads')) {
        return new Response('<ListMultipartUploadsResult><IsTruncated>false</IsTruncated></ListMultipartUploadsResult>', { status: 200 })
      }
      if (method === 'GET') {
        const body = objects.get(key)
        if (!body) return new Response('', { status: 404 })
        return new Response(Buffer.from(body), { status: 200 })
      }
      if (method === 'DELETE') {
        objects.delete(key)
        return new Response(null, { status: 204 })
      }
      return new Response('', { status: 400 })
    }) as unknown as typeof fetch

    const storage = new S3BackupArtifactStorage(s3Config, mockFetch)
    const backupId = '22222222-2222-4222-8222-222222222222'
    const prefix = storage.storagePrefixForBackup(backupId)

    const localChunk = join(tempDir, 'chunk.bin')
    await writeFile(localChunk, Buffer.from('chunk-payload'), { mode: 0o600 })
    await storage.uploadFile(prefix, 'schema/pre-data.chunk', localChunk)

    const listed = await storage.listUploadedPaths(prefix)
    expect([...listed]).toEqual(['schema/pre-data.chunk'])

    const downloadDir = join(tempDir, 'downloaded')
    await storage.downloadArtifact(prefix, downloadDir)
    expect(await readFile(join(downloadDir, 'schema/pre-data.chunk'), 'utf8')).toBe('chunk-payload')

    await storage.deleteArtifact(prefix)
    expect(objects.size).toBe(0)
  })
  it('verifies streamed remote checkpoints by ciphertext size and digest', async () => {
    const payload = 'encrypted-chunk'
    const sha256 = createHash('sha256').update(payload).digest('hex')
    const expected = { sha256, cipherBytes: String(payload.length) }
    const fetchS3 = jest.fn()
      .mockResolvedValueOnce(new Response(payload))
      .mockResolvedValueOnce(new Response('encrypted-chank'))
      .mockResolvedValueOnce(new Response(`${payload}-extra`))
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
    const storage = new S3BackupArtifactStorage(s3Config, fetchS3)
    const verify = () => storage.verifyUploadedChunk('prod/id', 'data/entity/0.chunk', expected)

    await expect(verify()).resolves.toBe(true)
    await expect(verify()).resolves.toBe(false)
    await expect(verify()).resolves.toBe(false)
    await expect(verify()).resolves.toBe(false)
    await expect(verify()).rejects.toMatchObject({ code: 'download_failed' })
  })

  it('preserves entity-looking object keys and multipart upload IDs', async () => {
    const fetchS3 = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'DELETE') return new Response(null, { status: 204 })
      const requestUrl = new URL(String(input))
      if (requestUrl.searchParams.has('uploads')) {
        return new Response('<ListMultipartUploadsResult><IsTruncated>false</IsTruncated><Upload><Key>prod/id/item&amp;lt;.chunk</Key><UploadId>upload&amp;gt;</UploadId></Upload></ListMultipartUploadsResult>')
      }
      return new Response('<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>prod/id/item&amp;lt;.chunk</Key></Contents></ListBucketResult>')
    })
    const storage = new S3BackupArtifactStorage(s3Config, fetchS3)
    await expect(storage.listUploadedPaths('prod/id')).resolves.toEqual(new Set(['item&lt;.chunk']))
    await storage.cleanupOrphanedUploads('prod/id')
    const requestUrl = new URL(String(fetchS3.mock.calls.at(-1)?.[0]))
    expect(decodeURIComponent(requestUrl.pathname)).toBe('/om-backups/prod/id/item&lt;.chunk')
    expect(requestUrl.searchParams.get('uploadId')).toBe('upload&gt;')
  })

  it.each([
    { body: '<CompleteMultipartUploadResult><ETag>"object"</ETag></CompleteMultipartUploadResult>', succeeds: true },
    { body: '<Error><Code>InternalError</Code></Error>', succeeds: false },
    { body: '<CompleteMultipartUploadResult>', succeeds: false },
  ])('waits for the multipart completion body (success: $succeeds)', async ({ body, succeeds }) => {
    const localChunk = join(tempDir, 'large.chunk')
    await writeFile(localChunk, Buffer.alloc(8 * 1024 * 1024 + 1))
    let completeResponse: ((response: string) => void) | undefined
    let receivedCompleteRequest: (() => void) | undefined
    const completeRequest = new Promise<void>((resolve) => { receivedCompleteRequest = resolve })
    const fetchS3 = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const requestUrl = new URL(String(input))
      if (init?.method === 'PUT') return new Response(null, { headers: { etag: '"part"' } })
      if (requestUrl.searchParams.has('uploads')) return new Response('<UploadId>id&amp;lt;</UploadId>')
      if (init?.method === 'DELETE') return new Response(null, { status: 204 })
      expect(requestUrl.searchParams.get('uploadId')).toBe('id&lt;')
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          completeResponse = (response) => {
            controller.enqueue(new TextEncoder().encode(response))
            controller.close()
          }
        },
      })
      receivedCompleteRequest?.()
      return new Response(stream)
    })
    const storage = new S3BackupArtifactStorage(s3Config, fetchS3)
    const result = storage.uploadFile('prod/id', 'large.chunk', localChunk)
    const settled = jest.fn()
    void result.then(settled, settled)
    await completeRequest
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(settled).not.toHaveBeenCalled()
    completeResponse?.(body)
    if (succeeds) {
      await expect(result).resolves.toBeUndefined()
    } else {
      await expect(result).rejects.toMatchObject({ code: 'upload_failed' })
      expect(fetchS3.mock.calls.at(-1)?.[1]?.method).toBe('DELETE')
    }
  })

  it('propagates multipart listing denial and failed aborts through deleteArtifact', async () => {
    const listObjects = () => new Response('<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>')
    const listUploads = () => new Response('<ListMultipartUploadsResult><IsTruncated>false</IsTruncated><Upload><Key>prod/id/data.chunk</Key><UploadId>upload</UploadId></Upload></ListMultipartUploadsResult>')
    const fetchS3 = jest.fn()
      .mockResolvedValueOnce(listObjects())
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockResolvedValueOnce(listObjects())
      .mockResolvedValueOnce(listUploads())
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(listObjects())
      .mockResolvedValueOnce(listUploads())
      .mockResolvedValueOnce(new Response('<Error><Code>NoSuchUpload</Code></Error>', { status: 404 }))
    const storage = new S3BackupArtifactStorage(s3Config, fetchS3)

    await expect(storage.deleteArtifact('prod/id')).rejects.toMatchObject({ code: 'delete_failed' })
    await expect(storage.deleteArtifact('prod/id')).rejects.toMatchObject({ code: 'delete_failed' })
    await expect(storage.deleteArtifact('prod/id')).resolves.toBeUndefined()
  })

  it('aborts uploads from every page and sends both multipart markers', async () => {
    const firstUpload = 'upload&gt;'
    const firstKey = 'prod/id/data&amp;lt;.chunk'
    const fetchS3 = jest.fn()
      .mockResolvedValueOnce(new Response(
        `<ListMultipartUploadsResult><IsTruncated>true</IsTruncated><NextKeyMarker>${firstKey}</NextKeyMarker><NextUploadIdMarker>${firstUpload}</NextUploadIdMarker><Upload><Key>${firstKey}</Key><UploadId>${firstUpload}</UploadId></Upload></ListMultipartUploadsResult>`,
      ))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(
        `<ListMultipartUploadsResult><IsTruncated>false</IsTruncated><Upload><Key>${firstKey}</Key><UploadId>second</UploadId></Upload></ListMultipartUploadsResult>`,
      ))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
    const storage = new S3BackupArtifactStorage(s3Config, fetchS3)
    await storage.cleanupOrphanedUploads('prod/id')
    const secondPage = new URL(String(fetchS3.mock.calls[2][0]))
    expect(secondPage.searchParams.get('key-marker')).toBe('prod/id/data&lt;.chunk')
    expect(secondPage.searchParams.get('upload-id-marker')).toBe('upload>')
    expect(new URL(String(fetchS3.mock.calls[3][0])).searchParams.get('uploadId')).toBe('second')
  })

  function endlessResponse(onCancel: () => void): Response {
    let timer: ReturnType<typeof setInterval>
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        timer = setInterval(() => controller.enqueue(new Uint8Array([32])), 5)
      },
      cancel() {
        clearInterval(timer)
        onCancel()
      },
    }))
  }

  it('bounds a slowly progressing multipart completion and aborts its upload', async () => {
    const localChunk = join(tempDir, 'large.chunk')
    await writeFile(localChunk, Buffer.alloc(8 * 1024 * 1024 + 1))
    const cancelled = jest.fn()
    const fetchS3 = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input))
      if (init?.method === 'PUT') return new Response(null, { headers: { etag: '"part"' } })
      if (url.searchParams.has('uploads')) return new Response('<UploadId>upload</UploadId>')
      if (init?.method === 'DELETE') return new Response(null, { status: 204 })
      return endlessResponse(cancelled)
    })
    const storage = new S3BackupArtifactStorage({ ...s3Config, timeoutMs: 350 }, fetchS3)
    await expect(storage.uploadFile('prod/id', 'large.chunk', localChunk)).rejects.toMatchObject({ name: 'TimeoutError' })
    expect(cancelled).toHaveBeenCalledTimes(1)
    expect(fetchS3.mock.calls.at(-1)?.[1]?.method).toBe('DELETE')
  })

  it('cancels the HTTP response and removes partial files when the download exceeds its byte budget', async () => {
    const closed = Promise.withResolvers<void>()
    const server = createServer((request, response) => {
      if (request.url?.includes('list-type=')) {
        response.end('<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>prod/id/data.chunk</Key></Contents></ListBucketResult>')
        return
      }
      response.once('close', () => closed.resolve())
      response.write(Buffer.alloc(1024))
    })
    server.listen(0, '127.0.0.1')
    try {
      await once(server, 'listening')
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('[internal] Missing test port')
      const endpoint = `http://127.0.0.1:${address.port}`
      const storage = new S3BackupArtifactStorage({ ...s3Config, endpoint, timeoutMs: 2000 })
      await expect(storage.downloadArtifact('prod/id', tempDir, { maxDownloadBytes: 512n }))
        .rejects.toMatchObject({ code: 'staging_limit_exceeded' })
      await closed.promise
      expect(await readdir(tempDir)).toEqual([])
    } finally {
      server.closeAllConnections()
      server.close()
    }
  })

  it('bounds a slowly progressing download, cancelling and removing the partial file', async () => {
    const cancelled = jest.fn()
    const fetchS3 = jest.fn()
      .mockResolvedValueOnce(new Response('<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>prod/id/slow.chunk</Key></Contents></ListBucketResult>'))
      .mockImplementationOnce(async () => endlessResponse(cancelled))
    const storage = new S3BackupArtifactStorage({ ...s3Config, timeoutMs: 100 }, fetchS3)
    await expect(storage.downloadArtifact('prod/id', tempDir)).rejects.toThrow()
    expect(cancelled).toHaveBeenCalledTimes(1)
    expect(await readdir(tempDir)).toEqual([])
  })

})
