import { asValue, createContainer } from 'awilix'
import type { CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import { catalogReferenceReader } from '@open-mercato/core/modules/catalog/services/catalogReferenceReader'
import { buildSearchFilters, decorateChannelsWithOfferCounts, metadata, parseIdList } from '../channels/route'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn().mockResolvedValue({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

describe('sales channels route metadata', () => {
  it('should let any channel viewer read the list', () => {
    expect(metadata.GET.requireFeatures).toEqual(['sales.channels.view'])
  })

  it('should keep writes behind sales.channels.manage', () => {
    expect(metadata.POST.requireFeatures).toEqual(['sales.channels.manage'])
    expect(metadata.PUT.requireFeatures).toEqual(['sales.channels.manage'])
    expect(metadata.DELETE.requireFeatures).toEqual(['sales.channels.manage'])
  })

  // Widening the read gate is only safe while the route still demands a session at all:
  // dropping requireAuth would turn `sales.channels.view` into a public endpoint, and a test
  // that checks features alone would stay green through it.
  it('should still require authentication on every method', () => {
    for (const method of ['GET', 'POST', 'PUT', 'DELETE'] as const) {
      expect(metadata[method].requireAuth).toBe(true)
    }
  })
})

describe('sales channels route helpers', () => {
  it('parses UUID lists and discards invalid entries', () => {
    expect(parseIdList('11111111-1111-4111-8111-111111111111, invalid, 22222222-2222-4222-8222-222222222222')).toEqual([
      '11111111-1111-4111-8111-111111111111',
      '22222222-2222-4222-8222-222222222222',
    ])
    expect(parseIdList(undefined)).toEqual([])
  })

  it('builds search filters with sanitized terms and flags', () => {
    const filters = buildSearchFilters({
      search: ' Flash % ',
      ids: '11111111-1111-4111-8111-111111111111,00000000-0000-4000-8000-000000000000',
      isActive: 'false',
    } as any)

    expect(filters.id).toEqual({ $in: ['11111111-1111-4111-8111-111111111111', '00000000-0000-4000-8000-000000000000'] })
    expect(filters.$or).toEqual([
      { name: { $ilike: '%Flash \\%%' } },
      { code: { $ilike: '%Flash \\%%' } },
      { description: { $ilike: '%Flash \\%%' } },
    ])
    expect(filters.is_active).toBe(false)
  })

  it('decorates listed channels with aggregated offer counts', async () => {
    const items: Array<{ id: string | null; offerCount?: number }> = [{ id: 'ch-1' }, { id: 'ch-2' }, { id: null }]
    const offers = [
      { id: 'offer-1', channelId: 'ch-1' },
      { id: 'offer-2', channelId: 'ch-1' },
      { id: 'offer-3', channelId: 'ch-3' },
    ]
    const em = { find: jest.fn().mockResolvedValue(offers) }
    const container = createContainer()
    container.register({ em: asValue(em), catalogReferenceReader: asValue(catalogReferenceReader) })
    const ctx: CrudCtx = {
      container,
      auth: { sub: 'employee', tenantId: 'tenant-1', orgId: 'org-1' },
      selectedOrganizationId: 'org-1',
      organizationIds: ['org-1', 'org-2'],
      organizationScope: null,
    }

    await decorateChannelsWithOfferCounts({ items }, ctx)

    expect(items[0].offerCount).toBe(2)
    expect(items[1].offerCount).toBe(0)
    expect(em.find).toHaveBeenCalledWith(
      expect.any(Function),
      {
        tenantId: 'tenant-1',
        organizationId: { $in: ['org-1', 'org-2'] },
        channelId: { $in: ['ch-1', 'ch-2'] },
        deletedAt: null,
      },
      { fields: ['id', 'channelId'] },
    )
  })

  it('leaves channel records available when the catalog reader is absent', async () => {
    const container = createContainer()
    const items = [{ id: 'ch-1' }]
    const ctx: CrudCtx = {
      container,
      auth: { sub: 'employee', tenantId: 'tenant-1', orgId: 'org-1' },
      selectedOrganizationId: 'org-1',
      organizationIds: ['org-1'],
      organizationScope: null,
    }

    await expect(decorateChannelsWithOfferCounts({ items }, ctx)).resolves.toBeUndefined()
    expect(items).toEqual([{ id: 'ch-1' }])
  })
})
