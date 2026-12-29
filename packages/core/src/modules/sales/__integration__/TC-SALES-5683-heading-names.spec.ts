import { expect, test } from '@playwright/test'
import { login } from '@open-mercato/core/helpers/integration/auth'

const SALES_HEADING_PAGES = [
  {
    name: 'sales orders',
    url: '/backend/sales/orders',
    title: 'Sales orders',
    subtitle: 'Review documents with customer context, totals, and channels.',
  },
  {
    name: 'sales quotes',
    url: '/backend/sales/quotes',
    title: 'Sales quotes',
    subtitle: 'Review documents with customer context, totals, and channels.',
  },
  {
    name: 'sales channels',
    url: '/backend/sales/channels',
    title: 'Sales channels',
    subtitle: 'Organize catalog offers per marketplace or storefront.',
  },
] as const

test.describe('TC-SALES-5683: page-level headings exclude subtitles from accessible names', () => {
  for (const target of SALES_HEADING_PAGES) {
    test(`keeps ${target.name} h1 accessible name exact and subtitle outside h1`, async ({ page }) => {
      await login(page, 'superadmin')
      await page.goto(target.url, { waitUntil: 'domcontentloaded' })

      const main = page.getByRole('main')
      const heading = main.getByRole('heading', { level: 1, name: target.title, exact: true })
      await expect(heading).toBeVisible()
      await expect(main.locator('h1')).toHaveCount(1)
      await expect(heading.locator('div')).toHaveCount(0)
      await expect(heading).not.toContainText(target.subtitle)
      await expect(main.getByText(target.subtitle, { exact: true })).toBeVisible()
    })
  }
})
