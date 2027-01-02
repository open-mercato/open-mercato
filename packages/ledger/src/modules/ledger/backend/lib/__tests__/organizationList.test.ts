const apiCallMock = jest.fn()

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
}))

import { loadOrganizationListPage } from '../organizationList'

type Row = { id: string; organizationId: string }

beforeEach(() => apiCallMock.mockReset())

describe('loadOrganizationListPage', () => {
  it('reads every page, keeps the organization rows and counts them only', async () => {
    apiCallMock.mockImplementation(async (url: string) => {
      const page = Number(new URL(url, 'http://x').searchParams.get('page'))
      const items: Row[] = page === 1
        ? [{ id: 'a1', organizationId: 'A' }, { id: 'b1', organizationId: 'B' }, { id: 'a2', organizationId: 'A' }]
        : [{ id: 'b2', organizationId: 'B' }, { id: 'a3', organizationId: 'A' }]
      return { ok: true, status: 200, result: { items, total: 5, totalPages: 2 } }
    })
    const params = new URLSearchParams({ isLocked: 'true' })
    const first = await loadOrganizationListPage<Row>('/api/ledger/fiscal-periods', params, 'A', 1, 2)
    expect(first).toEqual({ ok: true, items: [{ id: 'a1', organizationId: 'A' }, { id: 'a2', organizationId: 'A' }], total: 3, totalPages: 2, totalIsCapped: false })
    expect(apiCallMock.mock.calls.map(([url]) => url)).toEqual([
      '/api/ledger/fiscal-periods?isLocked=true&page=1&pageSize=100',
      '/api/ledger/fiscal-periods?isLocked=true&page=2&pageSize=100',
    ])
    const second = await loadOrganizationListPage<Row>('/api/ledger/fiscal-periods', params, 'A', 2, 2)
    expect(second.items).toEqual([{ id: 'a3', organizationId: 'A' }])
  })

  it('keeps the route paging under all organizations', async () => {
    apiCallMock.mockResolvedValue({ ok: true, status: 200, result: { items: [{ id: 'a1', organizationId: 'A' }, { id: 'b1', organizationId: 'B' }], total: 7, totalPages: 4 } })
    const result = await loadOrganizationListPage<Row>('/api/ledger/account-types', new URLSearchParams(), null, 3, 2)
    expect(result).toEqual({ ok: true, items: [{ id: 'a1', organizationId: 'A' }, { id: 'b1', organizationId: 'B' }], total: 7, totalPages: 4, totalIsCapped: false })
    expect(apiCallMock).toHaveBeenCalledWith('/api/ledger/account-types?page=3&pageSize=2')
  })

  it('reports a failed page as a failed load', async () => {
    apiCallMock.mockResolvedValue({ ok: false, status: 500, result: null })
    await expect(loadOrganizationListPage<Row>('/api/ledger/journal-entries', new URLSearchParams(), 'A', 1, 50)).resolves.toMatchObject({ ok: false, items: [] })
  })
})
