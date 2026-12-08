/** @jest-environment node */
import fs from 'fs'
import os from 'os'
import path from 'path'
import { Readable } from 'stream'

const roots: { current: string } = { current: '' }

jest.mock('@open-mercato/core/modules/attachments/lib/storage', () => ({
  resolvePartitionRoot: (code: string) => path.join(roots.current, code),
}))

import { LocalStorageDriver } from '@open-mercato/core/modules/attachments/lib/drivers/localDriver'

async function collect(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of stream) chunks.push(Buffer.from(chunk))
  return Buffer.concat(chunks)
}

describe('LocalStorageDriver streaming', () => {
  beforeEach(() => {
    roots.current = fs.mkdtempSync(path.join(os.tmpdir(), 'om-local-stream-'))
  })

  afterEach(() => {
    fs.rmSync(roots.current, { recursive: true, force: true })
  })

  it('stores a stream and reads it back as a stream', async () => {
    const driver = new LocalStorageDriver()
    const payload = Buffer.alloc(3 * 1024 * 1024, 7)
    const stored = await driver.storeStream({
      partitionCode: 'exports',
      orgId: null,
      tenantId: 'tenant-1',
      fileName: 'part-0001.zip',
      stream: Readable.from([payload.subarray(0, 1024), payload.subarray(1024)]),
    })
    expect(stored.storagePath).toMatch(/^org_shared\/tenant_tenant-1\/\d+_[0-9a-f]{12}_part-0001\.zip$/)
    const read = await collect(await driver.readStream('exports', stored.storagePath))
    expect(read.equals(payload)).toBe(true)
  })

  it('never overwrites an existing object', async () => {
    const driver = new LocalStorageDriver()
    const input = { partitionCode: 'exports', orgId: null, tenantId: 't', fileName: 'a', storagePath: 'fixed/a.bin' }
    await driver.storeStream({ ...input, stream: Readable.from([Buffer.from('first')]) })
    await expect(driver.storeStream({ ...input, stream: Readable.from([Buffer.from('second')]) })).rejects.toThrow()
    const read = await collect(await driver.readStream('exports', 'fixed/a.bin'))
    expect(read.toString()).toBe('first')
  })

  it('removes the partial file when the source stream fails', async () => {
    const driver = new LocalStorageDriver()
    const failing = new Readable({
      read() {
        this.push(Buffer.from('partial'))
        this.destroy(new Error('source broke'))
      },
    })
    await expect(
      driver.storeStream({ partitionCode: 'exports', orgId: null, tenantId: 't', fileName: 'a', storagePath: 'x/broken.bin', stream: failing }),
    ).rejects.toThrow('source broke')
    expect(fs.existsSync(path.join(roots.current, 'exports', 'x', 'broken.bin'))).toBe(false)
  })

  it('keeps traversal paths inside the partition root and rejects missing objects', async () => {
    const driver = new LocalStorageDriver()
    await driver.storeStream({ partitionCode: 'exports', orgId: null, tenantId: 't', fileName: 'a', storagePath: '../../escape.bin', stream: Readable.from([Buffer.from('x')]) })
    expect(fs.existsSync(path.join(roots.current, 'exports', 'escape.bin'))).toBe(true)
    expect(fs.existsSync(path.join(roots.current, '..', 'escape.bin'))).toBe(false)
    await expect(driver.readStream('exports', '../../etc/passwd')).rejects.toThrow()
    await expect(driver.readStream('exports', 'missing.bin')).rejects.toThrow()
  })
})
