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
import { buildMinimalFormSchema, uniqueFormKey } from '@open-mercato/core/helpers/integration/formsFixtures'
import { useRaisedExternalEmailBudget } from '@open-mercato/core/helpers/integration/externalEmailBudgetFixtures'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = {
  dependsOnModules: ['auth', 'directory', 'forms', 'dictionaries', 'wms', 'staff', 'sales', 'messages', 'configs'],
}

async function createDistributionWithInvitationInOrg(
  request: APIRequestContext,
  token: string,
  orgId: string,
  stamp: string,
): Promise<{ formId: string; distributionId: string; recipientEmail: string }> {
  const formRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/forms', {
    token,
    selectedOrgId: orgId,
    data: {
      key: uniqueFormKey('qa_dir028'),
      name: `QA DIR-028 ${stamp}`,
      defaultLocale: 'en',
      supportedLocales: ['en'],
    },
  })
  const formBody = await readJsonSafe<{ id?: string }>(formRes)
  expect(formRes.status(), 'POST /api/forms should return 201').toBe(201)
  const formId = expectId(formBody?.id, 'form id')

  const forkRes = await apiRequestWithSelectedOrg(request, 'POST', `/api/forms/${formId}/versions/fork`, {
    token,
    selectedOrgId: orgId,
    data: {},
  })
  const forkBody = await readJsonSafe<{ versionId?: string }>(forkRes)
  expect(forkRes.status(), 'fork version should return 201').toBe(201)
  const versionId = expectId(forkBody?.versionId, 'version id')

  const patchRes = await apiRequestWithSelectedOrg(request, 'PATCH', `/api/forms/${formId}/versions/${versionId}`, {
    token,
    selectedOrgId: orgId,
    data: {
      schema: buildMinimalFormSchema(),
      uiSchema: { full_name: { 'ui:widget': 'text' } },
      roles: ['admin', 'participant'],
    },
  })
  expect(patchRes.status(), 'patch draft should return 200').toBe(200)

  const publishRes = await apiRequestWithSelectedOrg(request, 'POST', `/api/forms/${formId}/versions/${versionId}/publish`, {
    token,
    selectedOrgId: orgId,
    data: { changelog: 'qa publish' },
  })
  expect(publishRes.status(), 'publish version should return 200').toBe(200)

  const distRes = await apiRequestWithSelectedOrg(request, 'POST', `/api/forms/${formId}/distributions`, {
    token,
    selectedOrgId: orgId,
    data: { mode: 'personal', defaultLocale: 'en' },
  })
  const distBody = await readJsonSafe<{ id?: string }>(distRes)
  expect(distRes.status(), 'create distribution should return 201').toBe(201)
  const distributionId = expectId(distBody?.id, 'distribution id')

  const recipientEmail = `qa-dir028-${stamp}@example.com`
  const invRes = await apiRequestWithSelectedOrg(request, 'POST', `/api/forms/distributions/${distributionId}/invitations`, {
    token,
    selectedOrgId: orgId,
    data: {
      recipients: [{ email: recipientEmail, name: `Recipient ${stamp}` }],
    },
  })
  expect(invRes.status(), 'create invitation should return 201').toBe(201)

  return { formId, distributionId, recipientEmail }
}

test.describe('TC-DIR-028: org scope home fallback', () => {
  useRaisedExternalEmailBudget()

  test('TC-DIR-028: role limited to org B never acts in home org A when no organization is selected (#13898)', async ({ request }) => {
  const adminToken = await getAuthToken(request, 'superadmin')
  const tenantId = expectId(getTokenContext(adminToken).tenantId, 'Tenant context is required')
  const fixtureId = randomUUID().slice(0, 8)

  let orgAId: string | null = null
  let orgBId: string | null = null
  let limitedRoleId: string | null = null
  let unrestrictedRoleId: string | null = null
  let homeALimitedBUserId: string | null = null
  let homeBLimitedBUserId: string | null = null
  let unrestrictedUserId: string | null = null
  let formAId: string | null = null
  let distAId: string | null = null
  let formBId: string | null = null
  let distBId: string | null = null
  const createdDictionaries: Array<{ id: string; orgId: string }> = []

  const requiredFeatures = [
    'forms.view',
    'forms.distribute',
    'dictionaries.view',
    'dictionaries.manage',
    'wms.view',
    'staff.timesheets.settings.manage',
    'sales.settings.manage',
  ]

  try {
    orgAId = await createOrganizationFixture(request, adminToken, {
      name: `TC-DIR-028 Home Org A ${fixtureId}`,
      tenantId,
    })
    orgBId = await createOrganizationFixture(request, adminToken, {
      name: `TC-DIR-028 Allowed Org B ${fixtureId}`,
      tenantId,
    })

    limitedRoleId = await createRoleFixture(request, adminToken, {
      name: `TC-DIR-028 Limited B ${fixtureId}`,
      tenantId,
    })
    await setRoleAclFeatures(request, adminToken, {
      roleId: limitedRoleId,
      features: requiredFeatures,
      organizations: [orgBId],
    })

    unrestrictedRoleId = await createRoleFixture(request, adminToken, {
      name: `TC-DIR-028 Unrestricted ${fixtureId}`,
      tenantId,
    })
    await setRoleAclFeatures(request, adminToken, {
      roleId: unrestrictedRoleId,
      features: requiredFeatures,
      organizations: null,
    })

    const password = `Test-${fixtureId}!1Aa`
    const homeALimitedBEmail = `qa-dir028-a-lim-b-${fixtureId}@example.com`
    const homeBLimitedBEmail = `qa-dir028-b-lim-b-${fixtureId}@example.com`
    const unrestrictedEmail = `qa-dir028-unrestricted-${fixtureId}@example.com`

    homeALimitedBUserId = await createUserFixture(request, adminToken, {
      email: homeALimitedBEmail,
      password,
      organizationId: orgAId,
      roles: [limitedRoleId],
    })
    homeBLimitedBUserId = await createUserFixture(request, adminToken, {
      email: homeBLimitedBEmail,
      password,
      organizationId: orgBId,
      roles: [limitedRoleId],
    })
    unrestrictedUserId = await createUserFixture(request, adminToken, {
      email: unrestrictedEmail,
      password,
      organizationId: orgAId,
      roles: [unrestrictedRoleId],
    })

    const fixturesA = await createDistributionWithInvitationInOrg(request, adminToken, orgAId, `a-${fixtureId}`)
    formAId = fixturesA.formId
    distAId = fixturesA.distributionId

    const fixturesB = await createDistributionWithInvitationInOrg(request, adminToken, orgBId, `b-${fixtureId}`)
    formBId = fixturesB.formId
    distBId = fixturesB.distributionId

    const homeALimitedBToken = await getAuthToken(request, homeALimitedBEmail, password)
    const homeBLimitedBToken = await getAuthToken(request, homeBLimitedBEmail, password)
    const unrestrictedToken = await getAuthToken(request, unrestrictedEmail, password)

    await withCredentialIsolatedRequest(async (iso) => {
      // 1. Forms invitations (inline helper): home A + role limited to B + no org selected -> 403, no PII leak.
      const formsNoSelectionRes = await apiRequest(
        iso,
        'GET',
        `/api/forms/distributions/${distAId}/invitations`,
        { token: homeALimitedBToken },
      )
      expect(formsNoSelectionRes.status(), 'forms invitations must deny home org A when unselected').toBe(403)
      expect(await formsNoSelectionRes.text()).not.toContain(fixturesA.recipientEmail)

      // Selecting org B allows org B and 404s org A.
      const formsSelectedBOnA = await apiRequestWithSelectedOrg(
        iso,
        'GET',
        `/api/forms/distributions/${distAId}/invitations`,
        { token: homeALimitedBToken, selectedOrgId: orgBId! },
      )
      expect(formsSelectedBOnA.status()).toBe(404)

      const formsSelectedBOnB = await apiRequestWithSelectedOrg(
        iso,
        'GET',
        `/api/forms/distributions/${distBId}/invitations`,
        { token: homeALimitedBToken, selectedOrgId: orgBId! },
      )
      expect(formsSelectedBOnB.status()).toBe(200)
      expect(await formsSelectedBOnB.text()).toContain(fixturesB.recipientEmail)

      // Control: same limited role with home org B gets 404 for A and 200 for B with no org selected.
      const formsControlOnA = await apiRequest(
        iso,
        'GET',
        `/api/forms/distributions/${distAId}/invitations`,
        { token: homeBLimitedBToken },
      )
      expect(formsControlOnA.status()).toBe(404)

      const formsControlOnB = await apiRequest(
        iso,
        'GET',
        `/api/forms/distributions/${distBId}/invitations`,
        { token: homeBLimitedBToken },
      )
      expect(formsControlOnB.status()).toBe(200)

      // Unrestricted user with home org A and no org selected stays unchanged.
      const formsUnrestrictedOnA = await apiRequest(
        iso,
        'GET',
        `/api/forms/distributions/${distAId}/invitations`,
        { token: unrestrictedToken },
      )
      expect(formsUnrestrictedOnA.status()).toBe(200)
      expect(await formsUnrestrictedOnA.text()).toContain(fixturesA.recipientEmail)

      // 2. Dictionaries create: home A + role limited to B + no org selected -> 403 (nothing created in A).
      const deniedDictKey = `qa_dir028_denied_${fixtureId}`
      const dictDeniedRes = await apiRequest(iso, 'POST', '/api/dictionaries', {
        token: homeALimitedBToken,
        data: { key: deniedDictKey, name: 'Should Be Denied' },
      })
      expect(dictDeniedRes.status(), 'POST /api/dictionaries must deny home org A when unselected').toBe(403)

      // Selecting org B creates in org B.
      const allowedDictKey = `qa_dir028_orgb_${fixtureId}`
      const dictSelectedBRes = await apiRequestWithSelectedOrg(iso, 'POST', '/api/dictionaries', {
        token: homeALimitedBToken,
        selectedOrgId: orgBId!,
        data: { key: allowedDictKey, name: 'Allowed Org B' },
      })
      expect(dictSelectedBRes.status()).toBe(201)
      const dictSelectedBBody = await readJsonSafe<{ id?: string; organizationId?: string }>(dictSelectedBRes)
      expect(dictSelectedBBody?.organizationId).toBe(orgBId)
      if (dictSelectedBBody?.id) createdDictionaries.push({ id: dictSelectedBBody.id, orgId: orgBId! })

      // Unrestricted user creates in home org A with no selection.
      const unrestrictedDictKey = `qa_dir028_orga_${fixtureId}`
      const dictUnrestrictedRes = await apiRequest(iso, 'POST', '/api/dictionaries', {
        token: unrestrictedToken,
        data: { key: unrestrictedDictKey, name: 'Unrestricted Org A' },
      })
      expect(dictUnrestrictedRes.status()).toBe(201)
      const dictUnrestrictedBody = await readJsonSafe<{ id?: string; organizationId?: string }>(dictUnrestrictedRes)
      expect(dictUnrestrictedBody?.organizationId).toBe(orgAId)
      if (dictUnrestrictedBody?.id) createdDictionaries.push({ id: dictUnrestrictedBody.id, orgId: orgAId! })

      // 3. Inline-copy routes & read routes: staff support routing preview, WMS scan resolve-location, WMS dashboard, sales order-editing.
      const staffPreviewDenied = await apiRequest(
        iso,
        'GET',
        '/api/staff/timesheets/support-routing-rules/preview',
        { token: homeALimitedBToken },
      )
      expect(staffPreviewDenied.status()).toBe(403)

      const staffPreviewSelectedB = await apiRequestWithSelectedOrg(
        iso,
        'GET',
        '/api/staff/timesheets/support-routing-rules/preview',
        { token: homeALimitedBToken, selectedOrgId: orgBId! },
      )
      expect(staffPreviewSelectedB.status()).toBe(200)

      const wmsScanDenied = await apiRequest(iso, 'POST', '/api/wms/scan/resolve-location', {
        token: homeALimitedBToken,
        data: {
          tenantId,
          organizationId: orgAId,
          warehouseId: randomUUID(),
          code: 'BIN-UNKNOWN',
        },
      })
      expect(wmsScanDenied.status()).toBe(403)

      const wmsScanSelectedB = await apiRequestWithSelectedOrg(iso, 'POST', '/api/wms/scan/resolve-location', {
        token: homeALimitedBToken,
        selectedOrgId: orgBId!,
        data: {
          tenantId,
          organizationId: orgBId,
          warehouseId: randomUUID(),
          code: 'BIN-UNKNOWN',
        },
      })
      expect(wmsScanSelectedB.status()).toBe(404)

      const wmsDashboardDenied = await apiRequest(iso, 'GET', '/api/wms/dashboard/operational', {
        token: homeALimitedBToken,
      })
      expect(wmsDashboardDenied.status()).toBe(403)

      const salesSettingsDenied = await apiRequest(iso, 'GET', '/api/sales/settings/order-editing', {
        token: homeALimitedBToken,
      })
      expect(salesSettingsDenied.status()).toBe(403)

      const salesSettingsSelectedB = await apiRequestWithSelectedOrg(iso, 'GET', '/api/sales/settings/order-editing', {
        token: homeALimitedBToken,
        selectedOrgId: orgBId!,
      })
      expect(salesSettingsSelectedB.status()).toBe(200)
    })
  } finally {
    for (const dict of createdDictionaries) {
      await apiRequestWithSelectedOrg(request, 'DELETE', `/api/dictionaries/${dict.id}`, {
        token: adminToken,
        selectedOrgId: dict.orgId,
      }).catch(() => undefined)
    }
    if (distAId && orgAId) {
      await apiRequestWithSelectedOrg(request, 'PATCH', `/api/forms/distributions/${distAId}`, {
        token: adminToken,
        selectedOrgId: orgAId,
        data: { status: 'closed' },
      }).catch(() => undefined)
    }
    if (distBId && orgBId) {
      await apiRequestWithSelectedOrg(request, 'PATCH', `/api/forms/distributions/${distBId}`, {
        token: adminToken,
        selectedOrgId: orgBId,
        data: { status: 'closed' },
      }).catch(() => undefined)
    }
    if (formAId && orgAId) {
      await apiRequestWithSelectedOrg(request, 'DELETE', `/api/forms/${formAId}`, {
        token: adminToken,
        selectedOrgId: orgAId,
      }).catch(() => undefined)
    }
    if (formBId && orgBId) {
      await apiRequestWithSelectedOrg(request, 'DELETE', `/api/forms/${formBId}`, {
        token: adminToken,
        selectedOrgId: orgBId,
      }).catch(() => undefined)
    }
    await deleteUserIfExists(request, adminToken, homeALimitedBUserId)
    await deleteUserIfExists(request, adminToken, homeBLimitedBUserId)
    await deleteUserIfExists(request, adminToken, unrestrictedUserId)
    await deleteRoleIfExists(request, adminToken, limitedRoleId)
    await deleteRoleIfExists(request, adminToken, unrestrictedRoleId)
    await deleteOrganizationIfExists(request, adminToken, orgBId)
    await deleteOrganizationIfExists(request, adminToken, orgAId)
  }
  })
})
