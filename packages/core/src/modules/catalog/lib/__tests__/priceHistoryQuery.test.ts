import {
  resolveCatalogDecryptionOrganizationId,
  resolvePriceHistoryOrganizationIds,
} from '../priceHistoryQuery'

const ORG_A = '11111111-1111-4111-8111-111111111111'
const ORG_B = '22222222-2222-4222-8222-222222222222'
const ORG_C = '33333333-3333-4333-8333-333333333333'

describe('resolvePriceHistoryOrganizationIds', () => {
  it('returns the authorized single organization when selectedId and filterIds match', () => {
    expect(
      resolvePriceHistoryOrganizationIds(
        { selectedId: ORG_B, filterIds: [ORG_B], allowedIds: [ORG_B] },
        ORG_A,
      ),
    ).toEqual([ORG_B])
  })

  it('returns descendant organizations from filterIds when a parent organization is selected', () => {
    expect(
      resolvePriceHistoryOrganizationIds(
        { selectedId: ORG_B, filterIds: [ORG_B, ORG_C, ORG_B], allowedIds: [ORG_B, ORG_C] },
        ORG_A,
      ),
    ).toEqual([ORG_B, ORG_C])
  })

  it('scopes to authorized org B without falling back to home authOrganizationId org A when selectedId is null', () => {
    expect(
      resolvePriceHistoryOrganizationIds(
        { selectedId: null, filterIds: [ORG_B], allowedIds: [ORG_B] },
        ORG_A,
      ),
    ).toEqual([ORG_B])
  })

  it('uses non-null allowedIds when selectedId and filterIds are null and never falls back to authOrganizationId', () => {
    expect(
      resolvePriceHistoryOrganizationIds(
        { selectedId: null, filterIds: null, allowedIds: [ORG_B] },
        ORG_A,
      ),
    ).toEqual([ORG_B])
  })

  it('fails closed with [] when filterIds is explicitly empty even when authOrganizationId is set', () => {
    expect(
      resolvePriceHistoryOrganizationIds(
        { selectedId: null, filterIds: [], allowedIds: [] },
        ORG_A,
      ),
    ).toEqual([])

    expect(
      resolvePriceHistoryOrganizationIds(
        { selectedId: null, filterIds: [], allowedIds: [ORG_B] },
        ORG_A,
      ),
    ).toEqual([])

    expect(
      resolvePriceHistoryOrganizationIds(
        { selectedId: ORG_A, filterIds: [], allowedIds: [ORG_A] },
        ORG_A,
      ),
    ).toEqual([])
  })

  it('fails closed with [] when allowedIds is explicitly empty even when filterIds is null or authOrganizationId is set', () => {
    expect(
      resolvePriceHistoryOrganizationIds(
        { selectedId: null, filterIds: null, allowedIds: [] },
        ORG_A,
      ),
    ).toEqual([])

    expect(
      resolvePriceHistoryOrganizationIds(
        { selectedId: ORG_A, filterIds: [ORG_A], allowedIds: [] },
        ORG_A,
      ),
    ).toEqual([])
  })

  it('fails closed with [] when selectionRejected is true', () => {
    expect(
      resolvePriceHistoryOrganizationIds(
        { selectedId: ORG_A, filterIds: [ORG_A], allowedIds: [ORG_A], selectionRejected: true },
        ORG_A,
      ),
    ).toEqual([])
  })

  it('intersects filterIds and selectedId against non-null allowedIds and fails closed when disjoint', () => {
    expect(
      resolvePriceHistoryOrganizationIds(
        { selectedId: ORG_A, filterIds: [ORG_A], allowedIds: [ORG_B] },
        ORG_A,
      ),
    ).toEqual([])

    expect(
      resolvePriceHistoryOrganizationIds(
        { selectedId: ORG_A, filterIds: null, allowedIds: [ORG_B] },
        ORG_A,
      ),
    ).toEqual([])

    expect(
      resolvePriceHistoryOrganizationIds(
        { selectedId: null, filterIds: [ORG_A, ORG_B], allowedIds: [ORG_B] },
        ORG_A,
      ),
    ).toEqual([ORG_B])
  })

  it('returns null for unrestricted all-organizations scope (selectedId, filterIds, allowedIds all null)', () => {
    expect(
      resolvePriceHistoryOrganizationIds(
        { selectedId: null, filterIds: null, allowedIds: null },
        ORG_A,
      ),
    ).toBeNull()
  })

  it('fails closed with [] when array inputs contain only blank strings', () => {
    expect(
      resolvePriceHistoryOrganizationIds(
        { selectedId: '   ', filterIds: ['  '], allowedIds: null },
        ORG_A,
      ),
    ).toEqual([])

    expect(
      resolvePriceHistoryOrganizationIds(
        { selectedId: null, filterIds: null, allowedIds: [''] },
        ORG_A,
      ),
    ).toEqual([])
  })

  it('accepts omitting the legacy second authOrganizationId argument', () => {
    expect(
      resolvePriceHistoryOrganizationIds({ selectedId: null, filterIds: [ORG_B], allowedIds: [ORG_B] }),
    ).toEqual([ORG_B])
  })
})

describe('resolveCatalogDecryptionOrganizationId', () => {
  it('returns trimmed selectedId when it is authorized within organizationIds or scope is unrestricted', () => {
    expect(resolveCatalogDecryptionOrganizationId(` ${ORG_B} `, [ORG_B, ORG_C])).toBe(ORG_B)
    expect(resolveCatalogDecryptionOrganizationId(ORG_B, null)).toBe(ORG_B)
  })

  it('ignores an unauthorized or blank selectedId and falls back only to a single authorized organizationId or null', () => {
    expect(resolveCatalogDecryptionOrganizationId(ORG_A, [ORG_B])).toBe(ORG_B)
    expect(resolveCatalogDecryptionOrganizationId(ORG_A, [ORG_B, ORG_C])).toBeNull()
    expect(resolveCatalogDecryptionOrganizationId('   ', [ORG_B])).toBe(ORG_B)
    expect(resolveCatalogDecryptionOrganizationId(null, [ORG_B, ORG_C])).toBeNull()
    expect(resolveCatalogDecryptionOrganizationId(null, null)).toBeNull()
    expect(resolveCatalogDecryptionOrganizationId(ORG_A, [])).toBeNull()
  })
})
