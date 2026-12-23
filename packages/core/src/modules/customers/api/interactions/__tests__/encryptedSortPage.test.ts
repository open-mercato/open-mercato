import { matchesDecryptedActor, matchesDecryptedSearch, resolveEncryptedSearchMaxRows, resolveEncryptedSortPage } from '../encryptedSortPage'

const namesById: Record<string, string> = {
  '1': 'cipher-a', '2': 'cipher-b', '3': 'cipher-c', '4': 'cipher-d', '5': 'cipher-e',
}
const plaintextById: Record<string, string> = {
  '1': 'Alice', '2': 'Bob', '3': 'Charlie', '4': 'Dave', '5': 'Eve',
}

function makeCandidates() {
  return [
    { id: '3', title: namesById['3'] },
    { id: '1', title: namesById['1'] },
    { id: '5', title: namesById['5'] },
    { id: '2', title: namesById['2'] },
    { id: '4', title: namesById['4'] },
  ]
}

async function decryptRow<T extends { id: string }>(row: T): Promise<T> {
  return { ...row, title: plaintextById[row.id] }
}

describe('resolveEncryptedSortPage', () => {
  test('keeps the candidate order when SQL already sorted, and pages over the matching rows only', async () => {
    const first = await resolveEncryptedSortPage({
      candidates: makeCandidates(),
      decryptRow,
      sortField: null,
      sortDir: 'desc',
      cursorId: null,
      limit: 1,
      matches: (row) => matchesDecryptedSearch(row, 'E'),
    })
    expect(first).toEqual({ pageIds: ['3'], hasMore: true })

    const second = await resolveEncryptedSortPage({
      candidates: makeCandidates(),
      decryptRow,
      sortField: null,
      sortDir: 'desc',
      cursorId: '3',
      limit: 1,
      matches: (row) => matchesDecryptedSearch(row, 'E'),
    })
    expect(second.pageIds).toEqual(['1'])
  })

  test('sorts by decrypted plaintext, not ciphertext, on page 1', async () => {
    const { pageIds, hasMore } = await resolveEncryptedSortPage({
      candidates: makeCandidates(),
      decryptRow,
      sortField: 'title',
      sortDir: 'asc',
      cursorId: null,
      limit: 2,
    })
    // Alphabetical by plaintext: Alice(1), Bob(2), Charlie(3), Dave(4), Eve(5)
    expect(pageIds).toEqual(['1', '2'])
    expect(hasMore).toBe(true)
  })

  test('resumes correctly at the tail page via cursorId', async () => {
    const { pageIds, hasMore } = await resolveEncryptedSortPage({
      candidates: makeCandidates(),
      decryptRow,
      sortField: 'title',
      sortDir: 'asc',
      cursorId: '4', // after Dave -> only Eve left
      limit: 2,
    })
    expect(pageIds).toEqual(['5'])
    expect(hasMore).toBe(false)
  })

  test('walks every page without skipping or duplicating rows', async () => {
    const seen: string[] = []
    let cursorId: string | null = null
    for (let i = 0; i < 10; i++) {
      const { pageIds, hasMore } = await resolveEncryptedSortPage({
        candidates: makeCandidates(),
        decryptRow,
        sortField: 'title',
        sortDir: 'asc',
        cursorId,
        limit: 2,
      })
      seen.push(...pageIds)
      if (!hasMore) break
      cursorId = pageIds[pageIds.length - 1]
    }
    expect(seen).toEqual(['1', '2', '3', '4', '5'])
  })

  test('respects descending sort direction', async () => {
    const { pageIds } = await resolveEncryptedSortPage({
      candidates: makeCandidates(),
      decryptRow,
      sortField: 'title',
      sortDir: 'desc',
      cursorId: null,
      limit: 2,
    })
    expect(pageIds).toEqual(['5', '4']) // Eve, Dave
  })

  test('falls back to page 1 when the cursor id is not found among candidates', async () => {
    const { pageIds } = await resolveEncryptedSortPage({
      candidates: makeCandidates(),
      decryptRow,
      sortField: 'title',
      sortDir: 'asc',
      cursorId: 'does-not-exist',
      limit: 2,
    })
    expect(pageIds).toEqual(['1', '2'])
  })

  test('never decrypts more than 8 candidates concurrently', async () => {
    const candidates = Array.from({ length: 20 }, (_, i) => ({ id: String(i), title: `cipher-${i}` }))
    let inFlight = 0
    let maxInFlight = 0
    await resolveEncryptedSortPage({
      candidates,
      decryptRow: async (row) => {
        inFlight += 1
        maxInFlight = Math.max(maxInFlight, inFlight)
        await new Promise((resolve) => setTimeout(resolve, 1))
        inFlight -= 1
        return { ...row, title: `plain-${row.id}` }
      },
      sortField: 'title',
      sortDir: 'asc',
      cursorId: null,
      limit: 5,
    })
    expect(maxInFlight).toBeLessThanOrEqual(8)
  })

  test('returns no ids and hasMore=false for an empty candidate set', async () => {
    const { pageIds, hasMore } = await resolveEncryptedSortPage({
      candidates: [],
      decryptRow,
      sortField: 'title',
      sortDir: 'asc',
      cursorId: null,
      limit: 2,
    })
    expect(pageIds).toEqual([])
    expect(hasMore).toBe(false)
  })
})

describe('matchesDecryptedSearch', () => {
  test('matches title or body, ignoring case, and treats the term literally', () => {
    expect(matchesDecryptedSearch({ title: 'Renewal CALL', body: null }, 'renewal')).toBe(true)
    expect(matchesDecryptedSearch({ title: null, body: 'discussed 50%_off' }, '50%_off')).toBe(true)
    expect(matchesDecryptedSearch({ title: 'Renewal', body: 'call' }, 'r%l')).toBe(false)
    expect(matchesDecryptedSearch({ title: null, body: null }, 'a')).toBe(false)
  })
})

describe('resolveEncryptedSearchMaxRows', () => {
  afterEach(() => {
    delete process.env.OM_ENCRYPTED_SEARCH_MAX_ROWS
  })

  test('is bounded by default and honours a valid override', () => {
    expect(resolveEncryptedSearchMaxRows()).toBe(5000)
    process.env.OM_ENCRYPTED_SEARCH_MAX_ROWS = '250'
    expect(resolveEncryptedSearchMaxRows()).toBe(250)
    process.env.OM_ENCRYPTED_SEARCH_MAX_ROWS = 'nonsense'
    expect(resolveEncryptedSearchMaxRows()).toBe(5000)
  })
})

test('matches internal participants in decrypted JSON text and decoded JSONB', () => {
  const participants = [{ userId: 'ACTOR' }]
  expect(matchesDecryptedActor({ participants: JSON.stringify(participants) }, 'actor')).toBe(true)
  expect(matchesDecryptedActor({ participants }, 'actor')).toBe(true)
  expect(matchesDecryptedActor({ participants: '[invalid' }, 'actor')).toBe(false)
  expect(matchesDecryptedActor({ participants: '[{"email":"actor"}]' }, 'actor')).toBe(false)
})
