import { expect, test, request as playwrightRequest } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { ORGANIZATION_OUTSIDE_SCOPE_CODE } from '@open-mercato/shared/lib/access/effectiveOrganization'
import { createOrganizationFixture, deleteOrganizationIfExists } from '@open-mercato/core/helpers/integration/authFixtures'
import { createMinimalRoleUser } from '@open-mercato/core/helpers/integration/scopedActorFixtures'
import {
  isolatedAppInstanceUnavailableReason,
  startIsolatedAppInstance,
  type IsolatedAppInstance,
} from '@open-mercato/core/helpers/integration/appInstance'

export const integrationMeta = { dependsOnModules: ['customers'] }

function denialRecords(output: string, userId: string): Record<string, unknown>[] {
  return output.split('\n').flatMap((line) => {
    try {
      const value: unknown = JSON.parse(line)
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        const record = value as Record<string, unknown>
        if (record.msg === 'Forbidden - missing required features' && record.userId === userId) return [record]
      }
    } catch {
      return []
    }
    return []
  })
}

const unavailable = isolatedAppInstanceUnavailableReason()

test.describe('TC-AUTH-DENIAL-LOG-001: persisted authorization denial diagnostics', () => {
  test.skip(unavailable !== null, unavailable ?? '')
  let instance: IsolatedAppInstance | null = null
  let output = ''

  test.beforeAll(async () => {
    instance = await startIsolatedAppInstance({
      env: { OM_LOG_LEVEL: 'debug', OM_LOG_PRETTY: 'false' },
      onOutput: (chunk) => { output = (output + chunk).slice(-1_000_000) },
    })
  })

  test.afterAll(async () => {
    await instance?.stop()
  })

  test('keeps persisted missing-grant and wrong-organization requests forbidden without logging ACL contents', async ({ request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    const actor = await createMinimalRoleUser(request, {
      features: ['customers.people.view'],
      label: 'denial-log',
    })
    let outsideOrgId: string | null = null
    const isolatedRequest = await playwrightRequest.newContext()

    try {
      if (!instance) throw new Error('[internal] isolated denial-log app is unavailable')
      outsideOrgId = await createOrganizationFixture(request, superadminToken, {
        tenantId: actor.tenantId,
        name: `Denial log outside ${actor.userId}`,
      })
      const allowed = await isolatedRequest.get(`${instance.baseUrl}/api/customers/people?pageSize=1`, {
        headers: { Authorization: `Bearer ${actor.token}`, Cookie: `om_selected_org=${actor.homeOrgId}` },
      })
      expect(allowed.status()).toBe(200)
      output = ''
      const missingGrant = await isolatedRequest.get(`${instance.baseUrl}/api/customers/companies`, {
        headers: { Authorization: `Bearer ${actor.token}`, Cookie: `om_selected_org=${actor.homeOrgId}` },
      })
      expect(missingGrant.status()).toBe(403)
      expect(await missingGrant.json()).toMatchObject({ error: 'Forbidden', requiredFeatures: ['customers.companies.view'] })
      await expect.poll(() => denialRecords(output, actor.userId).length).toBe(1)
      const [diagnostic] = denialRecords(output, actor.userId)
      expect(diagnostic).toMatchObject({
        level: 20,
        path: '/api/customers/companies',
        method: 'GET',
        userId: actor.userId,
        tenantId: actor.tenantId,
        organizationId: actor.homeOrgId,
        requiredFeatures: ['customers.companies.view'],
      })
      expect(Object.keys(diagnostic).sort()).toEqual([
        'hostname', 'level', 'method', 'msg', 'name', 'organizationId', 'path', 'pid', 'requiredFeatures', 'tenantId', 'time', 'userId',
      ].sort())
      const outsideScope = await isolatedRequest.get(`${instance.baseUrl}/api/customers/people`, {
        headers: { Authorization: `Bearer ${actor.token}`, Cookie: `om_selected_org=${outsideOrgId}` },
      })
      expect(outsideScope.status()).toBe(403)
      expect(await outsideScope.json()).toMatchObject({ code: ORGANIZATION_OUTSIDE_SCOPE_CODE })
      expect(denialRecords(output, actor.userId)).toHaveLength(1)
      expect(output).not.toContain('grantedFeatures')
      expect(output).not.toContain('allowedOrganizations')
      expect(output).not.toContain('selectedOrganizationId')
    } finally {
      await isolatedRequest.dispose()
      await deleteOrganizationIfExists(request, superadminToken, outsideOrgId)
      await actor.cleanup()
    }
  })
})
