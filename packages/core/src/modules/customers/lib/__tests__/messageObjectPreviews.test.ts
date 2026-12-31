/** @jest-environment node */

const mockCanRead = jest.fn()
const mockProjectRecord = jest.fn()
const mockFindOneWithDecryption = jest.fn()

jest.mock('@open-mercato/shared/lib/access/route', () => ({
  createRecordReadGuard: jest.fn(() => ({
    canRead: (...args: unknown[]) => mockCanRead(...args),
    projectRecord: (...args: unknown[]) => mockProjectRecord(...args),
  })),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    t: (key: string) => key,
  }),
}))

import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { loadAuthorizedCustomerDealPreview } from '../messageObjectPreviews'

const TENANT = '10000000-0000-4000-8000-000000000001'
const ORG = '20000000-0000-4000-8000-000000000001'
const USER = '30000000-0000-4000-8000-000000000001'
const DEAL = '40000000-0000-4000-8000-000000000001'

const container = {
  resolve: jest.fn((name: string) => (name === 'em' ? {} : undefined)),
} as unknown as AppContainer

describe('loadAuthorizedCustomerDealPreview', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('returns null without loading the deal when record access denies read', async () => {
    mockCanRead.mockResolvedValue(false)
    const preview = await loadAuthorizedCustomerDealPreview(DEAL, {
      userId: USER,
      tenantId: TENANT,
      organizationId: ORG,
      grantedFeatures: ['customers.deals.view'],
      container,
    })
    expect(preview).toBeNull()
    expect(mockCanRead).toHaveBeenCalledWith('customers:customer_deal', DEAL)
    expect(mockFindOneWithDecryption).not.toHaveBeenCalled()
  })

  it('applies field projection (masked and hidden fields) to readable deal previews', async () => {
    mockCanRead.mockResolvedValue(true)
    mockFindOneWithDecryption.mockResolvedValue({
      id: DEAL,
      organizationId: ORG,
      title: 'Enterprise Renewal',
      valueAmount: '50000.00',
      valueCurrency: 'USD',
      probability: 80,
      status: 'open',
    })
    mockProjectRecord.mockResolvedValue({
      id: DEAL,
      organizationId: ORG,
      title: 'Enterprise Renewal',
      valueAmount: '••••',
      valueCurrency: 'USD',
      status: 'open',
    })

    const preview = await loadAuthorizedCustomerDealPreview(DEAL, {
      userId: USER,
      tenantId: TENANT,
      organizationId: ORG,
      grantedFeatures: ['customers.deals.view'],
      container,
    })

    expect(mockProjectRecord).toHaveBeenCalledWith('customers:customer_deal', expect.objectContaining({
      id: DEAL,
      valueAmount: '50000.00',
      probability: 80,
    }))
    expect(preview).toEqual({
      title: 'Enterprise Renewal',
      subtitle: '••••',
      status: 'open',
      statusColor: 'amber',
      metadata: {
        'customers.deals.detail.fields.value': '••••',
      },
    })
  })
})
