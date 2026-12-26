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

test.describe('TC-CRM-13872: Selected-organization feature scope across CRM endpoints (#13872)', () => {
  test('blocks cross-org pipeline deletes, explicit organizationId overrides on labels/widgets/dictionaries, and sibling dictionary leaks', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'superadmin')
    const { tenantId } = getTokenContext(adminToken)
    expect(tenantId).toBeTruthy()
    const stamp = randomUUID().slice(0, 8)
    const cleanups: Array<() => Promise<unknown>> = []

    try {
      const orgA = await createOrganizationFixture(request, adminToken, { tenantId: tenantId as string, name: `QA 13872 CrmA ${stamp}` })
      cleanups.push(() => deleteOrganizationIfExists(request, adminToken, orgA))
      const orgB = await createOrganizationFixture(request, adminToken, { tenantId: tenantId as string, name: `QA 13872 CrmB ${stamp}` })
      cleanups.push(() => deleteOrganizationIfExists(request, adminToken, orgB))

      const broadRoleId = await createRoleFixture(request, adminToken, { tenantId: tenantId as string, name: `qa-13872-crm-broad-${stamp}` })
      cleanups.push(() => deleteRoleIfExists(request, adminToken, broadRoleId))
      await setRoleAclFeatures(request, adminToken, {
        roleId: broadRoleId,
        features: ['directory.organizations.view'],
        organizations: null,
      })

      const crmBRoleId = await createRoleFixture(request, adminToken, { tenantId: tenantId as string, name: `qa-13872-crm-b-${stamp}` })
      cleanups.push(() => deleteRoleIfExists(request, adminToken, crmBRoleId))
      await setRoleAclFeatures(request, adminToken, {
        roleId: crmBRoleId,
        features: [
          'customers.pipelines.view',
          'customers.pipelines.manage',
          'customers.people.view',
          'customers.people.manage',
          'customers.deals.view',
        ],
        organizations: [orgB],
      })

      const actorEmail = `qa-13872-crmactor-${stamp}@example.test`
      const actorPass = `CrmActor1!${randomUUID()}`
      const actorId = await createUserFixture(request, adminToken, {
        email: actorEmail,
        password: actorPass,
        organizationId: orgB,
        roles: [broadRoleId, crmBRoleId],
        name: 'Scoped CRM Actor',
      })
      cleanups.push(() => deleteUserIfExists(request, adminToken, actorId))

      const createPipelineRes = await apiRequest(request, 'POST', '/api/customers/pipelines', {
        token: adminToken,
        headers: { cookie: `om_selected_org=${orgA}` },
        data: { name: `QA 13872 Pipeline A ${stamp}`, organizationId: orgA },
      })
      expect([200, 201]).toContain(createPipelineRes.status())
      const pipelineBody = await readJsonSafe<{ id?: string; pipelineId?: string }>(createPipelineRes)
      const orgAPipelineId = pipelineBody?.id ?? pipelineBody?.pipelineId
      expect(orgAPipelineId).toBeTruthy()
      cleanups.push(() =>
        apiRequest(request, 'DELETE', '/api/customers/pipelines', {
          token: adminToken,
          headers: { cookie: `om_selected_org=${orgA}` },
          data: { id: orgAPipelineId },
        }).catch(() => undefined),
      )

      const secretDictValue = `qa-13872-secret-${stamp}`
      const createDictRes = await apiRequest(request, 'POST', '/api/customers/dictionaries/statuses', {
        token: adminToken,
        headers: { cookie: `om_selected_org=${orgA}` },
        data: { value: secretDictValue, label: `Secret Org A Status ${stamp}` },
      })
      expect([200, 201]).toContain(createDictRes.status())
      const dictBody = await readJsonSafe<{ id?: string }>(createDictRes)
      if (dictBody?.id) {
        cleanups.push(() =>
          apiRequest(request, 'DELETE', `/api/customers/dictionaries/statuses/${dictBody.id}`, {
            token: adminToken,
            headers: { cookie: `om_selected_org=${orgA}` },
          }).catch(() => undefined),
        )
      }

      const actorToken = await getAuthToken(request, actorEmail, actorPass)

      await withCredentialIsolatedRequest(async (iso) => {
        const orgBHeaders = { cookie: `om_selected_org=${orgB}` }

        const deniedCases: Array<{
          label: string
          method: string
          path: string
          data?: unknown
          allowedStatuses: number[]
        }> = [
          {
            label: 'Customer pipeline DELETE across orgs with org B selected',
            method: 'DELETE',
            path: '/api/customers/pipelines',
            data: { id: orgAPipelineId },
            allowedStatuses: [403, 404],
          },
          {
            label: 'Customer pipeline PUT across orgs with org B selected',
            method: 'PUT',
            path: '/api/customers/pipelines',
            data: { id: orgAPipelineId, name: 'Hijacked Pipeline' },
            allowedStatuses: [403, 404],
          },
          {
            label: 'Customer labels GET explicit organizationId=orgA override',
            method: 'GET',
            path: `/api/customers/labels?organizationId=${orgA}`,
            allowedStatuses: [403],
          },
          {
            label: 'Customer labels POST explicit organizationId=orgA override',
            method: 'POST',
            path: '/api/customers/labels',
            data: { label: `QA 13872 CrossOrg ${stamp}`, organizationId: orgA },
            allowedStatuses: [403],
          },
          {
            label: 'Customer dictionaries GET explicit organizationId=orgA override',
            method: 'GET',
            path: `/api/customers/dictionaries/statuses?organizationId=${orgA}`,
            allowedStatuses: [403],
          },
        ]

        for (const testCase of deniedCases) {
          const response = await apiRequest(iso, testCase.method, testCase.path, {
            token: actorToken,
            headers: orgBHeaders,
            data: testCase.data,
          })
          expect(
            testCase.allowedStatuses,
            `${testCase.label} returned unexpected status ${response.status()}`,
          ).toContain(response.status())
        }

        // Dictionary read with org B selected must not leak sibling org A entries.
        const orgBDictRes = await apiRequest(iso, 'GET', '/api/customers/dictionaries/statuses?labels=base', {
          token: actorToken,
          headers: orgBHeaders,
        })
        expect(orgBDictRes.status()).toBe(200)
        const orgBDictBody = await readJsonSafe<{ items?: Array<{ value: string }> }>(orgBDictRes)
        expect(orgBDictBody?.items?.some((item) => item.value === secretDictValue)).toBe(false)

        // Confirm Org A pipeline survived untouched.
        const pipelinesCheck = await apiRequest(iso, 'GET', '/api/customers/pipelines', {
          token: adminToken,
          headers: { cookie: `om_selected_org=${orgA}` },
        })
        expect(pipelinesCheck.status()).toBe(200)
        const pipelinesCheckBody = await readJsonSafe<{ items?: Array<{ id: string }> }>(pipelinesCheck)
        expect(pipelinesCheckBody?.items?.some((item) => item.id === orgAPipelineId)).toBe(true)
      })
    } finally {
      for (const cleanup of cleanups.reverse()) await cleanup()
    }
  })
})
