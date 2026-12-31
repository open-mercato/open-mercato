import { expect, test } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/modules/core/__integration__/helpers/authFixtures'
import { getTokenScope } from '@open-mercato/core/modules/core/__integration__/helpers/generalFixtures'

type FeatureCatalogItem = {
  id: string
  title: string
  module: string
  dependsOn?: string[]
}

const PASSWORD = 'Qa!2026PgwysAcl'
const unique = () => `${Date.now()}-${randomUUID().slice(0, 12)}`

/**
 * TC-PGWY-028: Payment gateways ACL feature dependencies forwarded by /api/auth/features
 */
test.describe('TC-PGWY-028: Payment gateways ACL feature dependencies', () => {
  test('forwards payment_gateways dependsOn declarations in /api/auth/features and blocks restricted roles', async ({
    request,
  }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const superToken = await getAuthToken(request, 'superadmin')
    const { organizationId, tenantId } = getTokenScope(adminToken)
    expect(organizationId, 'admin token must carry a concrete organization').toBeTruthy()
    expect(tenantId, 'admin token must carry a concrete tenant').toBeTruthy()

    const catalogRes = await apiRequest(request, 'GET', '/api/auth/features', { token: adminToken })
    expect(catalogRes.status()).toBe(200)
    const catalogBody = (await catalogRes.json()) as { items?: FeatureCatalogItem[] }
    const byId = new Map((catalogBody.items ?? []).map((item) => [item.id, item]))

    const view = byId.get('payment_gateways.view')
    const manage = byId.get('payment_gateways.manage')
    const capture = byId.get('payment_gateways.capture')
    const refund = byId.get('payment_gateways.refund')

    expect(view).toBeDefined()
    expect(view?.dependsOn).toBeUndefined()
    expect(manage?.dependsOn).toEqual(['payment_gateways.view'])
    expect(capture?.dependsOn).toEqual(['payment_gateways.view'])
    expect(refund?.dependsOn).toEqual(['payment_gateways.view'])

    let restrictedRoleId: string | null = null
    let restrictedUserId: string | null = null

    try {
      restrictedRoleId = await createRoleFixture(request, superToken, {
        name: `qa-pgwy-no-acl-${unique()}`,
        tenantId,
      })
      await setRoleAclFeatures(request, superToken, {
        roleId: restrictedRoleId,
        features: ['payment_gateways.view'],
      })
      const restrictedEmail = `qa-pgwy-no-acl-${unique()}@acme.com`
      restrictedUserId = await createUserFixture(request, superToken, {
        email: restrictedEmail,
        password: PASSWORD,
        organizationId,
        roles: [restrictedRoleId],
        name: 'QA PGWY Restricted Catalog',
      })
      const restrictedToken = await getAuthToken(request, restrictedEmail, PASSWORD)

      const restrictedRes = await apiRequest(request, 'GET', '/api/auth/features', {
        token: restrictedToken,
      })
      expect(restrictedRes.status(), 'auth.acl.manage is required to read /api/auth/features').toBe(403)
    } finally {
      await deleteUserIfExists(request, superToken, restrictedUserId)
      await deleteRoleIfExists(request, superToken, restrictedRoleId)
    }
  })
})
