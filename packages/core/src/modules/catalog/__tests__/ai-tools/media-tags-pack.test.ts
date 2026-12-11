/**
 * Step 3.10 — media / tags unit tests.
 */
const findWithDecryptionMock = jest.fn()

jest.mock('@open-mercato/core/modules/directory/utils/aiToolScope', () => ({
  ...jest.requireActual('@open-mercato/core/modules/directory/utils/aiToolScope'),
  resolveAiToolScope: require('./shared').resolveFixtureAiToolScope,
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => findWithDecryptionMock(...args),
  findOneWithDecryption: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/crud/custom-fields', () => ({
  loadCustomFieldValues: jest.fn(),
}))

import mediaTagsAiTools from '../../ai-tools/media-tags-pack'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { makeCtx } from './shared'

function findTool(name: string) {
  const tool = mediaTagsAiTools.find((entry) => entry.name === name)
  if (!tool) throw new Error(`tool ${name} missing`)
  return tool
}

describe('catalog.list_product_media', () => {
  const tool = findTool('catalog.list_product_media')

  beforeEach(() => {
    findWithDecryptionMock.mockReset()
  })

  it('scopes by catalog product entity id + product record id', async () => {
    findWithDecryptionMock.mockResolvedValue([])
    const ctx = makeCtx()
    ctx.em.count.mockResolvedValue(0)
    await tool.handler({ productId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }, ctx as any)
    const whereArg = findWithDecryptionMock.mock.calls[0][2]
    expect(whereArg.entityId).toBe('catalog:catalog_product')
    expect(whereArg.recordId).toBe('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')
    expect(whereArg.tenantId).toBe('tenant-1')
  })

  it('paginates and counts media authorized for the caller without an active selection', async () => {
    const productId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const attachment = { tenantId: 'tenant-1', organizationId: 'org-1', entityId: 'catalog:catalog_product', recordId: productId }
    findWithDecryptionMock.mockResolvedValue([
      { ...attachment, id: 'att-1', fileName: 'first.jpg' },
      { ...attachment, id: 'att-protected', fileName: 'private.jpg' },
      { ...attachment, id: 'att-2', fileName: 'second.jpg' },
      { ...attachment, id: 'att-other-org', organizationId: 'org-2' },
      { ...attachment, id: 'att-other-tenant', tenantId: 'tenant-2' },
    ])
    const ctx = makeCtx({ organizationId: null, allowedOrganizationIds: ['org-1'] })
    ctx.attachmentService.describeScoped.mockImplementation(async (input) => {
      if (input.attachmentId === 'att-protected') throw new CrudHttpError(403, { error: 'Forbidden' })
    })
    const result = (await tool.handler({ productId, limit: 1, offset: 1 }, ctx as any)) as Record<string, unknown>
    expect(findWithDecryptionMock.mock.calls[0][2]).toMatchObject({
      tenantId: 'tenant-1', organizationId: { $in: ['org-1'] },
    })
    expect(result.items).toEqual([expect.objectContaining({ id: 'att-2', fileName: 'second.jpg' })])
    expect(result.total).toBe(2)
  })
})

describe('catalog.list_product_tags', () => {
  const tool = findTool('catalog.list_product_tags')

  beforeEach(() => {
    findWithDecryptionMock.mockReset()
  })

  it('returns tag rows from populated assignments', async () => {
    findWithDecryptionMock.mockResolvedValue([
      { tenantId: 'tenant-1', organizationId: 'org-1', tag: { id: 't1', label: 'Hot', slug: 'hot' } },
      { tenantId: 'tenant-2', organizationId: 'org-1', tag: { id: 't2', label: 'Leak', slug: 'leak' } },
    ])
    const ctx = makeCtx()
    const result = (await tool.handler(
      { productId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
      ctx as any,
    )) as Record<string, unknown>
    const labels = (result.items as any[]).map((r) => r.label)
    expect(labels).toEqual(['Hot'])
    expect(result.total).toBe(1)
  })
})
