/** @jest-environment node */
import { promises as fs } from 'fs'
import os from 'os'
import path from 'path'

let mockRoot = ''
jest.mock('@open-mercato/core/modules/attachments/lib/storage', () => ({
  resolvePartitionRoot: (code: string) => require('path').join(mockRoot, code),
}))

import { LocalStorageDriver } from '@open-mercato/core/modules/attachments/lib/drivers/localDriver'
import type { StorageDriver } from '@open-mercato/core/modules/attachments/lib/drivers/types'
import { readStoredFileStream } from '@open-mercato/core/modules/attachments/lib/readSource'

async function collect(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of stream) chunks.push(Buffer.from(chunk as Buffer))
  return Buffer.concat(chunks)
}

describe('attachment stream reads', () => {
  let dir = ''
  const content = Buffer.from(`Title,Status\n${'row,open\n'.repeat(5000)}`)
  const storagePath = 'org_org-1/tenant_tenant-1/export.csv'

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'attachments-read-'))
    mockRoot = dir
    await fs.mkdir(path.join(dir, 'private', path.dirname(storagePath)), { recursive: true })
    await fs.writeFile(path.join(dir, 'private', storagePath), content)
  })

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true })
  })

  it('local driver streams the stored file', async () => {
    const stream = await new LocalStorageDriver().readStream('private', storagePath)
    await expect(collect(stream)).resolves.toEqual(content)
  })

  it('local driver rejects a missing file before streaming', async () => {
    await expect(new LocalStorageDriver().readStream('private', 'org_org-1/tenant_tenant-1/missing.csv'))
      .rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('local driver refuses a path outside the partition', async () => {
    await expect(new LocalStorageDriver().readStream('private', '../outside.csv')).rejects.toThrow()
  })

  it('uses readStream when the driver has it', async () => {
    const driver = new LocalStorageDriver()
    const read = jest.spyOn(driver, 'read')
    const result = await readStoredFileStream(driver, 'private', storagePath)
    await expect(collect(result.stream)).resolves.toEqual(content)
    expect(read).not.toHaveBeenCalled()
  })

  it('falls back to read for a driver without readStream', async () => {
    const driver: StorageDriver = {
      key: 'legacy',
      store: jest.fn(),
      read: jest.fn(async () => ({ buffer: Buffer.from('legacy bytes'), contentType: 'text/csv' })),
      delete: jest.fn(),
      toLocalPath: jest.fn(),
    }
    const result = await readStoredFileStream(driver, 'private', storagePath)
    expect(result).toMatchObject({ size: 12, contentType: 'text/csv' })
    await expect(collect(result.stream)).resolves.toEqual(Buffer.from('legacy bytes'))
  })
})
