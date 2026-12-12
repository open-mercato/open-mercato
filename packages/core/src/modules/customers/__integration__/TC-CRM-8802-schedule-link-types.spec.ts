import { expect, test } from '@playwright/test'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createCompanyFixture, createDealFixture, deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { hasAllFeatures } from '@open-mercato/shared/security/features'

export const integrationMeta = { dependsOnModules: ['customers'] }

test('TC-CRM-8802: schedule link types follow enabled modules and built-in types remain searchable', async ({ page, request }) => {
  const token = await getAuthToken(request, 'admin')
  const stamp = Date.now()
  const companyName = `QA schedule link company ${stamp}`
  const dealTitle = `QA schedule link deal ${stamp}`
  const activityTitle = `QA schedule activity ${stamp}`
  const saveActivity = process.env.OM_PRESET_BOOT === 'crm'
  let parentCompanyId: string | null = null
  let companyId: string | null = null
  let dealId: string | null = null
  let activityId: string | null = null

  try {
    const navResponse = await apiRequest(request, 'GET', '/api/auth/admin/nav', { token })
    expect(navResponse.status()).toBe(200)
    const nav = await readJsonSafe<{ grantedFeatures?: string[] }>(navResponse)
    expect(Array.isArray(nav?.grantedFeatures)).toBe(true)
    const canViewOffers = hasAllFeatures(nav?.grantedFeatures, ['sales.quotes.view'])
    const expectedTypes = ['company', 'deal', ...(canViewOffers ? ['offer'] : [])]

    parentCompanyId = saveActivity
      ? await createCompanyFixture(request, token, `QA schedule parent ${stamp}`)
      : null
    companyId = await createCompanyFixture(request, token, companyName)
    dealId = await createDealFixture(request, token, { title: dealTitle, companyIds: [companyId] })

    await login(page, 'admin')
    await page.goto(`/backend/customers/companies-v2/${parentCompanyId ?? companyId}`, { waitUntil: 'domcontentloaded' })
    await page.getByRole('tab', { name: 'Activity log', exact: true }).click()
    await page.getByRole('tabpanel').getByRole('button', { name: 'Schedule', exact: true }).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Task', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'New task', exact: true })
    await expect(dialog.locator('[data-schedule-link-types-loading]')).toHaveAttribute('data-schedule-link-types-loading', 'false')
    await dialog.getByRole('button', { name: '+ Add link', exact: true }).click()
    const picker = page.getByRole('dialog').filter({ has: page.locator('[data-schedule-link-type="company"]') })
    const typeButtons = picker.locator('[data-schedule-link-type]')
    await expect(typeButtons).toHaveCount(expectedTypes.length)
    expect(await typeButtons.evaluateAll((buttons) => buttons.map((button) => button.getAttribute('data-schedule-link-type')))).toEqual(expectedTypes)
    await expect(picker.getByRole('button', { name: 'Offer', exact: true })).toHaveCount(canViewOffers ? 1 : 0)

    const search = picker.getByPlaceholder('Search...', { exact: true })
    for (const [index, link] of [
      { type: 'Company', path: '/api/customers/companies', label: companyName },
      { type: 'Deal', path: '/api/customers/deals', label: dealTitle },
    ].entries()) {
      if (saveActivity && index > 0) await dialog.getByRole('button', { name: '+ Add link', exact: true }).click()
      await picker.getByRole('button', { name: link.type, exact: true }).click()
      const response = page.waitForResponse((candidate) => {
        const url = new URL(candidate.url())
        return url.pathname === link.path && url.searchParams.get('search') === link.label && candidate.request().method() === 'GET'
      })
      await search.fill(link.label)
      expect((await response).status()).toBe(200)
      const result = picker.getByRole('button', { name: link.label, exact: true })
      await expect(result).toBeVisible()
      if (saveActivity) await result.click()
    }

    if (saveActivity) {
      await dialog.getByPlaceholder('Activity title...').fill(activityTitle)
      const created = page.waitForResponse((candidate) =>
        new URL(candidate.url()).pathname === '/api/customers/interactions' && candidate.request().method() === 'POST',
      )
      await dialog.getByRole('button', { name: 'Save task', exact: true }).click()
      const response = await created
      expect(response.ok()).toBe(true)
      const body = await response.json() as { id?: string }
      activityId = expectId(body.id, 'Created task has an id')
      await expect(dialog).toBeHidden()

      const query = new URLSearchParams({ entityId: parentCompanyId ?? '', search: activityTitle })
      const saved = await apiRequest(request, 'GET', `/api/customers/interactions?${query}`, { token })
      expect(saved.status()).toBe(200)
      const { items } = await saved.json() as { items: Array<{ id: string; linkedEntities: unknown }> }
      expect(items.find((item) => item.id === activityId)?.linkedEntities).toMatchObject([
        { id: companyId, type: 'company' }, { id: dealId, type: 'deal' },
      ])
    }
  } finally {
    await deleteEntityIfExists(request, token, '/api/customers/interactions', activityId)
    await deleteEntityIfExists(request, token, '/api/customers/deals', dealId)
    await deleteEntityIfExists(request, token, '/api/customers/companies', companyId)
    await deleteEntityIfExists(request, token, '/api/customers/companies', parentCompanyId)
  }
})
