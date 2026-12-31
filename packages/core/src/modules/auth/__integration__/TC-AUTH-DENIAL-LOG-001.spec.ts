import { randomUUID } from 'node:crypto'
import { expect, test, request as playwrightRequest } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { expectId, getTokenContext } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  isolatedAppInstanceUnavailableReason,
  startIsolatedAppInstance,
  type IsolatedAppInstance,
} from '@open-mercato/core/helpers/integration/appInstance'

export const integrationMeta = { dependsOnModules: ['customers'] }

const EXPECTED_DIAGNOSTIC_KEYS = [
  'hostname',
  'level',
  'method',
  'msg',
  'name',
  'organizationId',
  'path',
  'pid',
  'requiredFeatures',
  'tenantId',
  'time',
  'userId',
]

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

  test('minimizes denial diagnostics for missing grants, org-scoped denials, and rejected org selections', async ({ request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    const adminToken = await getAuthToken(request, 'admin')
    const adminContext = getTokenContext(adminToken)
    const tenantId = expectId(adminContext.tenantId, 'Admin token should include tenantId')
    const homeOrgId = expectId(adminContext.organizationId, 'Admin token should include organizationId')
    const suffix = randomUUID().slice(0, 8)
    const email = `qa-denial-log-${suffix}@acme.com`
    const password = `QaPass!${suffix}`

    let secondAllowedOrgId: string | null = null
    let outsideOrgId: string | null = null
    let peopleRoleId: string | null = null
    let companiesRoleId: string | null = null
    let userId: string | null = null
    const isolatedRequest = await playwrightRequest.newContext()

    try {
      if (!instance) throw new Error('[internal] isolated denial-log app is unavailable')

      secondAllowedOrgId = await createOrganizationFixture(request, superadminToken, {
        tenantId,
        name: `Denial log allowed secondary ${suffix}`,
      })
      outsideOrgId = await createOrganizationFixture(request, superadminToken, {
        tenantId,
        name: `Denial log outside ${suffix}`,
      })
      peopleRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa-denial-people-${suffix}`,
        tenantId,
      })
      companiesRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa-denial-companies-${suffix}`,
        tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: peopleRoleId,
        features: ['customers.people.view'],
        organizations: [homeOrgId],
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: companiesRoleId,
        features: ['customers.companies.view'],
        organizations: [secondAllowedOrgId],
      })
      userId = await createUserFixture(request, superadminToken, {
        email,
        password,
        organizationId: homeOrgId,
        roles: [peopleRoleId, companiesRoleId],
        name: `QA Denial Log ${suffix}`,
      })
      const actorToken = await getAuthToken(request, email, password)

      // 1. Allowed request in homeOrgId succeeds.
      const allowed = await isolatedRequest.get(`${instance.baseUrl}/api/customers/people?pageSize=1`, {
        headers: { Authorization: `Bearer ${actorToken}`, Cookie: `om_selected_org=${homeOrgId}` },
      })
      expect(allowed.status()).toBe(200)
      output = ''

      // 2. Missing grant in homeOrgId: dispatcher returns 403 and emits one minimized debug record.
      const missingGrant = await isolatedRequest.get(`${instance.baseUrl}/api/customers/companies`, {
        headers: { Authorization: `Bearer ${actorToken}`, Cookie: `om_selected_org=${homeOrgId}` },
      })
      expect(missingGrant.status()).toBe(403)
      expect(await missingGrant.json()).toMatchObject({ error: 'Forbidden', requiredFeatures: ['customers.companies.view'] })
      await expect.poll(() => denialRecords(output, userId!).length).toBe(1)
      const [missingGrantDiagnostic] = denialRecords(output, userId)
      expect(missingGrantDiagnostic).toMatchObject({
        level: 20,
        path: '/api/customers/companies',
        method: 'GET',
        userId,
        tenantId,
        organizationId: homeOrgId,
        requiredFeatures: ['customers.companies.view'],
      })
      expect(Object.keys(missingGrantDiagnostic).sort((left, right) => left.localeCompare(right))).toEqual(EXPECTED_DIAGNOSTIC_KEYS)

      // 3. Organization-scoped feature denial in secondAllowedOrgId (allowed org, but feature only granted in homeOrgId):
      // dispatcher returns 403 and emits a second minimized debug record scoped to secondAllowedOrgId.
      const wrongOrgGrant = await isolatedRequest.get(`${instance.baseUrl}/api/customers/people`, {
        headers: { Authorization: `Bearer ${actorToken}`, Cookie: `om_selected_org=${secondAllowedOrgId}` },
      })
      expect(wrongOrgGrant.status()).toBe(403)
      expect(await wrongOrgGrant.json()).toMatchObject({ error: 'Forbidden', requiredFeatures: ['customers.people.view'] })
      await expect.poll(() => denialRecords(output, userId!).length).toBe(2)
      const [, wrongOrgDiagnostic] = denialRecords(output, userId)
      expect(wrongOrgDiagnostic).toMatchObject({
        level: 20,
        path: '/api/customers/people',
        method: 'GET',
        userId,
        tenantId,
        organizationId: secondAllowedOrgId,
        requiredFeatures: ['customers.people.view'],
      })
      expect(Object.keys(wrongOrgDiagnostic).sort((left, right) => left.localeCompare(right))).toEqual(EXPECTED_DIAGNOSTIC_KEYS)

      // 4. Default OSS CRUD refusal for a rejected organization cookie (outside allowed organizations):
      // returns 422 organization_selection_invalid without emitting extra dispatcher denial logs or ACL details.
      const rejectedSelection = await isolatedRequest.get(`${instance.baseUrl}/api/customers/people`, {
        headers: { Authorization: `Bearer ${actorToken}`, Cookie: `om_selected_org=${outsideOrgId}` },
      })
      expect(rejectedSelection.status()).toBe(422)
      expect(await rejectedSelection.json()).toMatchObject({ code: 'organization_selection_invalid' })
      expect(denialRecords(output, userId)).toHaveLength(2)

      expect(output).not.toContain('grantedFeatures')
      expect(output).not.toContain('grantedFeatureCount')
      expect(output).not.toContain('allowedOrganizations')
      expect(output).not.toContain('selectedOrganizationId')
    } finally {
      await isolatedRequest.dispose()
      await deleteUserIfExists(request, superadminToken, userId)
      await deleteRoleIfExists(request, superadminToken, companiesRoleId)
      await deleteRoleIfExists(request, superadminToken, peopleRoleId)
      await deleteOrganizationIfExists(request, superadminToken, outsideOrgId)
      await deleteOrganizationIfExists(request, superadminToken, secondAllowedOrgId)
    }
  })
})
