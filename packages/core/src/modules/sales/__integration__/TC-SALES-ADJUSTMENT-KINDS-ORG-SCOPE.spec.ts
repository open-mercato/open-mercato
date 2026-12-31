import { randomUUID } from 'node:crypto'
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
  dependsOnModules: ['sales'],
}

const ADJUSTMENT_KINDS_PATH = '/api/sales/adjustment-kinds'

type AdjustmentKindItem = {
  id: string
  value: string
  label: string | null
  organizationId: string | null
}

async function createAdjustmentKind(
  request: APIRequestContext,
  token: string,
  organizationId: string,
  value: string,
  label: string,
): Promise<string> {
  const response = await apiRequestWithSelectedOrg(request, 'POST', ADJUSTMENT_KINDS_PATH, {
    token,
    selectedOrgId: organizationId,
    data: { value, label },
  })
  const body = await readJsonSafe<{ id?: string; error?: string }>(response)
  expect(
    response.status(),
    `POST ${ADJUSTMENT_KINDS_PATH} in org ${organizationId} failed: ${response.status()} ${JSON.stringify(body)}`,
  ).toBe(201)
  return expectId(body?.id, 'Created adjustment kind id')
}

async function listAdjustmentKinds(
  request: APIRequestContext,
  token: string,
  organizationId?: string,
): Promise<AdjustmentKindItem[]> {
  const response = organizationId
    ? await apiRequestWithSelectedOrg(request, 'GET', `${ADJUSTMENT_KINDS_PATH}?page=1&pageSize=100`, {
        token,
        selectedOrgId: organizationId,
      })
    : await apiRequest(request, 'GET', `${ADJUSTMENT_KINDS_PATH}?page=1&pageSize=100`, {
        token,
      })
  const body = await readJsonSafe<{ items?: AdjustmentKindItem[]; error?: string }>(response)
  expect(
    response.status(),
    `GET ${ADJUSTMENT_KINDS_PATH} failed: ${response.status()} ${JSON.stringify(body)}`,
  ).toBe(200)
  return Array.isArray(body?.items) ? body.items : []
}

async function deleteAdjustmentKindIfExists(
  request: APIRequestContext,
  token: string | null,
  id: string | null,
  organizationId: string | null,
): Promise<void> {
  if (!token || !id || !organizationId) return
  try {
    await apiRequestWithSelectedOrg(
      request,
      'DELETE',
      `${ADJUSTMENT_KINDS_PATH}?id=${encodeURIComponent(id)}`,
      { token, selectedOrgId: organizationId },
    )
  } catch {
    return
  }
}

/**
 * TC-SALES-ADJUSTMENT-KINDS-ORG-SCOPE:
 * Verifies that /api/sales/adjustment-kinds strictly enforces authorized organization scope
 * and never falls back to an unauthorized home organization (org A) or tenant-wide dictionary
 * when sales features are granted only in org B.
 */
test.describe('TC-SALES-ADJUSTMENT-KINDS-ORG-SCOPE: adjustment kinds organization scope enforcement', () => {
  test('denies org A read/create/update/delete when sales features are scoped only to org B while org B works', async ({
    request,
  }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const superadminToken = await getAuthToken(request, 'superadmin')
    const { organizationId: orgA, tenantId } = getTokenScope(adminToken)
    const suffix = randomUUID().slice(0, 8)
    const password = `QaPass1!${suffix}`

    let orgB: string | null = null
    let orgC: string | null = null
    let salesOrgBRoleId: string | null = null
    let salesOrgCRoleId: string | null = null
    let salesBothOrgsRoleId: string | null = null
    let unrelatedBothOrgsRoleId: string | null = null
    let scopedUserId: string | null = null
    let emptyDictUserId: string | null = null
    let dualRoleUserId: string | null = null
    let multiOrgUserId: string | null = null
    let orgAEntryId: string | null = null
    let orgBEntryId: string | null = null
    const cleanupOrgAEntries: string[] = []
    const cleanupOrgBEntries: string[] = []
    const cleanupOrgCEntries: string[] = []

    const orgAValue = `qa_adj_orga_${suffix}`
    const orgALabel = `Org A Adjustment ${suffix}`
    const orgBValue = `qa_adj_orgb_${suffix}`
    const orgBLabel = `Org B Adjustment ${suffix}`

    try {
      orgB = await createOrganizationFixture(request, superadminToken, {
        name: `Sales Adjustment Kinds Org B ${suffix}`,
        tenantId,
      })
      const orgBId = orgB
      orgC = await createOrganizationFixture(request, superadminToken, {
        name: `Sales Adjustment Kinds Empty Org C ${suffix}`,
        tenantId,
      })
      const orgCId = orgC

      orgAEntryId = await createAdjustmentKind(request, superadminToken, orgA, orgAValue, orgALabel)
      orgBEntryId = await createAdjustmentKind(request, superadminToken, orgBId, orgBValue, orgBLabel)
      const createdOrgAEntryId = orgAEntryId
      const createdOrgBEntryId = orgBEntryId

      salesOrgBRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa-adj-sales-b-${suffix}`,
        tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: salesOrgBRoleId,
        features: ['sales.orders.view', 'sales.settings.manage'],
        organizations: [orgBId],
      })

      salesOrgCRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa-adj-sales-c-${suffix}`,
        tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: salesOrgCRoleId,
        features: ['sales.orders.view', 'sales.settings.manage'],
        organizations: [orgCId],
      })

      unrelatedBothOrgsRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa-adj-unrelated-ab-${suffix}`,
        tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: unrelatedBothOrgsRoleId,
        features: ['directory.organizations.view'],
        organizations: [orgA, orgBId],
      })

      salesBothOrgsRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa-adj-sales-ab-${suffix}`,
        tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: salesBothOrgsRoleId,
        features: ['sales.orders.view', 'sales.settings.manage'],
        organizations: [orgA, orgBId],
      })

      // Single-role user: home org A, sales features restricted strictly to org B.
      const scopedEmail = `qa-adj-scoped-${suffix}@acme.com`
      scopedUserId = await createUserFixture(request, superadminToken, {
        email: scopedEmail,
        password,
        organizationId: orgA,
        roles: [salesOrgBRoleId],
      })

      // User scoped only to fresh org C (which has no adjustment-kind dictionary yet).
      const emptyDictEmail = `qa-adj-empty-c-${suffix}@acme.com`
      emptyDictUserId = await createUserFixture(request, superadminToken, {
        email: emptyDictEmail,
        password,
        organizationId: orgA,
        roles: [salesOrgCRoleId],
      })

      // Dual-role user: home org A, unrelated feature across [orgA, orgB], sales features only in org B.
      const dualEmail = `qa-adj-dual-${suffix}@acme.com`
      dualRoleUserId = await createUserFixture(request, superadminToken, {
        email: dualEmail,
        password,
        organizationId: orgA,
        roles: [unrelatedBothOrgsRoleId, salesOrgBRoleId],
      })

      // Multi-org non-superadmin: home org A, authorized in both org A and org B.
      const multiOrgEmail = `qa-adj-multi-${suffix}@acme.com`
      multiOrgUserId = await createUserFixture(request, superadminToken, {
        email: multiOrgEmail,
        password,
        organizationId: orgA,
        roles: [salesBothOrgsRoleId],
      })

      const [scopedToken, emptyDictToken, dualToken, multiOrgToken] = await Promise.all([
        withCredentialIsolatedRequest((isolated) => getAuthToken(isolated, scopedEmail, password)),
        withCredentialIsolatedRequest((isolated) => getAuthToken(isolated, emptyDictEmail, password)),
        withCredentialIsolatedRequest((isolated) => getAuthToken(isolated, dualEmail, password)),
        withCredentialIsolatedRequest((isolated) => getAuthToken(isolated, multiOrgEmail, password)),
      ])

      // 1. Single-role user (home org A, authorized only in org B)
      await withCredentialIsolatedRequest(async (isolated) => {
        // GET without om_selected_org cookie: must resolve org B only, never org A.
        const noCookieItems = await listAdjustmentKinds(isolated, scopedToken)
        expect(noCookieItems.some((item) => item.id === createdOrgBEntryId)).toBe(true)
        expect(noCookieItems.some((item) => item.id === createdOrgAEntryId || item.value === orgAValue)).toBe(false)
        for (const item of noCookieItems) {
          expect(item.organizationId).toBe(orgBId)
        }

        // GET with om_selected_org=orgA: must fail closed (403/422) and never leak org A.
        const orgAGetRes = await apiRequestWithSelectedOrg(isolated, 'GET', `${ADJUSTMENT_KINDS_PATH}?page=1&pageSize=100`, {
          token: scopedToken,
          selectedOrgId: orgA,
        })
        expect([403, 422]).toContain(orgAGetRes.status())

        // GET with om_selected_org=__all__: still resolves org B only, never org A.
        const allOrgsRes = await apiRequest(isolated, 'GET', `${ADJUSTMENT_KINDS_PATH}?page=1&pageSize=100`, {
          token: scopedToken,
          headers: { Cookie: 'om_selected_org=__all__' },
        })
        expect(allOrgsRes.status()).toBe(200)
        const allOrgsItems = ((await readJsonSafe<{ items?: AdjustmentKindItem[] }>(allOrgsRes))?.items ?? [])
        expect(allOrgsItems.some((item) => item.id === createdOrgBEntryId)).toBe(true)
        expect(allOrgsItems.some((item) => item.id === createdOrgAEntryId || item.value === orgAValue)).toBe(false)
        for (const item of allOrgsItems) {
          expect(item.organizationId).toBe(orgBId)
        }

        // GET with om_selected_org=orgB: returns org B entries only.
        const orgBItems = await listAdjustmentKinds(isolated, scopedToken, orgBId)
        expect(orgBItems.some((item) => item.id === createdOrgBEntryId)).toBe(true)
        expect(orgBItems.some((item) => item.id === createdOrgAEntryId)).toBe(false)

        // POST targeting org A via body organizationId (with org B selected and without cookie) -> 403.
        const postOrgABodyWithB = await apiRequestWithSelectedOrg(isolated, 'POST', ADJUSTMENT_KINDS_PATH, {
          token: scopedToken,
          selectedOrgId: orgBId,
          data: { value: `qa_unauth_a1_${suffix}`, label: 'Unauthorized A1', organizationId: orgA },
        })
        expect(postOrgABodyWithB.status()).toBe(403)

        const postOrgABodyNoCookie = await apiRequest(isolated, 'POST', ADJUSTMENT_KINDS_PATH, {
          token: scopedToken,
          data: { value: `qa_unauth_a2_${suffix}`, label: 'Unauthorized A2', organizationId: orgA },
        })
        expect(postOrgABodyNoCookie.status()).toBe(403)

        // POST with no cookie and no organizationId -> fails closed (400/403), never creates in home org A.
        const postNoCookieNoOrg = await apiRequest(isolated, 'POST', ADJUSTMENT_KINDS_PATH, {
          token: scopedToken,
          data: { value: `qa_unauth_a_nocookie_${suffix}`, label: 'Unauthorized No Cookie' },
        })
        if (postNoCookieNoOrg.status() === 201) {
          const leaked = await readJsonSafe<{ id?: string }>(postNoCookieNoOrg)
          if (leaked?.id) cleanupOrgAEntries.push(leaked.id)
        }
        expect([400, 403]).toContain(postNoCookieNoOrg.status())

        // POST with snake_case organization_id=orgA and no cookie -> fails closed (400/403), never creates in org A.
        const postSnakeCaseOrgA = await apiRequest(isolated, 'POST', ADJUSTMENT_KINDS_PATH, {
          token: scopedToken,
          data: { value: `qa_unauth_a_snake_${suffix}`, label: 'Unauthorized Snake', organization_id: orgA },
        })
        if (postSnakeCaseOrgA.status() === 201) {
          const leaked = await readJsonSafe<{ id?: string }>(postSnakeCaseOrgA)
          if (leaked?.id) cleanupOrgAEntries.push(leaked.id)
        }
        expect([400, 403]).toContain(postSnakeCaseOrgA.status())

        // POST with om_selected_org=orgA -> 403/422.
        const postOrgASelected = await apiRequestWithSelectedOrg(isolated, 'POST', ADJUSTMENT_KINDS_PATH, {
          token: scopedToken,
          selectedOrgId: orgA,
          data: { value: `qa_unauth_a3_${suffix}`, label: 'Unauthorized A3' },
        })
        expect([403, 422]).toContain(postOrgASelected.status())

        // PUT targeting org A's entry ID without cookie -> fails closed (400/403).
        const putOrgANoCookie = await apiRequest(isolated, 'PUT', ADJUSTMENT_KINDS_PATH, {
          token: scopedToken,
          data: { id: createdOrgAEntryId, label: 'Tampered Org A No Cookie' },
        })
        expect([400, 403]).toContain(putOrgANoCookie.status())

        // PUT targeting org A's entry ID -> 403.
        const putOrgAWithB = await apiRequestWithSelectedOrg(isolated, 'PUT', ADJUSTMENT_KINDS_PATH, {
          token: scopedToken,
          selectedOrgId: orgBId,
          data: { id: createdOrgAEntryId, label: 'Tampered Org A' },
        })
        expect(putOrgAWithB.status()).toBe(403)

        const putOrgAExplicit = await apiRequestWithSelectedOrg(isolated, 'PUT', ADJUSTMENT_KINDS_PATH, {
          token: scopedToken,
          selectedOrgId: orgBId,
          data: { id: createdOrgAEntryId, label: 'Tampered Org A Explicit', organizationId: orgA },
        })
        expect(putOrgAExplicit.status()).toBe(403)

        const putOrgASnake = await apiRequestWithSelectedOrg(isolated, 'PUT', ADJUSTMENT_KINDS_PATH, {
          token: scopedToken,
          selectedOrgId: orgBId,
          data: { id: createdOrgAEntryId, label: 'Tampered Org A Snake', organization_id: orgA },
        })
        expect(putOrgASnake.status()).toBe(403)

        // DELETE targeting org A's entry ID without cookie -> 403.
        const deleteOrgANoCookie = await apiRequest(
          isolated,
          'DELETE',
          `${ADJUSTMENT_KINDS_PATH}?id=${encodeURIComponent(createdOrgAEntryId)}`,
          { token: scopedToken },
        )
        expect(deleteOrgANoCookie.status()).toBe(403)

        // DELETE targeting org A's entry ID -> 403 (with org B selected) or 403/422 (with org A selected).
        const deleteOrgAWithB = await apiRequestWithSelectedOrg(
          isolated,
          'DELETE',
          `${ADJUSTMENT_KINDS_PATH}?id=${encodeURIComponent(createdOrgAEntryId)}`,
          { token: scopedToken, selectedOrgId: orgBId },
        )
        expect(deleteOrgAWithB.status()).toBe(403)

        const deleteOrgAWithA = await apiRequestWithSelectedOrg(
          isolated,
          'DELETE',
          `${ADJUSTMENT_KINDS_PATH}?id=${encodeURIComponent(createdOrgAEntryId)}`,
          { token: scopedToken, selectedOrgId: orgA },
        )
        expect([403, 422]).toContain(deleteOrgAWithA.status())

        // Positive control: full CRUD in authorized org B works.
        const createdOrgBId = await createAdjustmentKind(
          isolated,
          scopedToken,
          orgBId,
          `qa_scoped_b_${suffix}`,
          `Scoped B ${suffix}`,
        )
        cleanupOrgBEntries.push(createdOrgBId)

        const updateOrgBRes = await apiRequestWithSelectedOrg(isolated, 'PUT', ADJUSTMENT_KINDS_PATH, {
          token: scopedToken,
          selectedOrgId: orgBId,
          data: { id: createdOrgBId, label: `Scoped B Updated ${suffix}` },
        })
        expect(updateOrgBRes.status()).toBe(200)

        const afterUpdateItems = await listAdjustmentKinds(isolated, scopedToken, orgBId)
        expect(afterUpdateItems.find((item) => item.id === createdOrgBId)?.label).toBe(`Scoped B Updated ${suffix}`)

        const deleteOrgBRes = await apiRequestWithSelectedOrg(
          isolated,
          'DELETE',
          `${ADJUSTMENT_KINDS_PATH}?id=${encodeURIComponent(createdOrgBId)}`,
          { token: scopedToken, selectedOrgId: orgBId },
        )
        expect(deleteOrgBRes.status()).toBe(200)
      })

      // 2. Fresh org C (no adjustment-kind dictionary yet): must never fall back to org A or org B's dictionary.
      await withCredentialIsolatedRequest(async (isolated) => {
        const emptyOrgItems = await listAdjustmentKinds(isolated, emptyDictToken)
        expect(emptyOrgItems.some((item) => item.id === createdOrgAEntryId || item.id === createdOrgBEntryId)).toBe(false)
        for (const item of emptyOrgItems) {
          expect(item.organizationId).toBe(orgCId)
        }

        const createdOrgCId = await createAdjustmentKind(
          isolated,
          emptyDictToken,
          orgCId,
          `qa_scoped_c_${suffix}`,
          `Scoped C ${suffix}`,
        )
        cleanupOrgCEntries.push(createdOrgCId)

        const orgCItems = await listAdjustmentKinds(isolated, emptyDictToken, orgCId)
        expect(orgCItems.some((item) => item.id === createdOrgCId)).toBe(true)
        expect(orgCItems.some((item) => item.id === createdOrgAEntryId || item.id === createdOrgBEntryId)).toBe(false)
      })

      // 3. Dual-role user (unrelated permission in org A + org B; sales permission only in org B)
      await withCredentialIsolatedRequest(async (isolated) => {
        // GET without cookie defaults to home org A (no sales feature) -> 403.
        const dualGetNoCookie = await apiRequest(isolated, 'GET', `${ADJUSTMENT_KINDS_PATH}?page=1&pageSize=100`, {
          token: dualToken,
        })
        expect(dualGetNoCookie.status()).toBe(403)

        // GET with om_selected_org=__all__ (home org A has no sales feature) -> 403.
        const dualGetAllOrgs = await apiRequest(isolated, 'GET', `${ADJUSTMENT_KINDS_PATH}?page=1&pageSize=100`, {
          token: dualToken,
          headers: { Cookie: 'om_selected_org=__all__' },
        })
        expect(dualGetAllOrgs.status()).toBe(403)

        // GET with om_selected_org=orgA -> 403.
        const dualGetOrgA = await apiRequestWithSelectedOrg(isolated, 'GET', `${ADJUSTMENT_KINDS_PATH}?page=1&pageSize=100`, {
          token: dualToken,
          selectedOrgId: orgA,
        })
        expect(dualGetOrgA.status()).toBe(403)

        // GET with om_selected_org=orgB -> 200 with org B only.
        const dualOrgBItems = await listAdjustmentKinds(isolated, dualToken, orgBId)
        expect(dualOrgBItems.some((item) => item.id === createdOrgBEntryId)).toBe(true)
        expect(dualOrgBItems.some((item) => item.id === createdOrgAEntryId)).toBe(false)

        // Cross-org writes targeting org A while org B is selected -> 403.
        const dualPostOrgA = await apiRequestWithSelectedOrg(isolated, 'POST', ADJUSTMENT_KINDS_PATH, {
          token: dualToken,
          selectedOrgId: orgBId,
          data: { value: `qa_dual_unauth_${suffix}`, label: 'Dual Unauthorized', organizationId: orgA },
        })
        expect(dualPostOrgA.status()).toBe(403)

        const dualPutOrgA = await apiRequestWithSelectedOrg(isolated, 'PUT', ADJUSTMENT_KINDS_PATH, {
          token: dualToken,
          selectedOrgId: orgBId,
          data: { id: createdOrgAEntryId, label: 'Dual Tampered Org A' },
        })
        expect(dualPutOrgA.status()).toBe(403)

        const dualDeleteOrgA = await apiRequestWithSelectedOrg(
          isolated,
          'DELETE',
          `${ADJUSTMENT_KINDS_PATH}?id=${encodeURIComponent(createdOrgAEntryId)}`,
          { token: dualToken, selectedOrgId: orgBId },
        )
        expect(dualDeleteOrgA.status()).toBe(403)

        // Positive control in org B for dual-role user.
        const dualCreatedId = await createAdjustmentKind(
          isolated,
          dualToken,
          orgBId,
          `qa_dual_b_${suffix}`,
          `Dual B ${suffix}`,
        )
        cleanupOrgBEntries.push(dualCreatedId)

        const dualUpdateB = await apiRequestWithSelectedOrg(isolated, 'PUT', ADJUSTMENT_KINDS_PATH, {
          token: dualToken,
          selectedOrgId: orgBId,
          data: { id: dualCreatedId, label: `Dual B Updated ${suffix}` },
        })
        expect(dualUpdateB.status()).toBe(200)

        const dualDeleteB = await apiRequestWithSelectedOrg(
          isolated,
          'DELETE',
          `${ADJUSTMENT_KINDS_PATH}?id=${encodeURIComponent(dualCreatedId)}`,
          { token: dualToken, selectedOrgId: orgBId },
        )
        expect(dualDeleteB.status()).toBe(200)
      })

      // 4. Legitimate multi-org non-superadmin (home org A, authorized in both org A and org B) switching orgs.
      await withCredentialIsolatedRequest(async (isolated) => {
        const multiOrgBItems = await listAdjustmentKinds(isolated, multiOrgToken, orgBId)
        expect(multiOrgBItems.some((item) => item.id === createdOrgBEntryId)).toBe(true)
        expect(multiOrgBItems.some((item) => item.id === createdOrgAEntryId)).toBe(false)

        const multiOrgAItems = await listAdjustmentKinds(isolated, multiOrgToken, orgA)
        expect(multiOrgAItems.some((item) => item.id === createdOrgAEntryId)).toBe(true)
        expect(multiOrgAItems.some((item) => item.id === createdOrgBEntryId)).toBe(false)
      })

      // 5. Superadmin readback confirms org A entry is intact and untouched.
      const orgAAfterItems = await listAdjustmentKinds(request, superadminToken, orgA)
      const orgAAfterEntry = orgAAfterItems.find((item) => item.id === orgAEntryId)
      expect(orgAAfterEntry).toBeTruthy()
      expect(orgAAfterEntry?.label).toBe(orgALabel)
      expect(orgAAfterItems.some((item) => item.value.includes(`qa_unauth_a`))).toBe(false)
      expect(orgAAfterItems.some((item) => item.value === `qa_dual_unauth_${suffix}`)).toBe(false)
    } finally {
      for (const entryId of cleanupOrgAEntries) {
        await deleteAdjustmentKindIfExists(request, superadminToken, entryId, orgA)
      }
      for (const entryId of cleanupOrgCEntries) {
        await deleteAdjustmentKindIfExists(request, superadminToken, entryId, orgC)
      }
      for (const entryId of cleanupOrgBEntries) {
        await deleteAdjustmentKindIfExists(request, superadminToken, entryId, orgB)
      }
      await deleteAdjustmentKindIfExists(request, superadminToken, orgBEntryId, orgB)
      await deleteAdjustmentKindIfExists(request, superadminToken, orgAEntryId, orgA)
      await deleteUserIfExists(request, superadminToken, multiOrgUserId)
      await deleteUserIfExists(request, superadminToken, dualRoleUserId)
      await deleteUserIfExists(request, superadminToken, emptyDictUserId)
      await deleteUserIfExists(request, superadminToken, scopedUserId)
      await deleteRoleIfExists(request, superadminToken, salesBothOrgsRoleId)
      await deleteRoleIfExists(request, superadminToken, unrelatedBothOrgsRoleId)
      await deleteRoleIfExists(request, superadminToken, salesOrgCRoleId)
      await deleteRoleIfExists(request, superadminToken, salesOrgBRoleId)
      await deleteOrganizationIfExists(request, superadminToken, orgC)
      await deleteOrganizationIfExists(request, superadminToken, orgB)
    }
  })
})
