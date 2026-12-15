import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { describeBackupStorageDriverContract } from '@open-mercato/enterprise-backup-storage-kit/conformance'
import {
  cloudflareR2BackupStorageDriver,
  computeCloudflareR2Fingerprint,
  readCloudflareR2SettingsFromEnv,
  resolveCloudflareR2Endpoint,
} from '../index'

async function startInMemoryS3Server(): Promise<{ url: string; close: () => Promise<void> }> {
  const objects = new Map<string, Buffer>()
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const parsed = new URL(req.url ?? '/', 'http://127.0.0.1')
    const segments = parsed.pathname.split('/').filter(Boolean)
    const bucket = segments[0] ?? ''
    const key = segments.slice(1).map(decodeURIComponent).join('/')
    const fullKey = `${bucket}/${key}`

    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c))
    const body = Buffer.concat(chunks)

    if (req.method === 'HEAD' && !key) {
      res.writeHead(200)
      res.end()
      return
    }
    if (req.method === 'GET' && !key && parsed.searchParams.has('uploads')) {
      res.writeHead(200, { 'content-type': 'application/xml' })
      res.end('<ListMultipartUploadsResult></ListMultipartUploadsResult>')
      return
    }
    if (req.method === 'GET' && !key && parsed.searchParams.get('list-type') === '2') {
      const prefix = parsed.searchParams.get('prefix') ?? ''
      const keys = [...objects.keys()]
        .filter((k) => k.startsWith(`${bucket}/${prefix}`))
        .map((k) => k.slice(bucket.length + 1))
      const xml = `<ListBucketResult><IsTruncated>false</IsTruncated>${keys.map((k) => `<Contents><Key>${k}</Key></Contents>`).join('')}</ListBucketResult>`
      res.writeHead(200, { 'content-type': 'application/xml' })
      res.end(xml)
      return
    }
    if (req.method === 'PUT' && key) {
      objects.set(fullKey, body)
      res.writeHead(200, { etag: '"mock-etag"' })
      res.end()
      return
    }
    if (req.method === 'GET' && key) {
      const found = objects.get(fullKey)
      if (!found) {
        res.writeHead(404)
        res.end()
        return
      }
      res.writeHead(200, { 'content-length': String(found.byteLength) })
      res.end(found)
      return
    }
    if (req.method === 'DELETE' && key) {
      objects.delete(fullKey)
      res.writeHead(204)
      res.end()
      return
    }
    res.writeHead(400)
    res.end()
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

describe('@open-mercato/enterprise-backup-storage-cloudflare-r2', () => {
  const prevEnterprise = process.env.OM_ENABLE_ENTERPRISE_MODULES
  const prevBackups = process.env.OM_ENABLE_ENTERPRISE_MODULES_BACKUPS

  beforeEach(() => {
    process.env.OM_ENABLE_ENTERPRISE_MODULES = 'true'
    process.env.OM_ENABLE_ENTERPRISE_MODULES_BACKUPS = 'true'
  })

  afterEach(() => {
    process.env.OM_ENABLE_ENTERPRISE_MODULES = prevEnterprise
    process.env.OM_ENABLE_ENTERPRISE_MODULES_BACKUPS = prevBackups
  })

  it('builds jurisdiction-aware endpoints and includes endpointHost in fingerprint', async () => {
    const base = {
      accountId: 'Acct123',
      bucket: 'om-backups',
      accessKeyId: 'ak',
      secretAccessKey: 'sk',
      prefix: 'backups',
    }
    expect(resolveCloudflareR2Endpoint(base)).toBe('https://acct123.r2.cloudflarestorage.com')
    expect(resolveCloudflareR2Endpoint({ ...base, jurisdiction: 'eu' })).toBe(
      'https://acct123.eu.r2.cloudflarestorage.com',
    )
    const fpDefault = computeCloudflareR2Fingerprint(base)
    const fpOverride = computeCloudflareR2Fingerprint({
      ...base,
      endpoint: 'https://r2-proxy.internal:8443',
    })
    expect(fpDefault).not.toBe(fpOverride)
    const settings = { ...base, jurisdiction: 'eu' as const }
    const driver = await cloudflareR2BackupStorageDriver.create(settings, {
      logger: { debug() {}, info() {}, warn() {}, error() {} },
    })
    const descriptor = cloudflareR2BackupStorageDriver.resolveStaticDescriptor!(settings)
    expect(descriptor).toEqual(driver.descriptor)
    expect(descriptor.fingerprint).toBe(computeCloudflareR2Fingerprint(settings))
  })

  it('reads env vars cleanly and enforces enterprise gate', () => {
    const raw = readCloudflareR2SettingsFromEnv({
      OM_BACKUP_R2_ACCOUNT_ID: 'acct123',
      OM_BACKUP_R2_BUCKET: 'prod-bkt',
      OM_BACKUP_R2_ACCESS_KEY_ID: 'key1',
      OM_BACKUP_R2_SECRET_ACCESS_KEY: 'secret1',
      OM_BACKUP_R2_JURISDICTION: 'eu',
    })
    const parsed = cloudflareR2BackupStorageDriver.settingsSchema.safeParse(raw)
    expect(parsed.success).toBe(true)

    process.env.OM_ENABLE_ENTERPRISE_MODULES = 'false'
    expect(() =>
      cloudflareR2BackupStorageDriver.create(parsed.success ? parsed.data : (raw as never), {
        logger: { debug() {}, info() {}, warn() {}, error() {} },
      }),
    ).toThrow(/enterprise/i)
  })

  describeBackupStorageDriverContract('cloudflare-r2', async () => {
    const srv = await startInMemoryS3Server()
    const driver = await cloudflareR2BackupStorageDriver.create(
      {
        accountId: 'testacct',
        bucket: 'r2-backups',
        accessKeyId: 'AKIA_TEST',
        secretAccessKey: 'SECRET_TEST',
        prefix: 'backups',
        endpoint: srv.url,
      },
      { logger: { debug() {}, info() {}, warn() {}, error() {} } },
    )
    return {
      driver,
      cleanup: srv.close,
    }
  })
})
