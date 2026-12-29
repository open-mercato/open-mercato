import { collectPaginatedPages } from '../pagination'

describe('collectPaginatedPages (CRUD-09 / CRUD-12)', () => {
  function makeFixtureFetcher(totalRows: number, options: {
    countCap?: number
    serverPageSizeClamp?: number
    failOnPage?: number
  } = {}) {
    const rows = Array.from({ length: totalRows }, (_, i) => ({ id: `row-${i + 1}`, index: i + 1 }))
    const countCap = options.countCap ?? 10_000
    const clamp = options.serverPageSizeClamp ?? 100
    return async (page: number, requestedPageSize = 100) => {
      if (options.failOnPage === page) {
        throw new Error(`page ${page} unreadable`)
      }
      const effectivePageSize = Math.min(requestedPageSize, clamp)
      const items = rows.slice((page - 1) * effectivePageSize, page * effectivePageSize)
      const capped = countCap > 0 && rows.length > countCap
      const reportedTotal = capped ? countCap : rows.length
      return {
        items,
        pageSize: effectivePageSize,
        totalPages: Math.ceil(reportedTotal / effectivePageSize),
        totalIsCapped: capped,
      }
    }
  }

  for (const countCap of [0, 100, 10_000]) {
    for (const totalRows of [99, 100, 101, 200]) {
      it(`loads all ${totalRows} rows completely when countCap=${countCap}`, async () => {
        const fetch = makeFixtureFetcher(totalRows, { countCap })
        const collected = await collectPaginatedPages((page) => fetch(page, 100), {
          pageSize: 100,
          maxPages: 10,
        })
        expect(collected.items).toHaveLength(totalRows)
        expect(collected.complete).toBe(true)
        expect(collected.truncated).toBe(false)
      })
    }
  }

  it('reports incomplete/truncated when reaching maxPages on a capped full page', async () => {
    const fetch = makeFixtureFetcher(200, { countCap: 100 })
    const collected = await collectPaginatedPages((page) => fetch(page, 100), {
      pageSize: 100,
      maxPages: 2,
    })
    expect(collected.items).toHaveLength(200)
    expect(collected.complete).toBe(false)
    expect(collected.truncated).toBe(true)
  })

  it('follows server-clamped pageSize when caller asked for 200 and server returned 100', async () => {
    const fetch = makeFixtureFetcher(101, { countCap: 10_000, serverPageSizeClamp: 100 })
    const collected = await collectPaginatedPages((page) => fetch(page, 200), {
      pageSize: 200,
      maxPages: 5,
    })
    expect(collected.items).toHaveLength(101)
    expect(collected.complete).toBe(true)
    expect(collected.truncated).toBe(false)
  })

  it('propagates failure when a later page is unreadable instead of treating partial set as complete', async () => {
    const fetch = makeFixtureFetcher(101, { countCap: 100, failOnPage: 2 })
    await expect(
      collectPaginatedPages((page) => fetch(page, 100), { pageSize: 100, maxPages: 5 }),
    ).rejects.toThrow('page 2 unreadable')
  })
})
