import currencyCli from '../cli'
import { RateFetchingService } from '../services/rateFetchingService'

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({ resolve: () => ({}), dispose: async () => undefined }),
}))

const command = currencyCli.find((entry) => entry.command === 'fetch-rates')!
const scope = ['--tenant', 'tenant', '--org', 'org']

beforeEach(() => {
  jest.spyOn(console, 'log').mockImplementation(() => undefined)
  jest.spyOn(RateFetchingService.prototype, 'fetchRatesForDate')
    .mockResolvedValue({ byProvider: {}, totalFetched: 0, errors: [] })
})
afterEach(() => { jest.restoreAllMocks() })

it.each([
  ['2026-03-28', '2026-03-31', ['2026-03-28', '2026-03-29', '2026-03-30', '2026-03-31']],
  ['2026-10-24', '2026-10-27', ['2026-10-24', '2026-10-25', '2026-10-26', '2026-10-27']],
] as const)('fetches each UTC day once starting %s', async (start, end, expected) => {
  await command.run([...scope, '--from', start, '--to', end])
  const calls = jest.mocked(RateFetchingService.prototype.fetchRatesForDate).mock.calls
  expect(calls.map(([date]) => date.toISOString().slice(0, 10))).toEqual(expected)
  expect(calls[0][2]?.providers).toBeUndefined()
})

it('passes explicit provider names unchanged', async () => {
  await command.run([...scope, '--date', '2024-02-29', '--provider', 'NBP, nbp_average'])
  expect(RateFetchingService.prototype.fetchRatesForDate).toHaveBeenCalledWith(
    new Date('2024-02-29'), { tenantId: 'tenant', organizationId: 'org' }, { providers: ['NBP', 'nbp_average'] },
  )
})

it.each([
  ['--date', '2026-02-29'],
  ['--from', '2024-02-29'],
  ['--to', '2024-02-29'],
  ['--from', '2026-03-31', '--to', '2026-03-28'],
  ['--from', '2026-01-01', '--to', '2026-02-01', '--date', '2026-01-15'],
])('rejects invalid dates and ranges before fetching (%s %s)', async (...args) => {
  await expect(command.run([...scope, ...args])).rejects.toThrow()
  expect(RateFetchingService.prototype.fetchRatesForDate).not.toHaveBeenCalled()
})
