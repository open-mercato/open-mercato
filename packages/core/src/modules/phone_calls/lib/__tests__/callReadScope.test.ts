import { resolveReadableOrganizationIds } from '@open-mercato/core/modules/phone_calls/lib/callReadScope'

const auth = { sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-home' }

describe('resolveReadableOrganizationIds', () => {
  it('uses the resolved filter ids when the scope narrows the view', () => {
    expect(resolveReadableOrganizationIds(
      { selectedId: 'org-a', filterIds: ['org-a', 'org-b', 'org-a'], allowedIds: ['org-a', 'org-b'], tenantId: 'tenant-1' },
      auth,
    )).toEqual(['org-a', 'org-b'])
  })

  it('denies everything for an explicitly empty scope', () => {
    expect(resolveReadableOrganizationIds(
      { selectedId: null, filterIds: [], allowedIds: [], tenantId: 'tenant-1' },
      auth,
    )).toEqual([])
  })

  it('leaves the organization unconstrained only for an unrestricted all-organizations view', () => {
    expect(resolveReadableOrganizationIds(
      { selectedId: null, filterIds: null, allowedIds: null, tenantId: 'tenant-1' },
      auth,
    )).toBeNull()
  })

  it('falls back to the selected organization for a restricted scope without filter ids', () => {
    expect(resolveReadableOrganizationIds(
      { selectedId: 'org-a', filterIds: null, allowedIds: ['org-a'], tenantId: 'tenant-1' },
      auth,
    )).toEqual(['org-a'])
  })

  it('falls back to the home organization when no scope could be resolved', () => {
    expect(resolveReadableOrganizationIds(null, auth)).toEqual(['org-home'])
  })
})
