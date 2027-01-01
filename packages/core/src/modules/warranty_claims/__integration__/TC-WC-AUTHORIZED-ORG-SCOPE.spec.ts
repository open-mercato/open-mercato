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
import { expectId, getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = {
  dependsOnModules: ['warranty_claims'],
}

const ALL_ORGS = '__all__'

type CleanupState = {
  superadminToken: string | null
  tenantId: string | null
  claimIds: Array<{ id: string; organizationId: string }>
  registrationIds: Array<{ id: string; organizationId: string }>
  guideIds: Array<{ id: string; organizationId: string }>
  vendorPolicyIds: Array<{ id: string; organizationId: string }>
  userIds: string[]
  roleIds: string[]
  organizationIds: string[]
}

function createCleanupState(): CleanupState {
  return {
    superadminToken: null,
    tenantId: null,
    claimIds: [],
    registrationIds: [],
    guideIds: [],
    vendorPolicyIds: [],
    userIds: [],
    roleIds: [],
    organizationIds: [],
  }
}

function selectedOrgHeaders(tenantId: string, organizationId: string): Record<string, string> {
  return { Cookie: `om_selected_tenant=${tenantId}; om_selected_org=${organizationId}` }
}

async function runCleanup(request: APIRequestContext, cleanup: CleanupState): Promise<void> {
  if (cleanup.superadminToken && cleanup.tenantId) {
    for (const item of [...cleanup.claimIds].reverse()) {
      await apiRequest(request, 'DELETE', `/api/warranty_claims?id=${encodeURIComponent(item.id)}`, {
        token: cleanup.superadminToken,
        headers: selectedOrgHeaders(cleanup.tenantId, item.organizationId),
      }).catch(() => undefined)
    }
    for (const item of [...cleanup.registrationIds].reverse()) {
      await apiRequest(request, 'DELETE', `/api/warranty_claims/registrations?id=${encodeURIComponent(item.id)}`, {
        token: cleanup.superadminToken,
        headers: selectedOrgHeaders(cleanup.tenantId, item.organizationId),
      }).catch(() => undefined)
    }
    for (const item of [...cleanup.guideIds].reverse()) {
      await apiRequest(request, 'DELETE', `/api/warranty_claims/troubleshooting-guides?id=${encodeURIComponent(item.id)}`, {
        token: cleanup.superadminToken,
        headers: selectedOrgHeaders(cleanup.tenantId, item.organizationId),
      }).catch(() => undefined)
    }
    for (const item of [...cleanup.vendorPolicyIds].reverse()) {
      await apiRequest(request, 'DELETE', `/api/warranty_claims/vendor-policies?id=${encodeURIComponent(item.id)}`, {
        token: cleanup.superadminToken,
        headers: selectedOrgHeaders(cleanup.tenantId, item.organizationId),
      }).catch(() => undefined)
    }
  }
  for (const userId of [...cleanup.userIds].reverse()) {
    await deleteUserIfExists(request, cleanup.superadminToken, userId)
  }
  for (const roleId of [...cleanup.roleIds].reverse()) {
    await deleteRoleIfExists(request, cleanup.superadminToken, roleId)
  }
  for (const orgId of [...cleanup.organizationIds].reverse()) {
    await deleteOrganizationIfExists(request, cleanup.superadminToken, orgId)
  }
}

/**
 * TC-WC-AUTHORIZED-ORG-SCOPE:
 * Verifies that warranty_claims admin API routes strictly enforce authorized organization
 * scope and never fall back to raw home auth.orgId (Org A) under All organizations, missing
 * selection, or stale/rejected organization selections when features are granted only in Org B.
 */
test.describe('TC-WC-AUTHORIZED-ORG-SCOPE: warranty_claims admin API organization scope enforcement', () => {
  test('prevents home-org fallback across registrations, troubleshooting-guides, vendor-policies, line search, and admin action/read routes', async ({
    request,
  }) => {
    test.setTimeout(120_000)
    const cleanup = createCleanupState()

    try {
      const adminToken = await getAuthToken(request, 'admin')
      const superadminToken = await getAuthToken(request, 'superadmin')
      cleanup.superadminToken = superadminToken
      const { tenantId, organizationId: orgA } = getTokenScope(adminToken)
      expect(tenantId, 'admin token must include tenantId').toBeTruthy()
      expect(orgA, 'admin token must include home orgA').toBeTruthy()
      cleanup.tenantId = tenantId

      const stamp = randomUUID().slice(0, 8)
      const orgB = await createOrganizationFixture(request, superadminToken, {
        name: `QA WC OrgScope Org B ${stamp}`,
        tenantId,
      })
      cleanup.organizationIds.push(orgB)

      // Seed Org A and Org B claims with distinct line serials for line-search verification.
      const orgASerial = `SN-ORGA-${stamp}`
      const orgBSerial = `SN-ORGB-${stamp}`

      const claimARes = await apiRequest(request, 'POST', '/api/warranty_claims', {
        token: superadminToken,
        headers: selectedOrgHeaders(tenantId, orgA),
        data: {
          claimType: 'warranty',
          customerName: `Org A Customer ${stamp}`,
          reasonCode: 'defective',
          currencyCode: 'USD',
          lines: [{ lineNo: 1, productName: 'Pump A', sku: `SKU-A-${stamp}`, serialNumber: orgASerial, qtyClaimed: 1 }],
        },
      })
      expect(claimARes.status(), 'Seed Org A claim should succeed').toBe(201)
      const claimAId = expectId((await readJsonSafe<{ id?: string }>(claimARes))?.id, 'Org A claim id')
      cleanup.claimIds.push({ id: claimAId, organizationId: orgA })

      const claimBRes = await apiRequest(request, 'POST', '/api/warranty_claims', {
        token: superadminToken,
        headers: selectedOrgHeaders(tenantId, orgB),
        data: {
          claimType: 'warranty',
          customerName: `Org B Customer ${stamp}`,
          reasonCode: 'defective',
          currencyCode: 'USD',
          lines: [{ lineNo: 1, productName: 'Pump B', sku: `SKU-B-${stamp}`, serialNumber: orgBSerial, qtyClaimed: 1 }],
        },
      })
      expect(claimBRes.status(), 'Seed Org B claim should succeed').toBe(201)
      const claimBId = expectId((await readJsonSafe<{ id?: string }>(claimBRes))?.id, 'Org B claim id')
      cleanup.claimIds.push({ id: claimBId, organizationId: orgB })

      // Seed Org A and Org B vendor policies with distinct encrypted contact emails.
      const orgAPolicyEmail = `vendor-a-${stamp}@example.com`
      const orgBPolicyEmail = `vendor-b-${stamp}@example.com`

      const policyARes = await apiRequest(request, 'POST', '/api/warranty_claims/vendor-policies', {
        token: superadminToken,
        headers: selectedOrgHeaders(tenantId, orgA),
        data: { vendorName: `Vendor A ${stamp}`, contactEmail: orgAPolicyEmail, isActive: true },
      })
      expect(policyARes.status(), 'Seed Org A vendor policy should succeed').toBe(201)
      const policyAId = expectId((await readJsonSafe<{ id?: string }>(policyARes))?.id, 'Org A policy id')
      cleanup.vendorPolicyIds.push({ id: policyAId, organizationId: orgA })

      const policyBRes = await apiRequest(request, 'POST', '/api/warranty_claims/vendor-policies', {
        token: superadminToken,
        headers: selectedOrgHeaders(tenantId, orgB),
        data: { vendorName: `Vendor B ${stamp}`, contactEmail: orgBPolicyEmail, isActive: true },
      })
      expect(policyBRes.status(), 'Seed Org B vendor policy should succeed').toBe(201)
      const policyBId = expectId((await readJsonSafe<{ id?: string }>(policyBRes))?.id, 'Org B policy id')
      cleanup.vendorPolicyIds.push({ id: policyBId, organizationId: orgB })

      // Create a role granting warranty_claims features ONLY in Org B.
      const wcOrgBRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa-wc-orgb-${stamp}`,
        tenantId,
      })
      cleanup.roleIds.push(wcOrgBRoleId)
      await setRoleAclFeatures(request, superadminToken, {
        roleId: wcOrgBRoleId,
        features: [
          'warranty_claims.claim.view',
          'warranty_claims.claim.create',
          'warranty_claims.claim.manage',
          'warranty_claims.claim.delete',
          'warranty_claims.registration.view',
          'warranty_claims.registration.manage',
          'warranty_claims.troubleshooting.manage',
          'warranty_claims.vendor_policy.manage',
          'warranty_claims.settings.manage',
        ],
        organizations: [orgB],
      })

      // Unrelated role granting directory view across [Org A, Org B] (dual-role user test).
      const unrelatedRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa-wc-unrelated-${stamp}`,
        tenantId,
      })
      cleanup.roleIds.push(unrelatedRoleId)
      await setRoleAclFeatures(request, superadminToken, {
        roleId: unrelatedRoleId,
        features: ['directory.organizations.view'],
        organizations: [orgA, orgB],
      })

      const password = `Aa1!${randomBytes(12).toString('hex')}`
      const scopedEmail = `qa-wc-scoped-${stamp}@example.com`
      const scopedUserId = await createUserFixture(request, superadminToken, {
        email: scopedEmail,
        password,
        organizationId: orgA,
        roles: [wcOrgBRoleId],
      })
      cleanup.userIds.push(scopedUserId)

      const dualEmail = `qa-wc-dual-${stamp}@example.com`
      const dualUserId = await createUserFixture(request, superadminToken, {
        email: dualEmail,
        password,
        organizationId: orgA,
        roles: [unrelatedRoleId, wcOrgBRoleId],
      })
      cleanup.userIds.push(dualUserId)

      const scopedToken = await withCredentialIsolatedRequest((isolated) => getAuthToken(isolated, scopedEmail, password))
      const dualToken = await withCredentialIsolatedRequest((isolated) => getAuthToken(isolated, dualEmail, password))

      // 1. Registrations, troubleshooting-guides, and vendor-policies must fail closed under __all__
      //    (never creating records in home Org A), reject Org A selection, and succeed when Org B is selected.
      for (const actorToken of [scopedToken, dualToken]) {
        const regAllRes = await withCredentialIsolatedRequest((isolated) =>
          apiRequestWithSelectedOrg(isolated, 'POST', '/api/warranty_claims/registrations', {
            token: actorToken,
            selectedOrgId: ALL_ORGS,
            data: { serialNumber: `SN-LEAK-REG-${randomUUID().slice(0, 8)}`, productName: 'Leak Probe' },
          }),
        )
        expect([400, 403], 'POST registrations under __all__ must fail closed').toContain(regAllRes.status())

        const regOrgARes = await withCredentialIsolatedRequest((isolated) =>
          apiRequestWithSelectedOrg(isolated, 'POST', '/api/warranty_claims/registrations', {
            token: actorToken,
            selectedOrgId: orgA,
            data: { serialNumber: `SN-ORGA-REG-${randomUUID().slice(0, 8)}`, productName: 'Org A Probe' },
          }),
        )
        expect([403, 422], 'POST registrations with unauthorized Org A must be denied').toContain(regOrgARes.status())

        const guideAllRes = await withCredentialIsolatedRequest((isolated) =>
          apiRequestWithSelectedOrg(isolated, 'POST', '/api/warranty_claims/troubleshooting-guides', {
            token: actorToken,
            selectedOrgId: ALL_ORGS,
            data: { title: `Leak Guide ${randomUUID().slice(0, 8)}` },
          }),
        )
        expect([400, 403], 'POST troubleshooting-guides under __all__ must fail closed').toContain(guideAllRes.status())

        const policyAllRes = await withCredentialIsolatedRequest((isolated) =>
          apiRequestWithSelectedOrg(isolated, 'POST', '/api/warranty_claims/vendor-policies', {
            token: actorToken,
            selectedOrgId: ALL_ORGS,
            data: { vendorName: `Leak Vendor ${randomUUID().slice(0, 8)}` },
          }),
        )
        expect([400, 403], 'POST vendor-policies under __all__ must fail closed').toContain(policyAllRes.status())
      }

      // Authorized Org B creates succeed and land strictly in Org B.
      const regOrgBSerial = `SN-OK-REG-${stamp}`
      const regOrgBRes = await withCredentialIsolatedRequest((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'POST', '/api/warranty_claims/registrations', {
          token: scopedToken,
          selectedOrgId: orgB,
          data: { serialNumber: regOrgBSerial, productName: 'Org B Product' },
        }),
      )
      expect(regOrgBRes.status(), 'POST registrations in authorized Org B should return 201').toBe(201)
      const createdRegId = expectId((await readJsonSafe<{ id?: string }>(regOrgBRes))?.id, 'Created registration id')
      cleanup.registrationIds.push({ id: createdRegId, organizationId: orgB })

      const guideOrgBRes = await withCredentialIsolatedRequest((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'POST', '/api/warranty_claims/troubleshooting-guides', {
          token: scopedToken,
          selectedOrgId: orgB,
          data: { title: `Org B Guide ${stamp}` },
        }),
      )
      expect(guideOrgBRes.status(), 'POST troubleshooting-guides in authorized Org B should return 201').toBe(201)
      const createdGuideId = expectId((await readJsonSafe<{ id?: string }>(guideOrgBRes))?.id, 'Created guide id')
      cleanup.guideIds.push({ id: createdGuideId, organizationId: orgB })

      // Confirm nothing leaked into Org A registrations.
      const orgARegsRes = await apiRequest(request, 'GET', `/api/warranty_claims/registrations?search=${encodeURIComponent('Leak Probe')}`, {
        token: superadminToken,
        headers: selectedOrgHeaders(tenantId, orgA),
      })
      expect(orgARegsRes.status()).toBe(200)
      const orgARegsBody = await readJsonSafe<{ items?: Array<{ id?: string }> }>(orgARegsRes)
      expect(orgARegsBody?.items ?? [], 'No probe registrations should have been written to Org A').toHaveLength(0)

      // 2. Vendor policy detail hydration under __all__: Org B contactEmail is hydrated, Org A is hidden.
      const policyBDetailRes = await withCredentialIsolatedRequest((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'GET', `/api/warranty_claims/vendor-policies?id=${encodeURIComponent(policyBId)}`, {
          token: scopedToken,
          selectedOrgId: ALL_ORGS,
        }),
      )
      expect(policyBDetailRes.status()).toBe(200)
      const policyBDetail = await readJsonSafe<{ items?: Array<{ id?: string; contactEmail?: string | null }> }>(policyBDetailRes)
      expect(policyBDetail?.items).toHaveLength(1)
      expect(policyBDetail?.items?.[0]?.id).toBe(policyBId)
      expect(policyBDetail?.items?.[0]?.contactEmail).toBe(orgBPolicyEmail)

      const policyADetailRes = await withCredentialIsolatedRequest((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'GET', `/api/warranty_claims/vendor-policies?id=${encodeURIComponent(policyAId)}`, {
          token: scopedToken,
          selectedOrgId: ALL_ORGS,
        }),
      )
      expect(policyADetailRes.status()).toBe(200)
      const policyADetail = await readJsonSafe<{ items?: Array<{ id?: string }> }>(policyADetailRes)
      expect(policyADetail?.items ?? [], 'Org A vendor policy must not be visible under __all__').toHaveLength(0)

      // 3. Claims line search under __all__: finds Org B claim by line serial, never leaks Org A claim.
      const searchOrgBRes = await withCredentialIsolatedRequest((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'GET', `/api/warranty_claims?search=${encodeURIComponent(orgBSerial)}`, {
          token: scopedToken,
          selectedOrgId: ALL_ORGS,
        }),
      )
      expect(searchOrgBRes.status()).toBe(200)
      const searchOrgBBody = await readJsonSafe<{ items?: Array<{ id?: string }> }>(searchOrgBRes)
      expect(searchOrgBBody?.items?.map((item) => item.id)).toContain(claimBId)

      const searchOrgARes = await withCredentialIsolatedRequest((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'GET', `/api/warranty_claims?search=${encodeURIComponent(orgASerial)}`, {
          token: scopedToken,
          selectedOrgId: ALL_ORGS,
        }),
      )
      expect(searchOrgARes.status()).toBe(200)
      const searchOrgABody = await readJsonSafe<{ items?: Array<{ id?: string }> }>(searchOrgARes)
      expect(searchOrgABody?.items ?? [], 'Org A claim line search must not leak under __all__').toHaveLength(0)

      // 4. Single-org custom routes fail closed under __all__ (never targeting home Org A),
      //    succeed under Org B, and fail closed with 422 on stale nonexistent org selection.
      const settingsAllRes = await withCredentialIsolatedRequest((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'GET', '/api/warranty_claims/settings-general', {
          token: scopedToken,
          selectedOrgId: ALL_ORGS,
        }),
      )
      expect(settingsAllRes.status(), 'GET settings-general under __all__ must fail closed with 400').toBe(400)

      const settingsOrgBRes = await withCredentialIsolatedRequest((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'GET', '/api/warranty_claims/settings-general', {
          token: scopedToken,
          selectedOrgId: orgB,
        }),
      )
      expect(settingsOrgBRes.status(), 'GET settings-general in authorized Org B should return 200').toBe(200)

      const entitlementAllRes = await withCredentialIsolatedRequest((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'GET', `/api/warranty_claims/entitlement?serialNumber=${encodeURIComponent(orgASerial)}`, {
          token: scopedToken,
          selectedOrgId: ALL_ORGS,
        }),
      )
      expect(entitlementAllRes.status(), 'GET entitlement under __all__ must fail closed with 400').toBe(400)

      const transitionAllRes = await withCredentialIsolatedRequest((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'POST', '/api/warranty_claims/transition', {
          token: scopedToken,
          selectedOrgId: ALL_ORGS,
          data: { id: claimAId, toStatus: 'submitted' },
        }),
      )
      expect(transitionAllRes.status(), 'POST transition under __all__ must fail closed with 400').toBe(400)

      // Stale/nonexistent selected org fails closed with 422 for admin (unrestricted) instead of falling back to home org A.
      const staleOrgId = randomUUID()
      const staleStatsRes = await withCredentialIsolatedRequest((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'GET', '/api/warranty_claims/stats', {
          token: adminToken,
          selectedOrgId: staleOrgId,
        }),
      )
      expect(staleStatsRes.status(), 'GET stats with nonexistent org selection must return 422').toBe(422)
      const staleStatsBody = await readJsonSafe<{ code?: string }>(staleStatsRes)
      expect(staleStatsBody?.code).toBe('organization_selection_invalid')

      const staleSettingsRes = await withCredentialIsolatedRequest((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'GET', '/api/warranty_claims/settings-general', {
          token: adminToken,
          selectedOrgId: staleOrgId,
        }),
      )
      expect(staleSettingsRes.status(), 'GET settings-general with nonexistent org selection must return 422').toBe(422)
      const staleSettingsBody = await readJsonSafe<{ code?: string }>(staleSettingsRes)
      expect(staleSettingsBody?.code).toBe('organization_selection_invalid')
    } finally {
      await runCleanup(request, cleanup)
    }
  })
})
