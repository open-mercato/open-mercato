import { expect, test } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import {
  apiRequest,
  getAuthToken,
  withCredentialIsolatedRequest,
} from '@open-mercato/core/helpers/integration/api'
import { getTokenContext } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'

export const integrationMeta = {
  dependsOnModules: ['customers'],
}

test.describe('TC-DASH-13872: Dashboard widget explicit organizationId feature-scope check (#13872)', () => {
  test('denies ?organizationId=orgA on customer dashboard widgets when widget features are only granted in org B', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'superadmin')
    const { tenantId } = getTokenContext(adminToken)
    expect(tenantId).toBeTruthy()
    const stamp = randomUUID().slice(0, 8)
    const cleanups: Array<() => Promise<unknown>> = []

    try {
      const orgA = await createOrganizationFixture(request, adminToken, { tenantId: tenantId as string, name: `QA 13872 DashA ${stamp}` })
      cleanups.push(() => deleteOrganizationIfExists(request, adminToken, orgA))
      const orgB = await createOrganizationFixture(request, adminToken, { tenantId: tenantId as string, name: `QA 13872 DashB ${stamp}` })
      cleanups.push(() => deleteOrganizationIfExists(request, adminToken, orgB))

      const broadRoleId = await createRoleFixture(request, adminToken, { tenantId: tenantId as string, name: `qa-13872-dash-broad-${stamp}` })
      cleanups.push(() => deleteRoleIfExists(request, adminToken, broadRoleId))
      await setRoleAclFeatures(request, adminToken, {
        roleId: broadRoleId,
        features: ['dashboards.view'],
        organizations: null,
      })

      const widgetsBRoleId = await createRoleFixture(request, adminToken, { tenantId: tenantId as string, name: `qa-13872-dash-b-${stamp}` })
      cleanups.push(() => deleteRoleIfExists(request, adminToken, widgetsBRoleId))
      await setRoleAclFeatures(request, adminToken, {
        roleId: widgetsBRoleId,
        features: [
          'dashboards.view',
          'customers.widgets.new-customers',
          'customers.widgets.new-deals',
          'customers.widgets.next-interactions',
          'customers.widgets.todos',
        ],
        organizations: [orgB],
      })

      const actorEmail = `qa-13872-dashactor-${stamp}@example.test`
      const actorPass = `DashActor1!${randomUUID()}`
      const actorId = await createUserFixture(request, adminToken, {
        email: actorEmail,
        password: actorPass,
        organizationId: orgB,
        roles: [broadRoleId, widgetsBRoleId],
        name: 'Scoped Dashboard Actor',
      })
      cleanups.push(() => deleteUserIfExists(request, adminToken, actorId))

      const actorToken = await getAuthToken(request, actorEmail, actorPass)

      await withCredentialIsolatedRequest(async (iso) => {
        const orgBHeaders = { cookie: `om_selected_org=${orgB}` }

        for (const widgetPath of [
          `/api/customers/dashboard/widgets/new-customers?organizationId=${orgA}`,
          `/api/customers/dashboard/widgets/new-deals?organizationId=${orgA}`,
          `/api/customers/dashboard/widgets/next-interactions?organizationId=${orgA}`,
          `/api/customers/dashboard/widgets/customer-todos?organizationId=${orgA}`,
        ]) {
          const deniedRes = await apiRequest(iso, 'GET', widgetPath, {
            token: actorToken,
            headers: orgBHeaders,
          })
          expect(deniedRes.status(), `${widgetPath} should deny org A override`).toBe(403)
        }

        // Positive controls: all four widgets succeed when targeting org B.
        for (const widgetPath of [
          `/api/customers/dashboard/widgets/new-customers?organizationId=${orgB}`,
          `/api/customers/dashboard/widgets/new-deals?organizationId=${orgB}`,
          `/api/customers/dashboard/widgets/next-interactions?organizationId=${orgB}`,
          `/api/customers/dashboard/widgets/customer-todos?organizationId=${orgB}`,
        ]) {
          const allowedRes = await apiRequest(iso, 'GET', widgetPath, {
            token: actorToken,
            headers: orgBHeaders,
          })
          expect(allowedRes.status(), `${widgetPath} should allow org B`).toBe(200)
        }
      })
    } finally {
      for (const cleanup of cleanups.reverse()) await cleanup()
    }
  })
})
