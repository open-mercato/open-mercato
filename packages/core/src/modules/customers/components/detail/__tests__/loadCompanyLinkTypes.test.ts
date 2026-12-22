/** @jest-environment node */

const mockReadApiResultOrThrow = jest.fn()
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  readApiResultOrThrow: (...args: unknown[]) => mockReadApiResultOrThrow(...args),
}))

import { loadAllCompanyLinkTypes } from '../loadCompanyLinkTypes'

function typeRow(index: number) {
  return { id: `type-${index}`, name: `Type ${index}`, dependencyType: 'equal', organizationId: 'org-1', usageCount: index }
}

beforeEach(() => {
  mockReadApiResultOrThrow.mockReset()
})

describe('loadAllCompanyLinkTypes', () => {
  it('walks every page and keeps the server order', async () => {
    mockReadApiResultOrThrow
      .mockResolvedValueOnce({ items: [typeRow(1), typeRow(2)], totalPages: 2 })
      .mockResolvedValueOnce({ items: [typeRow(3)], totalPages: 2 })

    const types = await loadAllCompanyLinkTypes({ organizationId: 'org-1', errorMessage: 'failed' })

    expect(types.map((type) => type.id)).toEqual(['type-1', 'type-2', 'type-3'])
    expect(mockReadApiResultOrThrow.mock.calls.map((call) => call[0])).toEqual([
      '/api/customers/company-link-types?page=1&pageSize=100&organizationId=org-1',
      '/api/customers/company-link-types?page=2&pageSize=100&organizationId=org-1',
    ])
    expect(mockReadApiResultOrThrow.mock.calls[0][2]).toEqual(expect.objectContaining({ errorMessage: 'failed' }))
  })

  it('sends no organization filter when none is given and stops on a single page', async () => {
    mockReadApiResultOrThrow.mockResolvedValueOnce({ items: [typeRow(1)] })

    const types = await loadAllCompanyLinkTypes({ errorMessage: 'failed' })

    expect(types).toHaveLength(1)
    expect(mockReadApiResultOrThrow).toHaveBeenCalledTimes(1)
    expect(mockReadApiResultOrThrow.mock.calls[0][0]).toBe('/api/customers/company-link-types?page=1&pageSize=100')
  })

  it('stops on an empty page', async () => {
    mockReadApiResultOrThrow.mockResolvedValueOnce({ items: [], totalPages: 5 })
    await expect(loadAllCompanyLinkTypes({ errorMessage: 'failed' })).resolves.toEqual([])
    expect(mockReadApiResultOrThrow).toHaveBeenCalledTimes(1)
  })

  it('keeps the types past page 50 instead of dropping them', async () => {
    mockReadApiResultOrThrow.mockImplementation(async (url: string) => {
      const page = Number(new URL(url, 'http://localhost').searchParams.get('page'))
      return { items: page <= 51 ? [typeRow(page)] : [], totalPages: 51 }
    })
    const types = await loadAllCompanyLinkTypes({ errorMessage: 'failed' })
    expect(types).toHaveLength(51)
    expect(types[50].id).toBe('type-51')
    expect(mockReadApiResultOrThrow).toHaveBeenCalledTimes(51)
  })

  it('propagates a failed page', async () => {
    mockReadApiResultOrThrow.mockRejectedValueOnce(new Error('failed'))
    await expect(loadAllCompanyLinkTypes({ errorMessage: 'failed' })).rejects.toThrow('failed')
  })
})
