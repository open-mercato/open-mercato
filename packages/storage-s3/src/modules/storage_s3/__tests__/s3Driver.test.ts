/** @jest-environment node */
import path from 'path'
import { Readable } from 'stream'

const mockSend = jest.fn()

jest.mock('@aws-sdk/client-s3', () => ({
  S3Client: jest.fn().mockImplementation(() => ({ send: mockSend })),
  PutObjectCommand: jest.fn().mockImplementation((params) => ({ _type: 'PutObject', ...params })),
  GetObjectCommand: jest.fn().mockImplementation((params) => ({ _type: 'GetObject', ...params })),
  DeleteObjectCommand: jest.fn().mockImplementation((params) => ({ _type: 'DeleteObject', ...params })),
  ListObjectsV2Command: jest.fn().mockImplementation((params) => ({ _type: 'ListObjectsV2', ...params })),
}))

const mockGetSignedUrl = jest.fn().mockResolvedValue('https://presigned.example.com/object?sig=abc')
jest.mock('@aws-sdk/s3-request-presigner', () => ({
  getSignedUrl: (...args: unknown[]) => mockGetSignedUrl(...args),
}))

const mockMkdir = jest.fn().mockResolvedValue(undefined)
const mockMkdtemp = jest.fn().mockResolvedValue('/tmp/s3-tmp-secure')
const mockWriteFile = jest.fn().mockResolvedValue(undefined)
const mockRm = jest.fn().mockResolvedValue(undefined)

jest.mock('fs', () => ({
  promises: {
    mkdir: (...a: unknown[]) => mockMkdir(...a),
    mkdtemp: (...a: unknown[]) => mockMkdtemp(...a),
    writeFile: (...a: unknown[]) => mockWriteFile(...a),
    rm: (...a: unknown[]) => mockRm(...a),
  },
}))

import { S3Client } from '@aws-sdk/client-s3'
import { S3StorageDriver } from '../lib/s3-driver'

const BASE_CONFIG = { bucket: 'test-bucket', region: 'eu-central-1' }

function makeStream(data: Buffer): NodeJS.ReadableStream {
  return Readable.from([data]) as unknown as NodeJS.ReadableStream
}

beforeEach(() => {
  mockSend.mockReset()
  mockGetSignedUrl.mockReset()
  mockGetSignedUrl.mockResolvedValue('https://presigned.example.com/object?sig=abc')
  mockMkdtemp.mockReset()
  mockMkdtemp.mockResolvedValue('/tmp/s3-tmp-secure')
  mockWriteFile.mockReset()
  mockWriteFile.mockResolvedValue(undefined)
  mockRm.mockReset()
  mockRm.mockResolvedValue(undefined)
  ;(S3Client as jest.Mock).mockClear()
})

describe('S3StorageDriver', () => {
  describe('constructor — credential resolution', () => {
    it.each([
      {},
      { authMode: 'ambient' },
      { authMode: 'ambient', accessKeyId: 'tenant-key', secretAccessKey: 'tenant-secret' },
      { authMode: 'iam_role' },
      { authMode: 'access_keys' },
      { accessKeyId: '', secretAccessKey: '' },
      { accessKeyId: '   ', secretAccessKey: 'tenant-secret' },
      { accessKeyId: 'tenant-key', secretAccessKey: '   ' },
      { credentialsEnvPrefix: 'AWS' },
      { credentialsEnvPrefix: 'AWS', accessKeyId: 'tenant-key', secretAccessKey: 'tenant-secret' },
    ])('rejects unsafe tenant_integration credentials before constructing an AWS client: %j', (credentials) => {
      expect(() => new S3StorageDriver({
        ...BASE_CONFIG,
        ...credentials,
        organizationId: 'org-1',
        tenantId: 'tenant-1',
        credentialSource: 'tenant_integration',
      })).toThrow(/explicit access keys/)
      expect(S3Client).not.toHaveBeenCalled()
    })

    it('accepts explicit keys when credentialSource is tenant_integration', () => {
      new S3StorageDriver({
        ...BASE_CONFIG,
        authMode: 'access_keys',
        accessKeyId: 'TENANT_AKID',
        secretAccessKey: 'TENANT_SECRET',
        sessionToken: 'TENANT_TOKEN',
        organizationId: 'org-1',
        tenantId: 'tenant-1',
        credentialSource: 'tenant_integration',
      })
      const [[arg]] = (S3Client as jest.Mock).mock.calls
      expect(arg.credentials).toEqual({
        accessKeyId: 'TENANT_AKID',
        secretAccessKey: 'TENANT_SECRET',
        sessionToken: 'TENANT_TOKEN',
      })
    })

    it('refuses ambient auth, unallowlisted credentialsEnvPrefix, and default AWS chain for scoped drivers without operator authorization', () => {
      expect(() => new S3StorageDriver({
        ...BASE_CONFIG,
        authMode: 'ambient',
        organizationId: 'org-1',
        tenantId: 'tenant-1',
      })).toThrow(/Ambient AWS credentials are not allowed/)

      expect(() => new S3StorageDriver({
        ...BASE_CONFIG,
        credentialsEnvPrefix: 'OM_BACKUP_S3',
        organizationId: 'org-1',
        tenantId: 'tenant-1',
        env: {
          OM_BACKUP_S3_ACCESS_KEY_ID: 'OP_AKID',
          OM_BACKUP_S3_SECRET_ACCESS_KEY: 'OP_SECRET',
        },
      })).toThrow(/credentialsEnvPrefix requires superadmin/)

      expect(() => new S3StorageDriver({
        ...BASE_CONFIG,
        organizationId: 'org-1',
        tenantId: 'tenant-1',
      })).toThrow(/cannot use the default AWS credential chain/)

      expect(() => new S3StorageDriver({
        ...BASE_CONFIG,
        authMode: 'access_keys',
      })).toThrow(/requires explicit accessKeyId and secretAccessKey/)

      expect(() => new S3StorageDriver({
        ...BASE_CONFIG,
        credentialsEnvPrefix: 'MISSING_PREFIX',
        env: {},
      })).toThrow(/requires configured access key environment variables/)

      // Allowlisted prefix with unallowlisted bucket is also refused
      expect(() => new S3StorageDriver({
        ...BASE_CONFIG,
        credentialsEnvPrefix: 'OPPFX',
        organizationId: 'org-1',
        tenantId: 'tenant-1',
        env: {
          OM_STORAGE_S3_ALLOWED_CREDENTIAL_PREFIXES: 'OPPFX',
          OPPFX_ACCESS_KEY_ID: 'OP_AKID',
          OPPFX_SECRET_ACCESS_KEY: 'OP_SECRET',
        },
      })).toThrow(/bucket is not allowed with operator credentials/)

      // Allowlisted prefix with blank bucket or attacker endpoint is also refused
      expect(() => new S3StorageDriver({
        bucket: '   ',
        region: 'eu-central-1',
        credentialsEnvPrefix: 'OPPFX',
        organizationId: 'org-1',
        tenantId: 'tenant-1',
        env: {
          OM_STORAGE_S3_ALLOWED_CREDENTIAL_PREFIXES: 'OPPFX',
          OM_STORAGE_S3_ALLOWED_BUCKETS: 'test-bucket',
          OPPFX_ACCESS_KEY_ID: 'OP_AKID',
          OPPFX_SECRET_ACCESS_KEY: 'OP_SECRET',
        },
      })).toThrow(/bucket is not allowed with operator credentials/)

      expect(() => new S3StorageDriver({
        ...BASE_CONFIG,
        credentialsEnvPrefix: 'OPPFX',
        endpoint: 'https://attacker.example.com',
        organizationId: 'org-1',
        tenantId: 'tenant-1',
        env: {
          OM_STORAGE_S3_ALLOWED_CREDENTIAL_PREFIXES: 'OPPFX',
          OM_STORAGE_S3_ALLOWED_BUCKETS: 'test-bucket',
          OPPFX_ACCESS_KEY_ID: 'OP_AKID',
          OPPFX_SECRET_ACCESS_KEY: 'OP_SECRET',
        },
      })).toThrow(/endpoint override is not allowed with operator credentials/)

      // Query/fragment/userinfo variants of operator default endpoint are also rejected
      for (const smuggledEndpoint of [
        'https://s3-operator.example.com/?x=1',
        'https://s3-operator.example.com/#frag',
        'https://user:pass@s3-operator.example.com',
      ]) {
        expect(() => new S3StorageDriver({
          ...BASE_CONFIG,
          credentialsEnvPrefix: 'OPPFX',
          endpoint: smuggledEndpoint,
          operatorDefaultEndpoint: 'https://s3-operator.example.com',
          organizationId: 'org-1',
          tenantId: 'tenant-1',
          env: {
            OM_STORAGE_S3_ALLOWED_CREDENTIAL_PREFIXES: 'OPPFX',
            OM_STORAGE_S3_ALLOWED_BUCKETS: 'test-bucket',
            OPPFX_ACCESS_KEY_ID: 'OP_AKID',
            OPPFX_SECRET_ACCESS_KEY: 'OP_SECRET',
          },
        })).toThrow(/endpoint override is not allowed with operator credentials/)
      }

      // Partial or whitespace accessKeyId / secretAccessKey fail closed instead of falling back to default AWS chain
      expect(() => new S3StorageDriver({
        ...BASE_CONFIG,
        accessKeyId: 'AKID_ONLY',
      })).toThrow(/both non-blank accessKeyId and secretAccessKey/)
      expect(() => new S3StorageDriver({
        ...BASE_CONFIG,
        secretAccessKey: 'SECRET_ONLY',
      })).toThrow(/both non-blank accessKeyId and secretAccessKey/)
      expect(() => new S3StorageDriver({
        ...BASE_CONFIG,
        accessKeyId: '   ',
        secretAccessKey: 'SECRET',
      })).toThrow(/both non-blank accessKeyId and secretAccessKey/)

      // Prototype-inherited internal policy fields cannot authorize operator credentials
      const protoPollutedConfig = Object.setPrototypeOf(
        {
          ...BASE_CONFIG,
          organizationId: 'org-1',
          tenantId: 'tenant-1',
        },
        {
          credentialSource: 'operator',
          operatorDefaultBucket: BASE_CONFIG.bucket,
          env: {
            OM_STORAGE_S3_ALLOW_AMBIENT_AUTH: 'true',
            OM_STORAGE_S3_ALLOWED_BUCKETS: BASE_CONFIG.bucket,
          },
        },
      )
      expect(() => new S3StorageDriver(protoPollutedConfig)).toThrow(/default AWS credential chain/)

      expect(S3Client).not.toHaveBeenCalled()
    })

    it('allows operator-authorized or explicitly allowlisted scoped drivers with ambient auth and credentialsEnvPrefix', () => {
      new S3StorageDriver({
        ...BASE_CONFIG,
        authMode: 'ambient',
        organizationId: 'org-1',
        tenantId: 'tenant-1',
        credentialSource: 'operator',
      })
      expect((S3Client as jest.Mock).mock.calls.at(-1)?.[0]?.credentials).toBeUndefined()

      new S3StorageDriver({
        ...BASE_CONFIG,
        organizationId: 'org-1',
        tenantId: 'tenant-1',
        credentialSource: 'operator',
      })
      expect((S3Client as jest.Mock).mock.calls.at(-1)?.[0]?.credentials).toBeUndefined()

      new S3StorageDriver({
        ...BASE_CONFIG,
        credentialsEnvPrefix: 'OPPFX',
        organizationId: 'org-1',
        tenantId: 'tenant-1',
        env: {
          OM_STORAGE_S3_ALLOWED_CREDENTIAL_PREFIXES: 'OPPFX',
          OM_STORAGE_S3_ALLOWED_BUCKETS: 'test-bucket',
          OPPFX_ACCESS_KEY_ID: 'OP_AKID',
          OPPFX_SECRET_ACCESS_KEY: 'OP_SECRET',
        },
      })
      expect((S3Client as jest.Mock).mock.calls.at(-1)?.[0]?.credentials).toEqual({
        accessKeyId: 'OP_AKID',
        secretAccessKey: 'OP_SECRET',
      })

      new S3StorageDriver({
        ...BASE_CONFIG,
        authMode: 'ambient',
        organizationId: 'org-1',
        tenantId: 'tenant-1',
        env: {
          OM_STORAGE_S3_ALLOW_AMBIENT_AUTH: 'true',
          OM_STORAGE_S3_ALLOWED_BUCKETS: 'test-bucket',
        },
      })
      expect((S3Client as jest.Mock).mock.calls.at(-1)?.[0]?.credentials).toBeUndefined()
    })

    it('uses direct accessKeyId/secretAccessKey when provided', () => {
      new S3StorageDriver({ ...BASE_CONFIG, accessKeyId: 'AKID', secretAccessKey: 'SECRET' })
      const [[arg]] = (S3Client as jest.Mock).mock.calls
      expect(arg.credentials).toEqual({ accessKeyId: 'AKID', secretAccessKey: 'SECRET' })
    })

    it('includes sessionToken when provided with direct keys', () => {
      new S3StorageDriver({ ...BASE_CONFIG, accessKeyId: 'AKID', secretAccessKey: 'SECRET', sessionToken: 'TOKEN' })
      const [[arg]] = (S3Client as jest.Mock).mock.calls
      expect(arg.credentials).toEqual({ accessKeyId: 'AKID', secretAccessKey: 'SECRET', sessionToken: 'TOKEN' })
    })

    it('reads credentials from env when credentialsEnvPrefix is set', () => {
      process.env['MYPFX_ACCESS_KEY_ID'] = 'ENV_AKID'
      process.env['MYPFX_SECRET_ACCESS_KEY'] = 'ENV_SECRET'
      new S3StorageDriver({ ...BASE_CONFIG, credentialsEnvPrefix: 'MYPFX' })
      const [[arg]] = (S3Client as jest.Mock).mock.calls
      expect(arg.credentials).toEqual({ accessKeyId: 'ENV_AKID', secretAccessKey: 'ENV_SECRET' })
      delete process.env['MYPFX_ACCESS_KEY_ID']
      delete process.env['MYPFX_SECRET_ACCESS_KEY']
    })

    it('reads sessionToken from env when credentialsEnvPrefix is set', () => {
      process.env['MYPFX_ACCESS_KEY_ID'] = 'ENV_AKID'
      process.env['MYPFX_SECRET_ACCESS_KEY'] = 'ENV_SECRET'
      process.env['MYPFX_SESSION_TOKEN'] = 'ENV_TOKEN'
      new S3StorageDriver({ ...BASE_CONFIG, credentialsEnvPrefix: 'MYPFX' })
      const [[arg]] = (S3Client as jest.Mock).mock.calls
      expect(arg.credentials).toEqual({ accessKeyId: 'ENV_AKID', secretAccessKey: 'ENV_SECRET', sessionToken: 'ENV_TOKEN' })
      delete process.env['MYPFX_ACCESS_KEY_ID']
      delete process.env['MYPFX_SECRET_ACCESS_KEY']
      delete process.env['MYPFX_SESSION_TOKEN']
    })

    it('ignores access keys when authMode is ambient', () => {
      new S3StorageDriver({ ...BASE_CONFIG, authMode: 'ambient', accessKeyId: 'AKID', secretAccessKey: 'SECRET' })
      const [[arg]] = (S3Client as jest.Mock).mock.calls
      expect(arg.credentials).toBeUndefined()
    })

    it('passes no credentials when neither prefix nor direct keys are configured', () => {
      new S3StorageDriver(BASE_CONFIG)
      const [[arg]] = (S3Client as jest.Mock).mock.calls
      expect(arg.credentials).toBeUndefined()
      expect(arg.requestHandler).toEqual(expect.objectContaining({
        connectionTimeout: 10_000,
        requestTimeout: 120_000,
      }))
    })

    it('applies forcePathStyle and custom endpoint', () => {
      new S3StorageDriver({ ...BASE_CONFIG, endpoint: 'http://minio:9000', forcePathStyle: true })
      const [[arg]] = (S3Client as jest.Mock).mock.calls
      expect(arg.endpoint).toBe('http://minio:9000')
      expect(arg.forcePathStyle).toBe(true)
    })

    it('rejects link-local custom endpoints before constructing an S3 client', () => {
      expect(() => {
        new S3StorageDriver({
          ...BASE_CONFIG,
          endpoint: 'http://169.254.169.254/latest/meta-data/',
          forcePathStyle: true,
        })
      }).toThrow(/private or reserved IP range/i)
      expect(S3Client).not.toHaveBeenCalled()
    })
  })

  describe('store()', () => {
    it('constructs key as <partitionCode>/org_<orgId>/tenant_<tenantId>/...', async () => {
      mockSend.mockResolvedValueOnce({})
      const driver = new S3StorageDriver(BASE_CONFIG)
      const result = await driver.store({
        partitionCode: 'docs',
        orgId: 'org-1',
        tenantId: 'tenant-2',
        fileName: 'report.pdf',
        buffer: Buffer.from('pdf-data'),
      })

      expect(result.storagePath).toMatch(/^docs\/org_org-1\/tenant_tenant-2\//)
      expect(result.storagePath).toContain('report.pdf')

      const cmd = mockSend.mock.calls[0][0]
      expect(cmd.Bucket).toBe('test-bucket')
      expect(cmd.Key).toBe(result.storagePath)
    })

    it('sanitizes dangerous characters in fileName', async () => {
      mockSend.mockResolvedValueOnce({})
      const driver = new S3StorageDriver(BASE_CONFIG)
      const result = await driver.store({
        partitionCode: 'docs',
        orgId: 'org-1',
        tenantId: 'tenant-2',
        fileName: 'bad name; rm -rf *.pdf',
        buffer: Buffer.from('x'),
      })
      expect(result.storagePath).not.toMatch(/[\s;*]/)
    })

    it('falls back to org_shared/tenant_shared when orgId/tenantId are absent', async () => {
      mockSend.mockResolvedValueOnce({})
      const driver = new S3StorageDriver(BASE_CONFIG)
      const result = await driver.store({
        partitionCode: 'docs',
        orgId: null,
        tenantId: undefined,
        fileName: 'file.txt',
        buffer: Buffer.from('x'),
      })
      expect(result.storagePath).toMatch(/^docs\/org_shared\/tenant_shared\//)
    })

    it('prepends pathPrefix when configured', async () => {
      mockSend.mockResolvedValueOnce({})
      const driver = new S3StorageDriver({ ...BASE_CONFIG, pathPrefix: 'backups/' })
      const result = await driver.store({
        partitionCode: 'docs',
        orgId: 'o',
        tenantId: 't',
        fileName: 'x.txt',
        buffer: Buffer.from('x'),
      })
      expect(result.storagePath).toMatch(/^backups\/docs\//)
    })
  })

  describe('read()', () => {
    it('calls GetObjectCommand with the given storagePath as Key', async () => {
      mockSend.mockResolvedValueOnce({
        Body: makeStream(Buffer.from('bytes')),
        ContentType: 'image/png',
      })
      const driver = new S3StorageDriver(BASE_CONFIG)
      const result = await driver.read('', 'docs/org_o/tenant_t/img.png')

      expect(result.contentType).toBe('image/png')
      expect(Buffer.isBuffer(result.buffer)).toBe(true)
      const cmd = mockSend.mock.calls[0][0]
      expect(cmd.Key).toBe('docs/org_o/tenant_t/img.png')
      expect(cmd.Bucket).toBe('test-bucket')
    })

    it('rejects cross-tenant keys when the driver is scoped', async () => {
      mockSend.mockResolvedValueOnce({
        Body: makeStream(Buffer.from('secret')),
        ContentType: 'text/plain',
      })
      const driver = new S3StorageDriver({
        ...BASE_CONFIG,
        organizationId: 'org-owned',
        tenantId: 'tenant-owned',
        credentialSource: 'operator',
      })

      await expect(
        driver.read('', 'docs/org_org-victim/tenant_tenant-owned/secret.txt'),
      ).rejects.toThrow('[internal] S3 key is not scoped to the active tenant')

      expect(mockSend).not.toHaveBeenCalled()
    })

    it('allows shared namespace keys when the driver is scoped', async () => {
      mockSend.mockResolvedValueOnce({
        Body: makeStream(Buffer.from('shared')),
        ContentType: 'text/plain',
      })
      const driver = new S3StorageDriver({
        ...BASE_CONFIG,
        organizationId: 'org-owned',
        tenantId: 'tenant-owned',
        credentialSource: 'operator',
      })

      const result = await driver.read('', 'docs/org_shared/tenant_shared/shared.txt')

      expect(result.buffer.toString()).toBe('shared')
      expect(mockSend).toHaveBeenCalledTimes(1)
    })

    it('rejects keys outside the requested partition before reading', async () => {
      mockSend.mockResolvedValueOnce({
        Body: makeStream(Buffer.from('secret')),
        ContentType: 'text/plain',
      })
      const driver = new S3StorageDriver(BASE_CONFIG)

      await expect(
        driver.read('docs', 'exports/org_o/tenant_t/file.txt'),
      ).rejects.toThrow('[internal] S3 key is not scoped to the requested partition')

      expect(mockSend).not.toHaveBeenCalled()
    })

    it('rejects nested foreign scope segments before reading', async () => {
      const driver = new S3StorageDriver({
        ...BASE_CONFIG,
        organizationId: 'org-owned',
        tenantId: 'tenant-owned',
        credentialSource: 'operator',
      })

      await expect(
        driver.read('', 'docs/org_org-victim/tenant_tenant-owned/org_org-owned/tenant_tenant-owned/private.txt'),
      ).rejects.toThrow('[internal] S3 key is not scoped to the active tenant')

      expect(mockSend).not.toHaveBeenCalled()
    })
  })

  describe('getDownloadUrl()', () => {
    const options = { contentType: 'application/octet-stream', contentDisposition: 'attachment; filename="orders.csv"', expiresInSeconds: 60 }

    it('pre-signs a GetObject with the download response headers and the given lifetime', async () => {
      const driver = new S3StorageDriver(BASE_CONFIG)

      await expect(driver.getDownloadUrl('', 'docs/org_o/tenant_t/orders.csv', options)).resolves.toBe('https://presigned.example.com/object?sig=abc')

      const [, command, signOptions] = mockGetSignedUrl.mock.calls[0]
      expect(command).toMatchObject({
        _type: 'GetObject',
        Bucket: 'test-bucket',
        Key: 'docs/org_o/tenant_t/orders.csv',
        ResponseContentType: 'application/octet-stream',
        ResponseContentDisposition: 'attachment; filename="orders.csv"',
        ResponseCacheControl: 'no-store',
      })
      expect(signOptions).toEqual({ expiresIn: 60 })
      expect(mockSend).not.toHaveBeenCalled()
    })

    it('refuses to sign a cross-tenant key', async () => {
      const driver = new S3StorageDriver({ ...BASE_CONFIG, organizationId: 'org-owned', tenantId: 'tenant-owned' })

      await expect(driver.getDownloadUrl('', 'docs/org_org-victim/tenant_tenant-owned/secret.txt', options))
        .rejects.toThrow('[internal] S3 key is not scoped to the active tenant')
      expect(mockGetSignedUrl).not.toHaveBeenCalled()
    })
  })

  describe('putObject()', () => {
    it('rejects cross-tenant keys before directly putting an object when scoped', async () => {
      const driver = new S3StorageDriver({
        ...BASE_CONFIG,
        organizationId: 'org-owned',
        tenantId: 'tenant-owned',
        credentialSource: 'operator',
      })

      await expect(
        driver.putObject('docs/org_org-victim/tenant_tenant-owned/file.txt', Buffer.from('secret')),
      ).rejects.toThrow('[internal] S3 key is not scoped to the active tenant')

      expect(mockSend).not.toHaveBeenCalled()
    })
  })

  describe('delete()', () => {
    it('calls DeleteObjectCommand with the correct Key', async () => {
      mockSend.mockResolvedValueOnce({})
      const driver = new S3StorageDriver(BASE_CONFIG)
      await driver.delete('', 'docs/org_o/tenant_t/file.txt')

      const cmd = mockSend.mock.calls[0][0]
      expect(cmd._type).toBe('DeleteObject')
      expect(cmd.Key).toBe('docs/org_o/tenant_t/file.txt')
    })

    it('does not throw when S3 delete fails (best-effort)', async () => {
      mockSend.mockRejectedValueOnce(new Error('NoSuchKey'))
      const driver = new S3StorageDriver(BASE_CONFIG)
      await expect(driver.delete('', 'missing.txt')).resolves.not.toThrow()
    })

    it('rejects cross-tenant keys before issuing DeleteObjectCommand when scoped', async () => {
      const driver = new S3StorageDriver({
        ...BASE_CONFIG,
        organizationId: 'org-owned',
        tenantId: 'tenant-owned',
        credentialSource: 'operator',
      })

      await expect(
        driver.delete('', 'docs/org_org-owned/tenant_tenant-victim/file.txt'),
      ).rejects.toThrow('[internal] S3 key is not scoped to the active tenant')

      expect(mockSend).not.toHaveBeenCalled()
    })

    it('allows deleting shared namespace keys when the driver is scoped', async () => {
      mockSend.mockResolvedValueOnce({})
      const driver = new S3StorageDriver({
        ...BASE_CONFIG,
        organizationId: 'org-owned',
        tenantId: 'tenant-owned',
        credentialSource: 'operator',
      })

      await driver.delete('', 'docs/org_shared/tenant_shared/shared.txt')

      expect(mockSend).toHaveBeenCalledTimes(1)
    })

    it('rejects keys outside the requested partition before deleting', async () => {
      const driver = new S3StorageDriver(BASE_CONFIG)

      await expect(
        driver.delete('docs', 'exports/org_o/tenant_t/file.txt'),
      ).rejects.toThrow('[internal] S3 key is not scoped to the requested partition')

      expect(mockSend).not.toHaveBeenCalled()
    })
  })

  describe('toLocalPath()', () => {
    it('creates an owner-only temporary file without following an existing path', async () => {
      mockSend.mockResolvedValueOnce({ Body: makeStream(Buffer.from('sensitive')) })
      const driver = new S3StorageDriver(BASE_CONFIG)

      const result = await driver.toLocalPath('', 'docs/private.pdf')

      expect(mockMkdtemp).toHaveBeenCalledWith(expect.stringMatching(/s3-tmp-$/))
      expect(mockWriteFile).toHaveBeenCalledWith(
        path.join('/tmp/s3-tmp-secure', 'private.pdf'),
        Buffer.from('sensitive'),
        { flag: 'wx', mode: 0o600 },
      )
      expect(result.filePath).toBe(path.join('/tmp/s3-tmp-secure', 'private.pdf'))
    })

    it('removes the temporary directory when the S3 download fails', async () => {
      mockSend.mockRejectedValueOnce(new Error('download failed'))
      const driver = new S3StorageDriver(BASE_CONFIG)

      await expect(driver.toLocalPath('', 'docs/private.pdf')).rejects.toThrow('download failed')

      expect(mockRm).toHaveBeenCalledWith('/tmp/s3-tmp-secure', { recursive: true, force: true })
    })

    it('removes partial artifacts without masking a write failure', async () => {
      mockSend.mockResolvedValueOnce({ Body: makeStream(Buffer.from('sensitive')) })
      mockWriteFile.mockRejectedValueOnce(new Error('write failed'))
      mockRm.mockRejectedValueOnce(new Error('cleanup failed'))
      const driver = new S3StorageDriver(BASE_CONFIG)

      await expect(driver.toLocalPath('', 'docs/private.pdf')).rejects.toThrow('write failed')

      expect(mockRm).toHaveBeenCalledWith('/tmp/s3-tmp-secure', { recursive: true, force: true })
    })

    it('returns an idempotent cleanup callback', async () => {
      mockSend.mockResolvedValueOnce({ Body: makeStream(Buffer.from('sensitive')) })
      const driver = new S3StorageDriver(BASE_CONFIG)
      const result = await driver.toLocalPath('', 'docs/private.pdf')

      await result.cleanup()
      await result.cleanup()

      expect(mockRm).toHaveBeenNthCalledWith(1, '/tmp/s3-tmp-secure', { recursive: true, force: true })
      expect(mockRm).toHaveBeenNthCalledWith(2, '/tmp/s3-tmp-secure', { recursive: true, force: true })
    })
  })

  describe('getSignedUrl()', () => {
    it('delegates to @aws-sdk/s3-request-presigner for download', async () => {
      const driver = new S3StorageDriver(BASE_CONFIG)
      const url = await driver.getSignedUrl('docs/org_o/tenant_t/file.pdf', 'download', 600)

      expect(mockGetSignedUrl).toHaveBeenCalledTimes(1)
      expect(url).toBe('https://presigned.example.com/object?sig=abc')
    })

    it('delegates to @aws-sdk/s3-request-presigner for upload', async () => {
      const driver = new S3StorageDriver(BASE_CONFIG)
      await driver.getSignedUrl('docs/org_o/tenant_t/file.pdf', 'upload', 3600, 'application/pdf')

      expect(mockGetSignedUrl).toHaveBeenCalledTimes(1)
    })

    it('rejects cross-tenant keys before presigning when scoped', async () => {
      const driver = new S3StorageDriver({
        ...BASE_CONFIG,
        organizationId: 'org-owned',
        tenantId: 'tenant-owned',
        credentialSource: 'operator',
      })

      await expect(
        driver.getSignedUrl('docs/org_org-victim/tenant_tenant-owned/file.pdf', 'download'),
      ).rejects.toThrow('[internal] S3 key is not scoped to the active tenant')

      expect(mockGetSignedUrl).not.toHaveBeenCalled()
    })

    it('allows download signed URLs for shared namespace keys when scoped', async () => {
      const driver = new S3StorageDriver({
        ...BASE_CONFIG,
        organizationId: 'org-owned',
        tenantId: 'tenant-owned',
        credentialSource: 'operator',
      })

      await driver.getSignedUrl('docs/org_shared/tenant_shared/shared.pdf', 'download')

      expect(mockGetSignedUrl).toHaveBeenCalledTimes(1)
    })

    it('rejects upload signed URLs for shared namespace keys when scoped', async () => {
      const driver = new S3StorageDriver({
        ...BASE_CONFIG,
        organizationId: 'org-owned',
        tenantId: 'tenant-owned',
        credentialSource: 'operator',
      })

      await expect(
        driver.getSignedUrl('docs/org_shared/tenant_shared/shared.pdf', 'upload'),
      ).rejects.toThrow('[internal] S3 key is not scoped to the active tenant')

      expect(mockGetSignedUrl).not.toHaveBeenCalled()
    })
  })

  describe('getPathPrefix()', () => {
    it('returns an empty string by default and normalizes configured pathPrefix consistently with prepareStoragePath', () => {
      expect(new S3StorageDriver(BASE_CONFIG).getPathPrefix()).toBe('')
      expect(new S3StorageDriver({ ...BASE_CONFIG, pathPrefix: 'backups/' }).getPathPrefix()).toBe('backups/')
      expect(new S3StorageDriver({ ...BASE_CONFIG, pathPrefix: 'backups' }).getPathPrefix()).toBe('backups/')
      expect(new S3StorageDriver({ ...BASE_CONFIG, pathPrefix: '/backups/' }).getPathPrefix()).toBe('backups/')

      const driver = new S3StorageDriver({ ...BASE_CONFIG, pathPrefix: '/backups' })
      expect(driver.prepareStoragePath({
        partitionCode: 'uploads',
        orgId: ' org-1 ',
        tenantId: ' tenant-1 ',
        fileName: 'report.txt',
      })).toMatch(/^backups\/uploads\/org_org-1\/tenant_tenant-1\//)

      expect(() => new S3StorageDriver({ ...BASE_CONFIG, pathPrefix: '../escape' })).toThrow('[internal] Invalid S3 pathPrefix')
      expect(() => new S3StorageDriver({ ...BASE_CONFIG, pathPrefix: 'bad\n' })).toThrow('[internal] Invalid S3 pathPrefix')
    })
  })

  describe('listObjects()', () => {
    it('returns files from S3 response', async () => {
      mockSend.mockResolvedValueOnce({
        Contents: [
          { Key: 'docs/org_o/tenant_t/a.txt', Size: 100, LastModified: new Date('2026-01-01') },
          { Key: 'docs/org_o/tenant_t/b.txt', Size: 200, LastModified: new Date('2026-01-02') },
        ],
        IsTruncated: false,
      })
      const driver = new S3StorageDriver(BASE_CONFIG)
      const result = await driver.listObjects('docs/org_o/tenant_t/', 50)

      expect(result.files).toHaveLength(2)
      expect(result.files[0].key).toBe('docs/org_o/tenant_t/a.txt')
      expect(result.truncated).toBe(false)
    })

    it('passes continuationToken when provided', async () => {
      mockSend.mockResolvedValueOnce({ Contents: [], IsTruncated: false })
      const driver = new S3StorageDriver(BASE_CONFIG)
      await driver.listObjects('prefix/', 10, 'tok-123')

      const cmd = mockSend.mock.calls[0][0]
      expect(cmd.ContinuationToken).toBe('tok-123')
    })

    it('filters cross-tenant objects when the driver is scoped', async () => {
      mockSend.mockResolvedValueOnce({
        Contents: [
          { Key: 'docs/org_org-owned/tenant_tenant-owned/a.txt', Size: 100, LastModified: new Date('2026-01-01') },
          { Key: 'docs/org_org-victim/tenant_tenant-owned/b.txt', Size: 200, LastModified: new Date('2026-01-02') },
          { Key: 'docs/org_org-owned/tenant_tenant-victim/c.txt', Size: 300, LastModified: new Date('2026-01-03') },
        ],
        IsTruncated: false,
      })
      const driver = new S3StorageDriver({
        ...BASE_CONFIG,
        organizationId: 'org-owned',
        tenantId: 'tenant-owned',
        credentialSource: 'operator',
      })

      const result = await driver.listObjects('', 50)

      expect(result.files.map((file) => file.key)).toEqual([
        'docs/org_org-owned/tenant_tenant-owned/a.txt',
      ])
    })
  })
})
