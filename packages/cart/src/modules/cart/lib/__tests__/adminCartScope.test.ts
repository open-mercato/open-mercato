/** @jest-environment node */
import { organizationIdsFromCartScope } from '../adminCartScope'

describe('organizationIdsFromCartScope', () => {
  it('falls back to the caller organization without a scope, or is unrestricted without either', () => {
    expect(organizationIdsFromCartScope(null, 'org-1')).toEqual(['org-1'])
    expect(organizationIdsFromCartScope(null, null)).toBeNull()
  })

  it('is unrestricted for a scope with no filter and no allowed list', () => {
    expect(organizationIdsFromCartScope({ selectedId: null, filterIds: null, allowedIds: null, tenantId: 't' }, null)).toBeNull()
  })

  it('returns the deduplicated filter ids', () => {
    expect(organizationIdsFromCartScope({ selectedId: null, filterIds: ['org-1', 'org-2', 'org-1', ''], allowedIds: null, tenantId: 't' }, 'org-9')).toEqual(['org-1', 'org-2'])
  })

  it('answers nothing visible for an explicitly empty filter outside the allowed list', () => {
    expect(organizationIdsFromCartScope({ selectedId: null, filterIds: [], allowedIds: ['org-2'], tenantId: 't' }, 'org-1')).toEqual([])
    expect(organizationIdsFromCartScope({ selectedId: null, filterIds: [], allowedIds: null, tenantId: 't' }, null)).toEqual([])
    expect(organizationIdsFromCartScope({ selectedId: null, filterIds: [], allowedIds: ['org-1'], tenantId: 't' }, 'org-1')).toEqual(['org-1'])
  })
})
