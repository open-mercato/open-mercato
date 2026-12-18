/**
 * @jest-environment jsdom
 */
import { readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { createCompanyLinkAdapter } from '../companyAdapter'

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  readApiResultOrThrow: jest.fn(),
}))

const mockReadApiResultOrThrow = readApiResultOrThrow as jest.Mock

const baseOptions = {
  dialogTitle: 'Link company',
  searchPlaceholder: 'Search companies',
  searchEmptyHint: 'No companies',
  selectedEmptyHint: 'No selection',
  confirmButtonLabel: 'Link company',
}

const ORG_A = 'a1111111-1111-4111-8111-111111111111'
const ORG_B = 'b2222222-2222-4222-8222-222222222222'

beforeEach(() => {
  mockReadApiResultOrThrow.mockReset()
  mockReadApiResultOrThrow.mockResolvedValue({
    items: [
      { id: 'company-1', display_name: 'Acme', organization_id: ORG_A },
      { id: 'company-2', display_name: 'Globex', organization_id: ORG_B },
      { id: 'company-3', displayName: 'Initech', organizationId: ORG_A },
    ],
    totalPages: 1,
    total: 3,
  })
})

describe('createCompanyLinkAdapter organization scope', () => {
  it('asks the server for companies of the given organization', async () => {
    const adapter = createCompanyLinkAdapter({ ...baseOptions, organizationId: ORG_A })
    await adapter.searchPage!('acme', 1)
    const url = new URL(mockReadApiResultOrThrow.mock.calls[0][0], 'http://localhost')
    expect(url.pathname).toBe('/api/customers/companies')
    expect(url.searchParams.get('exactOrganizationId')).toBe(ORG_A)
    expect(url.searchParams.get('search')).toBe('acme')
  })

  it('leaves the organization to the caller scope when none is given', async () => {
    const adapter = createCompanyLinkAdapter({ ...baseOptions })
    const result = await adapter.searchPage!('', 1)
    const url = new URL(mockReadApiResultOrThrow.mock.calls[0][0], 'http://localhost')
    expect(url.searchParams.has('exactOrganizationId')).toBe(false)
    expect(result.items.map((item) => item.id)).toEqual(['company-1', 'company-2', 'company-3'])
  })
})
