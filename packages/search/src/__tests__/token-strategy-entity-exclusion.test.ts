import { TokenSearchStrategy } from '../strategies/token.strategy'
import { setSearchTokenStorageModeForTests } from '@open-mercato/shared/lib/search/storageMode'

/**
 * Coverage for `OM_SEARCH_CUSTOMERS_INDEX_BASE_ENTITY` on the read path (#5046).
 *
 * The exclusion is read-side by design and the writer deliberately ignores the flag:
 * `search_tokens` doubles as the encrypted-column lookup index, so the People and Companies list
 * search resolves ids through the very `customers:customer_entity` rows this flag hides from
 * search results. Dropping them write-side would turn that list search into a silent empty page.
 * These tests therefore pin the SQL predicate the strategy issues, never the writer's behavior —
 * `packages/core/src/modules/query_index/__tests__/search-entity-policy.test.ts` is the other half
 * of the pair and asserts the writer emits byte-identical rows in both flag states.
 */

const CUSTOMER_ENTITY = 'customers:customer_entity'
const PERSON_PROFILE = 'customers:customer_person_profile'

type RecordedWhere = [string, string, unknown]

function createMockDb() {
  const wheres: RecordedWhere[] = []
  const builder: Record<string, unknown> = {
    select: jest.fn(() => builder),
    where: jest.fn((column: unknown, op?: unknown, value?: unknown) => {
      if (typeof column === 'string' && typeof op === 'string') wheres.push([column, op, value])
      return builder
    }),
    groupBy: jest.fn(() => builder),
    having: jest.fn(() => builder),
    orderBy: jest.fn(() => builder),
    limit: jest.fn(() => builder),
    offset: jest.fn(() => builder),
    execute: jest.fn().mockResolvedValue([]),
  }
  const db = { selectFrom: jest.fn(() => builder) }
  return { db, wheres, builder }
}

const entityTypePredicates = (wheres: RecordedWhere[]) => wheres.filter(([column]) => column === 'entity_type')

const originalFlag = process.env.OM_SEARCH_CUSTOMERS_INDEX_BASE_ENTITY

beforeEach(() => {
  setSearchTokenStorageModeForTests('legacy_v1')
})

afterEach(() => {
  setSearchTokenStorageModeForTests(null)
  if (originalFlag === undefined) delete process.env.OM_SEARCH_CUSTOMERS_INDEX_BASE_ENTITY
  else process.env.OM_SEARCH_CUSTOMERS_INDEX_BASE_ENTITY = originalFlag
})

describe('TokenSearchStrategy excludes base customer entities by default', () => {
  it('adds a NOT IN predicate when the caller requests no specific entity types', async () => {
    delete process.env.OM_SEARCH_CUSTOMERS_INDEX_BASE_ENTITY
    const { db, wheres } = createMockDb()
    const strategy = new TokenSearchStrategy(db as never)

    await strategy.search('ada lovelace', { tenantId: 'tenant-1' })

    expect(entityTypePredicates(wheres)).toEqual([['entity_type', 'not in', [CUSTOMER_ENTITY]]])
  })

  it('drops the excluded type from an explicit entityTypes filter and keeps the rest', async () => {
    delete process.env.OM_SEARCH_CUSTOMERS_INDEX_BASE_ENTITY
    const { db, wheres } = createMockDb()
    const strategy = new TokenSearchStrategy(db as never)

    await strategy.search('ada lovelace', {
      tenantId: 'tenant-1',
      entityTypes: [CUSTOMER_ENTITY, PERSON_PROFILE],
    })

    expect(entityTypePredicates(wheres)).toEqual([['entity_type', 'in', [PERSON_PROFILE]]])
  })

  it('returns no results — and issues no query — when only excluded types were requested', async () => {
    delete process.env.OM_SEARCH_CUSTOMERS_INDEX_BASE_ENTITY
    const { db } = createMockDb()
    const strategy = new TokenSearchStrategy(db as never)

    const results = await strategy.search('ada lovelace', {
      tenantId: 'tenant-1',
      entityTypes: [CUSTOMER_ENTITY],
    })

    expect(results).toEqual([])
    expect(db.selectFrom).not.toHaveBeenCalled()
  })

  it('leaves the query untouched when the flag re-enables base customer entities', async () => {
    process.env.OM_SEARCH_CUSTOMERS_INDEX_BASE_ENTITY = 'true'
    const { db, wheres } = createMockDb()
    const strategy = new TokenSearchStrategy(db as never)

    await strategy.search('ada lovelace', { tenantId: 'tenant-1' })
    expect(entityTypePredicates(wheres)).toEqual([])

    await strategy.search('ada lovelace', {
      tenantId: 'tenant-1',
      entityTypes: [CUSTOMER_ENTITY, PERSON_PROFILE],
    })
    expect(entityTypePredicates(wheres)).toEqual([['entity_type', 'in', [CUSTOMER_ENTITY, PERSON_PROFILE]]])
  })
})

describe('TokenSearchStrategy pagination', () => {
  it('applies the offset with consistent tie-breakers for both pages', async () => {
    const { db, builder } = createMockDb()
    const strategy = new TokenSearchStrategy(db as never)

    await strategy.search('ada lovelace', { tenantId: 'tenant-1', limit: 10 })
    await strategy.search('ada lovelace', { tenantId: 'tenant-1', limit: 100, offset: 10 })

    expect(builder.orderBy).toHaveBeenCalledTimes(8)
    for (const column of ['entity_type', 'entity_id', 'organization_id']) {
      expect((builder.orderBy as jest.Mock).mock.calls.filter(([field]) => field === column)).toHaveLength(2)
    }
    expect(builder.offset).toHaveBeenCalledTimes(1)
    expect(builder.offset).toHaveBeenCalledWith(10)
  })
})

jest.mock('@open-mercato/core/modules/query_index/lib/search-scope', () => ({
  buildQueryIndexSearchScopePredicate: () => jest.requireActual('kysely').sql`true`,
  filterQueryIndexSearchRecords: async (_database: unknown, _scope: unknown, records: unknown[]) => records,
  resolveQueryIndexSearchScope: async () => ({
    blockedEntityTypes: [],
    tenantGlobalEntityTypes: jest.requireActual('@open-mercato/core/modules/query_index/lib/tenant-global').listTenantGlobalEntityTypes(),
  }),
}))
