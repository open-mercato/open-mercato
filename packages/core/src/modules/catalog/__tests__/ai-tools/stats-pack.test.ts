jest.mock('@open-mercato/core/modules/directory/utils/aiToolScope', () => ({
  ...jest.requireActual('@open-mercato/core/modules/directory/utils/aiToolScope'),
  resolveAiToolScope: require('./shared').resolveFixtureAiToolScope,
}))

import { statsAiTools } from '../../ai-tools/stats-pack'
import type { CatalogToolContext } from '../../ai-tools/types'
import { makeCtx } from './shared'

describe('catalog.show_stats', () => {
  it('uses the organization allowlist for every count with no active selection', async () => {
    const ctx = makeCtx({ organizationId: null, allowedOrganizationIds: ['org-1'] })
    ctx.em.count.mockResolvedValue(1)

    const result = await statsAiTools[0].handler({}, ctx as unknown as CatalogToolContext)

    const expectedScope = {
      tenantId: 'tenant-1',
      organizationId: { $in: ['org-1'] },
    }
    expect(ctx.em.count).toHaveBeenCalledTimes(4)
    for (const [, where] of ctx.em.count.mock.calls) expect(where).toMatchObject(expectedScope)
    expect(result).toMatchObject({
      uiPart: { payload: { products: 1, activeProducts: 1, categories: 1, tags: 1 } },
    })
  })
})
