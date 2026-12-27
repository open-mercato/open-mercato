import { expect, test } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { getTokenContext } from '@open-mercato/core/helpers/integration/generalFixtures'
import { SCHEDULER_JOBS_PATH } from './helpers/scheduler'

type FeatureCatalogItem = {
  id: string
  title: string
  module: string
  dependsOn?: string[]
}

const PASSWORD = 'Qa!2026SchedAcl'
const unique = () => `${Date.now()}-${randomUUID().slice(0, 12)}`

/**
 * TC-SCHED-013: Scheduler ACL feature dependencies forwarded by /api/auth/features
 */
test.describe('TC-SCHED-013: Scheduler ACL feature dependencies', () => {
  test('forwards scheduler dependsOn declarations in /api/auth/features and keeps grants advisory', async ({
    request,
  }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const superToken = await getAuthToken(request, 'superadmin')
    const { organizationId, tenantId } = getTokenContext(adminToken)
    expect(organizationId, 'admin token must carry a concrete organization').toBeTruthy()
    expect(tenantId, 'admin token must carry a concrete tenant').toBeTruthy()

    const catalogRes = await apiRequest(request, 'GET', '/api/auth/features', { token: adminToken })
    expect(catalogRes.status()).toBe(200)
    const catalogBody = (await catalogRes.json()) as { items?: FeatureCatalogItem[] }
    const byId = new Map((catalogBody.items ?? []).map((item) => [item.id, item]))

    const view = byId.get('scheduler.jobs.view')
    const manage = byId.get('scheduler.jobs.manage')
    const trigger = byId.get('scheduler.jobs.trigger')

    expect(view).toBeDefined()
    expect(view?.dependsOn).toBeUndefined()
    expect(manage?.dependsOn).toEqual(['scheduler.jobs.view'])
    expect(trigger?.dependsOn).toEqual(['scheduler.jobs.view'])

    let restrictedRoleId: string | null = null
    let restrictedUserId: string | null = null

    try {
      restrictedRoleId = await createRoleFixture(request, superToken, {
        name: `qa-sched-trigger-only-${unique()}`,
        tenantId,
      })
      await setRoleAclFeatures(request, superToken, {
        roleId: restrictedRoleId,
        features: ['scheduler.jobs.trigger'],
      })
      const restrictedEmail = `qa-sched-trigger-only-${unique()}@acme.com`
      restrictedUserId = await createUserFixture(request, superToken, {
        email: restrictedEmail,
        password: PASSWORD,
        organizationId,
        roles: [restrictedRoleId],
        name: 'QA Scheduler Restricted',
      })
      const restrictedToken = await getAuthToken(request, restrictedEmail, PASSWORD)

      const restrictedCatalogRes = await apiRequest(request, 'GET', '/api/auth/features', {
        token: restrictedToken,
      })
      expect(
        restrictedCatalogRes.status(),
        'auth.acl.manage is required to read /api/auth/features',
      ).toBe(403)

      const restrictedJobsRes = await apiRequest(request, 'GET', SCHEDULER_JOBS_PATH, {
        token: restrictedToken,
      })
      expect(
        restrictedJobsRes.status(),
        'dependsOn is advisory only; scheduler.jobs.trigger must not implicitly grant scheduler.jobs.view',
      ).toBe(403)
    } finally {
      await deleteUserIfExists(request, superToken, restrictedUserId)
      await deleteRoleIfExists(request, superToken, restrictedRoleId)
    }
  })
})
