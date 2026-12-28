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
import {
  createCompanyFixture,
  createDealFixture,
  createPersonFixture,
  deleteEntityIfExists,
} from '@open-mercato/core/helpers/integration/crmFixtures'
import { getTokenScope } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createInteractionFixture, expectInteractionRecency } from '@open-mercato/core/helpers/integration/interactionFixtures'

const older = '2025-01-02T10:00:00.000Z'
const newer = '2025-01-03T10:00:00.000Z'
const interactions = '/api/customers/interactions'

for (const collection of ['people', 'companies', 'deals'] as const) {
  test(`TC-CRM-7700: ${collection} recency counts only calls readable under the interaction policy`, async ({ request }) => {
    const admin = await getAuthToken(request, 'admin')
    const superadmin = await getAuthToken(request, 'superadmin')
    const { tenantId, organizationId, userId: adminId } = getTokenScope(admin)
    const stamp = randomUUID()
    const email = `recency-${stamp}@example.test`
    const password = `Qa1!${randomUUID()}`
    let roleId: string | null = null
    let userId: string | null = null
    let parentId: string | null = null
    const calls: string[] = []
    try {
      roleId = await createRoleFixture(request, superadmin, { name: `RAF-INTERACTIONS-${stamp}`, tenantId })
      await setRoleAclFeatures(request, superadmin, { roleId, features: ['customers.*'], organizations: [organizationId] })
      userId = await createUserFixture(request, superadmin, { email, password, organizationId, roles: [roleId] })
      const token = await getAuthToken(request, email, password)
      const title = `Recency ${stamp}`
      parentId = collection === 'deals'
        ? await createDealFixture(request, admin, { title })
        : collection === 'companies'
          ? await createCompanyFixture(request, admin, title)
          : await createPersonFixture(request, admin, { firstName: 'Recency', lastName: stamp, displayName: title })
      const call = {
        ...(collection === 'deals' ? { dealId: parentId } : { entityId: parentId }),
        interactionType: 'call', status: 'done',
      }
      const ownCall = await createInteractionFixture(request, token, { ...call, occurredAt: older })
      calls.push(ownCall)
      calls.push(await createInteractionFixture(request, admin, { ...call, occurredAt: newer }))

      await expectInteractionRecency(request, { token: admin }, collection, { [parentId]: newer })
      await expectInteractionRecency(request, { token }, collection, { [parentId]: older }, { repeatList: true })

      const superadminHeaders = { Cookie: `om_selected_tenant=${tenantId}; om_selected_org=${organizationId}` }
      const reassigned = await apiRequest(request, 'PUT', interactions, {
        token: superadmin, headers: superadminHeaders, data: { id: ownCall, authorUserId: adminId },
      })
      expect(reassigned.status()).toBe(200)
      await expectInteractionRecency(request, { token }, collection, { [parentId]: null })

      const unassigned = await apiRequest(request, 'PUT', interactions, {
        token: superadmin, headers: superadminHeaders, data: { id: ownCall, authorUserId: null },
      })
      expect(unassigned.status()).toBe(200)
      await expectInteractionRecency(request, { token }, collection, { [parentId]: older })
    } finally {
      for (const id of calls) await deleteEntityIfExists(request, admin, interactions, id)
      await deleteEntityIfExists(request, admin, `/api/customers/${collection}`, parentId)
      await deleteUserIfExists(request, superadmin, userId)
      await deleteRoleIfExists(request, superadmin, roleId)
    }
  })
}
