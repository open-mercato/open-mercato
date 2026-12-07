import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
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
  })

  it('signs SigV4 requests and executes S3 upload/list/download/delete via fetch', async () => {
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
        return new Response('<ListMultipartUploadsResult></ListMultipartUploadsResult>', { status: 200 })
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
})
