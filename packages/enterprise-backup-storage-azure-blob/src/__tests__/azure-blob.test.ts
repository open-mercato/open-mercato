import { Readable } from 'node:stream'
import { describeBackupStorageDriverContract } from '@open-mercato/enterprise-backup-storage-kit/conformance'
import {
  computeAzureBlobFingerprint,
  createAzureBlobDriverFromContainer,
  parseAzureConnectionStringIdentity,
  readAzureBlobSettingsFromEnv,
  azureBlobBackupStorageDriver,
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
