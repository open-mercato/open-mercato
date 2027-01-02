import { expect, test, type Page } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createCompanyFixture, deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { createMinimalRoleUser, type ScopedActor } from '@open-mercato/core/helpers/integration/scopedActorFixtures'

export const integrationMeta = { dependsOnModules: ['customers'] }

async function gotoCompaniesListReady(page: Page, url: string): Promise<void> {
  const chromeResponse = page.waitForResponse(
    (candidate) => candidate.url().includes('/api/auth/admin/nav') && candidate.request().method() === 'GET',
  )
  const listResponse = page.waitForResponse(
    (candidate) => candidate.url().includes('/api/customers/companies') && candidate.request().method() === 'GET',
  )
  await page.goto(url)
  expect((await chromeResponse).ok(), `Expected /api/auth/admin/nav to succeed on ${url}`).toBe(true)
  expect((await listResponse).ok(), `Expected /api/customers/companies to succeed on ${url}`).toBe(true)
}

test.describe('TC-CRM-15146: Companies list action permission gating', () => {
  test('hides add, row delete, bulk delete, and empty-state create CTA for view-only users while showing them to managers', async ({ browser, request }) => {
    test.slow()

    const adminToken = await getAuthToken(request, 'admin')
    const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const companyName = `QA ViewOnly Company ${stamp}`

    const actors: ScopedActor[] = []
    let companyId: string | null = null

    try {
      companyId = await createCompanyFixture(request, adminToken, companyName)

      const viewer = await createMinimalRoleUser(request, {
        label: 'crm-co-viewer',
        features: ['customers.companies.view'],
      })
      actors.push(viewer)

      const emptyViewer = await createMinimalRoleUser(request, {
        label: 'crm-co-empty-viewer',
        features: ['customers.companies.view'],
        organizations: 'fresh',
      })
      actors.push(emptyViewer)

      const manager = await createMinimalRoleUser(request, {
        label: 'crm-co-manager',
        features: ['customers.companies.view', 'customers.companies.manage'],
      })
      actors.push(manager)

      const wildcardManager = await createMinimalRoleUser(request, {
        label: 'crm-co-wildcard',
        features: ['customers.*'],
      })
      actors.push(wildcardManager)

      // 1. View-only user on populated list: add, row delete, and bulk delete are hidden; View details, Open in new tab, and Export remain available.
      {
        const context = await browser.newContext()
        try {
          const page = await context.newPage()
          await viewer.openSession(page, { locale: 'en' })

          await gotoCompaniesListReady(page, `/backend/customers/companies?search=${encodeURIComponent(companyName)}`)

          const mainContent = page.locator('#main-content')
          const row = mainContent.getByRole('row').filter({ hasText: companyName }).first()
          await expect(row).toBeVisible()

          await expect(mainContent.locator('a[href="/backend/customers/companies/create"]')).toHaveCount(0)
          await expect(mainContent.getByRole('button', { name: /Export/i })).toBeVisible()
          await expect(row.getByRole('checkbox')).toHaveCount(0)
          await expect(mainContent.getByRole('button', { name: 'Delete selected' })).toHaveCount(0)

          await row.getByRole('button', { name: 'Open actions' }).click()
          const menu = page.getByRole('menu')
          await expect(menu.getByRole('menuitem', { name: 'View details', exact: true })).toBeVisible()
          await expect(menu.getByRole('menuitem', { name: 'Open in new tab', exact: true })).toBeVisible()
          await expect(menu.getByRole('menuitem', { name: 'Delete', exact: true })).toHaveCount(0)

          await menu.getByRole('menuitem', { name: 'View details', exact: true }).click()
          await expect(page).toHaveURL(new RegExp(`/backend/customers/companies-v2/${companyId}$`))
        } finally {
          await context.close()
        }
      }

      // 2. View-only user on empty list: empty state renders with zero create CTAs.
      {
        const context = await browser.newContext()
        try {
          const page = await context.newPage()
          await emptyViewer.openSession(page, { locale: 'en' })

          await gotoCompaniesListReady(page, '/backend/customers/companies')

          const mainContent = page.locator('#main-content')
          await expect(mainContent.getByText('No companies yet')).toBeVisible()
          await expect(mainContent.locator('a[href="/backend/customers/companies/create"]')).toHaveCount(0)
        } finally {
          await context.close()
        }
      }

      // 3. Explicit manager (`customers.companies.manage`) and wildcard (`customers.*`) users keep full manage actions.
      for (const actor of [manager, wildcardManager]) {
        const context = await browser.newContext()
        try {
          const page = await context.newPage()
          await actor.openSession(page, { locale: 'en' })

          await gotoCompaniesListReady(page, `/backend/customers/companies?search=${encodeURIComponent(companyName)}`)

          const mainContent = page.locator('#main-content')
          const row = mainContent.getByRole('row').filter({ hasText: companyName }).first()
          await expect(row).toBeVisible()

          await expect(mainContent.locator('a[href="/backend/customers/companies/create"]').first()).toBeVisible()
          await expect(mainContent.getByRole('button', { name: /Export/i })).toBeVisible()

          await row.getByRole('button', { name: 'Open actions' }).click()
          const menu = page.getByRole('menu')
          await expect(menu.getByRole('menuitem', { name: 'View details', exact: true })).toBeVisible()
          await expect(menu.getByRole('menuitem', { name: 'Open in new tab', exact: true })).toBeVisible()
          await expect(menu.getByRole('menuitem', { name: 'Delete', exact: true })).toBeVisible()
          await page.keyboard.press('Escape')

          await row.getByRole('checkbox').click()
          await expect(mainContent.getByRole('button', { name: 'Delete selected' })).toBeVisible()
        } finally {
          await context.close()
        }
      }
    } finally {
      for (const actor of actors) {
        await actor.cleanup().catch(() => {})
      }
      await deleteEntityIfExists(request, adminToken, '/api/customers/companies', companyId).catch(() => {})
    }
  })
})
