import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import { createCompanyFixture, createPersonFixture, deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { fillControlledInput } from '@open-mercato/core/helpers/integration/ui'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'

export const integrationMeta = { dependsOnModules: ['auth', 'customers'] }

test.use({ locale: 'en-US', timezoneId: 'America/Los_Angeles' })

test('TC-CRM-8390 UI: ends employment, retries the overview refresh, and links the person again', async ({ page, request, baseURL }, testInfo) => {
  const token = await getAuthToken(request, 'admin')
  const stamp = randomUUID().slice(0, 8)
  const companyName = `Employment company ${stamp}`
  const displayName = `Employee ${stamp}`
  let companyId: string | null = null
  let personId: string | null = null
  let overviewPath = ''
  try {
    companyId = await createCompanyFixture(request, token, companyName)
    personId = await createPersonFixture(request, token, {
      firstName: 'Employee', lastName: stamp, displayName, companyEntityId: companyId,
    })
    overviewPath = `/api/customers/companies/${companyId}`
    await setAuthSessionCookies(page, token, { baseUrl: baseURL, locale: 'en' })
    const activePeoplePath = `/api/customers/companies/${companyId}/people`
    const activePeopleLoaded = page.waitForResponse((response) => {
      const url = new URL(response.url())
      return url.pathname === activePeoplePath && url.searchParams.get('employmentStatus') !== 'ended'
        && response.request().method() === 'GET' && response.ok()
    }, { timeout: 10_000 })
    const overviewLoaded = page.waitForResponse(
      (response) => new URL(response.url()).pathname === overviewPath && response.request().method() === 'GET' && response.ok(),
      { timeout: 10_000 },
    )
    await page.goto(`/backend/customers/companies-v2/${companyId}?tab=people`, { waitUntil: 'domcontentloaded' })
    await Promise.all([activePeopleLoaded, overviewLoaded])
    const { endedOn, expectedDate, dayButton } = await page.evaluate(() => {
      const now = new Date()
      const previousMonth = new Date(Date.UTC(now.getFullYear(), now.getMonth() - 1, 15))
      const month = new Intl.DateTimeFormat('en-US', { month: 'long', timeZone: 'UTC' }).format(previousMonth)
      return {
        endedOn: previousMonth.toISOString().slice(0, 10),
        expectedDate: new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeZone: 'UTC' }).format(previousMonth),
        dayButton: `${month} 15th, ${previousMonth.getUTCFullYear()}`,
      }
    })

    const peopleTab = page.getByRole('tab', { name: /^People\b/ })
    const personRow = page.getByRole('row').filter({ hasText: displayName })
    const activeActions = personRow.getByRole('button', { name: 'Open actions', exact: true })
    const history = page.getByRole('region', { name: 'Former employees' })
    const formerPerson = history.getByRole('link', { name: displayName, exact: true })
    const endDialog = page.getByRole('dialog', { name: 'End employment' })
    async function openEndDialog() {
      const endItem = page.getByRole('menu').getByRole('menuitem', { name: 'End employment', exact: true })
      const deadline = Date.now() + 10_000
      while (Date.now() < deadline) {
        if (await endDialog.isVisible().catch(() => false)) return
        await activeActions.focus()
        const expanded = await activeActions.getAttribute('aria-expanded').catch(() => null)
        if (expanded !== 'true') {
          await activeActions.press('Enter').catch(() => {})
        }
        const itemVisible = await expect(endItem).toBeVisible({ timeout: 1_200 }).then(() => true).catch(() => false)
        if (!itemVisible) {
          await activeActions.click({ timeout: 1_500 }).catch(() => {})
        }
        if (await endItem.isVisible().catch(() => false)) {
          await endItem.press('Enter').catch(() => endItem.click({ timeout: 1_500 }).catch(() => {}))
          if (await expect(endDialog).toBeVisible({ timeout: 2_000 }).then(() => true).catch(() => false)) return
        }
        await page.keyboard.press('Escape').catch(() => {})
        await page.waitForTimeout(150)
      }
      await expect(endDialog).toBeVisible({ timeout: 5_000 })
    }

    await expect(peopleTab).toHaveAttribute('aria-selected', 'true')
    await expect(activeActions).toBeVisible()
    await openEndDialog()
    await page.keyboard.press('Escape')
    await expect(endDialog).toBeHidden({ timeout: 5_000 })
    await expect(activeActions).toBeVisible()
    await expect(history).toBeHidden()

    await openEndDialog()
    const departureDate = endDialog.getByRole('button', { name: 'Departure date', exact: true })
    const prevMonthButton = page.getByRole('button', { name: /^Go to previous month:/ })
    const pickerDeadline = Date.now() + 6_000
    while (Date.now() < pickerDeadline) {
      if (await prevMonthButton.isVisible().catch(() => false)) break
      await departureDate.click({ timeout: 2_000 }).catch(() => {})
      if (await expect(prevMonthButton).toBeVisible({ timeout: 1_500 }).then(() => true).catch(() => false)) break
    }
    await expect(prevMonthButton).toBeVisible({ timeout: 5_000 })
    await prevMonthButton.click()
    const calendarDay = page.getByRole('button', { name: new RegExp(dayButton) })
    await expect(calendarDay).toBeVisible({ timeout: 5_000 })
    await calendarDay.click()
    await expect(calendarDay).toBeHidden({ timeout: 5_000 })
    await expect(departureDate).toContainText(expectedDate, { timeout: 5_000 })
    await testInfo.attach('end-employment-dialog', { body: await endDialog.screenshot({ animations: 'disabled' }), contentType: 'image/png' })
    let allowOverviewRefresh = false
    const overviewRouteHandler = async (route: Parameters<Parameters<typeof page.route>[1]>[0]) => {
      if (allowOverviewRefresh || route.request().method() !== 'GET') {
        await route.continue().catch(() => {})
      } else {
        await route.fulfill({ status: 503, json: { error: 'Temporary overview refresh failure' } }).catch(() => {})
      }
    }
    await page.route((url) => url.pathname === overviewPath, overviewRouteHandler)
    const endPath = `/api/customers/people/${personId}/companies/${companyId}/end`
    const endWrite = page.waitForResponse(
      (response) => response.request().method() === 'POST' && new URL(response.url()).pathname === endPath,
      { timeout: 10_000 },
    )
    await departureDate.press('Control+Enter')
    const writeResponse = await endWrite
    expect(writeResponse.ok()).toBeTruthy()
    const submitted = writeResponse.request()
    expect(submitted.headers()[OPTIMISTIC_LOCK_HEADER_NAME]).toBeTruthy()
    expect(submitted.postDataJSON()).toEqual({ endedOn, timezone: 'America/Los_Angeles' })
    await expect(endDialog).toBeHidden()
    await expect(activeActions).toBeHidden()
    await expect(formerPerson).toBeVisible()
    await expect(formerPerson).toHaveAttribute('href', new RegExp(`/backend/customers/people(?:-v2)?/${personId}(?:\\?.*)?$`))
    await expect(history.getByRole('cell', { name: expectedDate, exact: true })).toBeVisible()

    const refreshError = page.getByRole('alert').filter({ hasText: 'Could not refresh company details.' })
    await expect(refreshError).toBeVisible()
    await expect(peopleTab).toHaveAttribute('aria-selected', 'true')
    await expect(peopleTab).toHaveText(/People\s*1/)
    allowOverviewRefresh = true
    const retriedOverview = page.waitForResponse(
      (response) => new URL(response.url()).pathname === overviewPath && response.request().method() === 'GET' && response.ok(),
      { timeout: 10_000 },
    )
    await refreshError.getByRole('button', { name: 'Retry', exact: true }).click()
    await retriedOverview
    await page.unroute((url) => url.pathname === overviewPath, overviewRouteHandler).catch(() => {})
    await expect(refreshError).toBeHidden()
    await expect(peopleTab).toHaveText('People')
    await expect(formerPerson).toBeVisible()

    const reloadOverview = page.waitForResponse(
      (response) => new URL(response.url()).pathname === overviewPath && response.request().method() === 'GET' && response.ok(),
      { timeout: 10_000 },
    )
    await page.reload({ waitUntil: 'domcontentloaded' })
    await reloadOverview
    await expect(formerPerson).toBeVisible()
    await expect(activeActions).toBeHidden()
    await testInfo.attach('former-employees', { body: await history.screenshot({ animations: 'disabled' }), contentType: 'image/png' })

    const linkButton = page.getByRole('button', { name: 'Link existing person', exact: true })
    const linkDialog = page.getByRole('dialog', { name: 'Link people' })
    const linkOpenDeadline = Date.now() + 8_000
    while (Date.now() < linkOpenDeadline) {
      if (await linkDialog.isVisible().catch(() => false)) break
      await linkButton.click({ timeout: 2_000 }).catch(() => {})
      if (await expect(linkDialog).toBeVisible({ timeout: 1_500 }).then(() => true).catch(() => false)) break
    }
    await expect(linkDialog).toBeVisible({ timeout: 5_000 })
    const peopleSearch = page.waitForResponse((response) => {
      const url = new URL(response.url())
      return response.request().method() === 'GET'
        && url.pathname === '/api/customers/people'
        && url.searchParams.get('search') === displayName
        && response.ok()
    }, { timeout: 10_000 })
    await fillControlledInput(linkDialog.getByPlaceholder(/Search all people/i), displayName)
    await peopleSearch
    const candidate = linkDialog.getByText(displayName, { exact: true }).first()
    await expect(candidate).toBeVisible({ timeout: 5_000 })
    await candidate.click()
    const submitLink = linkDialog.getByRole('button', { name: 'Link person', exact: true })
    await expect(submitLink).toBeEnabled({ timeout: 5_000 })
    await submitLink.click()
    await expect(linkDialog).toBeHidden({ timeout: 10_000 })
    await expect(activeActions).toBeVisible()
    await expect(history).toBeHidden()
  } finally {
    if (overviewPath) {
      await page.unroute((url) => url.pathname === overviewPath).catch(() => {})
    }
    await deleteEntityIfExists(request, token, '/api/customers/people', personId).catch(() => {})
    await deleteEntityIfExists(request, token, '/api/customers/companies', companyId).catch(() => {})
  }
})
