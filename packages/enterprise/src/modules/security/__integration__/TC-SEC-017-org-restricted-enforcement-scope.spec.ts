import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest } from '@open-mercato/core/helpers/integration/api'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createSuperadminApiToken, loginViaApi } from './helpers/securityFixtures'

test('TC-SEC-017: an organization-restricted security admin cannot write tenant-wide MFA enforcement', async ({ request }) => {
  const adminToken = await createSuperadminApiToken(request)
  const { tenantId } = getTokenContext(adminToken)
  const stamp = randomUUID()
  const roleName = `qa-sec-org-admin-${stamp}`
  const email = `${roleName}@example.com`
  const password = `Qa1!${stamp}`
  let organizationId: string | null = null
  let roleId: string | null = null
  let userId: string | null = null
  let policyId: string | null = null

  try {
    organizationId = await createOrganizationFixture(request, adminToken, { name: roleName, tenantId })
    roleId = await createRoleFixture(request, adminToken, { name: roleName, tenantId })
    await setRoleAclFeatures(request, adminToken, {
      roleId,
      features: ['security.admin.manage'],
      organizations: [organizationId],
    })
    userId = await createUserFixture(request, adminToken, { email, password, organizationId, roles: [roleName] })
    const session = await loginViaApi(request, email, password)

    const tenantWrite = await apiRequest(request, 'POST', '/api/security/enforcement', {
      token: session.token,
      data: { scope: 'tenant', tenantId, isEnforced: false },
    })
    expect(tenantWrite.status()).toBe(403)

    const ownOrganizationWrite = await apiRequest(request, 'POST', '/api/security/enforcement', {
      token: session.token,
      data: { scope: 'organisation', tenantId, organizationId, isEnforced: false },
    })
    expect(ownOrganizationWrite.status()).toBe(201)
    policyId = (await readJsonSafe<{ id: string }>(ownOrganizationWrite))?.id ?? null
    expect(policyId).toBeTruthy()

    const promoteToTenant = await apiRequest(request, 'PUT', `/api/security/enforcement/${policyId}`, {
      token: session.token,
      data: { scope: 'tenant', tenantId },
    })
    expect(promoteToTenant.status()).toBe(403)
  } finally {
    const failures: string[] = []
    const removeFixture = async (path: string, data?: unknown) => {
      try {
        const response = await apiRequest(request, 'DELETE', path, { token: adminToken, ...(data ? { data } : {}) })
        if (response.status() !== 200) failures.push(`${path}: HTTP ${response.status()}`)
      } catch {
        failures.push(`${path}: request failed`)
      }
    }
    if (policyId) await removeFixture(`/api/security/enforcement/${policyId}`)
    if (userId) await removeFixture(`/api/auth/users?id=${userId}`)
    if (roleId) await removeFixture(`/api/auth/roles?id=${roleId}`)
    if (organizationId) await removeFixture('/api/directory/organizations', { id: organizationId })
    expect(failures, 'All enforcement scope fixtures must be removed').toEqual([])
  }
})
