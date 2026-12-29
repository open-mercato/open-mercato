const mockUpsertIndexRow = jest.fn(async () => ({
  doc: { id: 'toggle-1' },
  created: true,
  revived: false,
}))
const mockReindexSearchTokensForRecord = jest.fn(async () => undefined)
const mockRecordIndexerError = jest.fn(async () => undefined)
const mockResolveQueryIndexSourceMetadata = jest.fn(() => ({
  table: 'feature_toggles',
  organizationColumn: null,
  tenantColumn: null,
}))
const mockLoadQueryIndexRowScope = jest.fn(async () => ({ kind: 'global' as const }))
const mockResolveQueryIndexRecordScope = jest.fn(() => ({ organizationId: null, tenantId: null }))

jest.mock('../lib/indexer', () => ({
  acquireQueryIndexRefreshLock: jest.fn(async () => undefined),
  requiresQueryIndexRefreshLock: jest.fn(() => true),
  upsertIndexRow: (...args: unknown[]) => mockUpsertIndexRow(...args),
  reindexSearchTokensForRecord: (...args: unknown[]) => mockReindexSearchTokensForRecord(...args),
}))

jest.mock('../lib/subscriber-scope', () => ({
  resolveQueryIndexSourceMetadata: (...args: unknown[]) => mockResolveQueryIndexSourceMetadata(...args),
  loadQueryIndexRowScope: (...args: unknown[]) => mockLoadQueryIndexRowScope(...args),
  resolveQueryIndexRecordScope: (...args: unknown[]) => mockResolveQueryIndexRecordScope(...args),
}))

jest.mock('@open-mercato/shared/lib/indexers/error-log', () => ({
  recordIndexerError: (...args: unknown[]) => mockRecordIndexerError(...args),
}))

import handleUpsertOne from '../subscribers/upsert_one'

function flushFireAndForget() {
  return new Promise<void>((resolve) => setImmediate(resolve))
}

describe('query_index upsert_one global scope', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('writes an explicit global projection without a source scope query', async () => {
    const selectFrom = jest.fn()
    const em = { getKysely: jest.fn(() => ({ selectFrom })) }
    const sourceEm = { fork: jest.fn(() => em) }
    const emitEvent = jest.fn(async () => undefined)
    const ctx = {
      resolve: jest.fn((name: string) => {
        if (name === 'em') return sourceEm
        if (name === 'eventBus') return { emitEvent }
        throw new Error(`Unexpected token: ${name}`)
      }),
    }

    await handleUpsertOne({
      entityType: 'feature_toggles:feature_toggle',
      recordId: 'toggle-1',
      organizationId: null,
      tenantId: null,
      suppressCoverage: true,
    }, ctx)
    await flushFireAndForget()

    expect(mockResolveQueryIndexSourceMetadata).toHaveBeenCalledWith(em, 'feature_toggles:feature_toggle')
    expect(mockLoadQueryIndexRowScope).toHaveBeenCalledWith(em, expect.anything(), 'toggle-1')
    expect(selectFrom).not.toHaveBeenCalled()
    expect(mockUpsertIndexRow).toHaveBeenCalledWith(em, expect.objectContaining({
      entityType: 'feature_toggles:feature_toggle',
      recordId: 'toggle-1',
      organizationId: null,
      tenantId: null,
    }))
    expect(mockRecordIndexerError).not.toHaveBeenCalled()
  })
})

describe('query_index accepted tail lifetime', () => {
  beforeEach(() => { jest.clearAllMocks() })

  it('awaits token rebuild and both search events before settling', async () => {
    let releaseTokens!: () => void
    let tokensStarted!: () => void
    const started = new Promise<void>((resolve) => { tokensStarted = resolve })
    const tokens = new Promise<void>((resolve) => { releaseTokens = resolve })
    let active = true
    let settled = false
    mockReindexSearchTokensForRecord.mockImplementationOnce(async () => {
      tokensStarted()
      await tokens
      expect(active).toBe(true)
    })
    let releaseSearch!: () => void
    const search = new Promise<void>((resolve) => { releaseSearch = resolve })
    const emitted: string[] = []
    const em = {}
    const ctx = { resolve: (name: string) => name === 'em' ? { fork: () => em } : {
      emitEvent: async (event: string) => {
        emitted.push(event)
        await search
        expect(active).toBe(true)
      },
    } }
    const completion = handleUpsertOne({ entityType: 'customers:customer_person', recordId: 'person-1', suppressCoverage: true }, ctx)
      .finally(() => { active = false; settled = true })
    await started
    await flushFireAndForget()
    expect(settled).toBe(false)
    releaseTokens()
    await flushFireAndForget()
    expect(settled).toBe(false)
    releaseSearch()
    await completion
    expect(emitted).toEqual(['query_index.vectorize_one', 'search.index_record'])
    expect(mockRecordIndexerError).not.toHaveBeenCalled()
  })
})
