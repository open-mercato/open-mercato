/** @jest-environment node */
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { readExportFile, storeExportFile } from '../lib/export-storage'
import { createTempFileSink } from '../lib/export-writers'

const scope = { tenantId: 't-1', organizationId: 'o-1', executionId: 'e-1', fileName: 'orders.csv', mimeType: 'text/csv' }

function containerWith(createScoped: jest.Mock) {
  return { resolve: (name: string) => (name === 'attachmentService' ? { createScoped } : undefined) } as never
}

describe('storeExportFile', () => {
  it('streams a temp-file export from disk instead of passing its bytes', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'reports-store-'))
    try {
      const sink = createTempFileSink(dir)
      await sink.write('Title,Status\nA,open\n')
      const body = await sink.finish()
      const createScoped = jest.fn(async () => ({ id: 'att-1', fileSize: 20 }))
      await expect(storeExportFile(containerWith(createScoped), { ...scope, body })).resolves.toEqual({ attachmentId: 'att-1', fileSize: 20 })
      const [call] = createScoped.mock.calls[0] as unknown as [Record<string, unknown>]
      expect(call.sourcePath).toBe((body as { filePath: string }).filePath)
      expect(call.buffer).toBeUndefined()
      expect(call).toMatchObject({ skipTextExtraction: true, partitionCode: expect.any(String), maxBytes: expect.any(Number) })
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  it('passes an in-memory export (XLSX, PDF, scheduled files) as a buffer', async () => {
    const createScoped = jest.fn(async () => ({ id: 'att-2', fileSize: 3 }))
    await storeExportFile(containerWith(createScoped), { ...scope, body: Buffer.from('pdf') })
    const [call] = createScoped.mock.calls[0] as unknown as [Record<string, unknown>]
    expect(call.buffer).toEqual(Buffer.from('pdf'))
    expect(call.sourcePath).toBeUndefined()
  })

  it.each([
    [413, 'export_file_too_large'],
    [507, 'export_quota_exceeded'],
    [409, 'export_quota_exceeded'],
    [500, 'export_storage_failed'],
  ])('maps an attachment %i refusal to %s', async (status, code) => {
    const { CrudHttpError } = await import('@open-mercato/shared/lib/crud/errors')
    const createScoped = jest.fn(async () => {
      throw new CrudHttpError(status, { error: 'refused' })
    })
    await expect(storeExportFile(containerWith(createScoped), { ...scope, body: Buffer.from('x') })).rejects.toMatchObject({
      name: 'ExportStorageError',
      code,
    })
  })

  it('caps the file at OM_REPORTS_EXPORT_MAX_MB', async () => {
    const previous = process.env.OM_REPORTS_EXPORT_MAX_MB
    process.env.OM_REPORTS_EXPORT_MAX_MB = '0.5'
    try {
      const createScoped = jest.fn(async () => ({ id: 'att-3', fileSize: 1 }))
      await storeExportFile(containerWith(createScoped), { ...scope, body: Buffer.from('x') })
      const [call] = createScoped.mock.calls[0] as unknown as [Record<string, unknown>]
      expect(call.maxBytes).toBe(512 * 1024)
    } finally {
      if (previous === undefined) delete process.env.OM_REPORTS_EXPORT_MAX_MB
      else process.env.OM_REPORTS_EXPORT_MAX_MB = previous
    }
  })
})

describe('readExportFile', () => {
  const auth = { sub: 'u-1', tenantId: 't-1', orgId: 'o-1' } as never
  const input = { attachmentId: 'att-1', executionId: 'e-1', auth }
  const service = (methods: Record<string, unknown>) =>
    ({ resolve: (name: string) => (name === 'attachmentService' ? { createScoped: jest.fn(), ...methods } : undefined) }) as never
  const collect = async (stream: NodeJS.ReadableStream) => {
    const chunks: Buffer[] = []
    for await (const chunk of stream) chunks.push(Buffer.from(chunk as Buffer))
    return Buffer.concat(chunks)
  }

  it('streams the stored file through readScopedStream with the owner and partition checks', async () => {
    const stream = Readable.from([Buffer.from('a,b\n')])
    const readScopedStream = jest.fn(async () => ({ stream, size: 4, mimeType: 'text/csv' }))
    const readScoped = jest.fn()
    const file = await readExportFile(service({ readScopedStream, readScoped }), input)
    expect(file).toEqual({ kind: 'stream', stream, size: 4, mimeType: 'text/csv' })
    expect(readScoped).not.toHaveBeenCalled()
    expect(readScopedStream).toHaveBeenCalledWith(expect.objectContaining({
      attachmentId: 'att-1',
      expectedOwner: { entityId: 'reports:execution', recordId: 'e-1' },
      requirePrivatePartition: true,
      forceDownload: true,
    }))
  })

  it('falls back to readScoped for an attachment service without streaming', async () => {
    const readScoped = jest.fn(async () => ({ buffer: Buffer.from('xlsx'), mimeType: 'application/xlsx' }))
    const file = await readExportFile(service({ readScoped }), input)
    expect(file).toMatchObject({ kind: 'stream', size: 4, mimeType: 'application/xlsx' })
    await expect(collect((file as { stream: NodeJS.ReadableStream }).stream)).resolves.toEqual(Buffer.from('xlsx'))
  })

  it('redirects to a signed storage URL when the storage can sign one', async () => {
    const resolveScopedDownloadUrl = jest.fn(async () => ({ url: 'https://s3.example/f?sig=1', expiresAt: new Date() }))
    const readScopedStream = jest.fn()
    const file = await readExportFile(service({ resolveScopedDownloadUrl, readScopedStream, readScoped: jest.fn() }), input)
    expect(file).toEqual({ kind: 'redirect', url: 'https://s3.example/f?sig=1' })
    expect(readScopedStream).not.toHaveBeenCalled()
    expect(resolveScopedDownloadUrl).toHaveBeenCalledWith(expect.objectContaining({ requirePrivatePartition: true, forceDownload: true }))
  })

  it('streams when the storage cannot sign URLs', async () => {
    const stream = Readable.from([Buffer.from('x')])
    const resolveScopedDownloadUrl = jest.fn(async () => null)
    const readScopedStream = jest.fn(async () => ({ stream, size: 1, mimeType: 'text/csv' }))
    await expect(readExportFile(service({ resolveScopedDownloadUrl, readScopedStream, readScoped: jest.fn() }), input))
      .resolves.toMatchObject({ kind: 'stream', stream })
  })

  it('returns null when the attachment service refuses the read', async () => {
    const { CrudHttpError } = await import('@open-mercato/shared/lib/crud/errors')
    const readScopedStream = jest.fn(async () => { throw new CrudHttpError(404, { error: 'File not available' }) })
    await expect(readExportFile(service({ readScopedStream, readScoped: jest.fn() }), input)).resolves.toBeNull()
  })
})
