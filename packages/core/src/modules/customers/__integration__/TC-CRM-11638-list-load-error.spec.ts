import { expect, test } from '@playwright/test'
import { login } from '@open-mercato/core/helpers/integration/auth'

for (const list of ['people', 'companies', 'deals']) {
  for (const width of [390, 1280]) {
    test(`TC-CRM-11638: ${list} distinguishes an unavailable list from an empty list at ${width}px`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width, height: 850 })
      await login(page, 'admin')
      let unavailable = true
      await page.route(`**/api/customers/${list}?**`, (route) => route.fulfill({
        status: unavailable ? 503 : 200,
        json: unavailable ? { error: 'Synthetic failure' } : { items: [], total: 0, totalPages: 1 },
      }))
      await page.goto(`/backend/customers/${list}`)
      const table = page.getByRole('main').getByRole('table').first()
      const error = table.getByRole('alert')
      await expect(error).toBeVisible()
      await expect(error).toHaveText(list === 'people' ? 'Synthetic failure' : `Unable to load ${list} list`)
      const empty = table.getByText(`No ${list} yet`, { exact: true })
      await expect(empty).toHaveCount(0)
      if (process.env.PW_CAPTURE_SCREENSHOTS === '1') {
        await testInfo.attach(`${list}-unavailable-${width}`, {
          body: await page.screenshot({ animations: 'disabled' }),
          contentType: 'image/png',
        })
      }
      unavailable = false
      await page.getByRole('button', { name: 'Refresh', exact: true }).click()
      await expect(empty).toBeVisible()
      await expect(error).toHaveCount(0)
    })
  }
}

test('a failed refresh hides the previous page and its cache status until recovery', async ({ page }) => {
  await login(page, 'admin')
  let unavailable = false
  await page.route('**/api/customers/people?**', (route) => route.fulfill(unavailable
    ? { status: 503, json: { error: 'Synthetic failure' } }
    : {
        headers: { 'x-om-cache': 'hit' },
        json: { items: [{ id: '7dd35a7a-1e79-447a-b994-000000000001', display_name: 'Synthetic QA person' }], total: 1, totalPages: 1 },
      }))
  await page.goto('/backend/customers/people')
  const main = page.getByRole('main')
  const record = main.getByText('Synthetic QA person', { exact: true }).first()
  const cacheStatus = main.getByLabel('Cache HIT', { exact: true })
  const refresh = main.getByRole('button', { name: 'Refresh', exact: true })
  await expect(record).toBeVisible()
  await expect(cacheStatus).toBeVisible()

  unavailable = true
  await refresh.click()
  await expect(main.getByRole('table').first().getByRole('alert')).toHaveText('Synthetic failure')
  await expect(record).toHaveCount(0)
  await expect(cacheStatus).toHaveCount(0)

  unavailable = false
  await refresh.click()
  await expect(record).toBeVisible()
  await expect(cacheStatus).toBeVisible()
})

test('the people list falls back to the localized message when the server sends none', async ({ page }) => {
  await login(page, 'admin')
  let unavailable = true
  await page.route('**/api/customers/people?**', (route) => route.fulfill(unavailable
    ? { status: 503, json: {} }
    : { json: { items: [], total: 0, totalPages: 1 } }))
  await page.goto('/backend/customers/people')
  const table = page.getByRole('main').getByRole('table').first()
  await expect(table.getByRole('alert')).toHaveText('Unable to load people list')
  await expect(table.getByText('No people yet', { exact: true })).toHaveCount(0)
  unavailable = false
  await page.getByRole('button', { name: 'Refresh', exact: true }).click()
  await expect(table.getByText('No people yet', { exact: true })).toBeVisible()
  await expect(table.getByRole('alert')).toHaveCount(0)
})
