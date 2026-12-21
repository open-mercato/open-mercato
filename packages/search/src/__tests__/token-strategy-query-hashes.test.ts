import { TokenSearchStrategy } from '../strategies/token.strategy'
import { DEFAULT_SEARCH_MAX_QUERY_TERMS, resolveSearchConfig } from '@open-mercato/shared/lib/search/config'
import { hashToken, tokenizeText } from '@open-mercato/shared/lib/search/tokenize'
import { setSearchTokenStorageModeForTests } from '@open-mercato/shared/lib/search/storageMode'

/**
 * #11484: global token search looks up one full-word hash per query word and requires every word,
 * falling back to partial matches (flagged `partialMatch`) only when no record holds them all.
 * Looking up every prefix (`lin`, `lina`) read the postings of near-universal prefixes such as
 * `lin` (every `linkedin…` URL).
 */

type RecordedWhere = [string, string, unknown]

function createMockDb(rows: unknown[] = []) {
  const wheres: RecordedWhere[] = []
  const havings: unknown[] = []
  const builder: Record<string, unknown> = {
    select: jest.fn(() => builder),
    where: jest.fn((column: unknown, op?: unknown, value?: unknown) => {
      if (typeof column === 'string' && typeof op === 'string') wheres.push([column, op, value])
      return builder
    }),
    groupBy: jest.fn(() => builder),
    having: jest.fn((expression: unknown) => {
      havings.push(expression)
      return builder
    }),
    orderBy: jest.fn(() => builder),
    limit: jest.fn(() => builder),
    offset: jest.fn(() => builder),
    as: jest.fn(() => builder),
    execute: jest.fn().mockResolvedValue(rows),
  }
  const db = { selectFrom: jest.fn(() => builder) }
  return { db, builder, wheres, havings }
}

const hashPredicate = (wheres: RecordedWhere[]) =>
  wheres.find(([column, op]) => column === 'token_hash' && op === 'in')?.[2]

const row = (entityId: string, matchCount: number) => ({
  entity_type: 'customers:customer_person_profile',
  entity_id: entityId,
  organization_id: 'org-1',
  match_count: String(matchCount),
})

describe('TokenSearchStrategy query hashes (#11484)', () => {
  const config = resolveSearchConfig()
  const originalMaxQueryTerms = process.env.OM_SEARCH_MAX_QUERY_TERMS

  beforeEach(() => {
    setSearchTokenStorageModeForTests('legacy_v1')
  })

  afterEach(() => {
    setSearchTokenStorageModeForTests(null)
    if (originalMaxQueryTerms === undefined) delete process.env.OM_SEARCH_MAX_QUERY_TERMS
    else process.env.OM_SEARCH_MAX_QUERY_TERMS = originalMaxQueryTerms
  })

  it('sends a single full-word hash for a one-word query', async () => {
    const { db, builder, wheres, havings } = createMockDb()

    await new TokenSearchStrategy(db as never).search('Lina', { tenantId: 'tenant-1' })

    expect(hashPredicate(wheres)).toEqual([hashToken('lina', config)])
    expect(builder.groupBy).toHaveBeenCalledWith(['entity_type', 'entity_id', 'organization_id'])
    expect(builder.offset).toHaveBeenCalledWith(0)
    expect(builder.as).toHaveBeenCalledWith('matching_records')
    expect((builder.orderBy as jest.Mock).mock.calls).toEqual([
      ['entity_type'], ['entity_id'], ['organization_id'],
    ])
    expect(tokenizeText('Lina', config).hashes.length).toBeGreaterThan(1)
    expect(havings).toEqual([])
  })

  it('returns full matches unflagged and flags the partial ones after them, leaving the choice to the caller', async () => {
    const { db, wheres } = createMockDb([row('both-1', 2), row('both-2', 2), row('elar-only', 1)])

    const results = await new TokenSearchStrategy(db as never).search('Elar Dell', { tenantId: 'tenant-1' })

    expect(hashPredicate(wheres)).toEqual([hashToken('elar', config), hashToken('dell', config)])
    expect(results.map((result) => [result.recordId, result.partialMatch === true])).toEqual([
      ['both-1', false],
      ['both-2', false],
      ['elar-only', true],
    ])
    expect(results.map((result) => result.score)).toEqual([1, 1, 0.5])
  })

  it('flags every row when no record holds every word', async () => {
    const { db } = createMockDb([row('elar-1', 1), row('elar-2', 1)])

    const results = await new TokenSearchStrategy(db as never).search('Elar Dlel', { tenantId: 'tenant-1' })

    expect(results.map((result) => result.recordId)).toEqual(['elar-1', 'elar-2'])
    expect(results.every((result) => result.partialMatch === true)).toBe(true)
    expect(results.map((result) => result.score)).toEqual([0.5, 0.5])
  })

  it('counts each query word once per record, however many fields hold it', async () => {
    const { db } = createMockDb()
    const selections: unknown[] = []
    const builder = (db.selectFrom as jest.Mock).getMockImplementation()?.() as { select: jest.Mock }
    builder.select.mockImplementation((columns: unknown[]) => {
      selections.push(...columns)
      return builder
    })

    await new TokenSearchStrategy(db as never).search('Elar Dell', { tenantId: 'tenant-1' })

    const compiled = selections
      .filter((column): column is { toOperationNode: () => unknown } =>
        typeof column === 'object' && column !== null && 'toOperationNode' in column)
      .map((column) => JSON.stringify(column.toOperationNode()))
    expect(compiled.some((node) => node.includes('count(distinct token_hash)'))).toBe(true)
  })

  it('counts a repeated word once', async () => {
    const { db, wheres } = createMockDb()

    await new TokenSearchStrategy(db as never).search('dell DELL elar', { tenantId: 'tenant-1' })

    expect(hashPredicate(wheres)).toHaveLength(2)
  })

  it('keeps an explicit minMatchRatio as a share of query words', async () => {
    const { db } = createMockDb([row('two-of-three', 2), row('one-of-three', 1)])

    const results = await new TokenSearchStrategy(db as never, { minMatchRatio: 0.5 }).search('alpha beta gamma', { tenantId: 'tenant-1' })

    expect(results.map((result) => [result.recordId, result.partialMatch === true])).toEqual([
      ['two-of-three', false],
      ['one-of-three', true],
    ])
  })

  it(`looks up at most ${DEFAULT_SEARCH_MAX_QUERY_TERMS} words by default`, async () => {
    const { db, wheres } = createMockDb()
    const words = Array.from({ length: 14 }, (_, index) => `word${String.fromCharCode(97 + index)}`)

    await new TokenSearchStrategy(db as never).search(words.join(' '), { tenantId: 'tenant-1' })

    expect(hashPredicate(wheres)).toEqual(
      words.slice(0, DEFAULT_SEARCH_MAX_QUERY_TERMS).map((word) => hashToken(word, config)),
    )
  })

  it('honours OM_SEARCH_MAX_QUERY_TERMS, and 0 disables the limit', async () => {
    const words = Array.from({ length: 14 }, (_, index) => `word${String.fromCharCode(97 + index)}`)

    process.env.OM_SEARCH_MAX_QUERY_TERMS = '3'
    const capped = createMockDb()
    await new TokenSearchStrategy(capped.db as never).search(words.join(' '), { tenantId: 'tenant-1' })
    expect(hashPredicate(capped.wheres)).toHaveLength(3)

    process.env.OM_SEARCH_MAX_QUERY_TERMS = '0'
    const unlimited = createMockDb()
    await new TokenSearchStrategy(unlimited.db as never).search(words.join(' '), { tenantId: 'tenant-1' })
    expect(hashPredicate(unlimited.wheres)).toHaveLength(14)
  })

  it('skips the lookup when no word is long enough to tokenize', async () => {
    const { db } = createMockDb()

    const results = await new TokenSearchStrategy(db as never).search('zx', { tenantId: 'tenant-1' })

    expect(results).toEqual([])
    expect(db.selectFrom).not.toHaveBeenCalled()
  })
})
