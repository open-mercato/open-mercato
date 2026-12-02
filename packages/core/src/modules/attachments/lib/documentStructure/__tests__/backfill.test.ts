/** @jest-environment node */

import type { EntityManager } from '@mikro-orm/postgresql'
import { Attachment, AttachmentDocumentExtraction, AttachmentPartition } from '../../../data/entities'
import { runDocumentStructureBackfill } from '../backfill'

type Row = Record<string, unknown>

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const PLAIN_ID = '33333333-3333-4333-8333-333333333333'
const MARKED_ID = '44444444-4444-4444-8444-444444444444'

const mockTables = new Map<unknown, Row[]>()
const mockFindOptions: Array<{ entity: unknown; options: Row | undefined }> = []

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(async (_em: unknown, entity: unknown, where: Row, options?: Row) => {
    mockFindOptions.push({ entity, options })
    const rows = mockTables.get(entity) ?? []
    const idFilter = where.id as { $gt?: string } | undefined
    const attachmentFilter = where.attachmentId as { $in?: string[] } | undefined
    return rows.filter((row) => {
      if (idFilter?.$gt && String(row.id) <= idFilter.$gt) return false
      if (attachmentFilter?.$in && !attachmentFilter.$in.includes(String(row.attachmentId))) return false
      return true
    })
  }),
}))

function seed() {
  mockTables.clear()
  mockFindOptions.length = 0
  mockTables.set(AttachmentPartition, [
    { code: 'privateAttachments', extractDocumentStructure: true, tenantId: null, organizationId: null },
  ])
  mockTables.set(Attachment, [
    { id: PLAIN_ID, tenantId: TENANT, organizationId: ORG, partitionCode: 'privateAttachments', storageMetadata: { assignments: [] } },
    { id: MARKED_ID, tenantId: TENANT, organizationId: ORG, partitionCode: 'privateAttachments', storageMetadata: { assignments: [], textExtraction: 'return' } },
  ])
  mockTables.set(AttachmentDocumentExtraction, [])
}

describe('runDocumentStructureBackfill', () => {
  it('never selects a row whose owner manages its text, and reads the marker from the page', async () => {
    seed()
    const enqueue = jest.fn(async () => 'job-1')

    const result = await runDocumentStructureBackfill({
      em: {} as EntityManager,
      enqueue,
      tenantId: TENANT,
      organizationId: ORG,
    })

    expect(result.scanned).toBe(2)
    expect(result.targets.map((target) => target.attachmentId)).toEqual([PLAIN_ID])
    expect(enqueue).toHaveBeenCalledTimes(1)
    expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({ attachmentId: PLAIN_ID }))
    const pageRead = mockFindOptions.find((entry) => entry.entity === Attachment)
    expect(pageRead?.options?.fields).toEqual(expect.arrayContaining(['storageMetadata']))
  })
})
