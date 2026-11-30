import type { AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import { writeFile } from 'node:fs/promises'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { Attachment } from '@open-mercato/core/modules/attachments/data/entities'
import { OcrService } from '@open-mercato/core/modules/attachments/lib/ocrService'
import { stageAttachments } from '../lib/runtime/attachmentStager'

jest.mock('node:fs/promises', () => ({ writeFile: jest.fn() }))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({ findOneWithDecryption: jest.fn() }))
jest.mock('@open-mercato/core/modules/attachments/data/entities', () => ({
  Attachment: class Attachment {},
}))
jest.mock('@open-mercato/core/modules/attachments/lib/ocrService', () => ({
  OcrService: jest.fn().mockImplementation(() => ({ available: true, processFile: jest.fn(async () => ({ content: 'OCR text' })) })),
}))

const scope = { tenantId: 'tenant', organizationId: 'org' }
const attachmentId = '11111111-1111-4111-8111-111111111111'

function harness() {
  const attachment = Object.assign(new Attachment(), {
    id: attachmentId, ...scope, entityId: 'documents:document', recordId: 'private-document',
    partitionCode: 'private', fileName: 'input.pdf', mimeType: 'application/pdf', storagePath: 'object', content: null,
  })
  const rows = [attachment]
  const read = jest.fn(async () => ({ buffer: Buffer.from('private bytes') }))
  const factory = { resolveForPartition: jest.fn(async () => ({ read })) }
  const rbac = {
    userHasAllFeatures: jest.fn(async () => true),
  }
  const container = {
    resolve: jest.fn((name: string) => {
      if (name === 'rbacService') return rbac
      if (name === 'storageDriverFactory') return factory
      throw new Error(`[internal] unexpected service ${name}`)
    }),
  } as unknown as AwilixContainer
  jest.mocked(findOneWithDecryption).mockImplementation(async (_em, _entity, where) => {
    const filter = where as { id: string; tenantId: string; organizationId: string }
    return (rows.find((row) => row.id === filter.id && row.tenantId === filter.tenantId
      && row.organizationId === filter.organizationId) ?? null) as never
  })
  const args = {
    container, em: {} as EntityManager, userId: 'workflow-execution-principal', ...scope,
    inDir: '/sandbox/in', files: { attachments: [{ attachmentId, ocrText: true }] },
  }
  const expectNoFileEffects = () => {
    expect(factory.resolveForPartition).not.toHaveBeenCalled()
    expect(read).not.toHaveBeenCalled()
    expect(writeFile).not.toHaveBeenCalled()
    expect(OcrService).not.toHaveBeenCalled()
  }
  return { args, attachment, rows, rbac, read, expectNoFileEffects }
}

beforeEach(() => { jest.clearAllMocks() })

it('leaves an empty envelope independent of attachment permissions and identity', async () => {
  const { args, rbac, expectNoFileEffects } = harness()
  await expect(stageAttachments({ ...args, userId: undefined, files: { attachments: [] } })).resolves.toEqual([])
  expect(rbac.userHasAllFeatures).not.toHaveBeenCalled()
  expectNoFileEffects()
})

it.each([undefined, '', '   '])('rejects a missing execution principal (%s)', async (userId) => {
  const { args, expectNoFileEffects } = harness()
  await expect(stageAttachments({ ...args, userId })).rejects.toThrow('execution principal')
  expect(findOneWithDecryption).not.toHaveBeenCalled()
  expectNoFileEffects()
})

it('requires attachments.view before looking up any attachment', async () => {
  const { args, rbac, expectNoFileEffects } = harness()
  rbac.userHasAllFeatures.mockResolvedValue(false)
  await expect(stageAttachments(args)).rejects.toThrow('attachments.view')
  expect(rbac.userHasAllFeatures).toHaveBeenCalledWith(args.userId, ['attachments.view'], scope)
  expect(findOneWithDecryption).not.toHaveBeenCalled()
  expectNoFileEffects()
})

it('fails closed when feature authorization is unavailable', async () => {
  const { args, rbac, expectNoFileEffects } = harness()
  rbac.userHasAllFeatures.mockRejectedValue(new Error('[internal] RBAC unavailable'))
  await expect(stageAttachments(args)).rejects.toThrow('RBAC unavailable')
  expectNoFileEffects()
})

it('stages authorized attachments and writes OCR sidecars', async () => {
  const { args, rbac, read } = harness()
  await expect(stageAttachments(args)).resolves.toEqual([{ fileName: 'input.pdf', hasSidecar: true }])
  expect(rbac.userHasAllFeatures).toHaveBeenCalledWith(args.userId, ['attachments.view'], scope)
  expect(read).toHaveBeenCalled()
  expect(writeFile).toHaveBeenNthCalledWith(1, '/sandbox/in/input.pdf', Buffer.from('private bytes'))
  expect(writeFile).toHaveBeenNthCalledWith(2, '/sandbox/in/input.pdf.txt', 'OCR text', 'utf8')
})

it.each(['tenantId', 'organizationId'] as const)('does not load a foreign %s row', async (column) => {
  const { args, attachment, expectNoFileEffects } = harness()
  attachment[column] = 'foreign'
  await expect(stageAttachments(args)).rejects.toThrow('not found in this tenant/org')
  expectNoFileEffects()
})
