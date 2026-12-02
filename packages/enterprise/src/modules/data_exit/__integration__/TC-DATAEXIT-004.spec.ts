import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { deleteRoleIfExists, deleteUserIfExists } from '@open-mercato/core/helpers/integration/authFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { cancelIfActive, createRun, firstOrganization, futureIso, setRoleFeatures } from './helpers/dataExit'

/**
 * TC-DATAEXIT-004: plain (decrypted) mode requires data_exit.export_plain.
 */
test.describe('TC-DATAEXIT-004: plain mode needs export_plain', () => {
  test.describe.configure({ timeout: 120_000 })

  test('an organization exporter without export_plain is refused plain mode but may export encrypted', async ({ request }) => {
    const superToken = await getAuthToken(request, 'superadmin')
    const organization = await firstOrganization(request, superToken)
    const roleName = `qa-data-exit-${Date.now()}`
    const email = `${roleName}@example.com`
    const password = 'StrongSecret123!'
    let roleId: string | null = null
    let userId: string | null = null
    let runId: string | null = null
    let userToken: string | null = null
    try {
      const role = await apiRequest(request, 'POST', '/api/auth/roles', { token: superToken, data: { name: roleName, tenantId: organization.tenantId } })
      expect(role.ok()).toBeTruthy()
      roleId = (await readJsonSafe<{ id?: string }>(role))?.id ?? null
      expect(roleId).toBeTruthy()
      await setRoleFeatures(request, superToken, roleId as string, ['data_exit.view', 'data_exit.export_organization'])
      const user = await apiRequest(request, 'POST', '/api/auth/users', {
        token: superToken,
        data: { email, password, organizationId: organization.id, roles: [roleName] },
      })
      expect(user.ok()).toBeTruthy()
      userId = (await readJsonSafe<{ id?: string }>(user))?.id ?? null
      userToken = await getAuthToken(request, email, password)

      const plain = await createRun(request, userToken, { organizationId: organization.id, mode: 'plain', scheduledFor: futureIso() })
      expect(plain.status).toBe(403)
      expect(plain.body?.code).toBe('plain_forbidden')

      const tenantScope = await createRun(request, userToken, { mode: 'encrypted', scheduledFor: futureIso() })
      expect(tenantScope.status).toBe(403)

      const encrypted = await createRun(request, userToken, { organizationId: organization.id, mode: 'encrypted', scheduledFor: futureIso() })
      expect(encrypted.status).toBe(202)
      expect(encrypted.body?.status).toBe('scheduled')
      runId = encrypted.body?.runId ?? null
    } finally {
      await cancelIfActive(request, superToken, runId)
      if (userId) await deleteUserIfExists(request, superToken, userId)
      if (roleId) await deleteRoleIfExists(request, superToken, roleId)
    }
  })
})
