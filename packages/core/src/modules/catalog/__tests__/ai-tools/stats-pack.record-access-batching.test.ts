const findWithDecryptionMock = jest.fn()
const filterIdsMock = jest.fn()

jest.mock('@open-mercato/core/modules/directory/utils/aiToolScope', () => ({
  ...jest.requireActual('@open-mercato/core/modules/directory/utils/aiToolScope'),
  resolveAiToolScope: require('./shared').resolveFixtureAiToolScope,
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => findWithDecryptionMock(...args),
}))

jest.mock('@open-mercato/shared/lib/access/aiTool', () => ({
  resolveAiToolRecordReadGuard: () => ({
    isActive: true,
    ormScope: async () => ({ kind: 'rows' }),
    filterIds: (...args: unknown[]) => filterIdsMock(...args),
  }),
}))

import { statsAiTools } from '../../ai-tools/stats-pack'
import type { CatalogToolContext } from '../../ai-tools/types'
import { makeCtx } from './shared'

function productIds(prefix: string, count: number): Array<{ id: string }> {
  return Array.from({ length: count }, (_, index) => ({ id: `${prefix}-${String(index).padStart(4, '0')}` }))
}

describe('catalog.show_stats — row-level record access fallback', () => {
  it('pages product ids in bounded batches instead of one unbounded IN list', async () => {
    const firstBatch = productIds('a', 1000)
    const secondBatch = productIds('b', 3)
    findWithDecryptionMock.mockImplementation(async (_em: unknown, _entity: unknown, where: Record<string, unknown>) => {
      const afterId = JSON.stringify(where).includes('$gt')
      return afterId ? secondBatch : firstBatch
    })
    filterIdsMock.mockImplementation(async (_entityId: string, ids: string[]) => ids.filter((_, index) => index % 2 === 0))
    const ctx = makeCtx()
    ctx.em.count.mockResolvedValue(5)

    const result = (await statsAiTools[0].handler({}, ctx as unknown as CatalogToolContext)) as {
      uiPart: { payload: Record<string, number> }
    }

    expect(result.uiPart.payload.products).toBe(502)
    for (const call of findWithDecryptionMock.mock.calls) {
      expect(call[3]).toMatchObject({ limit: 1000, orderBy: { id: 'asc' } })
    }
    for (const call of filterIdsMock.mock.calls) {
      expect((call[1] as string[]).length).toBeLessThanOrEqual(1000)
    }
    const pagedWheres = findWithDecryptionMock.mock.calls
      .map((call) => call[2] as { $and?: Array<Record<string, unknown>> })
      .filter((where) => Array.isArray(where.$and))
    expect(pagedWheres).toHaveLength(2)
    for (const where of pagedWheres) expect(where.$and?.[1]).toEqual({ id: { $gt: 'a-0999' } })
  })
})
