const apiCallMock = jest.fn()

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
}))

import {
  loadFiscalPeriodOptions,
  loadLedgerAccountGroupOptions,
  loadLedgerAccountOptions,
  loadLedgerAccountTypeOptions,
} from '../optionLoaders'

function answer(items: unknown[]) {
  apiCallMock.mockResolvedValue({ ok: true, status: 200, result: { items } })
}

beforeEach(() => apiCallMock.mockReset())

describe('ledger option loaders and the organization', () => {
  it('offers account types of the given organization only, reading the largest page', async () => {
    answer([
      { id: 'ta', number: '101', name: 'Kasa', organizationId: 'A' },
      { id: 'tb', number: '101', name: 'Kasa', organizationId: 'B' },
    ])
    await expect(loadLedgerAccountTypeOptions(undefined, { organizationId: 'A' })).resolves.toEqual([{ value: 'ta', label: 'Kasa (101)' }])
    expect(apiCallMock.mock.calls[0][0]).toContain('pageSize=100')
  })

  it('keeps every organization when none is given', async () => {
    answer([
      { id: 'ta', number: '101', name: 'Kasa', organizationId: 'A' },
      { id: 'tb', number: '101', name: 'Kasa', organizationId: 'B' },
    ])
    await expect(loadLedgerAccountTypeOptions()).resolves.toHaveLength(2)
    expect(apiCallMock.mock.calls[0][0]).toContain('pageSize=50')
  })

  it('offers account groups of the given organization only', async () => {
    answer([
      { id: 'ga', code: '1', name: 'Aktywa trwałe', organizationId: 'A' },
      { id: 'gb', code: '1', name: 'Aktywa trwałe', organizationId: 'B' },
    ])
    await expect(loadLedgerAccountGroupOptions(undefined, { organizationId: 'B' })).resolves.toEqual([{ value: 'gb', label: '1 — Aktywa trwałe' }])
  })

  it('offers accounts and fiscal periods of the given organization only', async () => {
    answer([
      { id: 'aa', number: '101-1', description: 'Kasa', organizationId: 'A' },
      { id: 'ab', number: '101-1', description: 'Kasa', organizationId: 'B' },
    ])
    await expect(loadLedgerAccountOptions(undefined, { organizationId: 'A' })).resolves.toEqual([{ value: 'aa', label: '101-1 — Kasa' }])
    answer([
      { id: 'pa', startDate: '2026-01-01', endDate: '2026-01-31', organizationId: 'A' },
      { id: 'pb', startDate: '2026-01-01', endDate: '2026-01-31', organizationId: 'B' },
    ])
    await expect(loadFiscalPeriodOptions(undefined, { organizationId: 'A' })).resolves.toEqual([{ value: 'pa', label: '2026-01-01 → 2026-01-31' }])
  })
})
