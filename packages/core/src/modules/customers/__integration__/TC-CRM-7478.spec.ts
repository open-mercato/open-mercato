import { randomUUID } from 'node:crypto'
import { expect, test, type Page } from '@playwright/test'
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { fillControlledInput } from '@open-mercato/core/helpers/integration/ui'
import { openActivityTab } from './helpers/openActivityTab'
import {
  createCompanyFixture,
  createDealFixture,
  createPersonFixture,
  deleteEntityIfExists,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/crmFixtures'

type Surface = 'company' | 'person' | 'deal'
type Interaction = { id: string; title: string | null; scheduledAt: string | null }

async function selectedDays(page: Page) {
  return page.evaluate(() => {
    const today = new Date()
    today.setHours(0, 0, 0, 0)
    const startOffset = 8 - (today.getDay() + 6) % 7
    return [startOffset, startOffset + 1].map((offset) => {
      const date = new Date(today)
      date.setDate(today.getDate() + offset)
      return {
        dateLabel: date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }),
        dateOnly: `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`,
        numericDay: String(date.getDate()),
      }
    })
  })
}

async function openMeeting(page: Page) {
  const trigger = page.getByRole('button', { name: 'Schedule', exact: true }).first()
  const dialog = page.getByRole('dialog', { name: 'New meeting', exact: true })
  const deadline = Date.now() + 8_000
  while (Date.now() < deadline) {
    if (await dialog.isVisible().catch(() => false)) return dialog
    await trigger.click({ timeout: 2_000 }).catch(() => {})
    const opened = await expect(dialog).toBeVisible({ timeout: 1_500 }).then(() => true).catch(() => false)
    if (opened) return dialog
  }
  await expect(dialog).toBeVisible({ timeout: 5_000 })
  return dialog
}

test.describe('TC-CRM-7478: schedule activities on the selected local day', () => {
  test.use({ timezoneId: 'America/Los_Angeles', locale: 'en-US' })

  for (const surface of ['company', 'person', 'deal'] as const) {
    test(`${surface}: preserves the latest selected day through save and reopen`, async ({ page, request, baseURL }, testInfo) => {
      let token: string | null = null
      let companyId: string | null = null
      let personId: string | null = null
      let dealId: string | null = null
      let entityId: string | null = null
      let interactionId: string | null = null
      const title = `QA 7478 ${surface} ${randomUUID()}`

      try {
        token = await getAuthToken(request, 'admin')
        companyId = await createCompanyFixture(request, token, title)
        entityId = companyId
        let detailPath = `/backend/customers/companies-v2/${companyId}`
        if (surface === 'person') {
          personId = await createPersonFixture(request, token, {
            firstName: 'Selected', lastName: 'Day', displayName: title, companyEntityId: companyId,
          })
          entityId = personId
          detailPath = `/backend/customers/people-v2/${personId}`
        } else if (surface === 'deal') {
          dealId = await createDealFixture(request, token, { title, companyIds: [companyId] })
          detailPath = `/backend/customers/deals/${dealId}`
        }

        await setAuthSessionCookies(page, token, { baseUrl: baseURL, locale: 'en' })
        await page.goto(detailPath, { waitUntil: 'domcontentloaded' })
        await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible({ timeout: 10_000 })
        const section = ({ company: 'companies', person: 'people', deal: 'deals' } as const)[surface]
        await openActivityTab(page, section)

        const [firstDay, secondDay] = await selectedDays(page)
        await expect(page.getByRole('heading', { name: 'Add activity', exact: true })).toBeVisible()
        const composer = page.getByRole('heading', { name: 'Add activity', exact: true }).locator('../..')
        for (const width of [390, 1440]) {
          await page.setViewportSize({ width, height: 900 })
          await openActivityTab(page, section)
          await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth), { timeout: 5_000 }).toBeLessThanOrEqual(width)
          const buttonBounds = await composer.evaluate((root) => {
            const buttons = Array.from(root.querySelectorAll('button, [role="button"]'))
            return buttons.flatMap((element) => {
              const style = window.getComputedStyle(element)
              const control = element.getBoundingClientRect()
              if (style.display === 'none' || style.visibility === 'hidden' || control.width === 0 || control.height === 0) {
                return []
              }
              const range = document.createRange()
              range.selectNodeContents(element)
              const content = range.getBoundingClientRect()
              return [{
                left: control.left,
                right: control.right,
                contentLeft: content.left,
                contentRight: content.right,
                hasText: Boolean(element.textContent?.trim()),
              }]
            })
          })
          for (const bounds of buttonBounds) {
            expect(bounds.left).toBeGreaterThanOrEqual(0)
            expect(bounds.right).toBeLessThanOrEqual(width)
            if (bounds.hasText) {
              expect(bounds.contentLeft).toBeGreaterThanOrEqual(bounds.left - 1)
              expect(bounds.contentRight).toBeLessThanOrEqual(bounds.right + 1)
            }
          }
        }
        const showPreview = page.getByRole('button', { name: 'Show week preview', exact: true })
        if (await showPreview.isVisible().catch(() => false)) await showPreview.click()
        await composer.getByRole('button', { name: 'Next week', exact: true }).click()
        const firstDayButton = composer.getByRole('button', { name: firstDay.numericDay, exact: true })
        await firstDayButton.click()
        await expect(firstDayButton).toHaveAttribute('aria-pressed', 'true', { timeout: 5_000 })
        const initial = await openMeeting(page)
        await expect(initial.getByRole('button', { name: firstDay.dateLabel, exact: true })).toBeVisible()
        const activeDialog = page.getByRole('dialog').last()
        for (const type of ['Call', 'Task', 'Email']) {
          const option = activeDialog.getByRole('button', { name: type, exact: true })
          await option.click()
          await expect(option).toHaveAttribute('aria-pressed', 'true')
          await expect(activeDialog.getByRole('button', { name: firstDay.dateLabel, exact: true })).toBeVisible()
        }
        await activeDialog.getByRole('button', { name: 'Cancel', exact: true }).first().click()
        await page.getByRole('alertdialog', { name: 'Discard unsaved changes?' })
          .getByRole('button', { name: 'Discard', exact: true }).click()
        await expect(activeDialog).toBeHidden({ timeout: 5_000 })
        const secondDayButton = composer.getByRole('button', { name: secondDay.numericDay, exact: true })
        await secondDayButton.click()
        await expect(secondDayButton).toHaveAttribute('aria-pressed', 'true', { timeout: 5_000 })

        const dialog = await openMeeting(page)
        await expect(dialog.getByRole('button', { name: secondDay.dateLabel, exact: true })).toBeVisible()
        await fillControlledInput(dialog.getByRole('textbox', { name: 'Activity title...', exact: true }), title)
        await dialog.getByRole('button', { name: /^\d{2}:\d{2} [AP]M$/ }).click()
        const timePicker = page.getByRole('dialog', { name: 'Time picker', exact: true })
        await expect(timePicker).toBeVisible({ timeout: 5_000 })
        await timePicker.getByRole('button', { name: '23:30', exact: true }).click()
        await timePicker.getByRole('button', { name: 'Apply', exact: true }).click()
        const saved = page.waitForResponse((response) =>
          new URL(response.url()).pathname === '/api/customers/interactions' && response.request().method() === 'POST',
        { timeout: 10_000 })
        await dialog.getByRole('button', { name: 'Save activity', exact: true }).click()
        const response = await saved
        const created: unknown = await response.json()
        interactionId = created && typeof created === 'object' && 'id' in created && typeof created.id === 'string'
          ? created.id
          : null
        expect(response.status()).toBe(201)
        expect(interactionId).toBeTruthy()
        await expect(dialog).toBeHidden()

        const listedResponse = await apiRequest(request, 'GET', `/api/customers/interactions?entityId=${entityId}&limit=100`, { token })
        expect(listedResponse.ok()).toBeTruthy()
        const listed = await readJsonSafe<{ items?: Interaction[] }>(listedResponse)
        const stored = listed?.items?.find((interaction) => interaction.id === interactionId)
        expect(stored?.scheduledAt).toBeTruthy()
        const storedLocal = await page.evaluate((timestamp) => {
          const date = new Date(timestamp)
          return {
            dateOnly: `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`,
            hours: date.getHours(), minutes: date.getMinutes(),
          }
        }, stored!.scheduledAt!)
        expect(storedLocal).toEqual({ dateOnly: secondDay.dateOnly, hours: 23, minutes: 30 })
        expect(stored!.scheduledAt!.slice(0, 10)).not.toBe(secondDay.dateOnly)

        await page.reload({ waitUntil: 'domcontentloaded' })
        await openActivityTab(page, section)
        const plannedItem = page.getByRole('button', { name: new RegExp(title) }).first()
        const reopened = page.getByRole('dialog', { name: 'Edit activity', exact: true })
        await expect(plannedItem).toBeVisible({ timeout: 10_000 })
        const reopenDeadline = Date.now() + 8_000
        while (Date.now() < reopenDeadline) {
          if (await reopened.isVisible().catch(() => false)) break
          await plannedItem.click({ timeout: 2_000 }).catch(() => {})
          const opened = await expect(reopened).toBeVisible({ timeout: 1_500 }).then(() => true).catch(() => false)
          if (opened) break
        }
        await expect(reopened.getByRole('button', { name: secondDay.dateLabel, exact: true })).toBeVisible()
        await expect(reopened.getByRole('button', { name: '11:30 PM', exact: true })).toBeVisible()
        const screenshot = testInfo.outputPath(`${surface}-selected-day.png`)
        await page.screenshot({ path: screenshot, fullPage: true })
        await testInfo.attach(`${surface} selected day after reload`, { path: screenshot, contentType: 'image/png' })
        await reopened.getByRole('button', { name: 'Cancel', exact: true }).first().click()
        await expect(reopened).toBeHidden({ timeout: 5_000 })

        if (surface === 'deal') {
          await page.getByRole('button', { name: 'Schedule', exact: true }).last().click()
          const fallback = page.getByRole('dialog', { name: 'New meeting', exact: true })
          await expect(fallback).toBeVisible({ timeout: 5_000 })
          await expect(fallback.getByRole('button', { name: secondDay.dateLabel, exact: true })).toHaveCount(0)
          await expect(fallback.getByRole('button', { name: /^\w{3} \d{1,2}, \d{4}$/ })).toBeVisible()
          await fallback.getByRole('button', { name: 'Cancel', exact: true }).first().click()
        }
      } finally {
        try {
          await deleteEntityIfExists(request, token, '/api/customers/interactions', interactionId).catch(() => {})
          if (token && entityId) {
            const remainingResponse = await apiRequest(request, 'GET', `/api/customers/interactions?entityId=${entityId}&limit=100`, { token }).catch(() => null)
            const remaining = remainingResponse ? await readJsonSafe<{ items?: Interaction[] }>(remainingResponse).catch(() => null) : null
            await Promise.all(
              (remaining?.items ?? [])
                .filter((interaction) => interaction.title === title)
                .map((interaction) => deleteEntityIfExists(request, token, '/api/customers/interactions', interaction.id).catch(() => {})),
            )
          }
        } finally {
          await Promise.all([
            deleteEntityIfExists(request, token, '/api/customers/deals', dealId).catch(() => {}),
            deleteEntityIfExists(request, token, '/api/customers/people', personId).catch(() => {}),
          ])
          await deleteEntityIfExists(request, token, '/api/customers/companies', companyId).catch(() => {})
        }
      }
    })
  }
})
