import { expect, test } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import {
  apiRequest,
  getAuthToken,
  withCredentialIsolatedRequest,
} from '@open-mercato/core/helpers/integration/api'
import { getTokenContext } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'

test.describe('TC-ENT-13872: Selected-organization feature scope on entities records (#13872)', () => {
  test('denies POST/PUT/DELETE on /api/entities/records when selected org lacks entities.records.manage despite a broad role', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'superadmin')
    const { tenantId } = getTokenContext(adminToken)
    expect(tenantId).toBeTruthy()
    const stamp = randomUUID().slice(0, 8)
    const cleanups: Array<() => Promise<unknown>> = []

    try {
      const orgA = await createOrganizationFixture(request, adminToken, { tenantId: tenantId as string, name: `QA 13872 EntA ${stamp}` })
      cleanups.push(() => deleteOrganizationIfExists(request, adminToken, orgA))
      const orgB = await createOrganizationFixture(request, adminToken, { tenantId: tenantId as string, name: `QA 13872 EntB ${stamp}` })
      cleanups.push(() => deleteOrganizationIfExists(request, adminToken, orgB))

      const broadRoleId = await createRoleFixture(request, adminToken, { tenantId: tenantId as string, name: `qa-13872-ent-broad-${stamp}` })
      cleanups.push(() => deleteRoleIfExists(request, adminToken, broadRoleId))
      await setRoleAclFeatures(request, adminToken, {
        roleId: broadRoleId,
        features: ['directory.organizations.view'],
        organizations: null,
      })

      const entitiesBRoleId = await createRoleFixture(request, adminToken, { tenantId: tenantId as string, name: `qa-13872-ent-b-${stamp}` })
      cleanups.push(() => deleteRoleIfExists(request, adminToken, entitiesBRoleId))
      await setRoleAclFeatures(request, adminToken, {
        roleId: entitiesBRoleId,
        features: ['entities.records.view', 'entities.records.manage'],
        organizations: [orgB],
      })

      const actorEmail = `qa-13872-entactor-${stamp}@example.test`
      const actorPass = `EntActor1!${randomUUID()}`
      const actorId = await createUserFixture(request, adminToken, {
        email: actorEmail,
        password: actorPass,
        organizationId: orgB,
        roles: [broadRoleId, entitiesBRoleId],
        name: 'Scoped Entities Actor',
      })
      cleanups.push(() => deleteUserIfExists(request, adminToken, actorId))

      const actorToken = await getAuthToken(request, actorEmail, actorPass)
      const recordId = randomUUID()
      const entityId = `user:qa_13872_${stamp}`

      await withCredentialIsolatedRequest(async (iso) => {
        const orgAHeaders = { cookie: `om_selected_org=${orgA}` }

        const postRes = await apiRequest(iso, 'POST', '/api/entities/records', {
          token: actorToken,
          headers: orgAHeaders,
          data: { entityId, values: {} },
        })
        expect(postRes.status()).toBe(403)

        const putRes = await apiRequest(iso, 'PUT', '/api/entities/records', {
          token: actorToken,
          headers: orgAHeaders,
          data: { entityId, recordId, values: {} },
        })
        expect(putRes.status()).toBe(403)

        const deleteRes = await apiRequest(iso, 'DELETE', `/api/entities/records?entityId=${encodeURIComponent(entityId)}&recordId=${recordId}`, {
          token: actorToken,
          headers: orgAHeaders,
        })
        expect(deleteRes.status()).toBe(403)
      })
    } finally {
      for (const cleanup of cleanups.reverse()) await cleanup()
    }
  })
})
