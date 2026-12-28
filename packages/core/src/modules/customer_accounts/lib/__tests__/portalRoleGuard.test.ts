/** @jest-environment node */

import {
  hasPortalCallerPrivilegeCeilingOverTarget,
  isPortalAdminRoleSlug,
} from '@open-mercato/core/modules/customer_accounts/lib/portalRoleGuard'

describe('isPortalAdminRoleSlug (#13952)', () => {
  it('matches portal_admin and org-scoped portal_admin:<orgId> slugs', () => {
    const orgId = '22222222-2222-4222-8222-222222222222'
    expect(isPortalAdminRoleSlug({ slug: 'portal_admin', organizationId: orgId })).toBe(true)
    expect(isPortalAdminRoleSlug({ slug: `portal_admin:${orgId}`, organizationId: orgId })).toBe(true)
    expect(isPortalAdminRoleSlug({ slug: 'buyer', organizationId: orgId })).toBe(false)
    expect(isPortalAdminRoleSlug({ slug: `portal_admin:other-org`, organizationId: orgId })).toBe(false)
  })
})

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

  it('allows targeting a user with no features or only whitespace entries', () => {
    expect(
      hasPortalCallerPrivilegeCeilingOverTarget(
        { isPortalAdmin: false, features: ['portal.users.manage'] },
        { isPortalAdmin: false, features: ['', '   '] },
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
    expect(
      hasPortalCallerPrivilegeCeilingOverTarget(
        { isPortalAdmin: false, features: ['portal.*'] },
        { isPortalAdmin: false, features: ['portal.orders.*'] },
      ),
    ).toBe(true)
  })

  it('denies when target holds a feature or broader wildcard the caller lacks', () => {
    expect(
      hasPortalCallerPrivilegeCeilingOverTarget(
        { isPortalAdmin: false, features: ['portal.users.manage', 'portal.orders.view'] },
        { isPortalAdmin: false, features: ['portal.orders.view', 'portal.quotes.manage'] },
      ),
    ).toBe(false)
    expect(
      hasPortalCallerPrivilegeCeilingOverTarget(
        { isPortalAdmin: false, features: ['portal.users.manage', 'portal.orders.view'] },
        { isPortalAdmin: false, features: ['portal.orders.*'] },
      ),
    ).toBe(false)
    expect(
      hasPortalCallerPrivilegeCeilingOverTarget(
        { isPortalAdmin: false, features: ['portal.orders.*'] },
        { isPortalAdmin: false, features: ['portal.*'] },
      ),
    ).toBe(false)
  })

  it('handles global wildcard "*" and custom portal features fail-closed', () => {
    expect(
      hasPortalCallerPrivilegeCeilingOverTarget(
        { isPortalAdmin: false, features: ['*'] },
        { isPortalAdmin: false, features: ['*'] },
      ),
    ).toBe(true)
    expect(
      hasPortalCallerPrivilegeCeilingOverTarget(
        { isPortalAdmin: false, features: ['portal.*'] },
        { isPortalAdmin: false, features: ['*'] },
      ),
    ).toBe(false)
    expect(
      hasPortalCallerPrivilegeCeilingOverTarget(
        { isPortalAdmin: false, features: ['portal.users.manage', 'portal.orders.view'] },
        { isPortalAdmin: false, features: ['portal.orders.view', 'portal.invoices.pay'] },
      ),
    ).toBe(false)
  })
})
