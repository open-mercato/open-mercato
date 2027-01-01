import { randomBytes, randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import {
  apiRequestWithSelectedOrg,
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = {
  dependsOnModules: ['auth', 'directory', 'integrations'],
}

/**
 * TC-INT-ORG-SCOPE: Authorized organization scope enforcement in /api/integrations read routes
 *
 * Verifies:
 * 1. Org-restricted caller (home Org A unauthorized, granted Org B only):
 *    - Selected Org B succeeds (200) on GET /api/integrations, GET /api/integrations/:id,
 *      and GET /api/integrations/logs, reflecting Org B state (never home Org A).
 *    - No `om_selected_org` cookie resolves to authorized Org B (200) and never falls back to Org A.
 *    - Explicit unauthorized home Org A or nonexistent `om_selected_org` fails closed with 422
 *      (`organization_selection_invalid`) and clears the stale cookie on GET.
 * 2. Explicitly empty organization scope (`organizations: []`) fails closed with 403 on
 *    GET /api/integrations, GET /api/integrations/:id, and GET /api/integrations/logs.
 * 3. Multi-org caller (home Org A, authorized for Org A and Org B):
 *    - Switching `om_selected_org` between Org A and Org B reads each organization's own
 *      integration state on list and detail endpoints, never falling back to home `auth.orgId`.
 * 4. Unauthenticated requests fail with 401.
 */

const INTEGRATIONS_FEATURES = ['integrations.view', 'integrations.manage']

type IntegrationListItem = {
  id: string
  isEnabled?: boolean
}

type IntegrationListBody = {
  items?: IntegrationListItem[]
}

type IntegrationDetailBody = {
  integration?: { id?: string }
  state?: { isEnabled?: boolean }
}

type Cleanup = {
  superadminToken: string | null
  userIds: string[]
  roleIds: string[]
  organizationIds: string[]
}

function createCleanup(): Cleanup {
  return { superadminToken: null, userIds: [], roleIds: [], organizationIds: [] }
}

async function createScopedUser(
  request: APIRequestContext,
  superadminToken: string,
  cleanup: Cleanup,
  input: {
    label: string
    tenantId: string
    homeOrganizationId: string
    aclOrganizations: string[] | null
  },
): Promise<{ userId: string; token: string }> {
  const stamp = randomUUID().slice(0, 8)
  const roleId = await createRoleFixture(request, superadminToken, {
    name: `TC-INT-SCOPE ${input.label} ${stamp}`,
    tenantId: input.tenantId,
  })
  cleanup.roleIds.push(roleId)
  await setRoleAclFeatures(request, superadminToken, {
    roleId,
    features: INTEGRATIONS_FEATURES,
    organizations: input.aclOrganizations,
  })
  const email = `tc-int-scope-${input.label}-${stamp}@example.com`
  const password = `Aa1!${randomBytes(16).toString('hex')}`
  const userId = await createUserFixture(request, superadminToken, {
    email,
    password,
    organizationId: input.homeOrganizationId,
    roles: [roleId],
  })
  cleanup.userIds.push(userId)
  const token = await withCredentialIsolatedRequest((isolated) => getAuthToken(isolated, email, password))
  return { userId, token }
}

async function runCleanup(request: APIRequestContext, cleanup: Cleanup): Promise<void> {
  for (const userId of [...cleanup.userIds].reverse()) {
    await deleteUserIfExists(request, cleanup.superadminToken, userId)
  }
  for (const roleId of [...cleanup.roleIds].reverse()) {
    await deleteRoleIfExists(request, cleanup.superadminToken, roleId)
  }
  for (const organizationId of [...cleanup.organizationIds].reverse()) {
    await deleteOrganizationIfExists(request, cleanup.superadminToken, organizationId)
  }
}

test.describe('TC-INT-ORG-SCOPE: Authorized organization scope on integrations read routes', () => {
  test('enforces authorized org scope on list, detail, and logs routes and fails closed on rejected/empty scope', async ({
    request,
  }) => {
    const cleanup = createCleanup()
    try {
      const superadminToken = await getAuthToken(request, 'superadmin')
      cleanup.superadminToken = superadminToken
      const { tenantId } = getTokenContext(superadminToken)

      const stamp = randomUUID().slice(0, 8)
      const orgAId = await createOrganizationFixture(request, superadminToken, {
        name: `TC-INT-SCOPE Org A ${stamp}`,
        tenantId,
      })
      cleanup.organizationIds.push(orgAId)
      const orgBId = await createOrganizationFixture(request, superadminToken, {
        name: `TC-INT-SCOPE Org B ${stamp}`,
        tenantId,
      })
      cleanup.organizationIds.push(orgBId)

      // Discover a registered integration so detail & per-org state isolation can be verified when available.
      const superListResponse = await apiRequestWithSelectedOrg(request, 'GET', '/api/integrations', {
        token: superadminToken,
        selectedOrgId: orgAId,
      })
      expect(superListResponse.status()).toBe(200)
      const superListBody = await readJsonSafe<IntegrationListBody>(superListResponse)
      const integrationId = superListBody?.items?.[0]?.id ?? null

      // Seed contrasting integration states in Org A (disabled) vs Org B (enabled).
      if (integrationId) {
        const setOrgAResponse = await apiRequestWithSelectedOrg(
          request,
          'PUT',
          `/api/integrations/${encodeURIComponent(integrationId)}/state`,
          { token: superadminToken, selectedOrgId: orgAId, data: { isEnabled: false } },
        )
        expect(setOrgAResponse.status()).toBe(200)
        const setOrgBResponse = await apiRequestWithSelectedOrg(
          request,
          'PUT',
          `/api/integrations/${encodeURIComponent(integrationId)}/state`,
          { token: superadminToken, selectedOrgId: orgBId, data: { isEnabled: true } },
        )
        expect(setOrgBResponse.status()).toBe(200)
      }

      // 1. Unauthenticated requests fail with 401.
      await withCredentialIsolatedRequest(async (anonymous) => {
        expect((await anonymous.get('/api/integrations')).status()).toBe(401)
        expect((await anonymous.get('/api/integrations/logs')).status()).toBe(401)
        if (integrationId) {
          expect((await anonymous.get(`/api/integrations/${encodeURIComponent(integrationId)}`)).status()).toBe(401)
        }
      })

      // 2. Org-restricted user: home Org A (unauthorized), authorized only in Org B.
      const orgBOnlyUser = await createScopedUser(request, superadminToken, cleanup, {
        label: 'org-b-only',
        tenantId,
        homeOrganizationId: orgAId,
        aclOrganizations: [orgBId],
      })

      // 2a. Explicit authorized Org B succeeds and sees Org B state.
      const listOrgB = await apiRequestWithSelectedOrg(request, 'GET', '/api/integrations', {
        token: orgBOnlyUser.token,
        selectedOrgId: orgBId,
      })
      expect(listOrgB.status()).toBe(200)
      if (integrationId) {
        const items = (await readJsonSafe<IntegrationListBody>(listOrgB))?.items ?? []
        const item = items.find((entry) => entry.id === integrationId)
        expect(item?.isEnabled).toBe(true)

        const detailOrgB = await apiRequestWithSelectedOrg(
          request,
          'GET',
          `/api/integrations/${encodeURIComponent(integrationId)}`,
          { token: orgBOnlyUser.token, selectedOrgId: orgBId },
        )
        expect(detailOrgB.status()).toBe(200)
        expect((await readJsonSafe<IntegrationDetailBody>(detailOrgB))?.state?.isEnabled).toBe(true)
      }
      const logsOrgB = await apiRequestWithSelectedOrg(request, 'GET', '/api/integrations/logs', {
        token: orgBOnlyUser.token,
        selectedOrgId: orgBId,
      })
      expect(logsOrgB.status()).toBe(200)

      // 2b. No cookie resolves to authorized Org B and never reads unauthorized home Org A.
      await withCredentialIsolatedRequest(async (isolated) => {
        const listNoCookie = await apiRequest(isolated, 'GET', '/api/integrations', {
          token: orgBOnlyUser.token,
        })
        expect(listNoCookie.status()).toBe(200)
        if (integrationId) {
          const items = (await readJsonSafe<IntegrationListBody>(listNoCookie))?.items ?? []
          expect(items.find((entry) => entry.id === integrationId)?.isEnabled).toBe(true)

          const detailNoCookie = await apiRequest(
            isolated,
            'GET',
            `/api/integrations/${encodeURIComponent(integrationId)}`,
            { token: orgBOnlyUser.token },
          )
          expect(detailNoCookie.status()).toBe(200)
          expect((await readJsonSafe<IntegrationDetailBody>(detailNoCookie))?.state?.isEnabled).toBe(true)
        }
        const logsNoCookie = await apiRequest(isolated, 'GET', '/api/integrations/logs', {
          token: orgBOnlyUser.token,
        })
        expect(logsNoCookie.status()).toBe(200)
      })

      // 2c. Explicit unauthorized home Org A and nonexistent org fail closed with 422 and clear stale cookie.
      const staleOrgId = randomUUID()
      for (const badOrgId of [orgAId, staleOrgId]) {
        const listBad = await apiRequestWithSelectedOrg(request, 'GET', '/api/integrations', {
          token: orgBOnlyUser.token,
          selectedOrgId: badOrgId,
        })
        expect(listBad.status()).toBe(422)
        expect(await readJsonSafe<{ code?: string }>(listBad)).toMatchObject({
          code: 'organization_selection_invalid',
        })
        expect(listBad.headers()['set-cookie'] ?? '').toContain('om_selected_org=;')

        const logsBad = await apiRequestWithSelectedOrg(request, 'GET', '/api/integrations/logs', {
          token: orgBOnlyUser.token,
          selectedOrgId: badOrgId,
        })
        expect(logsBad.status()).toBe(422)
        expect(await readJsonSafe<{ code?: string }>(logsBad)).toMatchObject({
          code: 'organization_selection_invalid',
        })
        expect(logsBad.headers()['set-cookie'] ?? '').toContain('om_selected_org=;')

        if (integrationId) {
          const detailBad = await apiRequestWithSelectedOrg(
            request,
            'GET',
            `/api/integrations/${encodeURIComponent(integrationId)}`,
            { token: orgBOnlyUser.token, selectedOrgId: badOrgId },
          )
          expect(detailBad.status()).toBe(422)
          expect(await readJsonSafe<{ code?: string }>(detailBad)).toMatchObject({
            code: 'organization_selection_invalid',
          })
          expect(detailBad.headers()['set-cookie'] ?? '').toContain('om_selected_org=;')
        }
      }

      // 3. Explicitly empty organization scope (`organizations: []`) fails closed with 403.
      const emptyScopeUser = await createScopedUser(request, superadminToken, cleanup, {
        label: 'empty-scope',
        tenantId,
        homeOrganizationId: orgAId,
        aclOrganizations: [],
      })

      await withCredentialIsolatedRequest(async (isolated) => {
        expect((await apiRequest(isolated, 'GET', '/api/integrations', { token: emptyScopeUser.token })).status()).toBe(403)
        expect((await apiRequest(isolated, 'GET', '/api/integrations/logs', { token: emptyScopeUser.token })).status()).toBe(403)
        if (integrationId) {
          expect(
            (await apiRequest(
              isolated,
              'GET',
              `/api/integrations/${encodeURIComponent(integrationId)}`,
              { token: emptyScopeUser.token },
            )).status(),
          ).toBe(403)
        }
      })

      // 4. Multi-org user (home Org A, authorized for Org A and Org B) switches active org cleanly.
      if (integrationId) {
        const dualOrgUser = await createScopedUser(request, superadminToken, cleanup, {
          label: 'dual-org',
          tenantId,
          homeOrganizationId: orgAId,
          aclOrganizations: [orgAId, orgBId],
        })

        const dualDetailA = await apiRequestWithSelectedOrg(
          request,
          'GET',
          `/api/integrations/${encodeURIComponent(integrationId)}`,
          { token: dualOrgUser.token, selectedOrgId: orgAId },
        )
        expect(dualDetailA.status()).toBe(200)
        expect((await readJsonSafe<IntegrationDetailBody>(dualDetailA))?.state?.isEnabled).toBe(false)

        const dualDetailB = await apiRequestWithSelectedOrg(
          request,
          'GET',
          `/api/integrations/${encodeURIComponent(integrationId)}`,
          { token: dualOrgUser.token, selectedOrgId: orgBId },
        )
        expect(dualDetailB.status()).toBe(200)
        expect((await readJsonSafe<IntegrationDetailBody>(dualDetailB))?.state?.isEnabled).toBe(true)

        const dualListB = await apiRequestWithSelectedOrg(request, 'GET', '/api/integrations', {
          token: dualOrgUser.token,
          selectedOrgId: orgBId,
        })
        expect(dualListB.status()).toBe(200)
        const dualListBItems = (await readJsonSafe<IntegrationListBody>(dualListB))?.items ?? []
        expect(dualListBItems.find((entry) => entry.id === integrationId)?.isEnabled).toBe(true)
      }
    } finally {
      await runCleanup(request, cleanup)
    }
  })
})
