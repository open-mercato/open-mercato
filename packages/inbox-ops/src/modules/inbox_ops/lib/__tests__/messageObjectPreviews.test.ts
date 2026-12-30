/** @jest-environment node */

const mockFindOneWithDecryption = jest.fn()
const mockCreateRequestContainer = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => mockCreateRequestContainer(...args),
}))

import { loadInboxEmailPreview } from '../messageObjectPreviews'

beforeEach(() => {
  mockFindOneWithDecryption.mockReset()
  mockCreateRequestContainer.mockReset()
  mockCreateRequestContainer.mockResolvedValue({
    resolve: jest.fn(() => ({})),
  })
})

describe('loadInboxEmailPreview', () => {
  it('shows the external email address alongside a forged display name in preview subtitle', async () => {
    mockFindOneWithDecryption.mockResolvedValue({
      id: 'email-1',
      subject: 'Invoice inquiry',
      forwardedByName: 'Admin User',
      forwardedByAddress: 'attacker@evil.example',
      status: 'processed',
    })

    const preview = await loadInboxEmailPreview('email-1', {
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    })

    expect(preview).toEqual({
      title: 'Invoice inquiry',
      subtitle: 'Admin User <attacker@evil.example>',
      status: 'processed',
      statusColor: 'green',
      metadata: { from: 'attacker@evil.example' },
    })
  })

  it('shows the external email address directly when no display name is set', async () => {
    mockFindOneWithDecryption.mockResolvedValue({
      id: 'email-2',
      subject: 'Quote request',
      forwardedByName: null,
      forwardedByAddress: 'buyer@external.example',
      status: 'needs_review',
    })

    const preview = await loadInboxEmailPreview('email-2', {
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    })

    expect(preview).toEqual({
      title: 'Quote request',
      subtitle: 'buyer@external.example',
      status: 'needs_review',
      statusColor: 'amber',
      metadata: { from: 'buyer@external.example' },
    })
  })

  it('reuses a provided EntityManager and projects only preview fields', async () => {
    const providedEm = { tag: 'provided-em' } as never
    mockFindOneWithDecryption.mockResolvedValue({
      id: 'email-3',
      subject: 'Order update',
      forwardedByName: 'Vendor Rep',
      forwardedByAddress: 'rep@vendor.example',
      status: 'processed',
    })

    const preview = await loadInboxEmailPreview(
      'email-3',
      { tenantId: 'tenant-1', organizationId: 'org-1' },
      providedEm,
    )

    expect(mockCreateRequestContainer).not.toHaveBeenCalled()
    expect(mockFindOneWithDecryption).toHaveBeenCalledWith(
      providedEm,
      expect.anything(),
      { id: 'email-3', tenantId: 'tenant-1', organizationId: 'org-1', deletedAt: null },
      { fields: ['id', 'subject', 'forwardedByName', 'forwardedByAddress', 'status'] },
      { tenantId: 'tenant-1', organizationId: 'org-1' },
    )
    expect(preview.subtitle).toBe('Vendor Rep <rep@vendor.example>')
  })
})
