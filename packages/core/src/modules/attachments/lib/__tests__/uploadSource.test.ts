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
import {
  resolveUploadSource,
  storeUploadSource,
  UPLOAD_SNIFF_BYTES,
} from '@open-mercato/core/modules/attachments/lib/uploadSource'

const base = { partitionCode: 'private', orgId: 'org-1', tenantId: 'tenant-1', fileName: 'export.csv' }

describe('attachment upload sources', () => {
  let dir = ''
  let sourcePath = ''
  const content = Buffer.from(`Title,Status\n${'row,open\n'.repeat(200)}`)

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'attachments-source-'))
    mockRoot = path.join(dir, 'storage')
    sourcePath = path.join(dir, 'source.csv')
    await fs.writeFile(sourcePath, content)
  })

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true })
  })

  it('reads only the size and the sniff head of a file source', async () => {
    const source = await resolveUploadSource({ sourcePath })
    expect(source.size).toBe(content.length)
    expect(source.head).toEqual(content.subarray(0, UPLOAD_SNIFF_BYTES))
    expect(source.buffer).toBeNull()
  })

  it('takes a buffer as it is and refuses both or neither', async () => {
    const buffer = Buffer.from('abc')
    await expect(resolveUploadSource({ buffer })).resolves.toMatchObject({ size: 3, head: buffer, sourcePath: null })
    await expect(resolveUploadSource({ buffer, sourcePath })).rejects.toThrow('not both')
    await expect(resolveUploadSource({})).rejects.toThrow('buffer or a sourcePath')
    await expect(resolveUploadSource({ sourcePath: dir })).rejects.toThrow('regular file')
  })

  it('the local driver streams a file source without loading it and keeps the source', async () => {
    const driver = new LocalStorageDriver()
    const source = await resolveUploadSource({ sourcePath })
    const stored = await storeUploadSource(driver, { ...base, storagePath: 'org_org-1/tenant_tenant-1/a.csv' }, source)
    expect(stored.storagePath).toBe('org_org-1/tenant_tenant-1/a.csv')
    expect(await fs.readFile(path.join(mockRoot, 'private', stored.storagePath))).toEqual(content)
    expect(await fs.readFile(sourcePath)).toEqual(content)
    // Same target twice: refused like `store` (`wx`).
    await expect(storeUploadSource(driver, { ...base, storagePath: stored.storagePath }, source)).rejects.toThrow()
  })

  it('the local driver refuses a file whose size changed after the reservation', async () => {
    const driver = new LocalStorageDriver()
    const source = await resolveUploadSource({ sourcePath })
    await fs.appendFile(sourcePath, 'more')
    await expect(storeUploadSource(driver, { ...base, storagePath: 'x/changed.csv' }, source)).rejects.toThrow('source file changed')
    await expect(fs.stat(path.join(mockRoot, 'private', 'x/changed.csv'))).rejects.toThrow()
  })

  it('a driver without storeStream gets the file read once through store', async () => {
    const store = jest.fn(async () => ({ storagePath: 'kept' }))
    const driver = { key: 'custom', store, read: jest.fn(), delete: jest.fn(), toLocalPath: jest.fn() } as unknown as StorageDriver
    const source = await resolveUploadSource({ sourcePath })
    await expect(storeUploadSource(driver, base, source)).resolves.toEqual({ storagePath: 'kept' })
    expect(store).toHaveBeenCalledWith({ ...base, buffer: content })
  })

  it('a buffer source goes through store even when the driver can stream', async () => {
    const storeStream = jest.fn()
    const store = jest.fn(async () => ({ storagePath: 'buf' }))
    const driver = { key: 'custom', store, storeStream, read: jest.fn(), delete: jest.fn(), toLocalPath: jest.fn() } as unknown as StorageDriver
    await storeUploadSource(driver, base, await resolveUploadSource({ buffer: content }))
    expect(store).toHaveBeenCalledTimes(1)
    expect(storeStream).not.toHaveBeenCalled()
  })
})
