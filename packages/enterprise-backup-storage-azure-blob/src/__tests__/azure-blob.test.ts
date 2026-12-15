import { Readable } from 'node:stream'
import { BlobServiceClient } from '@azure/storage-blob'
import { describeBackupStorageDriverContract } from '@open-mercato/enterprise-backup-storage-kit/conformance'
import {
  computeAzureBlobFingerprint,
  createAzureBlobDriverFromContainer,
  parseAzureConnectionStringIdentity,
  readAzureBlobSettingsFromEnv,
  azureBlobBackupStorageDriver,
  azureBlobSettingsSchema,
} from '../index'

function createInMemoryAzureContainer() {
  const blobs = new Map<string, Buffer>()
  const staged = new Map<string, Map<string, Buffer>>()
  return {
    async exists() {
      return true
    },
    getBlockBlobClient(name: string) {
      return {
        async uploadStream(stream: NodeJS.ReadableStream) {
          const chunks: Buffer[] = []
          for await (const chunk of stream) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
          }
          blobs.set(name, Buffer.concat(chunks))
        },
        async stageBlock(blockId: string, body: Buffer) {
          const map = staged.get(name) ?? new Map<string, Buffer>()
          map.set(blockId, Buffer.from(body))
          staged.set(name, map)
        },
        async commitBlockList(blockIds: string[]) {
          const map = staged.get(name) ?? new Map<string, Buffer>()
          blobs.set(name, Buffer.concat(blockIds.map((id) => map.get(id) ?? Buffer.alloc(0))))
          staged.delete(name)
        },
        async exists() {
          return blobs.has(name)
        },
        async download() {
          const buf = blobs.get(name)
          if (!buf) {
            const err = Object.assign(new Error('BlobNotFound'), { statusCode: 404 })
            throw err
          }
          return { readableStreamBody: Readable.from([buf]) }
        },
        async deleteIfExists() {
          blobs.delete(name)
        },
      }
    },
    async *listBlobsFlat(options?: { prefix?: string }) {
      const prefix = options?.prefix ?? ''
      for (const name of blobs.keys()) {
        if (name.startsWith(prefix)) yield { name }
      }
    },
  }
}

describe('@open-mercato/enterprise-backup-storage-azure-blob', () => {
  it('extracts only non-secret AccountName and BlobEndpoint from connection strings and preserves fingerprint across key rotation', () => {
    const conn1 =
      'DefaultEndpointsProtocol=https;AccountName=MyProdAcct;AccountKey=KEY_ONE_SECRET==;BlobEndpoint=https://custom.blob.local:10000'
    const conn2 =
      'DefaultEndpointsProtocol=https;AccountName=myprodacct;AccountKey=KEY_TWO_ROTATED==;BlobEndpoint=https://custom.blob.local:10000'
    expect(parseAzureConnectionStringIdentity(conn1)).toEqual({
      accountName: 'MyProdAcct',
      blobEndpoint: 'https://custom.blob.local:10000',
    })
    const fp1 = computeAzureBlobFingerprint({ container: 'backups', prefix: 'db', connectionString: conn1 })
    const fp2 = computeAzureBlobFingerprint({ container: 'backups', prefix: 'db', connectionString: conn2 })
    expect(fp1).toBe(fp2)
  })

  it('uses the connection-string account and endpoint when explicit settings are also present', () => {
    const settings = {
      container: 'backups',
      prefix: 'db',
      accountName: 'stale-account',
      endpoint: 'https://stale.blob.local',
      connectionString: 'DefaultEndpointsProtocol=https;AccountName=current;AccountKey=AQIDBA==;BlobEndpoint=https://current.blob.local/account',
    }
    const driver = createAzureBlobDriverFromContainer(settings, createInMemoryAzureContainer())
    expect(azureBlobBackupStorageDriver.resolveStaticDescriptor!(settings)).toEqual(driver.descriptor)
    expect(driver.descriptor.label).toBe('Azure Blob · current/backups')
    const serviceClient = BlobServiceClient.fromConnectionString(settings.connectionString)
    expect(driver.descriptor.destination?.endpointHost).toBe(new URL(serviceClient.url).host)
    expect(driver.descriptor.fingerprint).toBe(computeAzureBlobFingerprint({
      container: settings.container,
      prefix: settings.prefix,
      connectionString: settings.connectionString,
    }))

    for (const connectionString of [
      settings.connectionString.replace('AccountName=current', 'AccountName=other'),
      settings.connectionString.replace('current.blob.local', 'other.blob.local'),
      settings.connectionString.replace('/account', '/other-account'),
    ]) {
      expect(computeAzureBlobFingerprint({ ...settings, connectionString })).not.toBe(driver.descriptor.fingerprint)
    }
  })

  it('keeps trailing separators that change the SDK container path', () => {
    const connectionString = 'DefaultEndpointsProtocol=https;AccountName=archive;AccountKey=AQIDBA==;BlobEndpoint=https://custom.blob.local/account'
    const settings = { container: 'backups', prefix: 'db', connectionString }
    const original = BlobServiceClient.fromConnectionString(connectionString).getContainerClient(settings.container)
    const redundantSeparator = `${connectionString}/`
    const extraSeparators = `${connectionString}///`
    const changed = BlobServiceClient.fromConnectionString(extraSeparators).getContainerClient(settings.container)

    expect(new URL(changed.url).pathname).not.toBe(new URL(original.url).pathname)
    const fingerprint = computeAzureBlobFingerprint(settings)
    expect(computeAzureBlobFingerprint({ ...settings, connectionString: redundantSeparator })).toBe(fingerprint)
    expect(computeAzureBlobFingerprint({ ...settings, connectionString: extraSeparators })).not.toBe(fingerprint)
  })

  it('uses the SDK endpoint suffix and preserves the default Azure fingerprint', () => {
    const settings = { container: 'backups', prefix: 'db', accountName: 'archive' }
    const cloudConnection = 'DefaultEndpointsProtocol=https;AccountName=archive;AccountKey=AQIDBA==;EndpointSuffix='
    const globalFingerprint = computeAzureBlobFingerprint(settings)
    expect(computeAzureBlobFingerprint({ ...settings, connectionString: `${cloudConnection}core.windows.net` }))
      .toBe(globalFingerprint)
    const sovereignSettings = { ...settings, connectionString: `${cloudConnection}core.usgovcloudapi.net` }
    const sovereignDriver = createAzureBlobDriverFromContainer(sovereignSettings, createInMemoryAzureContainer())
    expect(sovereignDriver.descriptor.destination?.endpointHost).toBe('archive.blob.core.usgovcloudapi.net')
    expect(sovereignDriver.descriptor.fingerprint).not.toBe(globalFingerprint)
  })

  it('accepts a SAS connection string without an explicit account and excludes SAS rotation from the fingerprint', () => {
    const connectionString = 'BlobEndpoint=https://archive.blob.core.windows.net;SharedAccessSignature=sv=2022&sig=first'
    const settings = azureBlobSettingsSchema.parse({ container: 'backups', connectionString })
    const serviceClient = BlobServiceClient.fromConnectionString(connectionString)
    const driver = createAzureBlobDriverFromContainer(settings, createInMemoryAzureContainer())
    expect(driver.descriptor.destination?.endpointHost).toBe(new URL(serviceClient.url).host)
    expect(driver.descriptor.fingerprint).toBe(computeAzureBlobFingerprint({
      ...settings,
      connectionString: connectionString.replace('sig=first', 'sig=second'),
    }))
  })

  it('scrubs connection strings and SAS tokens from transport error messages', async () => {
    const failingContainer = {
      async exists(): Promise<boolean> {
        throw new Error(
          'Request failed: AccountKey=TOPSECRET123==;https://acct.blob.core.windows.net/c?sv=2022&sig=SASTOKENXYZ',
        )
      },
      getBlockBlobClient: () => {
        throw new Error('unused')
      },
      async *listBlobsFlat() {},
    }
    const driver = createAzureBlobDriverFromContainer(
      { container: 'backups', accountName: 'acct', prefix: 'backups' },
      failingContainer,
    )
    const res = await driver.probe('read')
    expect(res.ok).toBe(false)
    expect(res.detail).not.toContain('TOPSECRET123')
    expect(res.detail).not.toContain('SASTOKENXYZ')
  })

  it('validates settings from env', () => {
    const raw = readAzureBlobSettingsFromEnv({
      OM_BACKUP_AZURE_CONTAINER: 'db-backups',
      OM_BACKUP_AZURE_ACCOUNT: 'prodstorage',
    })
    expect(azureBlobBackupStorageDriver.settingsSchema.safeParse(raw).success).toBe(true)
  })

  describeBackupStorageDriverContract('azure-blob (in-memory mock)', async () => {
    const driver = createAzureBlobDriverFromContainer(
      { container: 'backups', accountName: 'testacct', prefix: 'backups' },
      createInMemoryAzureContainer(),
    )
    return { driver }
  })
})
