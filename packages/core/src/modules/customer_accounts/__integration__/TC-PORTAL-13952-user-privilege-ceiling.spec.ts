import { expect, test } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { getTokenContext } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  createCustomerCompanyFixture,
  createCustomerRoleFixture,
  createCustomerUserFixture,
  deleteCustomerCompanyFixture,
  deleteCustomerRoleFixture,
  deleteCustomerUserFixture,
  portalCookieHeaders,
  portalLogin,
} from '@open-mercato/core/helpers/integration/customerAccountsFixtures'

test.describe('TC-PORTAL-13952: Portal user manager cannot delete or replace roles of a higher-privileged colleague', () => {
  test('returns 403 when deleting or replacing roles of a colleague with extra permissions, while allowing same-or-lower colleagues and Portal Admin', async ({
    request,
  }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const { tenantId } = getTokenContext(adminToken)

    let companyId: string | null = null
    let managerRoleId: string | null = null
    let strongerRoleId: string | null = null
    let weakerRoleId: string | null = null
    let portalAdminRoleId: string | null = null
    let managerUserId: string | null = null
    let strongerUserId: string | null = null
    let weakerUserId: string | null = null
    let portalAdminUserId: string | null = null

    try {
      companyId = await createCustomerCompanyFixture(request, adminToken)

      const managerRole = await createCustomerRoleFixture(request, adminToken, {
        customerAssignable: true,
        features: [
          'portal.users.view',
          'portal.users.manage',
          'portal.users.roles.manage',
          'portal.orders.view',
        ],
      })
      managerRoleId = managerRole.id

      const strongerRole = await createCustomerRoleFixture(request, adminToken, {
        customerAssignable: true,
        features: ['portal.orders.view', 'portal.orders.create'],
      })
      strongerRoleId = strongerRole.id

      const weakerRole = await createCustomerRoleFixture(request, adminToken, {
        customerAssignable: true,
        features: ['portal.orders.view'],
      })
      weakerRoleId = weakerRole.id

      const portalAdminRole = await createCustomerRoleFixture(request, adminToken, {
        customerAssignable: false,
        isPortalAdmin: true,
        features: ['portal.*'],
      })
      portalAdminRoleId = portalAdminRole.id

      const manager = await createCustomerUserFixture(request, adminToken, {
        customerEntityId: companyId,
        roleIds: [managerRole.id],
      })
      managerUserId = manager.id

      const strongerColleague = await createCustomerUserFixture(request, adminToken, {
        customerEntityId: companyId,
        roleIds: [strongerRole.id],
      })
      strongerUserId = strongerColleague.id

      const weakerColleague = await createCustomerUserFixture(request, adminToken, {
        customerEntityId: companyId,
        roleIds: [weakerRole.id],
      })
      weakerUserId = weakerColleague.id

      const portalAdmin = await createCustomerUserFixture(request, adminToken, {
        customerEntityId: companyId,
        roleIds: [portalAdminRole.id],
      })
      portalAdminUserId = portalAdmin.id

      const managerSession = await portalLogin(request, {
        email: manager.email,
        password: manager.password,
        tenantId,
      })

      // 1. Control: assigning the stronger role to another colleague is refused with 403
      const assignStrongerRes = await request.put(
        `/api/customer_accounts/portal/users/${weakerColleague.id}/roles`,
        {
          headers: portalCookieHeaders(managerSession, { 'Content-Type': 'application/json' }),
          data: { roleIds: [strongerRole.id] },
        },
      )
      expect(assignStrongerRes.status()).toBe(403)

      // 2. Regression: deleting the stronger colleague is refused with 403
      const deleteStrongerRes = await request.delete(
        `/api/customer_accounts/portal/users/${strongerColleague.id}`,
        {
          headers: portalCookieHeaders(managerSession),
        },
      )
      expect(deleteStrongerRes.status()).toBe(403)

      // 3. Regression: replacing the stronger colleague's role with a weaker role is refused with 403
      const downgradeStrongerRes = await request.put(
        `/api/customer_accounts/portal/users/${strongerColleague.id}/roles`,
        {
          headers: portalCookieHeaders(managerSession, { 'Content-Type': 'application/json' }),
          data: { roleIds: [weakerRole.id] },
        },
      )
      expect(downgradeStrongerRes.status()).toBe(403)

      // 4. Positive controls: manager can still update roles of and delete a colleague within their ceiling
      const updateWeakerRes = await request.put(
        `/api/customer_accounts/portal/users/${weakerColleague.id}/roles`,
        {
          headers: portalCookieHeaders(managerSession, { 'Content-Type': 'application/json' }),
          data: { roleIds: [weakerRole.id] },
        },
      )
      expect(updateWeakerRes.status()).toBe(200)

      const deleteWeakerRes = await request.delete(
        `/api/customer_accounts/portal/users/${weakerColleague.id}`,
        {
          headers: portalCookieHeaders(managerSession),
        },
      )
      expect(deleteWeakerRes.status()).toBe(200)
      weakerUserId = null

      // 5. Positive control: Portal Admin can still update roles of and delete the stronger colleague
      const portalAdminSession = await portalLogin(request, {
        email: portalAdmin.email,
        password: portalAdmin.password,
        tenantId,
      })

      const adminDowngradeRes = await request.put(
        `/api/customer_accounts/portal/users/${strongerColleague.id}/roles`,
        {
          headers: portalCookieHeaders(portalAdminSession, { 'Content-Type': 'application/json' }),
          data: { roleIds: [weakerRole.id] },
        },
      )
      expect(adminDowngradeRes.status()).toBe(200)

      const adminDeleteRes = await request.delete(
        `/api/customer_accounts/portal/users/${strongerColleague.id}`,
        {
          headers: portalCookieHeaders(portalAdminSession),
        },
      )
      expect(adminDeleteRes.status()).toBe(200)
      strongerUserId = null
    } finally {
      await deleteCustomerUserFixture(request, adminToken, weakerUserId)
      await deleteCustomerUserFixture(request, adminToken, strongerUserId)
      await deleteCustomerUserFixture(request, adminToken, managerUserId)
      await deleteCustomerUserFixture(request, adminToken, portalAdminUserId)
      await deleteCustomerRoleFixture(request, adminToken, weakerRoleId)
      await deleteCustomerRoleFixture(request, adminToken, strongerRoleId)
      await deleteCustomerRoleFixture(request, adminToken, managerRoleId)
      await deleteCustomerRoleFixture(request, adminToken, portalAdminRoleId)
      await deleteCustomerCompanyFixture(request, adminToken, companyId)
    }
  })
})
