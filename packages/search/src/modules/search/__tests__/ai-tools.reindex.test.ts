/** @jest-environment node */

import aiTools from '../ai-tools'

function findReindexTool() {
  const tool = aiTools.find((entry) => entry.name === 'search_reindex')
  if (!tool) throw new Error('search_reindex tool not found')
  return tool
}

describe('search_reindex loadBeforeRecord preview (#13894)', () => {
  const tool = findReindexTool()

  it('declares isMutation=true and loadBeforeRecord', () => {
    expect(tool.isMutation).toBe(true)
    expect(typeof tool.loadBeforeRecord).toBe('function')
  })

  it('returns null when tenantId is missing', async () => {
    const preview = await tool.loadBeforeRecord!(
      {},
      { tenantId: null, organizationId: null, userId: 'u-1', container: {} as never, userFeatures: ['search.reindex'] } as never,
    )
    expect(preview).toBeNull()
  })

  it('builds a concrete fulltext reindex preview for default and specific entity scopes', async () => {
    const defaultPreview = await tool.loadBeforeRecord!(
      {},
      { tenantId: 't-1', organizationId: null, userId: 'u-1', container: {} as never, userFeatures: ['search.reindex'] } as never,
    )
    expect(defaultPreview).toMatchObject({
      recordId: 'all',
      entityType: 'search.index',
      recordVersion: null,
      operation: 'reindex',
      after: {
        strategy: 'fulltext',
        targetEntity: 'all',
        recreateIndex: false,
        organizationScope: 'all',
      },
    })

    const scopedPreview = await tool.loadBeforeRecord!(
      { entityType: 'customers:customer_person_profile', strategy: 'fulltext', recreateIndex: true },
      { tenantId: 't-1', organizationId: 'org-1', userId: 'u-1', container: {} as never, userFeatures: ['search.reindex'] } as never,
    )
    expect(scopedPreview).toMatchObject({
      recordId: 'customers:customer_person_profile',
      entityType: 'search.index',
      operation: 'reindex',
      after: {
        strategy: 'fulltext',
        targetEntity: 'customers:customer_person_profile',
        recreateIndex: true,
        organizationScope: 'org-1',
      },
    })
  })

  it('forces recreateIndex=false in vector strategy previews', async () => {
    const preview = await tool.loadBeforeRecord!(
      { entityType: 'catalog:catalog_product', strategy: 'vector', recreateIndex: true },
      { tenantId: 't-1', organizationId: 'org-1', userId: 'u-1', container: {} as never, userFeatures: ['search.reindex'] } as never,
    )
    expect(preview).toMatchObject({
      recordId: 'catalog:catalog_product',
      operation: 'reindex',
      after: {
        strategy: 'vector',
        targetEntity: 'catalog:catalog_product',
        recreateIndex: false,
        organizationScope: 'org-1',
      },
    })
  })
})
