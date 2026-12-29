import { expect, test } from '@playwright/test'
import { acknowledgeGlobalNotices } from '@open-mercato/core/helpers/integration/auth'
import { setAuthCookie } from './helpers/securityFixtures'
import {
  ENFORCEMENT_POLICIES_PATH,
  createDedicatedPortalOrganization,
  createStaffUserInOrganization,
  deleteDedicatedPortalOrganization,
  deleteEnforcementPolicy,
  deleteStaffUserInOrganization,
  type DedicatedPortalOrganization,
  type DedicatedStaffUser,
} from './helpers/portalMfaFixtures'

export const integrationMeta = { dependsOnModules: ['customer_accounts', 'portal'] }

/**
 * TC-SEC-PORTAL-021 (UI): QA regression coverage for:
 * - #11727: Staff user with ONLY `security.portal_mfa.manage` (without `security.admin.manage`) can
 *   open `/backend/security/enforcement`, `/backend/security/enforcement/create`, and
 *   `/backend/security/enforcement/[id]` without Access Denied, restricted to portal audience.
 * - #11730: Non-superadmin without `directory.tenants.view` (so `/api/directory/tenants` returns 403)
 *   still gets their tenant populated via organization-switcher fallback and can select an organization
 *   on `/backend/security/enforcement/create`.
 */
test.describe('TC-SEC-PORTAL-021: portal MFA manager enforcement UI and tenant fallback', () => {
  test('portal-only manager without directory.tenants.view lists, creates, and edits a portal policy in the UI', async ({ page, request }) => {
    let organization: DedicatedPortalOrganization | null = null
    let portalManager: DedicatedStaffUser | null = null
    let createdPolicyId: string | null = null

    try {
      organization = await createDedicatedPortalOrganization(request)
      portalManager = await createStaffUserInOrganization(request, organization, [
        'security.portal_mfa.manage',
        'directory.organizations.view',
      ])

      await acknowledgeGlobalNotices(page)
      await setAuthCookie(page, portalManager.token)

      // 1. Enforcement list page loads without Access Denied (#11727).
      await page.goto('/backend/security/enforcement', { waitUntil: 'domcontentloaded' })
      await expect(page.getByText('Access Denied')).toHaveCount(0)
      await expect(page.getByRole('link', { name: 'Create new policy' })).toBeVisible({ timeout: 20_000 })

      // 2. Create page loads with audience defaulted & locked to portal, and tenant auto-selected via fallback (#11730).
      await page.goto('/backend/security/enforcement/create', { waitUntil: 'domcontentloaded' })
      await expect(page.getByText('Access Denied')).toHaveCount(0)
      const audienceSelect = page.getByTestId('enforcement-audience-select')
      await expect(audienceSelect).toBeVisible({ timeout: 20_000 })
      await expect(audienceSelect).toHaveValue('portal')
      await expect(audienceSelect).toBeDisabled()

      const scopeSelect = page.locator('select').filter({ has: page.locator('option[value="organisation"]') })
      await scopeSelect.selectOption('organisation')

      // Tenant dropdown must populate via fallback (not empty) and organization select must unlock without a forbidden toast (#11730).
      const tenantSelect = page.locator('#enforcement-tenant-id')
      await expect(tenantSelect).toHaveValue(organization.tenantId, { timeout: 15_000 })
      const orgSelect = page.locator('#enforcement-organization-id')
      await expect(orgSelect).toBeEnabled({ timeout: 15_000 })
      await expect(page.getByText(/directory\.tenants\.view/i)).toHaveCount(0)
      await orgSelect.selectOption(organization.organizationId)

      const createResponse = page.waitForResponse((response) =>
        new URL(response.url()).pathname === ENFORCEMENT_POLICIES_PATH && response.request().method() === 'POST',
      )
      await page.getByRole('button', { name: 'Save', exact: true }).first().click()
      const created = await createResponse
      expect(created.status(), 'portal-only manager creates portal policy via UI').toBe(201)
      const createdBody = (await created.json()) as { id?: string }
      createdPolicyId = createdBody.id ?? null
      expect(createdPolicyId).toBeTruthy()

      // 3. Edit page loads the portal policy without Access Denied (#11727).
      await page.goto(`/backend/security/enforcement/${createdPolicyId}`, { waitUntil: 'domcontentloaded' })
      await expect(page.getByText('Access Denied')).toHaveCount(0)
      await expect(page.getByTestId('enforcement-audience-select')).toHaveValue('portal', { timeout: 20_000 })
    } finally {
      await deleteEnforcementPolicy(request, organization?.superadminToken ?? null, createdPolicyId)
      await deleteStaffUserInOrganization(request, organization, portalManager)
      await deleteDedicatedPortalOrganization(request, organization)
    }
  })
})
