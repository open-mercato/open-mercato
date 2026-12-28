import { Readable } from 'node:stream'
import { createAttachmentFileReader, type AttachmentFileRow } from '../fileStreamer'

async function readAll(stream: Readable): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of stream) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  return Buffer.concat(chunks).toString('utf8')
}

const sampleRow: AttachmentFileRow = {
  id: '11111111-1111-4111-8111-111111111111',
  tenant_id: 'tenant-1',
  organization_id: 'org-1',
  partition_code: 'documents',
  file_name: 'report.pdf',
  mime_type: 'application/pdf',
  file_size: 11,
  storage_driver: 'local',
  storage_path: 'org_org-1/tenant_tenant-1/report.pdf',
  entity_id: 'documents:document',
  record_id: 'doc-1',
  created_at: '2026-12-01T00:00:00.000Z',
}

describe('data_exit createAttachmentFileReader', () => {
  it('prefers resolveForAttachmentRecord with partitionCode and storageDriver', async () => {
    const readStream = jest.fn(async () => Readable.from([Buffer.from('streamed-ok')]))
    const resolveForAttachmentRecord = jest.fn(async () => ({
      read: jest.fn(),
      readStream,
    }))
    const resolveForPartition = jest.fn()

    const reader = createAttachmentFileReader({
      resolveForAttachmentRecord,
      resolveForPartition,
    })

    const stream = await reader(sampleRow)
    expect(await readAll(stream)).toBe('streamed-ok')
    expect(resolveForAttachmentRecord).toHaveBeenCalledWith(
      { partitionCode: 'documents', storageDriver: 'local' },
      { tenantId: 'tenant-1', organizationId: 'org-1' },
    )
    expect(resolveForPartition).not.toHaveBeenCalled()
    expect(readStream).toHaveBeenCalledWith('documents', 'org_org-1/tenant_tenant-1/report.pdf')
  })

  it('falls back to resolveForPartition on minimal test mocks without resolveForAttachmentRecord', async () => {
    const read = jest.fn(async () => ({ buffer: Buffer.from('buffered-ok') }))
    const resolveForPartition = jest.fn(async () => ({ read }))

    const reader = createAttachmentFileReader({ resolveForPartition })
    const stream = await reader(sampleRow)

    expect(await readAll(stream)).toBe('buffered-ok')
    expect(resolveForPartition).toHaveBeenCalledWith('documents', {
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    })
  })
})
