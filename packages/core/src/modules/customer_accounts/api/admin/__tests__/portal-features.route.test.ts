/** @jest-environment node */
import { GET, metadata } from '@open-mercato/core/modules/customer_accounts/api/admin/portal-features'

jest.mock('@open-mercato/shared/lib/modules/registry', () => ({
  getModules: jest.fn(),
}))

import { getModules } from '@open-mercato/shared/lib/modules/registry'

const mockGetModules = getModules as jest.Mock

describe('GET /api/customer_accounts/admin/portal-features', () => {
  it('is guarded by customer_accounts.roles.manage', () => {
    expect(metadata.GET).toEqual({ requireAuth: true, requireFeatures: ['customer_accounts.roles.manage'] })
  })

  it('returns the portal features declared by the enabled modules', async () => {
    mockGetModules.mockReturnValue([
      {
        id: 'staff',
        features: [{ id: 'staff.timesheets.view', title: 'View timesheets', module: 'staff' }],
        setup: { defaultCustomerRoleFeatures: { buyer: ['portal.time_reports.view'] } },
      },
      {
        id: 'warranty_claims',
        features: [{ id: 'portal.warranty_claims.view', title: 'View warranty claims in the portal', module: 'warranty_claims' }],
      },
    ])

    const response = await GET()

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      items: [
        { id: 'portal.time_reports.view', title: 'portal.time_reports.view', module: 'staff' },
        { id: 'portal.warranty_claims.view', title: 'View warranty claims in the portal', module: 'warranty_claims' },
      ],
    })
  })
})
