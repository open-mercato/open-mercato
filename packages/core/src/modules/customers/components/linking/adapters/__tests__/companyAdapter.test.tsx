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

const ORG_A = 'org-a'
const ORG_B = 'org-b'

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
  it('offers only companies from the given organization', async () => {
    const adapter = createCompanyLinkAdapter({ ...baseOptions, organizationId: ORG_A })
    const result = await adapter.searchPage!('', 1)
    expect(result.items.map((item) => item.id)).toEqual(['company-1', 'company-3'])
  })

  it('offers every company when no organization is given', async () => {
    const adapter = createCompanyLinkAdapter({ ...baseOptions })
    const result = await adapter.searchPage!('', 1)
    expect(result.items.map((item) => item.id)).toEqual(['company-1', 'company-2', 'company-3'])
  })
})
