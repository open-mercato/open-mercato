import { expect, test, type Locator, type Page } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import { createCompanyFixture, createDealFixture, deleteEntityIfExists, readJsonSafe } from '@open-mercato/core/helpers/integration/crmFixtures'
import { fillControlledInput } from '@open-mercato/core/helpers/integration/ui'

test.use({ timezoneId: 'Europe/Warsaw', locale: 'en-US' })

async function openDateTimePicker(page: Page, trigger: Locator, viaKeyboard = false): Promise<Locator> {
  const picker = page.getByRole('dialog').filter({ has: page.getByRole('grid') })
  const deadline = Date.now() + 8_000
  while (Date.now() < deadline) {
    if (await picker.isVisible().catch(() => false)) return picker
    if (viaKeyboard) {
      await trigger.scrollIntoViewIfNeeded().catch(() => {})
      await trigger.focus()
      await expect(trigger).toBeFocused({ timeout: 2_000 })
      await page.keyboard.press('Enter')
    } else {
      await trigger.click({ timeout: 2_000 }).catch(() => {})
    }
    const opened = await expect(picker).toBeVisible({ timeout: 1_500 }).then(() => true).catch(() => false)
    if (opened) return picker
  }
  await expect(picker).toBeVisible({ timeout: 5_000 })
  return picker
}

async function selectActivityTime(page: Page, dateTime: Locator, offsetDays: number, viaAgenda = false): Promise<string> {
  const selection = await page.evaluate((offset) => {
    const current = new Date()
    const date = new Date(current)
    date.setDate(date.getDate() + offset)
    date.setHours(9, 30, 0, 0)
    return {
      month: date.toLocaleString('en-US', { month: 'long' }),
      day: date.getDate(),
      changeMonth: current.getMonth() !== date.getMonth(),
      timestamp: date.toISOString(),
    }
  }, offsetDays)

  const picker = page.getByRole('dialog').filter({ has: page.getByRole('grid') })
  if (viaAgenda) {
    const agenda = page.getByRole('region', { name: 'Agenda', exact: true })
    const showPreview = agenda.getByRole('button', { name: 'Show week preview' })
    if (await showPreview.isVisible()) await showPreview.click()
    await agenda.getByRole('button', { name: 'Next week' }).click()
    await agenda.getByRole('button', { name: String(selection.day), exact: true }).click()
    await expect(dateTime).toHaveText('Now')
    const transfer = agenda.getByRole('button', { name: /^Use .+ for call$/ })
    await openDateTimePicker(page, transfer, true)
    await page.keyboard.press('Escape')
    await expect(picker).toBeHidden()
    await expect(dateTime).toBeFocused()
    await expect(dateTime).toHaveText('Now')
    await openDateTimePicker(page, transfer, true)
    await picker.getByRole('button', { name: 'Cancel', exact: true }).click()
    await expect(picker).toBeHidden()
    await expect(dateTime).toBeFocused()
    await expect(dateTime).toHaveText('Now')
    await openDateTimePicker(page, transfer, true)
  } else {
    await openDateTimePicker(page, dateTime)
    if (selection.changeMonth) {
      await picker.getByRole('button', { name: offsetDays < 0 ? /previous month/i : /next month/i }).click()
    }
    const dayButton = picker.getByRole('button', { name: new RegExp(`${selection.month} ${selection.day}(?!\\d)`) })
    await expect(dayButton).toBeVisible({ timeout: 5_000 })
    await dayButton.click()
  }
  await picker.getByLabel('Hour').fill('09')
  await picker.getByLabel('Minute').fill('30')
  await picker.getByRole('button', { name: 'Apply', exact: true }).click()
  await expect(picker).toBeHidden({ timeout: 5_000 })
  if (viaAgenda) await expect(dateTime).toBeFocused()
  await expect(dateTime).not.toHaveText('Now', { timeout: 5_000 })
  return selection.timestamp
}

test('logs a past meeting and plans future work from the same deal composer (#5108)', async ({ page, request, baseURL }, testInfo) => {
  const token = await getAuthToken(request, 'admin')
  let companyId: string | null = null
  let dealId: string | null = null
  const interactionIds: string[] = []

  try {
    const stamp = Date.now()
    companyId = await createCompanyFixture(request, token, `CRM Activity QA ${stamp}`)
    dealId = await createDealFixture(request, token, { title: `Renewal ${stamp}`, companyIds: [companyId] })
    await setAuthSessionCookies(page, token, { baseUrl: baseURL, locale: 'en' })
    await page.goto(`/backend/customers/deals/${dealId}?tab=activities`, { waitUntil: 'domcontentloaded' })
    await expect(page.getByRole('heading', { name: 'Add activity', exact: true })).toBeVisible({ timeout: 10_000 })
    const composer = page.getByRole('heading', { name: 'Add activity', exact: true }).locator('../..')

    const scheduleButton = page.getByRole('button', { name: 'Schedule', exact: true }).first()
    const scheduler = page.getByRole('dialog', { name: 'New meeting', exact: true })
    const schedDeadline = Date.now() + 8_000
    while (Date.now() < schedDeadline) {
      if (await scheduler.isVisible().catch(() => false)) break
      await scheduleButton.click({ timeout: 2_000 }).catch(() => {})
      if (await expect(scheduler).toBeVisible({ timeout: 1_500 }).then(() => true).catch(() => false)) break
    }
    await expect(scheduler).toBeVisible({ timeout: 5_000 })
    await scheduler.press('Escape').catch(() => page.keyboard.press('Escape'))
    await expect(scheduler).toBeHidden({ timeout: 5_000 })

    const description = composer.getByRole('textbox', { name: 'Description' })
    const dateTime = composer.getByRole('button', { name: 'Date and time', exact: true })
    const historyText = `Historical renewal meeting ${stamp}`
    const plannedText = `Upcoming renewal call ${stamp}`
    const taskText = `Prepare the renewal ${stamp}`

    const scenarios = [
      { label: 'Meeting', body: historyText, offset: -2, status: 'done', timestampField: 'occurredAt' },
      { label: 'Call', body: plannedText, offset: 7, status: 'planned', timestampField: 'scheduledAt' },
      { label: 'Task', body: taskText, offset: 2, status: 'planned', timestampField: 'scheduledAt' },
    ] as const

    for (const scenario of scenarios) {
      const typeButton = composer.getByRole('button', { name: scenario.label, exact: true }).first()
      if ((await typeButton.getAttribute('aria-pressed').catch(() => null)) !== 'true') {
        await typeButton.click()
      }
      await expect(typeButton).toHaveAttribute('aria-pressed', 'true', { timeout: 5_000 })
      await fillControlledInput(description, scenario.body)
      const timestamp = await selectActivityTime(page, dateTime, scenario.offset, scenario.label === 'Call')
      const action = scenario.status === 'planned' ? 'Schedule' : 'Log'
      const saveButton = composer.getByRole('button', { name: action + ' ' + scenario.label.toLowerCase(), exact: true })
      await expect(saveButton).toBeEnabled({ timeout: 5_000 })
      const createResponse = page.waitForResponse((response) =>
        new URL(response.url()).pathname === '/api/customers/interactions' && response.request().method() === 'POST',
      { timeout: 10_000 })
      await saveButton.click()
      const response = await createResponse
      expect(response.ok(), `interaction create returned ${response.status()}`).toBeTruthy()
      const created: { id: string } = await response.json()
      interactionIds.push(created.id)

      const listResponse = await apiRequest(request, 'GET', `/api/customers/interactions?dealId=${dealId}`, { token })
      expect(listResponse.ok()).toBeTruthy()
      const list = await readJsonSafe<{ items: Array<{ id: string }> }>(listResponse)
      expect(list?.items.find((item) => item.id === created.id)).toMatchObject({
        entityId: companyId,
        dealId,
        status: scenario.status,
        occurredAt: null,
        scheduledAt: null,
        [scenario.timestampField]: timestamp,
      })
      await expect(dateTime).toHaveText('Now', { timeout: 5_000 })
    }

    const history = page.getByRole('heading', { name: /^Interaction history/ }).locator('../..')
    await expect(history.getByText(historyText, { exact: true })).toBeVisible()
    const futureHistoryRow = history.getByRole('button').filter({ hasText: plannedText })
    await expect(futureHistoryRow.getByRole('button', { name: 'Mark done', exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: new RegExp(`^${plannedText} `) })).toBeVisible()
    await expect(page.getByRole('button', { name: new RegExp(`^${taskText} `) })).toBeVisible()
    if (process.env.PW_CAPTURE_SCREENSHOTS === '1') {
      await page.screenshot({ path: testInfo.outputPath('activity-history-and-planned.png'), fullPage: true })
    }

    const dealTitle = page.getByRole('textbox', { name: /^Title\b/ })
    const formWasCollapsed = !(await dealTitle.isVisible())
    await page.setViewportSize({ width: 390, height: 844 })
    await expect.poll(() => page.evaluate(() => window.innerWidth), { timeout: 5_000 }).toBe(390)
    if (formWasCollapsed) await expect(dealTitle).toBeFocused({ timeout: 5_000 })
    const picker = await openDateTimePicker(page, dateTime, true)
    await expect(picker).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(picker).toBeHidden({ timeout: 5_000 })
    await expect(dateTime).toBeFocused()
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  } finally {
    await Promise.all(
      interactionIds.map((id) => deleteEntityIfExists(request, token, '/api/customers/interactions', id).catch(() => {})),
    )
    await deleteEntityIfExists(request, token, '/api/customers/deals', dealId).catch(() => {})
    await deleteEntityIfExists(request, token, '/api/customers/companies', companyId).catch(() => {})
  }
})
