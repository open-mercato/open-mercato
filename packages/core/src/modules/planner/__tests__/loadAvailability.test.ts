import { loadAvailability } from '../components/loadAvailability'
import { apiCallOrThrow } from '@open-mercato/ui/backend/utils/apiCall'

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({ apiCallOrThrow: jest.fn() }))

const load = () => loadAvailability('member', 'member-1', 'Incomplete schedule')
const api = apiCallOrThrow as jest.Mock

afterEach(() => api.mockReset())

it('only resolves after all pages of a schedule are loaded', async () => {
  const first = Array.from({ length: 100 }, (_, id) => ({ id: String(id) }))
  api.mockResolvedValueOnce({ result: { items: first, total: 101, totalPages: 2 } })
    .mockResolvedValueOnce({ result: { items: [{ id: 'last' }], total: 101, totalPages: 2 } })
  expect(await load()).toEqual([...first, { id: 'last' }])
  expect(api.mock.calls[1][0]).toContain('page=2')
})

it('rejects partial, repeated and failed page loads', async () => {
  api.mockResolvedValueOnce({ result: { items: [{ id: 'one' }], totalPages: 2 } })
    .mockRejectedValueOnce(new Error('Unavailable'))
  await expect(load()).rejects.toThrow('Unavailable')
  api.mockResolvedValue({ result: { items: [{ id: 'one' }], totalPages: 2 } })
  await expect(load()).rejects.toThrow('Incomplete schedule')
  api.mockResolvedValue({ result: { items: [], totalPages: 1, total: 3 } })
  await expect(load()).rejects.toThrow('Incomplete schedule')
})
