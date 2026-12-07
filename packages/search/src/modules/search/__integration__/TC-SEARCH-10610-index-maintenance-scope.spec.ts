import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { getTokenContext } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = { dependsOnModules: ['search'] }

test('TC-SEARCH-10610: an organization-scoped maintenance role cannot recreate the tenant index', async ({ request }) => {
  const operator = await getAuthToken(request, 'admin')
  const { tenantId, organizationId } = getTokenContext(operator)
  const roleName = `qa-index-maintenance-${randomUUID()}`
  const email = `${roleName}@example.test`
  const password = `QaIndexMaintenance!${randomUUID()}`
  let roleId: string | null = null
  let userId: string | null = null
  try {
    roleId = await createRoleFixture(request, operator, { name: roleName, tenantId })
    await setRoleAclFeatures(request, operator, {
      roleId,
      features: ['search.reindex'],
      organizations: [organizationId],
    })
    userId = await createUserFixture(request, operator, {
      email, password, name: roleName, roles: [roleName], organizationId,
    })
    const token = await getAuthToken(request, email, password)
    const result = await apiRequest(request, 'POST', '/api/search/reindex', {
      token,
      data: { action: 'recreate' },
    })
    expect(result.status()).toBe(403)
  } finally {
    await deleteUserIfExists(request, operator, userId)
    await deleteRoleIfExists(request, operator, roleId)
  }
})
