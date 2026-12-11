import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { getTokenScope } from '@open-mercato/core/helpers/integration/generalFixtures'

/**
 * TC-AGENT-ACC-017: the instigator audit chain is self-only without `audit_logs.view_tenant`
 * (issue #10599).
 *
 * The default `employee` role holds `agent_orchestrator.identity.read` but only
 * `audit_logs.view_self`, so it may read its own chain and must be refused another user's.
 * The admin role holds `audit_logs.view_tenant` and keeps reading any user's chain.
 */
const byInstigatorPath = (userId: string) => `/api/agent_orchestrator/audit/by-instigator/${userId}?limit=5`

test.describe('TC-AGENT-ACC-017: by-instigator audit chain requires view_tenant for other users', () => {
  test('employee reads only its own chain; admin reads any chain', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const employeeToken = await getAuthToken(request, 'employee')
    const { userId: adminUserId } = getTokenScope(adminToken)
    const { userId: employeeUserId } = getTokenScope(employeeToken)

    const employeeSelf = await apiRequest(request, 'GET', byInstigatorPath(employeeUserId), { token: employeeToken })
    expect(employeeSelf.status()).toBe(200)

    const employeeOther = await apiRequest(request, 'GET', byInstigatorPath(adminUserId), { token: employeeToken })
    expect(employeeOther.status()).toBe(403)

    const adminOther = await apiRequest(request, 'GET', byInstigatorPath(employeeUserId), { token: adminToken })
    expect(adminOther.status()).toBe(200)
  })
})
