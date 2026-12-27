import { expect, test } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import {
  apiRequest,
  getAuthToken,
  withCredentialIsolatedRequest,
} from '@open-mercato/core/helpers/integration/api'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'

export const integrationMeta = {
  dependsOnModules: ['scheduler', 'promotions', 'customers'],
}

test.describe('TC-DIR-027: Cross-module selected-organization feature scope matrix (#13872)', () => {
  test('table-driven cross-org enforcement across users, organizations, API keys, scheduled jobs, promotions, and pipelines', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'superadmin')
    const { tenantId } = getTokenContext(adminToken)
    expect(tenantId).toBeTruthy()
    const stamp = randomUUID().slice(0, 8)
    const cleanups: Array<() => Promise<unknown>> = []

    try {
      const orgA = await createOrganizationFixture(request, adminToken, { tenantId: tenantId as string, name: `QA 13872 TblA ${stamp}` })
      cleanups.push(() => deleteOrganizationIfExists(request, adminToken, orgA))
      const orgB = await createOrganizationFixture(request, adminToken, { tenantId: tenantId as string, name: `QA 13872 TblB ${stamp}` })
      cleanups.push(() => deleteOrganizationIfExists(request, adminToken, orgB))

      const broadRoleId = await createRoleFixture(request, adminToken, { tenantId: tenantId as string, name: `qa-13872-tbl-broad-${stamp}` })
      cleanups.push(() => deleteRoleIfExists(request, adminToken, broadRoleId))
      await setRoleAclFeatures(request, adminToken, {
        roleId: broadRoleId,
        features: ['directory.organizations.view'],
        organizations: null,
      })

      const orgBAdminRoleId = await createRoleFixture(request, adminToken, { tenantId: tenantId as string, name: `qa-13872-tbl-b-${stamp}` })
      cleanups.push(() => deleteRoleIfExists(request, adminToken, orgBAdminRoleId))
      await setRoleAclFeatures(request, adminToken, {
        roleId: orgBAdminRoleId,
        features: [
          'auth.users.list',
          'auth.users.edit',
          'directory.organizations.view',
          'directory.organizations.manage',
          'api_keys.view',
          'api_keys.delete',
          'scheduler.jobs.view',
          'scheduler.jobs.manage',
          'promotions.view',
          'promotions.delete',
          'customers.pipelines.view',
          'customers.pipelines.manage',
        ],
        organizations: [orgB],
      })

      const orgACreatorRoleId = await createRoleFixture(request, adminToken, { tenantId: tenantId as string, name: `qa-13872-tbl-a-${stamp}` })
      cleanups.push(() => deleteRoleIfExists(request, adminToken, orgACreatorRoleId))
      await setRoleAclFeatures(request, adminToken, {
        roleId: orgACreatorRoleId,
        features: [
          'directory.organizations.view',
          'api_keys.view',
          'api_keys.create',
          'api_keys.delete',
          'scheduler.jobs.view',
          'scheduler.jobs.manage',
          'promotions.view',
          'promotions.create',
          'promotions.delete',
          'customers.pipelines.view',
          'customers.pipelines.manage',
        ],
        organizations: [orgA],
      })

      const actorEmail = `qa-13872-tbl-actor-${stamp}@example.test`
      const actorPass = `TblActor1!${randomUUID()}`
      const actorId = await createUserFixture(request, adminToken, {
        email: actorEmail,
        password: actorPass,
        organizationId: orgB,
        roles: [broadRoleId, orgBAdminRoleId],
        name: 'Table-Driven Org B Admin',
      })
      cleanups.push(() => deleteUserIfExists(request, adminToken, actorId))

      const creatorAEmail = `qa-13872-tbl-creator-a-${stamp}@example.test`
      const creatorAPass = `TblCreator1!${randomUUID()}`
      const creatorAId = await createUserFixture(request, adminToken, {
        email: creatorAEmail,
        password: creatorAPass,
        organizationId: orgA,
        roles: [orgACreatorRoleId],
        name: 'Table-Driven Org A Creator',
      })
      cleanups.push(() => deleteUserIfExists(request, adminToken, creatorAId))

      const targetUserEmail = `qa-13872-tbl-target-${stamp}@example.test`
      const targetUserPass = `TblTarget1!${randomUUID()}`
      const targetUserId = await createUserFixture(request, adminToken, {
        email: targetUserEmail,
        password: targetUserPass,
        organizationId: orgA,
        roles: [broadRoleId],
        name: 'Table-Driven Target User A',
      })
      cleanups.push(() => deleteUserIfExists(request, adminToken, targetUserId))

      const creatorAToken = await getAuthToken(request, creatorAEmail, creatorAPass)
      const orgAHeaders = { cookie: `om_selected_org=${orgA}` }

      const apiKeyRes = await apiRequest(request, 'POST', '/api/api_keys/keys', {
        token: creatorAToken,
        headers: orgAHeaders,
        data: { name: `QA 13872 Tbl Key ${stamp}`, organizationId: orgA, roles: [] },
      })
      expect([200, 201]).toContain(apiKeyRes.status())
      const orgAKeyId = (await readJsonSafe<{ id?: string }>(apiKeyRes))?.id
      expect(orgAKeyId).toBeTruthy()
      cleanups.push(() =>
        apiRequest(request, 'DELETE', `/api/api_keys/keys?id=${orgAKeyId}`, {
          token: adminToken,
          headers: orgAHeaders,
        }).catch(() => undefined),
      )

      const jobRes = await apiRequest(request, 'POST', '/api/scheduler/jobs', {
        token: creatorAToken,
        headers: orgAHeaders,
        data: {
          name: `QA 13872 Tbl Job ${stamp}`,
          scopeType: 'organization',
          scheduleType: 'interval',
          scheduleValue: '15m',
          timezone: 'UTC',
          targetType: 'command',
          targetCommand: 'scheduler.test.echo',
          targetPayload: { source: 'tc-dir-027' },
          isEnabled: false,
        },
      })
      expect([200, 201]).toContain(jobRes.status())
      const orgAJobId = (await readJsonSafe<{ id?: string }>(jobRes))?.id
      expect(orgAJobId).toBeTruthy()
      cleanups.push(() =>
        apiRequest(request, 'DELETE', `/api/scheduler/jobs?id=${orgAJobId}`, {
          token: adminToken,
          headers: orgAHeaders,
        }).catch(() => undefined),
      )

      const promoRes = await apiRequest(request, 'POST', '/api/promotions', {
        token: creatorAToken,
        headers: orgAHeaders,
        data: { name: `QA 13872 Tbl Promo ${stamp}`, order: 0, active: false },
      })
      expect([200, 201]).toContain(promoRes.status())
      const orgAPromoId = (await readJsonSafe<{ id?: string }>(promoRes))?.id
      expect(orgAPromoId).toBeTruthy()
      cleanups.push(() =>
        apiRequest(request, 'DELETE', `/api/promotions?id=${orgAPromoId}`, {
          token: adminToken,
          headers: orgAHeaders,
        }).catch(() => undefined),
      )

      const pipelineRes = await apiRequest(request, 'POST', '/api/customers/pipelines', {
        token: creatorAToken,
        headers: orgAHeaders,
        data: { name: `QA 13872 Tbl Pipeline ${stamp}`, organizationId: orgA },
      })
      expect([200, 201]).toContain(pipelineRes.status())
      const pipelineBody = await readJsonSafe<{ id?: string; pipelineId?: string }>(pipelineRes)
      const orgAPipelineId = pipelineBody?.id ?? pipelineBody?.pipelineId
      expect(orgAPipelineId).toBeTruthy()
      cleanups.push(() =>
        apiRequest(request, 'DELETE', '/api/customers/pipelines', {
          token: adminToken,
          headers: orgAHeaders,
          data: { id: orgAPipelineId },
        }).catch(() => undefined),
      )

      const actorToken = await getAuthToken(request, actorEmail, actorPass)

      const matrix: Array<{
        label: string
        method: string
        path: string
        data?: unknown
      }> = [
        {
          label: 'users: password edit on org A record',
          method: 'PUT',
          path: '/api/auth/users',
          data: { id: targetUserId, password: `HijackTbl1!${randomUUID()}` },
        },
        {
          label: 'organizations: rename org A',
          method: 'PUT',
          path: '/api/directory/organizations',
          data: { id: orgA, name: `Hijacked TblA ${stamp}` },
        },
        {
          label: 'organizations: reparent org A under org B',
          method: 'PUT',
          path: '/api/directory/organizations',
          data: { id: orgA, parentId: orgB },
        },
        {
          label: 'organizations: adopt org A via org B childIds',
          method: 'PUT',
          path: '/api/directory/organizations',
          data: { id: orgB, childIds: [orgA] },
        },
        {
          label: 'api_keys: delete org A API key',
          method: 'DELETE',
          path: `/api/api_keys/keys?id=${orgAKeyId}`,
        },
        {
          label: 'scheduler: delete org A scheduled job',
          method: 'DELETE',
          path: `/api/scheduler/jobs?id=${orgAJobId}`,
        },
        {
          label: 'promotions: read org A promotion detail',
          method: 'GET',
          path: `/api/promotions/${orgAPromoId}`,
        },
        {
          label: 'promotions: delete org A promotion',
          method: 'DELETE',
          path: `/api/promotions?id=${orgAPromoId}`,
        },
        {
          label: 'customers: delete org A pipeline',
          method: 'DELETE',
          path: '/api/customers/pipelines',
          data: { id: orgAPipelineId },
        },
      ]

      await withCredentialIsolatedRequest(async (iso) => {
        for (const row of matrix) {
          const response = await apiRequest(iso, row.method, row.path, {
            token: actorToken,
            headers: { cookie: `om_selected_org=${orgB}` },
            data: row.data,
          })
          expect(
            [403, 404],
            `${row.label} returned unexpected status ${response.status()}`,
          ).toContain(response.status())
        }

        const jobStillThere = await apiRequest(iso, 'GET', `/api/scheduler/jobs?id=${orgAJobId}`, {
          token: adminToken,
          headers: orgAHeaders,
        })
        expect(jobStillThere.status()).toBe(200)
        const jobList = await readJsonSafe<{ items?: Array<{ id: string }> }>(jobStillThere)
        expect(jobList?.items?.some((item) => item.id === orgAJobId)).toBe(true)

        const promoStillThere = await apiRequest(iso, 'GET', `/api/promotions/${orgAPromoId}`, {
          token: adminToken,
          headers: orgAHeaders,
        })
        expect(promoStillThere.status()).toBe(200)
      })
    } finally {
      for (const cleanup of cleanups.reverse()) await cleanup()
    }
  })
})
