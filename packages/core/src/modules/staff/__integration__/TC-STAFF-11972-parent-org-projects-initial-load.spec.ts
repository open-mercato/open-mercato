import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login, setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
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

export const integrationMeta = { dependsOnModules: ['staff', 'customers'] }

const TIME_PROJECTS_PATH = '/api/staff/timesheets/time-projects'
const CUSTOMER_COMPANIES_PATH = '/api/customers/companies'

test.describe('TC-STAFF-11972: time tracking projects list shows child-org project on first open under parent org (#11972)', () => {
  test('superadmin and non-superadmin manager see child-org project on first load under parent org without mine=1 race', async ({
    page,
    request,
  }) => {
    test.slow()
    const superadminToken = await getAuthToken(request, 'superadmin')
    const { tenantId, organizationId: homeOrgId } = getTokenContext(superadminToken)
    const stamp = randomUUID().slice(0, 8)
    const projectName = `QA 11972 Child Project ${stamp}`
    const projectCode = `Q11972${stamp.slice(0, 4).toUpperCase()}`

    let parentOrgId: string | null = null
    let childOrgId: string | null = null
    let customerId: string | null = null
    let projectId: string | null = null
    let roleId: string | null = null
    let userId: string | null = null

    try {
      parentOrgId = await createOrganizationFixture(request, superadminToken, {
        name: `QA 11972 Parent ${stamp}`,
        tenantId,
      })
      childOrgId = await createOrganizationFixture(request, superadminToken, {
        name: `QA 11972 Child ${stamp}`,
        tenantId,
        parentId: parentOrgId,
      })

      // Create customer and time project inside the Child organization
      const companyRes = await apiRequestWithSelectedOrg(request, 'POST', CUSTOMER_COMPANIES_PATH, {
        token: superadminToken,
        selectedOrgId: childOrgId,
        data: { displayName: `QA 11972 Customer ${stamp}` },
      })
      expect(companyRes.status(), 'child-org company create should succeed').toBe(201)
      customerId = (await readJsonSafe<{ id?: string }>(companyRes))?.id ?? null
      expect(customerId).toBeTruthy()

      const projectRes = await apiRequestWithSelectedOrg(request, 'POST', TIME_PROJECTS_PATH, {
        token: superadminToken,
        selectedOrgId: childOrgId,
        data: {
          name: projectName,
          code: projectCode,
          customerId,
          projectType: 'internal',
          status: 'active',
        },
      })
      expect(projectRes.status(), 'child-org project create should succeed').toBe(201)
      projectId = (await readJsonSafe<{ id?: string }>(projectRes))?.id ?? null
      expect(projectId).toBeTruthy()

      // 1. Superadmin with Parent selected + artificially delayed KPIs to expose any race condition
      await login(page, 'superadmin')
      const origin = new URL(page.url()).origin
      await page.context().addCookies([
        { name: 'om_selected_org', value: parentOrgId, url: origin },
        { name: 'locale', value: 'pl', url: origin },
      ])

      const projectListUrls: string[] = []
      const onSuperadminRequest = (req: { url: () => string; method: () => string }) => {
        const url = req.url()
        if (url.includes('/api/staff/timesheets/time-projects') && req.method() === 'GET') {
          projectListUrls.push(url)
        }
      }
      await page.route('**/api/staff/timesheets/projects/kpis**', async (route) => {
        await new Promise((resolve) => setTimeout(resolve, 400))
        await route.continue()
      })
      page.on('request', onSuperadminRequest)
      const kpisDone = page.waitForResponse(
        (res) => new URL(res.url()).pathname === '/api/staff/timesheets/projects/kpis',
      )

      await page.goto('/backend/staff/time-tracking/projects', { waitUntil: 'domcontentloaded' })
      await expect(page.getByText(projectName)).toBeVisible({ timeout: 30_000 })
      // Wait for the delayed KPI response to settle and flush React renders; row must not be overwritten
      await kpisDone
      await page.evaluate(
        () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
      )
      await expect(page.getByText(projectName)).toBeVisible()
      expect(
        projectListUrls.some((url) => new URL(url).searchParams.get('mine') === '1'),
        `initial tab=all load must not send mine=1 (saw: ${projectListUrls.join(', ')})`,
      ).toBe(false)

      page.off('request', onSuperadminRequest)
      await page.unroute('**/api/staff/timesheets/projects/kpis**')

      // 2. Non-superadmin multi-org manager with Parent selected (different from homeOrgId)
      const roleName = `qa-11972-pm-${stamp}`
      roleId = await createRoleFixture(request, superadminToken, { name: roleName, tenantId })
      await setRoleAclFeatures(request, superadminToken, {
        roleId,
        organizations: [homeOrgId, parentOrgId, childOrgId],
        features: [
          'staff.timesheets.projects.view',
          'staff.timesheets.projects.manage',
          'staff.timesheets.view',
          'customers.companies.view',
        ],
      })
      const managerEmail = `qa-11972-${stamp}@acme.com`
      const managerPassword = `QaPass!${stamp}`
      userId = await createUserFixture(request, superadminToken, {
        email: managerEmail,
        password: managerPassword,
        organizationId: homeOrgId,
        roles: [roleId],
        name: `QA 11972 Manager ${stamp}`,
      })
      const managerToken = await getAuthToken(request, managerEmail, managerPassword)

      const managerListUrls: string[] = []
      const onManagerRequest = (req: { url: () => string; method: () => string }) => {
        if (req.url().includes('/api/staff/timesheets/time-projects') && req.method() === 'GET') {
          managerListUrls.push(req.url())
        }
      }
      page.on('request', onManagerRequest)

      await page.context().clearCookies()
      await setAuthSessionCookies(page, managerToken, { locale: 'en', baseUrl: origin })
      await page.context().addCookies([{ name: 'om_selected_org', value: parentOrgId, url: origin }])
      await page.goto('/backend/staff/time-tracking/projects', { waitUntil: 'domcontentloaded' })
      await expect(page.getByText(projectName)).toBeVisible({ timeout: 30_000 })
      expect(
        managerListUrls.some((url) => new URL(url).searchParams.get('mine') === '1'),
        `non-superadmin manager initial load must not send mine=1 (saw: ${managerListUrls.join(', ')})`,
      ).toBe(false)
      page.off('request', onManagerRequest)
    } finally {
      if (projectId && childOrgId) {
        await apiRequestWithSelectedOrg(request, 'DELETE', `${TIME_PROJECTS_PATH}?id=${encodeURIComponent(projectId)}`, {
          token: superadminToken,
          selectedOrgId: childOrgId,
        }).catch(() => undefined)
      }
      if (customerId && childOrgId) {
        await apiRequestWithSelectedOrg(request, 'DELETE', `${CUSTOMER_COMPANIES_PATH}?id=${encodeURIComponent(customerId)}`, {
          token: superadminToken,
          selectedOrgId: childOrgId,
        }).catch(() => undefined)
      }
      await deleteUserIfExists(request, superadminToken, userId)
      await deleteRoleIfExists(request, superadminToken, roleId)
      await deleteOrganizationIfExists(request, superadminToken, childOrgId)
      await deleteOrganizationIfExists(request, superadminToken, parentOrgId)
    }
  })
})
