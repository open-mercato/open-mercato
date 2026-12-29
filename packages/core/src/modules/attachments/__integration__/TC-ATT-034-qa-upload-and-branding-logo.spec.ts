import { randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import sharp from 'sharp'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import { acknowledgeGlobalNotices, setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import {
  apiRequestWithSelectedOrg,
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { deleteAttachmentIfExists, uploadAttachmentFixture } from '@open-mercato/core/helpers/integration/attachmentsFixtures'
import { createCompanyFixture, createPersonFixture, deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { deleteGeneralEntityIfExists, expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createSalesOrderFixture, deleteSalesEntityIfExists } from '@open-mercato/core/helpers/integration/salesFixtures'

export const integrationMeta = { dependsOnModules: ['attachments', 'auth', 'customers', 'directory', 'sales'] }

const BASE_URL = process.env.BASE_URL?.trim() || 'http://localhost:3000'
const QA_SCREENSHOT_DIR = process.env.QA_SCREENSHOT_DIR?.trim() || ''

async function maybeScreenshot(page: Page, fileName: string): Promise<void> {
  if (!QA_SCREENSHOT_DIR) return
  await mkdir(QA_SCREENSHOT_DIR, { recursive: true })
  await page.screenshot({ path: path.join(QA_SCREENSHOT_DIR, fileName), fullPage: false })
}

async function createBrandedLogoPng(): Promise<Buffer> {
  const svg = Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="160" height="48" viewBox="0 0 160 48">
      <rect width="160" height="48" rx="10" fill="#0f766e"/>
      <circle cx="24" cy="24" r="12" fill="#5eead4"/>
      <text x="44" y="30" font-family="sans-serif" font-size="18" font-weight="700" fill="#ffffff">ACME QA</text>
    </svg>`,
  )
  return sharp(svg).png().toBuffer()
}

async function listRecordAttachments(
  request: Parameters<typeof apiRequest>[0],
  token: string,
  entityId: string,
  recordId: string,
): Promise<Array<{ id: string; fileName: string }>> {
  const query = new URLSearchParams({ entityId, recordId }).toString()
  const response = await apiRequest(request, 'GET', `/api/attachments?${query}`, { token })
  expect(response.status()).toBe(200)
  const body = await readJsonSafe<{ items?: Array<{ id: string; fileName: string }> }>(response)
  return body?.items ?? []
}

async function postUpload(
  request: Parameters<typeof apiRequest>[0],
  token: string,
  entityId: string,
  recordId: string,
  fileName: string,
  content = 'qa upload verification',
) {
  return request.post('/api/attachments', {
    headers: { Authorization: `Bearer ${token}` },
    multipart: {
      entityId,
      recordId,
      file: {
        name: fileName,
        mimeType: 'text/plain',
        buffer: Buffer.from(content, 'utf8'),
      },
    },
  })
}

test.describe('TC-ATT-034: QA fixes for sidebar branding logo (#12328) and upload owner manage grants (#12327)', () => {
  test('renders active organization sidebar logo for same-org users without Directory grants while denying downloads, unrelated org files, and cross-org reads', async ({
    browser,
    request,
  }) => {
    test.slow()
    const superadminToken = await getAuthToken(request, 'superadmin')
    const { tenantId } = getTokenContext(superadminToken)
    const stamp = randomUUID().slice(0, 8)
    const orgAName = `QA Brand Org A ${stamp}`
    const orgBName = `QA Brand Org B ${stamp}`
    const roleIds: string[] = []
    const userIds: string[] = []
    const orgIds: string[] = []
    let logoAttachmentId: string | null = null
    let unrelatedOrgAttachmentId: string | null = null

    try {
      const createOrg = async (name: string) => {
        const res = await apiRequest(request, 'POST', '/api/directory/organizations', {
          token: superadminToken,
          data: { name, tenantId },
        })
        expect(res.status()).toBe(201)
        const id = expectId((await readJsonSafe<{ id?: string }>(res))?.id, 'organization id')
        orgIds.push(id)
        return id
      }
      const orgAId = await createOrg(orgAName)
      const orgBId = await createOrg(orgBName)

      const createScopedUser = async (
        suffix: string,
        organizationId: string,
        features: string[],
      ): Promise<{ email: string; password: string; token: string }> => {
        const roleId = await createRoleFixture(request, superadminToken, {
          name: `qa-12328-${suffix}-${stamp}`,
          tenantId,
        })
        roleIds.push(roleId)
        await setRoleAclFeatures(request, superadminToken, {
          roleId,
          features,
          organizations: [organizationId],
        })
        const email = `qa-12328-${suffix}-${stamp}@example.com`
        const password = `QaBrand-${stamp}-1!`
        const userId = await createUserFixture(request, superadminToken, {
          email,
          password,
          organizationId,
          roles: [roleId],
        })
        userIds.push(userId)
        const token = await getAuthToken(request, email, password)
        return { email, password, token }
      }

      const orgAdmin = await createScopedUser('admin', orgAId, [
        'directory.organizations.view',
        'directory.organizations.manage',
        'attachments.view',
        'attachments.manage',
      ])
      // Mirrors the default employee role: has dashboards.view + attachments.view but NO directory.* permissions
      const orgEmployee = await createScopedUser('employee', orgAId, ['dashboards.view', 'attachments.view'])
      const otherOrgUser = await createScopedUser('other-org', orgBId, ['attachments.view'])

      // 1. Admin uploads an organization logo on /backend/directory/branding and saves
      const logoPng = await createBrandedLogoPng()
      const adminContext = await browser.newContext({ baseURL: BASE_URL, viewport: { width: 1280, height: 800 } })
      try {
        const adminPage = await adminContext.newPage()
        await adminPage.addInitScript(() => window.localStorage.setItem('om:sidebarCollapsed', '0'))
        await acknowledgeGlobalNotices(adminPage, BASE_URL)
        await setAuthSessionCookies(adminPage, orgAdmin.token, { baseUrl: BASE_URL, locale: 'en' })
        await adminPage.context().addCookies([
          { name: 'om_selected_org', value: orgAId, url: BASE_URL, sameSite: 'Lax' },
          { name: 'om_sidebar_collapsed', value: '0', url: BASE_URL, sameSite: 'Lax' },
        ])

        await adminPage.goto('/backend/directory/branding', { waitUntil: 'domcontentloaded' })
        await expect(adminPage.getByRole('heading', { name: 'Organization branding' })).toBeVisible()
        await adminPage.locator('#organization-logo-file').setInputFiles({
          name: `qa-brand-logo-${stamp}.png`,
          mimeType: 'image/png',
          buffer: logoPng,
        })
        const preserveSwitch = adminPage.getByRole('switch', { name: 'Keep the aspect ratio' })
        await preserveSwitch.click()

        const uploadPromise = adminPage.waitForResponse(
          (res) => res.url().includes('/api/attachments') && res.request().method() === 'POST',
        )
        await adminPage.getByRole('button', { name: 'Save branding' }).click()
        const uploadRes = await uploadPromise
        expect(uploadRes.status()).toBe(200)
        const uploadBody = (await uploadRes.json().catch(() => null)) as { item?: { id?: string; url?: string } } | null
        logoAttachmentId = expectId(uploadBody?.item?.id, 'uploaded logo attachment id')
        await expect(adminPage.getByText('Organization branding updated').first()).toBeVisible()

        // Confirm sidebar logo renders cleanly for admin
        const adminSidebarLogo = adminPage.locator(`img[src*="/api/attachments/file/${logoAttachmentId}"]`).first()
        await expect(adminSidebarLogo).toBeVisible()
        await expect.poll(async () => adminSidebarLogo.evaluate((el) => (el as HTMLImageElement).naturalWidth)).toBeGreaterThan(0)
        await maybeScreenshot(adminPage, 'qa-12328-admin-branding-logo.png')
      } finally {
        await adminContext.close()
      }

      // Upload a second, unrelated private PNG to directory.organization (NOT set as logoUrl)
      const unrelated = await uploadAttachmentFixture(request, orgAdmin.token, {
        entityId: 'directory.organization',
        recordId: orgAId,
        partitionCode: 'privateAttachments',
        fileName: `qa-unrelated-org-doc-${stamp}.png`,
        mimeType: 'image/png',
        buffer: logoPng,
      })
      unrelatedOrgAttachmentId = unrelated.id

      // 2. Employee without directory.organizations.view signs in and sees the sidebar logo cleanly rendered
      const empContext = await browser.newContext({ baseURL: BASE_URL, viewport: { width: 1280, height: 800 } })
      try {
        const empPage = await empContext.newPage()
        await empPage.addInitScript(() => window.localStorage.setItem('om:sidebarCollapsed', '0'))
        await acknowledgeGlobalNotices(empPage, BASE_URL)
        await setAuthSessionCookies(empPage, orgEmployee.token, { baseUrl: BASE_URL, locale: 'en' })
        await empPage.context().addCookies([
          { name: 'om_selected_org', value: orgAId, url: BASE_URL, sameSite: 'Lax' },
          { name: 'om_sidebar_collapsed', value: '0', url: BASE_URL, sameSite: 'Lax' },
        ])

        const logoResponsePromise = empPage.waitForResponse(
          (res) => res.url().includes(`/api/attachments/file/${logoAttachmentId}`) && res.request().method() === 'GET',
        )
        await empPage.goto('/backend', { waitUntil: 'domcontentloaded' })
        const logoResponse = await logoResponsePromise
        expect(logoResponse.status(), 'Employee sidebar logo request must return 200').toBe(200)

        const empSidebarLink = empPage
          .locator('a[aria-label="Go to dashboard"]')
          .filter({ hasText: orgAName })
          .first()
        if (!(await empSidebarLink.isVisible().catch(() => false))) {
          await empPage.getByRole('button', { name: 'Toggle sidebar' }).click()
        }
        await expect(empSidebarLink).toBeVisible()
        const empSidebarLogo = empSidebarLink.locator(`img[src*="/api/attachments/file/${logoAttachmentId}"]`).first()
        await expect(empSidebarLogo).toBeVisible()
        const imgState = await empSidebarLogo.evaluate((el) => {
          const img = el as HTMLImageElement
          return { complete: img.complete, naturalWidth: img.naturalWidth, naturalHeight: img.naturalHeight }
        })
        expect(imgState.complete).toBe(true)
        expect(imgState.naturalWidth).toBeGreaterThan(0)
        expect(imgState.naturalHeight).toBeGreaterThan(0)
        await maybeScreenshot(empPage, 'qa-12328-employee-sidebar-logo.png')
      } finally {
        await empContext.close()
      }

      // 3. Narrow policy enforcement checks via isolated API clients
      await withCredentialIsolatedRequest(async (client) => {
        const inlineRes = await apiRequestWithSelectedOrg(client, 'GET', `/api/attachments/file/${logoAttachmentId}`, {
          token: orgEmployee.token,
          selectedOrgId: orgAId,
        })
        expect(inlineRes.status()).toBe(200)
        expect(inlineRes.headers()['cache-control']).toBe('private, no-store')

        const downloadRes = await apiRequestWithSelectedOrg(client, 'GET', `/api/attachments/file/${logoAttachmentId}?download=1`, {
          token: orgEmployee.token,
          selectedOrgId: orgAId,
        })
        expect(
          downloadRes.status(),
          `Forced download of org logo must still be denied without directory view (headers=${JSON.stringify(downloadRes.headers())})`,
        ).toBe(403)

        const unrelatedRes = await apiRequestWithSelectedOrg(client, 'GET', `/api/attachments/file/${unrelatedOrgAttachmentId}`, {
          token: orgEmployee.token,
          selectedOrgId: orgAId,
        })
        expect(unrelatedRes.status(), 'Unrelated private organization attachment must remain denied').toBe(403)

        const libraryRes = await apiRequestWithSelectedOrg(client, 'GET', '/api/attachments/library?page=1&pageSize=50', {
          token: orgEmployee.token,
          selectedOrgId: orgAId,
        })
        expect(libraryRes.status()).toBe(200)
        const libraryBody = await readJsonSafe<{ items?: Array<{ id: string }> }>(libraryRes)
        const listedIds = new Set((libraryBody?.items ?? []).map((item) => item.id))
        expect(listedIds.has(logoAttachmentId!)).toBe(false)
        expect(listedIds.has(unrelatedOrgAttachmentId!)).toBe(false)
      })

      // 4. Cross-organization user cannot render Org A's logo
      await withCredentialIsolatedRequest(async (client) => {
        const crossOrgRes = await apiRequestWithSelectedOrg(client, 'GET', `/api/attachments/file/${logoAttachmentId}`, {
          token: otherOrgUser.token,
          selectedOrgId: orgBId,
        })
        expect([403, 404]).toContain(crossOrgRes.status())
      })
    } finally {
      await deleteAttachmentIfExists(request, superadminToken, unrelatedOrgAttachmentId)
      await deleteAttachmentIfExists(request, superadminToken, logoAttachmentId)
      for (const userId of userIds) await deleteUserIfExists(request, superadminToken, userId)
      for (const roleId of roleIds) await deleteRoleIfExists(request, superadminToken, roleId)
      for (const orgId of orgIds) await deleteGeneralEntityIfExists(request, superadminToken, '/api/directory/organizations', orgId)
    }
  })

  test('denies attachment uploads for view-only and attachments-only roles on person, company, and sales order while allowing authorized managers', async ({
    browser,
    request,
  }) => {
    test.slow()
    const adminToken = await getAuthToken(request, 'superadmin')
    const { tenantId, organizationId } = getTokenContext(adminToken)
    const stamp = randomUUID().slice(0, 8)
    const roleIds: string[] = []
    const userIds: string[] = []
    let personId: string | null = null
    let companyId: string | null = null
    let orderId: string | null = null
    const createdAttachmentIds: string[] = []

    try {
      personId = await createPersonFixture(request, adminToken, {
        firstName: 'QA',
        lastName: `UploadGuard-${stamp}`,
        displayName: `QA UploadGuard ${stamp}`,
      })
      companyId = await createCompanyFixture(request, adminToken, `QA Company ${stamp}`)
      orderId = await createSalesOrderFixture(request, adminToken)

      const createRoleUser = async (suffix: string, features: string[]) => {
        const roleId = await createRoleFixture(request, adminToken, {
          name: `qa-12327-${suffix}-${stamp}`,
          tenantId,
        })
        roleIds.push(roleId)
        await setRoleAclFeatures(request, adminToken, {
          roleId,
          features,
          organizations: [organizationId],
        })
        const email = `qa-12327-${suffix}-${stamp}@example.com`
        const password = `QaUpload-${stamp}-1!`
        const userId = await createUserFixture(request, adminToken, {
          email,
          password,
          organizationId,
          roles: [roleId],
        })
        userIds.push(userId)
        const token = await getAuthToken(request, email, password)
        return { email, password, token }
      }

      // Role A: People view-only + Attachments view/manage
      const viewOnlyUser = await createRoleUser('view-only', [
        'customers.people.view',
        'attachments.view',
        'attachments.manage',
      ])
      // Role B: Attachments view/manage ONLY (no Customers or Sales)
      const attachmentsOnlyUser = await createRoleUser('attachments-only', [
        'attachments.view',
        'attachments.manage',
      ])
      // Role C: People manage + Attachments view/manage (positive control, still no Company manage)
      const peopleManager = await createRoleUser('people-manager', [
        'customers.people.view',
        'customers.people.manage',
        'attachments.view',
        'attachments.manage',
      ])

      // Scenario 1 (UI): view-only user opens person's Files tab and attempts upload -> 403, error alert, nothing saved
      const viewCtx = await browser.newContext({ baseURL: BASE_URL, viewport: { width: 1280, height: 800 } })
      try {
        const page = await viewCtx.newPage()
        await acknowledgeGlobalNotices(page, BASE_URL)
        await setAuthSessionCookies(page, viewOnlyUser.token, { baseUrl: BASE_URL, locale: 'en' })
        await page.goto(`/backend/customers/people-v2/${personId}?tab=files`, { waitUntil: 'domcontentloaded' })

        const section = page.locator('[data-component-handle*="AttachmentsSection"]')
        await expect(section.locator('input[type="file"]')).toBeAttached()

        const deniedUploadPromise = page.waitForResponse(
          (res) => res.url().includes('/api/attachments') && res.request().method() === 'POST',
        )
        await section.locator('input[type="file"]').setInputFiles({
          name: `view-only-blocked-${stamp}.txt`,
          mimeType: 'text/plain',
          buffer: Buffer.from('should not be stored', 'utf8'),
        })
        const deniedRes = await deniedUploadPromise
        expect(deniedRes.status(), 'View-only upload on person Files tab must return 403').toBe(403)
        await expect(section.getByRole('alert')).toBeVisible()
        await expect(section.getByRole('button', { name: `view-only-blocked-${stamp}.txt` })).toHaveCount(0)
        await maybeScreenshot(page, 'qa-12327-view-only-upload-denied.png')

        // Reload to prove nothing was persisted
        await page.reload({ waitUntil: 'domcontentloaded' })
        await expect(section.getByRole('button', { name: `view-only-blocked-${stamp}.txt` })).toHaveCount(0)
      } finally {
        await viewCtx.close()
      }

      // Scenario 2 (API): attachments-only user attempts POST /api/attachments on person, company, and sales order -> all 403
      await withCredentialIsolatedRequest(async (client) => {
        for (const [label, entityId, recordId] of [
          ['person', 'customers:customer_entity', personId!],
          ['company', 'customers:customer_entity', companyId!],
          ['sales order', 'sales:sales_order', orderId!],
        ] as const) {
          const res = await postUpload(client, attachmentsOnlyUser.token, entityId, recordId, `no-access-${label}-${stamp}.txt`)
          expect(res.status(), `Attachments-only upload to ${label} must return 403`).toBe(403)
        }
      })
      expect(await listRecordAttachments(request, adminToken, 'customers:customer_entity', personId)).toEqual([])
      expect(await listRecordAttachments(request, adminToken, 'customers:customer_entity', companyId)).toEqual([])
      expect(await listRecordAttachments(request, adminToken, 'sales:sales_order', orderId)).toEqual([])

      // Scenario 3 (Positive + asymmetric control): people manager CAN upload to person, CANNOT upload to company
      await withCredentialIsolatedRequest(async (client) => {
        const companyDenied = await postUpload(
          client,
          peopleManager.token,
          'customers:customer_entity',
          companyId!,
          `asymmetric-company-${stamp}.txt`,
        )
        expect(companyDenied.status(), 'People manager must be denied uploading to a company').toBe(403)
      })

      const mgrCtx = await browser.newContext({ baseURL: BASE_URL, viewport: { width: 1280, height: 800 } })
      try {
        const page = await mgrCtx.newPage()
        await acknowledgeGlobalNotices(page, BASE_URL)
        await setAuthSessionCookies(page, peopleManager.token, { baseUrl: BASE_URL, locale: 'en' })
        await page.goto(`/backend/customers/people-v2/${personId}?tab=files`, { waitUntil: 'domcontentloaded' })

        const section = page.locator('[data-component-handle*="AttachmentsSection"]')
        const allowedName = `authorized-person-${stamp}.txt`
        const okUploadPromise = page.waitForResponse(
          (res) => res.url().includes('/api/attachments') && res.request().method() === 'POST',
        )
        await section.locator('input[type="file"]').setInputFiles({
          name: allowedName,
          mimeType: 'text/plain',
          buffer: Buffer.from('authorized upload content', 'utf8'),
        })
        const okRes = await okUploadPromise
        expect(okRes.status(), 'Authorized people manager upload must return 200').toBe(200)
        const okBody = (await okRes.json().catch(() => null)) as { item?: { id?: string } } | null
        if (okBody?.item?.id) createdAttachmentIds.push(okBody.item.id)
        await expect(section.getByRole('button', { name: allowedName, exact: true })).toBeVisible()
        await maybeScreenshot(page, 'qa-12327-authorized-upload-allowed.png')
      } finally {
        await mgrCtx.close()
      }
    } finally {
      for (const attId of createdAttachmentIds) await deleteAttachmentIfExists(request, adminToken, attId)
      if (personId) {
        const leftover = await listRecordAttachments(request, adminToken, 'customers:customer_entity', personId).catch(() => [])
        for (const item of leftover) await deleteAttachmentIfExists(request, adminToken, item.id)
      }
      if (orderId) await deleteSalesEntityIfExists(request, adminToken, '/api/sales/orders', orderId)
      if (companyId) await deleteEntityIfExists(request, adminToken, '/api/customers/companies', companyId)
      if (personId) await deleteEntityIfExists(request, adminToken, '/api/customers/people', personId)
      for (const userId of userIds) await deleteUserIfExists(request, adminToken, userId)
      for (const roleId of roleIds) await deleteRoleIfExists(request, adminToken, roleId)
    }
  })
})
