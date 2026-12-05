import { TokenSearchStrategy } from '../strategies/token.strategy'
import { resolveSearchConfig } from '@open-mercato/shared/lib/search/config'
import { hashToken, tokenizeText } from '@open-mercato/shared/lib/search/tokenize'

/**
 * #11484: global token search looks up one full-word hash per query word and requires every word.
 * Looking up every prefix (`lin`, `lina`) read the postings of near-universal prefixes such as
 * `lin` (every `linkedin…` URL), and the former half-of-hashes rule would turn the reduced set into
 * "any one word" for a two-word query.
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
    execute: jest.fn().mockResolvedValue(rows),
  }
  const db = { selectFrom: jest.fn(() => builder) }
  return { db, wheres, havings }
}

function havingThreshold(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || !('toOperationNode' in raw) || typeof raw.toOperationNode !== 'function') return undefined
  const node = raw.toOperationNode() as { parameters?: Array<{ value?: unknown }> }
  return node.parameters?.[0]?.value
}

const hashPredicate = (wheres: RecordedWhere[]) =>
  wheres.find(([column, op]) => column === 'token_hash' && op === 'in')?.[2]

describe('TokenSearchStrategy query hashes (#11484)', () => {
  const config = resolveSearchConfig()

  it('sends a single full-word hash for a one-word query', async () => {
    const { db, wheres, havings } = createMockDb()

    await new TokenSearchStrategy(db as never).search('Lina', { tenantId: 'tenant-1' })

    expect(hashPredicate(wheres)).toEqual([hashToken('lina', config)])
    expect(tokenizeText('Lina', config).hashes.length).toBeGreaterThan(1)
    expect(havingThreshold(havings[0])).toBe(1)
  })

  it('requires every word of a multi-word query', async () => {
    const { db, wheres, havings } = createMockDb()

    await new TokenSearchStrategy(db as never).search('Elar Dell', { tenantId: 'tenant-1' })

    expect(hashPredicate(wheres)).toEqual([hashToken('elar', config), hashToken('dell', config)])
    expect(havingThreshold(havings[0])).toBe(2)
  })

  it('counts a repeated word once', async () => {
    const { db, wheres, havings } = createMockDb()

    await new TokenSearchStrategy(db as never).search('dell DELL elar', { tenantId: 'tenant-1' })

    expect(hashPredicate(wheres)).toHaveLength(2)
    expect(havingThreshold(havings[0])).toBe(2)
  })

  it('keeps an explicit minMatchRatio as a share of query words', async () => {
    const { db, havings } = createMockDb()

    await new TokenSearchStrategy(db as never, { minMatchRatio: 0.5 }).search('alpha beta gamma', { tenantId: 'tenant-1' })

    expect(havingThreshold(havings[0])).toBe(2)
  })

  it('skips the lookup when no word is long enough to tokenize', async () => {
    const { db } = createMockDb()

    const results = await new TokenSearchStrategy(db as never).search('zx', { tenantId: 'tenant-1' })

    expect(results).toEqual([])
    expect(db.selectFrom).not.toHaveBeenCalled()
  })
})
