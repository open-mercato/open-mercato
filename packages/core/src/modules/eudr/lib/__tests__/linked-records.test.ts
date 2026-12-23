import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { loadLinkedRecords, loadStatementEvidence } from '../linked-records'

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({ apiCall: jest.fn() }))
const call = apiCall as jest.Mock
beforeEach(() => call.mockReset())

it('keeps the incomplete submission on page two in the evidence used by the map and table', async () => {
  const items = Array.from({ length: 100 }, (_, id) => ({ id, completenessScore: 100 }))
  const last = { id: 100, completenessScore: 40, plotIds: ['last-plot'] }
  call.mockResolvedValueOnce({ ok: true, result: { items, totalPages: 2 } })
    .mockResolvedValueOnce({ ok: true, result: { items: [last], totalPages: 2 } })
  expect(await loadStatementEvidence('dds')).toEqual([...items, last])
  expect(call.mock.calls[1][0]).toContain('statementId=dds&sortField=id&sortDir=asc&page=2')
})

it('counts all locally loaded rows even when the API caps its page count', async () => {
  const items = Array.from({ length: 100 }, (_, id) => ({ id }))
  call.mockResolvedValueOnce({ ok: true, result: { items, totalPages: 1, totalIsCapped: true } })
    .mockResolvedValueOnce({ ok: true, result: { items: [{ id: 100 }], totalPages: 1, totalIsCapped: true } })
  expect(await loadStatementEvidence('dds')).toHaveLength(101)
  expect(call).toHaveBeenCalledTimes(2)
})

it.each(['plots', 'product-mappings'] as const)('loads 200 distinct %s in bounded batches', async (path) => {
  const ids = Array.from({ length: 200 }, (_, id) => String(id))
  call.mockImplementation(async (url: string) => ({
    ok: true, result: { items: new URL(url, 'http://localhost').searchParams.get('ids')?.split(',') },
  }))
  expect(await loadLinkedRecords(path, [...ids, ids[0]])).toEqual(ids)
  expect(call).toHaveBeenCalledTimes(2)
})

it('does not present a partial map as a complete result after a failed batch', async () => {
  call.mockResolvedValueOnce({ ok: true, result: { items: [] } }).mockResolvedValueOnce({ ok: false })
  await expect(loadLinkedRecords('plots', Array.from({ length: 101 }, (_, i) => String(i)))).rejects.toThrow()
})
