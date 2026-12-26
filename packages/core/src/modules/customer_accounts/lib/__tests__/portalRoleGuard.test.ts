/** @jest-environment node */

import { hasPortalCallerPrivilegeCeilingOverTarget } from '@open-mercato/core/modules/customer_accounts/lib/portalRoleGuard'

describe('hasPortalCallerPrivilegeCeilingOverTarget (#13952)', () => {
  it('always allows Portal Admin callers', () => {
    expect(
      hasPortalCallerPrivilegeCeilingOverTarget(
        { isPortalAdmin: true, features: [] },
        { isPortalAdmin: true, features: ['portal.*'] },
      ),
    ).toBe(true)
  })

  it('denies non-Portal-Admin callers targeting a Portal Admin', () => {
    expect(
      hasPortalCallerPrivilegeCeilingOverTarget(
        { isPortalAdmin: false, features: ['portal.*'] },
        { isPortalAdmin: true, features: [] },
      ),
    ).toBe(false)
  })

  it('allows targeting a user with no features', () => {
    expect(
      hasPortalCallerPrivilegeCeilingOverTarget(
        { isPortalAdmin: false, features: ['portal.users.manage'] },
        { isPortalAdmin: false, features: [] },
      ),
    ).toBe(true)
  })

  it('allows when caller features cover all target features directly or via wildcards', () => {
    expect(
      hasPortalCallerPrivilegeCeilingOverTarget(
        { isPortalAdmin: false, features: ['portal.users.manage', 'portal.orders.*'] },
        { isPortalAdmin: false, features: ['portal.orders.view', 'portal.orders.create'] },
      ),
    ).toBe(true)
  })

  it('denies when target holds a feature the caller lacks', () => {
    expect(
      hasPortalCallerPrivilegeCeilingOverTarget(
        { isPortalAdmin: false, features: ['portal.users.manage', 'portal.orders.view'] },
        { isPortalAdmin: false, features: ['portal.orders.view', 'portal.quotes.manage'] },
      ),
    ).toBe(false)
  })

  it('denies when target holds a wildcard feature the caller only holds concretely', () => {
    expect(
      hasPortalCallerPrivilegeCeilingOverTarget(
        { isPortalAdmin: false, features: ['portal.users.manage', 'portal.orders.view'] },
        { isPortalAdmin: false, features: ['portal.orders.*'] },
      ),
    ).toBe(false)
  })
})
