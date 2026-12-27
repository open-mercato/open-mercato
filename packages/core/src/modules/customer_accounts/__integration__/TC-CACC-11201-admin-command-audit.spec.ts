import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createCustomerRoleFixture,
  createCustomerUserFixture,
  deleteCustomerRoleFixture,
  deleteCustomerUserFixture,
} from '@open-mercato/core/helpers/integration/customerAccountsFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = { dependsOnModules: ['customer_accounts', 'audit_logs'] }

test('TC-CACC-11201: each portal user and role admin write records one scoped action without credentials', async ({ request }) => {
  const token = await getAuthToken(request, 'admin')
  const { tenantId, organizationId, userId: actorUserId } = getTokenScope(token)
  let pendingRoleId: string | null = null
  let pendingUserId: string | null = null
  try {
    const role = await createCustomerRoleFixture(request, token)
    pendingRoleId = role.id
    const user = await createCustomerUserFixture(request, token)
    pendingUserId = user.id
    const rolePath = `/api/customer_accounts/admin/roles/${role.id}`
    const userPath = `/api/customer_accounts/admin/users/${user.id}`
    const name = `${role.name} renamed`
    const displayName = `${user.displayName} assigned`

    const renamed = await apiRequest(request, 'PUT', rolePath, { token, data: { name } })
    expect(renamed.status()).toBe(200)
    expect(await readJsonSafe(renamed)).toMatchObject({ ok: true, updatedAt: expect.any(String) })
    const assigned = await apiRequest(request, 'PUT', userPath, { token, data: { displayName, roleIds: [role.id] } })
    expect(assigned.status()).toBe(200)
    expect(await readJsonSafe(assigned)).toMatchObject({ ok: true, updatedAt: expect.any(String) })
    const detail = await apiRequest(request, 'GET', userPath, { token })
    expect(detail.status()).toBe(200)
    expect(await readJsonSafe(detail)).toMatchObject({ displayName, roles: [{ id: role.id, name }] })

    const deletedUser = await apiRequest(request, 'DELETE', userPath, { token })
    expect(deletedUser.status()).toBe(200)
    pendingUserId = null
    expect(await readJsonSafe(deletedUser)).toEqual({ ok: true })
    const deletedRole = await apiRequest(request, 'DELETE', rolePath, { token })
    expect(deletedRole.status()).toBe(200)
    pendingRoleId = null
    expect(await readJsonSafe(deletedRole)).toEqual({ ok: true })

    for (const [resourceKind, resourceId] of [['customer_accounts.user', user.id], ['customer_accounts.role', role.id]]) {
      const audit = await apiRequest(request, 'GET', `/api/audit_logs/audit-logs/actions?resourceId=${resourceId}`, { token })
      expect(audit.status()).toBe(200)
      const body = await readJsonSafe<{ items: Array<{ commandId: string }> }>(audit)
      const entries = body?.items ?? []
      expect(JSON.stringify(entries).includes(user.password), 'audit history must omit the portal password').toBe(false)
      expect(entries.map((entry) => entry.commandId).sort()).toEqual([
        `${resourceKind}.create`, `${resourceKind}.delete`, `${resourceKind}.update`,
      ])
      for (const entry of entries) {
        expect(entry).toMatchObject({ tenantId, organizationId, actorUserId, resourceKind, resourceId, executionState: 'done' })
      }
    }

    const stored = await withClient((client) => client.query(
      `select command_payload is null as payload_omitted from action_logs
       where tenant_id = $1 and organization_id = $2 and resource_id = $3`,
      [tenantId, organizationId, user.id],
    ))
    expect(stored.rows).toEqual(Array(3).fill({ payload_omitted: true }))
  } finally {
    await deleteCustomerUserFixture(request, token, pendingUserId)
    await deleteCustomerRoleFixture(request, token, pendingRoleId)
  }
})
