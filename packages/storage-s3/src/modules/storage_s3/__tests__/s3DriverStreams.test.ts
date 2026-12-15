/** @jest-environment node */
import { Readable } from 'stream'

const mockSend = jest.fn()

jest.mock('@aws-sdk/client-s3', () => {
  const command = (type: string) => jest.fn().mockImplementation((params) => ({ _type: type, ...params }))
  return {
    S3Client: jest.fn().mockImplementation(() => ({ send: mockSend })),
    PutObjectCommand: command('PutObject'),
    GetObjectCommand: command('GetObject'),
    DeleteObjectCommand: command('DeleteObject'),
    ListObjectsV2Command: command('ListObjectsV2'),
    CreateMultipartUploadCommand: command('CreateMultipartUpload'),
    UploadPartCommand: command('UploadPart'),
    CompleteMultipartUploadCommand: command('CompleteMultipartUpload'),
    ListMultipartUploadsCommand: command('ListMultipartUploads'),
    AbortMultipartUploadCommand: command('AbortMultipartUpload'),
  }
})

jest.mock('@aws-sdk/s3-request-presigner', () => ({ getSignedUrl: jest.fn() }))

import { S3StorageDriver, S3_MULTIPART_CHUNK_BYTES } from '../lib/s3-driver'

const CONFIG = { bucket: 'bucket', region: 'eu-central-1' }
const KEY = 'exports/org_shared/tenant_t1/part-0001.zip'

type SentCommand = { _type: string; [key: string]: unknown }

function sent(): SentCommand[] {
  return mockSend.mock.calls.map(([command]) => command as SentCommand)
}

beforeEach(() => {
  mockSend.mockReset()
  mockSend.mockImplementation(async (command: SentCommand) => {
    if (command._type === 'CreateMultipartUpload') return { UploadId: 'upload-1' }
    if (command._type === 'UploadPart') return { ETag: `"etag-${command.PartNumber}"` }
    return {}
  })
})

describe('S3StorageDriver streaming', () => {
  it('aborts incomplete uploads for the reserved key before deleting its object', async () => {
    mockSend.mockResolvedValueOnce({
      Uploads: [{ Key: KEY, UploadId: 'stale' }, { Key: `${KEY}.other`, UploadId: 'unrelated' }],
    })
    await new S3StorageDriver(CONFIG).deletePendingUpload('exports', KEY)
    expect(sent()).toEqual([
      expect.objectContaining({ _type: 'ListMultipartUploads', Prefix: KEY }),
      expect.objectContaining({ _type: 'AbortMultipartUpload', Key: KEY, UploadId: 'stale' }),
      expect.objectContaining({ _type: 'DeleteObject', Key: KEY }),
    ])
  })

  it('uploads a stream as fixed-size multipart parts without overwriting', async () => {
    const driver = new S3StorageDriver(CONFIG)
    const total = S3_MULTIPART_CHUNK_BYTES * 2 + 123
    const chunks = [Buffer.alloc(1000, 1), Buffer.alloc(total - 1000, 2)]
    const result = await driver.storeStream({
      partitionCode: 'exports',
      orgId: null,
      tenantId: 't1',
      fileName: 'part-0001.zip',
      storagePath: KEY,
      stream: Readable.from(chunks),
    })
    expect(result.storagePath).toBe(KEY)
    const uploads = sent().filter((command) => command._type === 'UploadPart')
    expect(uploads.map((command) => command.ContentLength)).toEqual([S3_MULTIPART_CHUNK_BYTES, S3_MULTIPART_CHUNK_BYTES, 123])
    const complete = sent().find((command) => command._type === 'CompleteMultipartUpload')
    expect(complete).toMatchObject({
      UploadId: 'upload-1',
      IfNoneMatch: '*',
      MultipartUpload: { Parts: [{ PartNumber: 1, ETag: '"etag-1"' }, { PartNumber: 2, ETag: '"etag-2"' }, { PartNumber: 3, ETag: '"etag-3"' }] },
    })
  })

  it('aborts the multipart upload when the source stream fails', async () => {
    const driver = new S3StorageDriver(CONFIG)
    const failing = new Readable({
      read() {
        this.destroy(new Error('source broke'))
      },
    })
    await expect(
      driver.storeStream({ partitionCode: 'exports', orgId: null, tenantId: 't1', fileName: 'x', storagePath: KEY, stream: failing }),
    ).rejects.toThrow('source broke')
    expect(sent().map((command) => command._type)).toEqual(['CreateMultipartUpload', 'AbortMultipartUpload'])
  })

  it('rejects keys outside the partition before contacting S3', async () => {
    const driver = new S3StorageDriver(CONFIG)
    await expect(
      driver.storeStream({ partitionCode: 'exports', orgId: null, tenantId: 't1', fileName: 'x', storagePath: 'other/x', stream: Readable.from([]) }),
    ).rejects.toThrow(/partition/)
    await expect(driver.readStream('exports', 'other/x')).rejects.toThrow(/partition/)
    expect(mockSend).not.toHaveBeenCalled()
  })

  it('returns the object body as a stream', async () => {
    mockSend.mockResolvedValueOnce({ Body: Readable.from([Buffer.from('abc'), Buffer.from('def')]) })
    const driver = new S3StorageDriver(CONFIG)
    const stream = await driver.readStream('exports', KEY)
    const chunks: Buffer[] = []
    for await (const chunk of stream) chunks.push(Buffer.from(chunk))
    expect(Buffer.concat(chunks).toString()).toBe('abcdef')
  })
})
